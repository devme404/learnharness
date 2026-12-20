import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { ResolvedSessionScope } from "../src/core/session-scope.ts";

const data = await mkdtemp(path.join(tmpdir(), "lh-recent-evidence-"));
process.env.LH_DATA_DIR = data;
process.env.OPENROUTER_API_KEY ??= "fixture-presence-only";

const { chatStore } = await import("../src/store/chats.ts");
const { jobStore } = await import("../src/store/jobs.ts");
const { stores } = await import("../src/server/stores.ts");
const { buildRecentEvidenceNote, collectRecentEvidence } = await import("../src/server/recent-evidence.ts");
const { handleChatInput, extractCurrentEvidenceTargetIds, confusableNodeIdsForTargets } = await import("../src/server/chat-handler.ts");
const { evidenceVisibleMessagesForCurrentModel } = await import("../src/server/turn-context.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { createProberAgent, createPracticeAgent } = await import("../src/agent/teacher-agent.ts");
const { createFauxCore, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
const { assistedPractice, cuedCheck } = await import("./helpers/session-query-fixtures.ts");

after(() => rm(data, { recursive: true, force: true }));

const model = { provider: "openrouter", id: "z-ai/glm-5.3-flash" };

stores.curriculumStore.writeCourses({
	courses: ["course-a", "course-b"].map(courseId => ({
		courseId,
		title: courseId,
		memoryPoolId: "formal_derivation" as const,
		lifecycle: "active" as const,
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: [] },
		targetRetentionBand: [0.8, 0.9] as [number, number],
	})),
	chapters: [],
	milestones: [],
	deferredNodeIdsByCourse: {},
});
stores.graphStore.appendScopedNode({
	id: "compose-rates",
	canonicalKey: "compose-rates",
	name: "Compose rates",
	statement: "Composite rates multiply when units chain.",
	courseIds: ["course-a"],
	nodeRole: "concept",
	bearer: { kind: "abstract_formal", entity: "entity" },
	regime: [],
	corePolarity: "positive",
	kliType: "principle",
	repTags: [],
	surfaceTerms: [],
	aliases: [],
	provenance: [],
	createdAt: "2026-12-01T00:00:00.000Z",
	enrichmentStatus: "complete",
});

function qualify(record: typeof cuedCheck, courseId: string, id: string) {
	return {
		...structuredClone(record),
		id,
		learningContext: { courseId, source: "course" as const, goal: "Course goal" },
	};
}

function addPracticeTargets(record: ReturnType<typeof qualify>) {
	for (const message of record.messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall" && block.name === "problem") {
				(block.arguments as Record<string, unknown>).target = ["compose-rates"];
			}
		}
	}
	return record;
}

describe("server recent-evidence runtime", () => {
	it("reads only same-course saved evidence and shares it into prober/practice dynamic context", async () => {
		const saved = chatStore.createChat("Saved practice", "practice", { courseId: "course-a", source: "course", goal: "Rates" });
		const savedRecord = addPracticeTargets(qualify(assistedPractice, "course-a", saved.id));
		chatStore.saveMessages(saved.id, savedRecord.messages);

		const other = chatStore.createChat("Other course lesson", "teach", { courseId: "course-b", source: "course", goal: "Other" });
		const otherRecord = qualify(cuedCheck, "course-b", other.id);
		const otherDetails = otherRecord.messages.find(m => m.role === "toolResult" && m.details);
		if (otherDetails && otherDetails.role === "toolResult") {
			(otherDetails.details as Record<string, unknown>).thinking = "OTHER_COURSE_ONLY_SECRET";
		}
		chatStore.saveMessages(other.id, otherRecord.messages);

		const current = chatStore.createChat("Current probing", undefined, { courseId: "course-a", source: "course", goal: "Rates" });
		chatStore.saveSettings(current.id, { model });
		chatStore.saveMessages(current.id, [
			{ id: "msg_current_open", role: "user", content: "Let us start", timestamp: Date.now() },
		]);
		const record = chatStore.getChat(current.id)!;
		const evidence = await collectRecentEvidence(record, { courseId: "course-a", status: "active", allowedNodeIds: null });
		assert.ok(evidence.items.some(item => item.sessionId === saved.id), "same-course practice evidence is shared");
		assert.ok(!evidence.items.some(item => item.sessionId === other.id), "other courses never leak");
		assert.doesNotMatch(JSON.stringify(evidence), /OTHER_COURSE_ONLY_SECRET/);
		const note = await buildRecentEvidenceNote(record, { courseId: "course-a", status: "active", allowedNodeIds: null });
		assert.match(note ?? "", /\[Recent Evidence\].*course-a/);
		assert.match(note ?? "", /independent|hint R1/);
		assert.doesNotMatch(note ?? "", /OTHER_COURSE_ONLY_SECRET/);

		// Probe turn: dynamic note reaches the constructed agent options.
		const faux = createFauxCore({});
		faux.setResponses([fauxAssistantMessage("What do you already know about composing rates?")]);
		const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
		let capturedNote = "";
		const response = await handleChatInput(current.id, { type: "text", text: "Let us start" }, (opts) => {
			capturedNote = opts.dynamicContextNote ?? "";
			return createProberAgent({ chatId: current.id, chatStore, jobStore, deliver: () => {}, spawn: () => {} }, { ...opts, engine });
		});
		assert.equal(response.status, 200);
		const handle = runningTurn(current.id);
		if (handle) await new Response(handle.subscribe()).text();
		assert.match(capturedNote, /\[Recent Evidence\]/);
		assert.match(capturedNote, /course-a/);
		assert.doesNotMatch(capturedNote, /OTHER_COURSE_ONLY_SECRET/);

		// Practice turn: the same shared evidence reaches practice too.
		const practice = chatStore.createChat("Current practice", "practice", { courseId: "course-a", source: "course", goal: "Rates" });
		chatStore.saveSettings(practice.id, { model });
		chatStore.saveMessages(practice.id, [
			{ id: "msg_practice_open", role: "user", content: "Practice rates", timestamp: Date.now() },
		]);
		const fauxPractice = createFauxCore({});
		fauxPractice.setResponses([fauxAssistantMessage("Ready.")]);
		const practiceEngine = { model: fauxPractice.getModel(), streamFn: fauxPractice.streamSimple };
		let practiceNote = "";
		const practiceResponse = await handleChatInput(practice.id, { type: "text", text: "Practice rates" }, (opts) => {
			practiceNote = opts.dynamicContextNote ?? "";
			return createPracticeAgent({ chatId: practice.id, chatStore }, { ...opts, engine: practiceEngine });
		});
		assert.equal(practiceResponse.status, 200);
		const practiceHandle = runningTurn(practice.id);
		if (practiceHandle) await new Response(practiceHandle.subscribe()).text();
		assert.match(practiceNote, /\[Recent Evidence\]/);
		assert.match(practiceNote, /outcome: solvedWithHints|hint R1|reasoning:/);
	});

	it("gates the Phase 3 projection behind LH_CONTEXT_EVIDENCE and forwards explicit focus lists", async () => {
		const previous = process.env.LH_CONTEXT_EVIDENCE;
		try {
			delete process.env.LH_CONTEXT_EVIDENCE;
			const current = qualify(cuedCheck, "course-a", "opt_current");
			const legacy = await collectRecentEvidence(current, { courseId: "course-a", status: "active", allowedNodeIds: null });
			assert.equal(legacy.optimized, undefined);
			const legacyNote = await buildRecentEvidenceNote(current, { courseId: "course-a", status: "active", allowedNodeIds: null });
			assert.doesNotMatch(legacyNote ?? "", /source: lh-evidence:\/\/v1\//);

			process.env.LH_CONTEXT_EVIDENCE = "1";
			const targetPractice = addPracticeTargets(qualify(assistedPractice, "course-a", "opt_target"));
			const otherPractice = addPracticeTargets(qualify(assistedPractice, "course-a", "opt_other"));
			for (const message of otherPractice.messages) {
				if (message.role !== "assistant") continue;
				for (const block of message.content) {
					if (block.type === "toolCall" && block.name === "problem") {
						(block.arguments as Record<string, unknown>).target = ["other-node"];
					}
				}
			}
			const evidence = await collectRecentEvidence(current, { courseId: "course-a", status: "active", allowedNodeIds: null }, {
				optimized: undefined,
				targetNodeIds: ["compose-rates"],
				prerequisiteNodeIds: ["pre-node"],
				confusableNodeIds: ["conf-node"],
				readSaved: async function* () { yield otherPractice; yield targetPractice; },
			});
			assert.equal(evidence.optimized, true);
			assert.deepEqual(evidence.targetNodeIds, ["compose-rates"]);
			assert.deepEqual(evidence.prerequisiteNodeIds, ["pre-node"]);
			assert.deepEqual(evidence.confusableNodeIds, ["conf-node"]);
			const ids = evidence.items.map(item => item.sessionId);
			assert.ok(ids.indexOf(targetPractice.id) < ids.indexOf(otherPractice.id), "target evidence precedes unrelated evidence");
			const note = await buildRecentEvidenceNote(current, { courseId: "course-a", status: "active", allowedNodeIds: null }, {
				optimized: undefined,
				readSaved: async function* () { yield targetPractice; },
			});
			assert.ok(evidence.items.some(item => item.citation?.startsWith("lh-evidence://v1/")));
			assert.match(note ?? "", /source-linked excerpts/);
		} finally {
			if (previous === undefined) delete process.env.LH_CONTEXT_EVIDENCE;
			else process.env.LH_CONTEXT_EVIDENCE = previous;
		}
	});

	it("reaches the live chat handler dynamic note when the switch is enabled", async () => {
		const previous = process.env.LH_CONTEXT_EVIDENCE;
		try {
			const saved = chatStore.createChat("Saved optimized practice", "practice", { courseId: "course-a", source: "course", goal: "Rates" });
			const savedRecord = addPracticeTargets(qualify(assistedPractice, "course-a", saved.id));
			chatStore.saveMessages(saved.id, savedRecord.messages);
			const current = chatStore.createChat("Current optimized probing", undefined, { courseId: "course-a", source: "course", goal: "Rates" });
			chatStore.saveSettings(current.id, { model });
			chatStore.saveMessages(current.id, [
				{ id: "msg_opt_open", role: "user", content: "Let us start", timestamp: Date.now() },
			]);
			process.env.LH_CONTEXT_EVIDENCE = "1";
			const faux = createFauxCore({});
			faux.setResponses([fauxAssistantMessage("What do you already know about rates?")]);
			const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
			let capturedNote = "";
			const response = await handleChatInput(current.id, { type: "text", text: "Let us start" }, (opts) => {
				capturedNote = opts.dynamicContextNote ?? "";
				return createProberAgent({ chatId: current.id, chatStore, jobStore, deliver: () => {}, spawn: () => {} }, { ...opts, engine });
			});
			assert.equal(response.status, 200);
			const handle = runningTurn(current.id);
			if (handle) await new Response(handle.subscribe()).text();
			assert.match(capturedNote, /source-linked excerpts/);
			assert.match(capturedNote, /compose-rates/);
		} finally {
			if (previous === undefined) delete process.env.LH_CONTEXT_EVIDENCE;
			else process.env.LH_CONTEXT_EVIDENCE = previous;
		}
	});

	it("does not read other sessions when the course is restricted", async () => {
		const current = qualify(cuedCheck, "course-a", "restricted");
		let reads = 0;
		await collectRecentEvidence(current, { courseId: "course-a", status: "restricted", allowedNodeIds: new Set() }, {
			readSaved: async function* () { reads++; yield null; },
		});
		assert.equal(reads, 0);
	});

	it("keeps a free (course-less) session local even when other sessions exist", async () => {
		const free = chatStore.createChat("Free chat");
		chatStore.saveMessages(free.id, structuredClone(cuedCheck.messages));
		const note = await buildRecentEvidenceNote(chatStore.getChat(free.id)!, undefined);
		assert.ok(note);
		assert.doesNotMatch(note, /course /);
		const savedOther = structuredClone(assistedPractice);
		savedOther.id = "not-current";
		savedOther.learningContext = { courseId: "course-a", source: "course", goal: "x" };
		const evidence = await collectRecentEvidence(chatStore.getChat(free.id)!, undefined, {
			readSaved: async function* () { yield savedOther; },
		});
		assert.ok(!evidence.items.some(item => item.sessionId === "not-current"));
	});
	it("keeps optimized evidence free of other material-source sessions while legacy stays unchanged", async () => {
		const current = qualify(cuedCheck, "course-a", "material_filter_current");
		const materialSaved = addPracticeTargets(qualify(assistedPractice, "course-a", "material_saved"));
		materialSaved.learningContext = {
			...materialSaved.learningContext,
			source: "material",
		} as unknown as typeof materialSaved.learningContext;
		const scope = { courseId: "course-a", status: "active" as const, allowedNodeIds: null };
		const optimized = await collectRecentEvidence(current, scope, {
			optimized: true,
			readSaved: async function* () { yield materialSaved; },
		});
		assert.ok(!optimized.items.some(item => item.sessionId === materialSaved.id), "optimized never imports another material excerpt");
		const legacy = await collectRecentEvidence(current, scope, {
			optimized: false,
			readSaved: async function* () { yield materialSaved; },
		});
		assert.ok(legacy.items.some(item => item.sessionId === materialSaved.id), "disabled switch preserves legacy reads");
		assert.equal(legacy.optimized, undefined);
	});

	it("does not expand an empty allow-list in optimized mode", async () => {
		const current = qualify(cuedCheck, "course-a", "empty_allow_current");
		const saved = addPracticeTargets(qualify(assistedPractice, "course-a", "empty_allow_saved"));
		const evidence = await collectRecentEvidence(current, {
			courseId: "course-a",
			status: "active",
			allowedNodeIds: new Set(),
		}, {
			optimized: true,
			readSaved: async function* () { yield saved; },
		});
		assert.ok(!evidence.items.some(item => item.sessionId === saved.id));
		assert.ok(!evidence.items.some(item => item.sessionId === current.id));
	});

	it("disables visibility dedup for CLI/native selected models and keeps originals explicit", async () => {
		const record = addPracticeTargets(qualify(assistedPractice, "course-a", "visibility_current"));
		const raw = record.messages as readonly LhMessage[];
		assert.deepEqual(evidenceVisibleMessagesForCurrentModel("antigravity", raw), []);
		assert.deepEqual(evidenceVisibleMessagesForCurrentModel("claude-code", raw), []);
		assert.deepEqual(evidenceVisibleMessagesForCurrentModel(undefined, raw), []);
		assert.equal(evidenceVisibleMessagesForCurrentModel("openrouter", raw), raw);
		const explicit = await collectRecentEvidence(record, { courseId: "course-a", status: "active", allowedNodeIds: null }, {
			optimized: true,
			visibleMessages: evidenceVisibleMessagesForCurrentModel("antigravity", raw),
		});
		assert.equal(explicit.items[0]?.dedupedFields, undefined);
		assert.match(explicit.items[0]?.original?.work ?? "", /I get 10 from squaring/);
		const visible = await collectRecentEvidence(record, { courseId: "course-a", status: "active", allowedNodeIds: null }, {
			optimized: true,
			visibleMessages: evidenceVisibleMessagesForCurrentModel("openrouter", raw),
		});
		assert.ok(visible.items[0]?.dedupedFields?.includes("reasoning"));
	});

	it("falls back to same-permission legacy evidence on optimized failure without re-reading saved sessions", async () => {
		const current = qualify(cuedCheck, "course-a", "fallback_current");
		const saved = addPracticeTargets(qualify(assistedPractice, "course-a", "fallback_saved"));
		let reads = 0;
		const badVisible = new Proxy([] as LhMessage[], {
			get(target, prop, receiver) {
				if (prop === Symbol.iterator) throw new Error("visibility failure");
				return Reflect.get(target, prop, receiver);
			},
		});
		const evidence = await collectRecentEvidence(current, { courseId: "course-a", status: "active", allowedNodeIds: null }, {
			optimized: true,
			visibleMessages: badVisible,
			readSaved: async function* () { reads++; yield saved; },
		});
		assert.equal(reads, 1);
		assert.equal(evidence.optimized, undefined);
		assert.ok(evidence.items.some(item => item.sessionId === current.id));
		assert.ok(evidence.items.some(item => item.sessionId === saved.id));
	});

	it("resolves focus/confusable through one resolver, ignores failed/unverified/plan-slug ids and conservatively falls back", async () => {
		const scope = {
			chatId: "scope_test",
			status: "active",
			source: "course",
			courseBound: true,
			courseId: "course-a",
			targetNodes: [
				{ id: "n-new", name: "New", statement: "S" },
				{ id: "n-other", name: "Other", statement: "S" },
			],
			allowedNodeIds: new Set(["n-new", "n-other", "n-conf"]),
			graphReadable: true,
			graphWritable: true,
		} as unknown as ResolvedSessionScope;
		const resolve = (id: string) => (id === "n-old" ? "n-new" : id);
		const call = (id: string, args: Record<string, unknown>) => ({ type: "toolCall", id, name: "quiz", arguments: args });
		const assistant = (id: string, callBlock: unknown, stopReason = "toolUse") => ({
			id, role: "assistant", timestamp: 1, stopReason, api: "faux", provider: "faux", model: "faux",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [callBlock],
		});
		const result = (id: string, callId: string, isError = false) => ({
			id, role: "toolResult", timestamp: 2, toolCallId: callId, toolName: "quiz",
			content: [{ type: "text", text: "{}" }], details: {}, isError,
		});
		const messages = [
			{ id: "u", role: "user", content: "hi", timestamp: 1 },
			assistant("a_valid", call("call_valid", { nodeId: "plan-slug", graphNodeId: "n-old" })),
			result("r_valid", "call_valid"),
			assistant("a_aborted", call("call_aborted", { nodeId: "plan-slug", graphNodeId: "n-other" }), "aborted"),
			result("r_aborted", "call_aborted"),
			assistant("a_error", call("call_error", { nodeId: "plan-slug", graphNodeId: "n-other" }), "error"),
			result("r_error", "call_error"),
			assistant("a_unverified", call("call_unverified", { nodeId: "plan-slug", graphNodeId: "n-other" })),
			assistant("a_plan_slug", call("call_plan_slug", { nodeId: "n-other" })),
			result("r_plan_slug", "call_plan_slug"),
		] as unknown as LhMessage[];
		assert.deepEqual(extractCurrentEvidenceTargetIds(messages, scope, "teach", resolve), ["n-new"]);
		const ambiguous = [
			...messages,
			assistant("a_out", call("call_out", { nodeId: "plan-slug", graphNodeId: "n-secret" })),
			result("r_out", "call_out"),
		] as unknown as LhMessage[];
		assert.deepEqual(extractCurrentEvidenceTargetIds(ambiguous, scope, "teach", resolve), []);
		assert.deepEqual(extractCurrentEvidenceTargetIds(messages, { ...scope, status: "restricted" }, "teach", resolve), []);
		assert.deepEqual(extractCurrentEvidenceTargetIds(messages, { ...scope, source: "material" }, "teach", resolve), []);

		stores.graphStore.appendCrossEdge({
			id: "ce_focus_confusable",
			kind: "confusable_with",
			fromNodeId: "n-new",
			toNodeId: "n-conf",
			separatingFeature: "fixture",
			createdAt: "2026-12-01T00:00:00.000Z",
		});
		assert.deepEqual(confusableNodeIdsForTargets(["n-old"], scope, resolve), ["n-conf"]);
		assert.deepEqual(confusableNodeIdsForTargets(["n-old"], { ...scope, allowedNodeIds: new Set() }, resolve), []);
	});

});
