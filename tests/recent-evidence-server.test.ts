import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const data = await mkdtemp(path.join(tmpdir(), "lh-recent-evidence-"));
process.env.LH_DATA_DIR = data;
process.env.OPENROUTER_API_KEY ??= "fixture-presence-only";

const { chatStore } = await import("../src/store/chats.ts");
const { jobStore } = await import("../src/store/jobs.ts");
const { stores } = await import("../src/server/stores.ts");
const { buildRecentEvidenceNote, collectRecentEvidence } = await import("../src/server/recent-evidence.ts");
const { handleChatInput } = await import("../src/server/chat-handler.ts");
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
			assert.match(note ?? "", /source: lh-evidence:\/\/v1\//);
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
			assert.match(capturedNote, /source: lh-evidence:\/\/v1\//);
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
});
