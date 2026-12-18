import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type AssistantMessage,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-wave5-dispatch-"));
const TMP_DATA = path.join(TMP_ROOT, "data");
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-openrouter-key";

const { PATHS } = await import("../config.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { createLabRunner } = await import("../src/store/lab-runner.ts");
const { createLocalProjectStore, writeInboxSnapshotAtomic } = await import(
	"../src/store/local-project.ts"
);
const { createLocalProjectService, toQueueCodeDefenseSummary } = await import(
	"../src/server/local-project-service.ts"
);
const { stores } = await import("../src/server/stores.ts");
const { handleChatInput } = await import("../src/server/chat-handler.ts");
const { runHarnessStartupHooks } = await import("../src/server/startup.ts");
const {
	CONVERSATION_TOOL_NAMES,
	composeInstructions,
	createCodeDefenseAgent,
	createFreeExploreAgent,
	createPracticeAgent,
	createProberAgent,
} = await import("../src/agent/teacher-agent.ts");
const { createPracticeGate, practiceTools } = await import("../src/agent/tools/practice.ts");
const { newGraphContextMessage, newThinkingMessage } = await import("../src/core/native-messages.ts");
const chatsRoute = await import("../app/api/chats/route.ts");
const defendRoute = await import("../app/api/local-projects/defend/route.ts");

import type {
	EpistemicEvent,
	LabExecutionSpec,
	LabRunnerPort,
	LocalProjectSnapshot,
	ScopedGraphNode,
} from "../src/core/index.ts";
import type { PiEngine } from "../src/agent/models.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

after(() => {
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function makeDummyEngine(replyText = "ok"): { engine: PiEngine } {
	const faux = createFauxCore({});
	faux.setResponses([
		() => fauxAssistantMessage([fauxText(replyText)]),
		() => fauxAssistantMessage([fauxText(replyText)]),
	]);
	return {
		engine: { model: faux.getModel(), streamFn: faux.streamSimple },
	};
}

function makeScopedNode(overrides: Partial<ScopedGraphNode> & { id: string; name: string }): ScopedGraphNode {
	return {
		canonicalKey: overrides.id,
		statement: `Statement for ${overrides.name}`,
		courseIds: ["cs101"],
		nodeRole: "concept",
		bearer: { kind: "other", entity: "memory_model" },
		regime: ["single_thread"],
		corePolarity: `Polarity for ${overrides.name}`,
		kliType: "principle",
		repTags: ["trace", "diagram"],
		surfaceTerms: [{ term: overrides.name, lang: "en" }],
		aliases: [],
		provenance: [],
		createdAt: "2026-12-01T00:00:00.000Z",
		enrichmentStatus: "complete",
		...overrides,
	};
}

function makeSnapshot(overrides: Partial<LocalProjectSnapshot> = {}): LocalProjectSnapshot {
	return {
		snapshotId: `snap_${Math.random().toString(36).slice(2, 10)}`,
		projectId: "proj_wave5",
		capturedAt: "2026-12-08T01:00:00.000Z",
		source: "post_commit",
		commitSha: "abcdef123456",
		branch: "main",
		diffSlices: [
			{
				filePath: "src/ring_buffer.c",
				hunkHeader: "@@ -1,3 +1,20 @@ void ring_push(int v) {",
				diffText: [
					"@@ -1,3 +1,20 @@ void ring_push(int v) {",
					"+  pthread_mutex_lock(&mu);",
					"+  if (count <= cap) { data[tail++] = v; }",
					"+  pthread_mutex_unlock(&mu);",
				].join("\n"),
				addedLines: 3,
				removedLines: 0,
				suspicionScore: 8,
			},
		],
		...overrides,
	};
}

describe("Wave 5A: ChatKind extension & /api/chats persistence", () => {
	it("omits kind on disk for teach/default while persisting practice, code_defense, and free_explore", async () => {
		const teachDefault = chatStore.createChat("Default teach");
		const teachExplicit = chatStore.createChat("Explicit teach", "teach");
		const practice = chatStore.createChat("Practice session", "practice");
		const defense = chatStore.createChat("Defense session", "code_defense");
		const explore = chatStore.createChat("Explore session", "free_explore");

		assert.equal(teachDefault.kind, undefined);
		assert.equal(teachExplicit.kind, undefined);
		assert.equal(practice.kind, "practice");
		assert.equal(defense.kind, "code_defense");
		assert.equal(explore.kind, "free_explore");

		const rawTeach = JSON.parse(
			fs.readFileSync(path.join(PATHS.chats, `${teachDefault.id}.json`), "utf-8"),
		) as { kind?: string };
		assert.equal("kind" in rawTeach, false, "teach sessions omit kind on disk");

		const rawDefense = JSON.parse(
			fs.readFileSync(path.join(PATHS.chats, `${defense.id}.json`), "utf-8"),
		) as { kind?: string };
		assert.equal(rawDefense.kind, "code_defense");

		const summaries = chatStore.listChats();
		const byId = new Map(summaries.map((s) => [s.id, s]));
		assert.equal(byId.get(teachDefault.id)?.kind, "teach");
		assert.equal(byId.get(teachExplicit.id)?.kind, "teach");
		assert.equal(byId.get(practice.id)?.kind, "practice");
		assert.equal(byId.get(defense.id)?.kind, "code_defense");
		assert.equal(byId.get(explore.id)?.kind, "free_explore");

		for (const kind of ["practice", "code_defense", "free_explore"] as const) {
			const res = await chatsRoute.POST(
				new Request("http://localhost/api/chats", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ title: `API ${kind}`, kind }),
				}),
			);
			assert.equal(res.status, 200);
			const json = (await res.json()) as { id: string };
			const persisted = chatStore.getChat(json.id);
			assert.equal(persisted?.kind, kind);
		}
	});
});

describe("Wave 5A: run_lab_probe tool & dynamicContextNote", () => {
	it("reserves run_lab_probe and registers it on practiceTools only when labRunner is provided", async () => {
		assert.ok((CONVERSATION_TOOL_NAMES as readonly string[]).includes("run_lab_probe"));

		const bareCtx = {
			chatId: "c_bare",
			chatStore: { getChat: () => ({ messages: [], kind: "practice" }) },
		};
		const withoutRunner = practiceTools(bareCtx, createPracticeGate(bareCtx));
		assert.equal("run_lab_probe" in withoutRunner, false);

		const recordedSpecs: LabExecutionSpec[] = [];
		const mockRunner: LabRunnerPort = {
			async runLab(spec) {
				recordedSpecs.push(spec);
				return {
					labId: spec.labId,
					phase: "test",
					ok: true,
					exitCode: 0,
					timedOut: false,
					oomKilled: false,
					durationMs: 42,
					stdout: "A".repeat(4500),
					stderr: "B".repeat(4500),
				};
			},
		};

		const withRunner = practiceTools({ ...bareCtx, labRunner: mockRunner });
		assert.ok("run_lab_probe" in withRunner);

		const result = await withRunner.run_lab_probe!.execute("call_probe_1", {
			language: "c",
			code: "int main(void) { return 0; }",
			testCode: "// extra",
			stdin: "hello",
			timeoutMs: 99_999,
		});
		assert.equal(result.isError, undefined);
		const details = result.details as {
			ok: boolean;
			timeoutMs: number;
			stdout: string;
			stderr: string;
			stdoutTruncated?: boolean;
			stderrTruncated?: boolean;
		};
		assert.equal(details.ok, true);
		assert.equal(details.timeoutMs, 10_000, "timeoutMs is capped at 10000");
		assert.equal(details.stdout.length, 4_000, "stdout truncated to 4000 chars");
		assert.equal(details.stderr.length, 4_000, "stderr truncated to 4000 chars");
		assert.equal(details.stdoutTruncated, true);
		assert.equal(details.stderrTruncated, true);
		assert.equal(recordedSpecs.length, 1);
		assert.equal(recordedSpecs[0]!.language, "c");
		assert.equal(recordedSpecs[0]!.testTimeoutMs, 10_000);
		assert.equal(recordedSpecs[0]!.compileTimeoutMs, 10_000);

		// Default timeoutMs = 5000 when omitted
		await withRunner.run_lab_probe!.execute("call_probe_2", {
			language: "python",
			code: "print(1)",
		});
		assert.equal(recordedSpecs[1]!.testTimeoutMs, 5_000);
	});

	it("executes a real Node probe through Track A createLabRunner", async () => {
		const runner = createLabRunner({
			cacheRootDir: path.join(TMP_ROOT, "lab-cache"),
			allowBwrap: false,
		});
		const bareCtx = {
			chatId: "c_real_lab",
			chatStore: { getChat: () => ({ messages: [], kind: "practice" }) },
			labRunner: runner,
		};
		const tools = practiceTools(bareCtx);
		const result = await tools.run_lab_probe!.execute("call_node_real", {
			language: "node",
			code: "const fs = require('fs'); const data = fs.readFileSync(0, 'utf8').trim(); console.log('ECHO:' + data);",
			stdin: "ping",
			timeoutMs: 4000,
		});
		const details = result.details as { ok: boolean; stdout: string };
		assert.equal(details.ok, true);
		assert.match(details.stdout, /ECHO:ping/);
	});

	it("appends dynamicContextNote to baseAgentOptions composed system prompt", () => {
		const { engine } = makeDummyEngine();
		const prober = createProberAgent(
			{
				chatId: "c_note",
				chatStore,
				jobStore: stores.jobStore,
				deliver: () => {},
				spawn: () => {},
			},
			{
				engine,
				dynamicContextNote: "[DAG-CAT Probe Hint] Target n_alpha",
			},
		);
		assert.ok(
			prober.state.systemPrompt.startsWith(composeInstructions("prober")),
		);
		assert.ok(
			prober.state.systemPrompt.includes("\n\n---\n\n[DAG-CAT Probe Hint] Target n_alpha"),
		);

		const blankNoteAgent = createFreeExploreAgent(
			{},
			{ engine, dynamicContextNote: "   " },
		);
		assert.equal(blankNoteAgent.state.systemPrompt, composeInstructions("free_explore"));

		const defenseAgent = createCodeDefenseAgent({}, { engine });
		assert.ok(defenseAgent.state.tools.some((t) => t.name === "promote_session_candidates"));
		assert.equal(defenseAgent.state.tools.some((t) => t.name === "problem"), false);

		const practiceAgent = createPracticeAgent(
			{
				chatId: "c_prac_runner",
				chatStore,
				labRunner: {
					async runLab(spec) {
						return {
							labId: spec.labId,
							phase: "test",
							ok: true,
							exitCode: 0,
							timedOut: false,
							oomKilled: false,
							durationMs: 1,
							stdout: "",
							stderr: "",
						};
					},
				},
			},
			{ engine },
		);
		assert.ok(practiceAgent.state.tools.some((t) => t.name === "run_lab_probe"));
	});
});

describe("Wave 5A: chat-handler live hints & extraction gating", () => {
	it("injects DAG-CAT hint on prober turns, allocator hint on practice turns, and suppresses extraction for non-teach kinds", async () => {
		// Configure strong model slot and enable graph + graphTools
		stores.settingsStore.writeSettings({
			version: 1,
			models: {
				strong: { model: { provider: "openrouter", id: "openai/gpt-4o-mini" } },
			},
			graph: { enabled: true },
			agent: { graphTools: { enabled: true } },
		});

		const n1 = makeScopedNode({
			id: "node_prereq",
			name: "Pointer Aliasing",
			kliType: "principle",
			nodeRole: "concept",
		});
		const n2 = makeScopedNode({
			id: "node_target",
			name: "Memory Fence Ordering",
			kliType: "strategy",
			nodeRole: "concept",
		});
		stores.graphStore.appendScopedNode(n1);
		stores.graphStore.appendScopedNode(n2);
		stores.graphStore.appendChain({
			id: "chain_1",
			premises: [n1.id],
			conclusion: n2.id,
			provenance: [],
			createdAt: "2026-12-01T00:00:00.000Z",
		});
		stores.epistemicStore.appendEvents([
			{
				eventId: "ev_hist_1",
				timestamp: "2026-12-05T00:00:00.000Z",
				sourceKind: "practice",
				nodeId: n2.id,
				status: "failed",
				errorKind: "regime_bypassed",
				tierEvaluated: 1,
				directAttempt: true,
				hintRung: 0,
			},
		]);

		// 1. Prober turn receives [DAG-CAT Probe Hint] for a legal scoped target
		const teachChat = chatStore.createChat("Teach DAG-CAT", "teach");
		chatStore.saveMessages(teachChat.id, [
			newGraphContextMessage([{ id: n2.id, name: n2.name, statement: n2.statement }], []),
		]);
		const teachDummy = makeDummyEngine("Probing...");
		let capturedProberNote: string | undefined;
		const teachRes = await handleChatInput(
			teachChat.id,
			{ type: "text", text: "Let's check concurrency." },
			(opts) => {
				capturedProberNote = opts.dynamicContextNote;
				return createProberAgent(
					{
						chatId: teachChat.id,
						chatStore,
						jobStore: stores.jobStore,
						deliver: () => {},
						spawn: () => {},
					},
					{ engine: teachDummy.engine, messages: opts.messages, dynamicContextNote: opts.dynamicContextNote },
				);
			},
		);
		assert.equal(teachRes.status, 200);
		// Wait briefly for runPiTurn settlement
		await new Promise((r) => setTimeout(r, 150));
		assert.ok(capturedProberNote?.includes("[DAG-CAT Probe Hint]"));

		// 2. Practice turn receives [Assessment Allocation Hint]
		const practiceChat = chatStore.createChat("Practice Allocator", "practice");
		chatStore.saveMessages(practiceChat.id, [
			newGraphContextMessage(
				[{ id: n2.id, name: n2.name, statement: n2.statement }],
				[],
			),
		]);
		const practiceDummy = makeDummyEngine("Here is a question.");
		let capturedPracticeNote: string | undefined;
		const pracRes = await handleChatInput(
			practiceChat.id,
			{ type: "text", text: "Give me a drill." },
			(opts) => {
				capturedPracticeNote = opts.dynamicContextNote;
				return createPracticeAgent(
					{ chatId: practiceChat.id, chatStore },
					{ engine: practiceDummy.engine, messages: opts.messages, dynamicContextNote: opts.dynamicContextNote },
				);
			},
		);
		assert.equal(pracRes.status, 200);
		await new Promise((r) => setTimeout(r, 150));
		assert.ok(capturedPracticeNote?.includes("[Assessment Allocation Hint]"));
		assert.ok(capturedPracticeNote?.includes("questionKind=Q5"));

		// 3. Sidecar code_defense and free_explore turns settle cleanly with zero extraction records
		for (const kind of ["code_defense", "free_explore"] as const) {
			const sideChat = chatStore.createChat(`Sidecar ${kind}`, kind);
			const dummy = makeDummyEngine(`Sidecar ${kind} reply`);
			const res = await handleChatInput(
				sideChat.id,
				{ type: "text", text: "Inspect this invariant." },
				(opts) =>
					kind === "code_defense"
						? createCodeDefenseAgent({}, { engine: dummy.engine, messages: opts.messages })
						: createFreeExploreAgent({}, { engine: dummy.engine, messages: opts.messages }),
			);
			assert.equal(res.status, 200);
			await new Promise((r) => setTimeout(r, 150));
			const updated = chatStore.getChat(sideChat.id);
			assert.ok(updated);
			assert.equal(updated.kind, kind);
			assert.equal(updated.extractions?.length ?? 0, 0);
		}
	});
});

describe("Wave 5A: Code Defense wiring & /api/local-projects/defend", () => {
	it("populates latestSnapshotId in CodeDefenseSummary, creates code_defense chats, and supports { projectId } POST", async () => {
		const queueSummary = toQueueCodeDefenseSummary({
			date: "2026-12-08",
			hasRecommendation: true,
			projectId: "proj_cd",
			projectName: "KernelLab",
			snapshotId: "snap_cd_latest",
			commitCount: 1,
			snapshotCount: 1,
			hotspotCount: 1,
			primarySymbol: "ring_push",
			recommendationText: "Defend ring_push",
		});
		assert.equal(queueSummary.latestSnapshotId, "snap_cd_latest");

		const emptyQueueSummary = toQueueCodeDefenseSummary({
			date: "2026-12-08",
			hasRecommendation: false,
			commitCount: 0,
			snapshotCount: 0,
			hotspotCount: 0,
			recommendationText: "",
		});
		assert.equal(emptyQueueSummary.latestSnapshotId, undefined);

		// Test localProjectService.startCodeDefenseSession sets kind: "code_defense"
		const svcDir = path.join(TMP_ROOT, "cd-service");
		const lpStore = createLocalProjectStore({
			registry: path.join(svcDir, "registry.json"),
			snapshots: path.join(svcDir, "snapshots.jsonl"),
			inboxDir: path.join(svcDir, "inbox"),
		});
		lpStore.writeRegistry([
			{
				projectId: "proj_svc",
				name: "SvcProj",
				repoPath: "/tmp/svc",
				registeredAt: "2026-12-08T00:00:00.000Z",
			},
		]);
		lpStore.appendSnapshot(makeSnapshot({ snapshotId: "snap_svc_1", projectId: "proj_svc" }));
		const svc = createLocalProjectService({
			localProjectStore: lpStore,
			chatStore,
			inboxDir: path.join(svcDir, "inbox"),
			autoWatch: false,
		});
		const started = await svc.startCodeDefenseSession({ snapshotId: "snap_svc_1" });
		assert.equal(started.chat.kind, "code_defense");
		assert.equal(chatStore.getChat(started.chat.id)?.kind, "code_defense");

		// Test HTTP POST /api/local-projects/defend with { projectId }
		stores.localProjectStore.writeRegistry([
			{
				projectId: "proj_http",
				name: "HttpProj",
				repoPath: "/tmp/http",
				registeredAt: "2026-12-08T00:00:00.000Z",
			},
		]);
		writeInboxSnapshotAtomic(
			makeSnapshot({
				snapshotId: "snap_http_older",
				projectId: "proj_http",
				capturedAt: "2026-12-08T01:00:00.000Z",
			}),
			PATHS.localProjects ? path.join(PATHS.localProjects, "inbox") : path.join(TMP_DATA, "local-projects", "inbox"),
		);
		writeInboxSnapshotAtomic(
			makeSnapshot({
				snapshotId: "snap_http_newer",
				projectId: "proj_http",
				capturedAt: "2026-12-08T02:00:00.000Z",
			}),
			PATHS.localProjects ? path.join(PATHS.localProjects, "inbox") : path.join(TMP_DATA, "local-projects", "inbox"),
		);

		const badRes = await defendRoute.POST(
			new Request("http://localhost/api/local-projects/defend", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			}),
		);
		assert.equal(badRes.status, 400);

		const notFoundRes = await defendRoute.POST(
			new Request("http://localhost/api/local-projects/defend", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ projectId: "proj_unknown" }),
			}),
		);
		assert.equal(notFoundRes.status, 404);

		const projectRes = await defendRoute.POST(
			new Request("http://localhost/api/local-projects/defend", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ projectId: "proj_http" }),
			}),
		);
		assert.equal(projectRes.status, 200);
		const projectJson = (await projectRes.json()) as {
			id: string;
			chatId: string;
			snapshotId: string;
			sessionKind: string;
		};
		assert.equal(projectJson.id, projectJson.chatId);
		assert.equal(projectJson.snapshotId, "snap_http_newer");
		assert.equal(projectJson.sessionKind, "code_defense");
		assert.equal(chatStore.getChat(projectJson.id)?.kind, "code_defense");
	});
});

describe("Wave 5A: runHarnessStartupHooks", () => {
	it("runs legacy migration + epistemic reconciliation idempotently and isolates errors", async () => {
		const startupChat = chatStore.createChat("Startup Reconcile", "practice");
		const problemMsg: LhMessage & AssistantMessage = {
			id: "msg_p1",
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call_prob_startup",
					name: "problem",
					arguments: {
						statement: "Trace barrier",
						mode: "recall",
						target: ["node_startup_1"],
						modelSolution: "Use acquire-release.",
					},
				},
			],
			api: "faux",
			provider: "test",
			model: "test",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 10,
		};
		const problemAck: LhMessage & ToolResultMessage = {
			id: "msg_pr1",
			role: "toolResult",
			toolCallId: "call_prob_startup",
			toolName: "problem",
			content: [{ type: "text", text: "Problem posed" }],
			details: null,
			isError: false,
			timestamp: 11,
		};
		const thinkingMsg: LhMessage = {
			...newThinkingMessage("call_prob_startup", "I treated acquire and release as independent operations, so another thread can interleave between them."),
			id: "msg_think_startup",
			timestamp: 12,
		};
		const concludeMsg: LhMessage & AssistantMessage = {
			id: "msg_c1",
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call_conclude_startup_ok",
					name: "conclude",
					arguments: {
						outcome: "solved",
						verdict: "Correct.",
						rung: null,
						missClass: null,
						retest: false,
						nodeAttributions: [{ nodeId: "node_startup_1", status: "demonstrated" }],
					},
				},
			],
			api: "faux",
			provider: "test",
			model: "test",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 13,
		};
		const concludeAck: LhMessage & ToolResultMessage = {
			id: "msg_cr1",
			role: "toolResult",
			toolCallId: "call_conclude_startup_ok",
			toolName: "conclude",
			content: [{ type: "text", text: "Problem concluded." }],
			details: null,
			isError: false,
			timestamp: 14,
		};
		chatStore.saveMessages(startupChat.id, [problemMsg, problemAck, thinkingMsg, concludeMsg, concludeAck]);

		const legacyNode = {
			id: "node_startup_1",
			name: "Acquire Release",
			statement: "Acquire pairs with release.",
			aliases: [],
			provenance: [],
			createdAt: "2026-12-01T00:00:00.000Z",
		};
		let storedNodes: ScopedGraphNode[] = [];
		const appendedEvents: EpistemicEvent[] = [];

		const customHypergraph = {
			...stores.graphStore,
			readNodes: () => (storedNodes.length > 0 ? storedNodes : [legacyNode]),
			readTombstones: () => [],
			readCrossEdges: () => [],
			readChains: () => [],
			rewriteHypergraphLedgers: (next: { nodes?: ScopedGraphNode[] }) => {
				if (next.nodes) storedNodes = next.nodes;
			},
		};
		const customEpistemic = {
			appendEvents: (events: ReadonlyArray<EpistemicEvent>) => {
				let count = 0;
				for (const ev of events) {
					if (!appendedEvents.some((e) => e.eventId === ev.eventId)) {
						appendedEvents.push(ev);
						count++;
					}
				}
				return count;
			},
			readEvents: () => appendedEvents,
			appendRecurringError: () => {},
			readRecurringErrors: () => [],
		};

		const first = await runHarnessStartupHooks({
			chatStore,
			hypergraphStore: customHypergraph as never,
			epistemicStore: customEpistemic,
			flashcardsDir: path.join(TMP_ROOT, "missing-flashcards"),
			writeLock: async (fn) => fn(),
		});
		assert.deepEqual(first, { skipped: false, migrated: true, reconciled: true });
		assert.equal(storedNodes.length, 1);
		assert.equal(storedNodes[0]?.enrichmentStatus, "pending_enrichment");
		assert.ok(appendedEvents.some((e) => e.nodeId === "node_startup_1"));

		// Second call with same deps is idempotent
		const countAfterFirst = appendedEvents.length;
		const second = await runHarnessStartupHooks({
			chatStore,
			hypergraphStore: customHypergraph as never,
			epistemicStore: customEpistemic,
			flashcardsDir: path.join(TMP_ROOT, "missing-flashcards"),
			writeLock: async (fn) => fn(),
		});
		assert.deepEqual(second, { skipped: false, migrated: true, reconciled: true });
		assert.equal(appendedEvents.length, countAfterFirst);

		// Fault isolation: broken migration does not prevent reconciliation
		const isolated = await runHarnessStartupHooks({
			chatStore,
			hypergraphStore: {
				...customHypergraph,
				readNodes: () => {
					throw new Error("simulated ledger read failure");
				},
			} as never,
			epistemicStore: customEpistemic,
			writeLock: async (fn) => fn(),
		});
		assert.deepEqual(isolated, { skipped: false, migrated: false, reconciled: true });

		// Global once-per-process guard for default-deps calls
		const guardKey = Symbol.for("lh.harness.startup.v1");
		const g = globalThis as Record<PropertyKey, unknown>;
		delete g[guardKey];
		try {
			const defaultFirst = await runHarnessStartupHooks();
			assert.equal(defaultFirst.skipped, false);
			const defaultSecond = await runHarnessStartupHooks();
			assert.deepEqual(defaultSecond, { skipped: true, migrated: false, reconciled: false });
		} finally {
			delete g[guardKey];
		}
	});
});
