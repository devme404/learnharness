import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { DerivedNodeState } from "../src/core/contracts/epistemic.ts";
import { subscribe } from "../src/core/events.ts";
import {
	concludedByDismissalPair,
	newThinkingMessage,
	type LhMessage,
} from "../src/core/native-messages.ts";

// Isolate LH_DATA_DIR before importing config/store/server modules.
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-epistemic-sync-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { chatStore } = await import("../src/store/chats.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { createEpistemicStore } = await import("../src/store/epistemic.ts");
const { EPISTEMIC_FILES } = await import("../config.ts");
const {
	extractEffectiveChatEpistemicRecords,
	reconcilePendingEpistemicSync,
	syncChatEpistemicEvents,
} = await import("../src/server/epistemic-sync.ts");
const { teacherGraphTools } = await import("../src/agent/tools/graph.ts");
const { composeInstructions, createCodeDefenseAgent, createFreeExploreAgent } = await import(
	"../src/agent/teacher-agent.ts"
);

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

function makeStores() {
	const epistemicStore = createEpistemicStore(EPISTEMIC_FILES);
	return { chatStore, graphStore, epistemicStore };
}

function fauxEngine(): PiEngine {
	const faux = createFauxCore({});
	faux.setResponses([() => fauxAssistantMessage([fauxText("ok")])]);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

describe("epistemic-sync extraction, idempotency & incremental FIRe update", () => {
	it("extracts only cleanly paired toolCalls, ignoring error tails, practice-thinking, and call_conc_* dismissals", () => {
		const { chatStore, graphStore, epistemicStore } = makeStores();
		const chat = chatStore.createChat("Practice sync test", "practice");

		// Add a tombstone redirect n_old -> n_core and a chain n_prereq -> n_core.
		graphStore.appendTombstone({
			id: "tb_1",
			kind: "merge_into",
			fromIds: ["n_old"],
			toId: "n_core",
			reason: "unified proposition",
			createdAt: "2026-12-01T00:00:00.000Z",
		});
		graphStore.appendChain({
			id: "arg_chain_1",
			premises: ["n_prereq"],
			conclusion: "n_core",
			provenance: [{ chatId: chat.id, messageId: "m1" }],
			createdAt: "2026-12-01T00:00:00.000Z",
		});

		const [dismissAssistant, dismissResult] = concludedByDismissalPair("call_p0");

		const messages: LhMessage[] = [
			{
				id: "m_p1",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_p1",
						name: "problem",
						arguments: {
							statement: "Derive conservation of momentum.",
							mode: "composition",
							target: ["n_old"],
							targetChainId: "arg_chain_1",
							modelSolution: "Sum of external forces is zero.",
						},
					},
				],
				api: "faux",
				provider: "faux",
				model: "faux",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 1000,
			},
			{
				id: "m_p1_ack",
				role: "toolResult",
				toolCallId: "call_p1",
				toolName: "problem",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 1001,
			},
			// Intermediate practice-thinking markers must NOT produce direct events.
			newThinkingMessage("call_p1", "Since the external force is zero, dp/dt = 0 so momentum stays constant."),
			// Synthetic dismissal pair must NOT produce events.
			dismissAssistant,
			dismissResult,
			// Failed assistant tail (retryDrops candidate) must be ignored.
			{
				id: "m_failed_tail",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_c_err",
						name: "conclude",
						arguments: { outcome: "solved", verdict: "ignored", rung: null, missClass: null, retest: false },
					},
				],
				api: "faux",
				provider: "faux",
				model: "faux",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "error",
				errorMessage: "network glitch",
				timestamp: 1002,
			},
			// Clean conclude with verified quote + recurring bug pattern.
			{
				id: "m_c1",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_c1",
						name: "conclude",
						arguments: {
							outcome: "solved",
							verdict: "Correctly invoked external force = 0.",
							rung: null,
							missClass: null,
							retest: false,
							nodeAttributions: [
								{
									nodeId: "n_old",
									status: "demonstrated",
									targetChainId: "arg_chain_1",
									tierEvaluated: 3,
								},
							],
							auditPerEssentialClaim: [
								{
									claim: "Identifies zero external force implies constant momentum",
									status: "met",
									exactQuote: "external force is zero...momentum stays constant",
								},
							],
							codeErrorPatterns: [
								{ pattern: "off_by_one_boundary", errorKind: "execution_slip", nodeId: "n_old" },
							],
						},
					},
				],
				api: "faux",
				provider: "faux",
				model: "faux",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 2000,
			},
			{
				id: "m_c1_ack",
				role: "toolResult",
				toolCallId: "call_c1",
				toolName: "conclude",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 2001,
			},
		];

		chatStore.saveMessages(chat.id, messages);

		const seenEvents: string[] = [];
		const unsub = subscribe((ev) => {
			if (ev.type === "epistemic-changed" || ev.type === "queue-changed") {
				seenEvents.push(ev.type);
			}
		});

		const stateCache = new Map<string, DerivedNodeState>();
		return (async () => {
			try {
				const firstSync = await syncChatEpistemicEvents(
					{ chatStore, graphStore, epistemicStore, stateCache },
					chat.id,
				);
				assert.equal(firstSync.appendedEvents, 1);
				assert.equal(firstSync.appendedErrors, 1);
				assert.equal(firstSync.downgradedClaims, 0);
				assert.deepEqual(firstSync.updatedNodeIds.sort(), ["n_core", "n_prereq"]);

				const events = epistemicStore.readEvents();
				assert.equal(events.length, 1);
				assert.equal(events[0]!.eventId, `${chat.id}:call_c1:n_core`);
				assert.equal(events[0]!.status, "demonstrated");

				// Incremental FIRe update populated both n_core and ancestor n_prereq.
				assert.equal(stateCache.get("n_core")?.grounding, "derived_once");
				assert.ok((stateCache.get("n_prereq")?.fsrs.implicitStreak ?? 0) >= 1);

				assert.ok(seenEvents.includes("epistemic-changed"));
				assert.ok(seenEvents.includes("queue-changed"));

				// Second sync + startup sweep must be strictly idempotent (0 new writes).
				const secondSync = await syncChatEpistemicEvents(
					{ chatStore, graphStore, epistemicStore, stateCache },
					chat.id,
				);
				assert.equal(secondSync.appendedEvents, 0);
				assert.equal(secondSync.appendedErrors, 0);

				const sweep = await reconcilePendingEpistemicSync({
					chatStore,
					graphStore,
					epistemicStore,
					stateCache,
				});
				assert.equal(sweep.appendedEvents, 0);
				assert.equal(sweep.appendedErrors, 0);
				assert.equal(epistemicStore.readRecurringErrors().length, 1);
			} finally {
				unsub();
			}
		})();
	});

	it("downgrades fabricated exactQuote attribution to bypassed during extraction", () => {
		const fakeRecord: Pick<ChatRecord, "id" | "messages" | "kind"> = {
			id: "chat_fab",
			kind: "practice",
			messages: [
				{
					id: "m_p",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "call_p",
							name: "problem",
							arguments: {
								statement: "Explain why BJT saturation differs from MOSFET saturation.",
								mode: "discrimination",
								target: ["n_bjt"],
								modelSolution: "BJT saturation has both junctions forward-biased.",
							},
						},
					],
					api: "faux",
					provider: "faux",
					model: "faux",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse",
					timestamp: 100,
				},
				{
					id: "m_p_ack",
					role: "toolResult",
					toolCallId: "call_p",
					toolName: "problem",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: 101,
				},
				newThinkingMessage("call_p", "I guess they are just different transistors."),
				{
					id: "m_c",
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "call_c",
							name: "conclude",
							arguments: {
								outcome: "solved",
								verdict: "Good job.",
								rung: null,
								missClass: null,
								retest: false,
								nodeAttributions: [{ nodeId: "n_bjt", status: "demonstrated" }],
								auditPerEssentialClaim: [
									{
										claim: "Both junctions are forward-biased in BJT saturation",
										status: "met",
										exactQuote: "NO_EVIDENCE",
									},
								],
							},
						},
					],
					api: "faux",
					provider: "faux",
					model: "faux",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse",
					timestamp: 200,
				},
				{
					id: "m_c_ack",
					role: "toolResult",
					toolCallId: "call_c",
					toolName: "conclude",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: 201,
				},
			],
		};

		const extracted = extractEffectiveChatEpistemicRecords(fakeRecord);
		assert.equal(extracted.downgradedClaims, 1);
		assert.equal(extracted.events.length, 1);
		assert.equal(extracted.events[0]!.status, "bypassed");
		assert.equal(extracted.events[0]!.errorKind, "structural");
	});
});

describe("Teacher read-only graph tools & sidecar AgentKinds", () => {
	it("queries only consolidated isomorphic_to anchors and prerequisite misconception history", async () => {
		const { graphStore, epistemicStore } = makeStores();

		graphStore.appendScopedNode({
			id: "n_rlc",
			canonicalKey: "rlc_damped_oscillation",
			name: "RLC damped oscillation",
			statement: "Second-order ODE governing RLC circuit response.",
			courseIds: ["circuits"],
			nodeRole: "concept",
			bearer: { kind: "physical_device", entity: "rlc_circuit" },
			regime: ["linear_time_invariant"],
			corePolarity: "second_order_damping",
			kliType: "principle",
			repTags: ["ode"],
			surfaceTerms: [],
			aliases: [],
			provenance: [],
			createdAt: "2026-12-01T00:00:00.000Z",
		});
		graphStore.appendScopedNode({
			id: "n_spring",
			canonicalKey: "spring_mass_damper",
			name: "Spring-mass-damper",
			statement: "Second-order mechanical oscillator with viscous damping.",
			courseIds: ["mechanics"],
			nodeRole: "concept",
			bearer: { kind: "physical_device", entity: "spring_damper" },
			regime: ["small_displacement"],
			corePolarity: "second_order_damping",
			kliType: "principle",
			repTags: ["ode"],
			surfaceTerms: [],
			aliases: [],
			provenance: [],
			createdAt: "2026-12-01T00:00:00.000Z",
		});
		graphStore.appendScopedNode({
			id: "n_unseen_iso",
			canonicalKey: "unseen_analog",
			name: "Unseen analog",
			statement: "Should not be returned until consolidated.",
			courseIds: ["acoustics"],
			nodeRole: "concept",
			bearer: { kind: "physical_device", entity: "acoustic_cavity" },
			regime: [],
			corePolarity: "resonance",
			kliType: "principle",
			repTags: [],
			surfaceTerms: [],
			aliases: [],
			provenance: [],
			createdAt: "2026-12-01T00:00:00.000Z",
		});

		graphStore.appendCrossEdge({
			id: "ce_1",
			kind: "isomorphic_to",
			fromNodeId: "n_rlc",
			toNodeId: "n_spring",
			mappingSpec: [{ fromRole: "inductance_L", toRole: "mass_m" }],
			createdAt: "2026-12-01T00:00:00.000Z",
		});
		graphStore.appendCrossEdge({
			id: "ce_2",
			kind: "isomorphic_to",
			fromNodeId: "n_rlc",
			toNodeId: "n_unseen_iso",
			createdAt: "2026-12-01T00:00:00.000Z",
		});
		graphStore.appendChain({
			id: "arg_prereq",
			premises: ["n_spring"],
			conclusion: "n_rlc",
			provenance: [],
			createdAt: "2026-12-01T00:00:00.000Z",
		});

		// Consolidate n_spring (multiply_grounded via 2 clean events) and record misconception on n_spring.
		epistemicStore.appendEvents([
			{
				eventId: "ev_s1",
				timestamp: "2026-12-01T01:00:00.000Z",
				sourceKind: "practice",
				nodeId: "n_spring",
				status: "demonstrated",
				tierEvaluated: 2,
				directAttempt: true,
				hintRung: 0,
			},
			{
				eventId: "ev_s2",
				timestamp: "2026-12-02T01:00:00.000Z",
				sourceKind: "practice",
				nodeId: "n_spring",
				status: "demonstrated",
				tierEvaluated: 2,
				directAttempt: true,
				hintRung: 0,
			},
			{
				eventId: "ev_s3_misc",
				timestamp: "2026-12-02T02:00:00.000Z",
				sourceKind: "practice",
				nodeId: "n_spring",
				status: "slipped",
				errorKind: "execution_slip",
				misconceptionTag: "sign_error_damping_term",
				tierEvaluated: 2,
				directAttempt: true,
				hintRung: 0,
			},
		]);

		const tools = teacherGraphTools({ graphStore, epistemicStore });
		const anchorsOut = await tools.query_learner_anchors!.execute("tc1", { nodeId: "n_rlc" });
		const anchorsText = (anchorsOut.content[0] as { text: string }).text;
		assert.match(anchorsText, /n_spring/);
		assert.doesNotMatch(anchorsText, /n_unseen_iso/);

		const miscOut = await tools.query_misconception_history!.execute("tc2", { nodeId: "n_rlc" });
		const miscText = (miscOut.content[0] as { text: string }).text;
		assert.match(miscText, /sign_error_damping_term/);
	});

	it("builds code_defense and free_explore agents with promote_session_candidates and role instructions", () => {
		const engine = fauxEngine();
		const cdPrompt = composeInstructions("code_defense");
		const fePrompt = composeInstructions("free_explore");
		assert.match(cdPrompt, /Code Defense/);
		assert.match(fePrompt, /Free Explore/);

		const cdAgent = createCodeDefenseAgent({}, { engine });
		const feAgent = createFreeExploreAgent({}, { engine });
		assert.ok(cdAgent.state.tools.some((t) => t.name === "promote_session_candidates"));
		assert.ok(feAgent.state.tools.some((t) => t.name === "promote_session_candidates"));
	});

	it("strips contradictory errorKind on demonstrated, attaches practice latencyMs, and emits non-coding recurring errors", () => {
		const messages: LhMessage[] = [
			{
				id: "m1",
				role: "assistant",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "m",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 1000,
				content: [{ type: "toolCall", id: "call_prob_1", name: "problem", arguments: { target: ["n_1", "n_2"], mode: "recall", prompt: "Solve" } }],
			},
			{
				id: "m2",
				role: "toolResult",
				toolCallId: "call_prob_1",
				toolName: "problem",
				content: [{ type: "text", text: "ok" }],
				details: { kind: "problem" },
				isError: false,
				timestamp: 1001,
			},
			{
				id: "m3",
				role: "assistant",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "m",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 2000,
				content: [
					{
						type: "toolCall",
						id: "call_conclude_1",
						name: "conclude",
						arguments: {
							outcome: "solvedWithHints",
							missClass: "structural",
							rung: "R1",
							nodeAttributions: [
								{ nodeId: "n_1", status: "demonstrated", errorKind: "structural" },
								{ nodeId: "n_2", status: "failed", errorKind: "structural", misconceptionTag: "sign_flip_in_potential" },
							],
						},
					},
				],
			},
			{
				id: "m4",
				role: "toolResult",
				toolCallId: "call_conclude_1",
				toolName: "conclude",
				content: [{ type: "text", text: "ok" }],
				details: { ok: true },
				isError: false,
				timestamp: 2001,
			},
		];

		const result = extractEffectiveChatEpistemicRecords(
			{ id: "chat_w2", kind: "practice", messages },
			[],
			[
				{ id: "n_1", name: "Gauss Law" },
				{ id: "n_2", name: "Electric Potential" },
			],
			{
				status: "active",
				courseId: "PHYS101",
				targetNodes: [
					{ id: "n_1", name: "Gauss Law" },
					{ id: "n_2", name: "Electric Potential" },
				],
				allowedNodeIds: new Set(["n_1", "n_2"]),
				graphWritable: true,
			} as never,
			[],
			[{ problemCallId: "call_prob_1", activeMs: 95_400 }],
		);

		const e1 = result.events.find((e) => e.nodeId === "n_1");
		const e2 = result.events.find((e) => e.nodeId === "n_2");
		assert.ok(e1 && e2);
		assert.equal(e1.status, "demonstrated");
		assert.equal(e1.errorKind, undefined);
		assert.equal(e1.latencyMs, 95_400);
		assert.equal(e2.status, "failed");
		assert.equal(e2.latencyMs, 95_400);
		assert.equal(result.recurringErrors.length, 1);
		assert.equal(result.recurringErrors[0]?.pattern, "sign_flip_in_potential");
		assert.equal(result.recurringErrors[0]?.courseId, "PHYS101");
	});
});
