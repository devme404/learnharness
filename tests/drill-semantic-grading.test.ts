/**
 * Semantic Q6 drill grading (configured model path), ungraded retry/no-evidence,
 * fixed-option id grading, and reliable event-id prefix.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFauxCore, createProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { CompiledDrillItem } from "../src/core/contracts/lab.ts";

const { buildSemanticDrillGradingPrompt, parseSemanticDrillGrade } = await import(
	"../src/agent/drill-compiler/grader.ts"
);
const { gradeAndRecordDrillAttempt } = await import(
	"../src/server/maintenance-scheduler.ts"
);
const { stores } = await import("../src/server/stores.ts");
const { piModels } = await import("../src/agent/models.ts");

function baseDrill(overrides: Partial<CompiledDrillItem> & Pick<CompiledDrillItem, "drillId" | "nodeId">): CompiledDrillItem {
	return {
		courseId: "sem_course",
		questionType: "Q6",
		prompt: "Explain entropy change in an isolated system.",
		correctAnswer: "Entropy of an isolated system never decreases.",
		concepts: ["Entropy increases", "isolated_system"],
		conditions: ["isolated_system", "spontaneous_process"],
		drillKind: "application",
		tier: 2,
		verifiedBy: "manual",
		createdAt: "2027-02-01T00:00:00.000Z",
		...overrides,
	};
}

describe("semantic drill grading helpers", () => {
	it("builds a multilingual concepts/conditions prompt and parses structured rationale", () => {
		const { systemPrompt, prompt } = buildSemanticDrillGradingPrompt({
			drill: {
				drillId: "d_prompt",
				nodeId: "n_prompt",
				prompt: "Why must interference sources be coherent?",
				correctAnswer: "Stable phase difference is required.",
				rubric: "Mentions coherent phase relation.",
				concepts: ["相干光源", "phase coherence"],
				conditions: ["same_frequency", "stable_phase"],
				drillKind: "discrimination",
			},
			concepts: ["相干光源", "phase coherence"],
			conditions: ["same_frequency", "stable_phase"],
			learnerAnswer: "光源频率相同且相位差稳定才能产生稳定干涉",
		});
		assert.match(systemPrompt, /any language/i);
		assert.match(systemPrompt, /rationale/);
		assert.ok(prompt.includes("相干光源"));
		assert.ok(prompt.includes("same_frequency"));
		assert.ok(prompt.includes("stable_phase"));

		const parsed = parseSemanticDrillGrade(
			JSON.stringify({
				verdict: "correct",
				rationale: "Chinese answer matches frequency and stable phase conditions.",
				matchedConcepts: ["phase coherence"],
				missedConcepts: [],
				conditionsSatisfied: ["same_frequency", "stable_phase"],
				conditionsMissed: [],
			}),
		);
		assert.equal(parsed?.verdict, "correct");
		assert.deepEqual(parsed?.conditionsSatisfied, ["same_frequency", "stable_phase"]);
		assert.equal(parseSemanticDrillGrade("not json"), null);
		assert.equal(parseSemanticDrillGrade(JSON.stringify({ verdict: "correct" })), null);
	});
});

describe("gradeAndRecordDrillAttempt — semantic free-text path", () => {
	it("passes concepts/conditions to semantic grading and records a verified_drill event", async () => {
		const drill = baseDrill({ drillId: "d_sem_ok", nodeId: "n_sem_ok" });
		stores.drillBankStore.appendDrills([drill]);
		const seenRequests: Array<Record<string, unknown>> = [];
		const result = await gradeAndRecordDrillAttempt({
			drillId: drill.drillId,
			answer: "孤立系统中熵永不减少",
			latencyMs: 1234,
			confidence: 0.8,
			nowIso: "2027-02-01T01:00:00.000Z",
			gradeFn: async (request) => {
				seenRequests.push(request as unknown as Record<string, unknown>);
				return {
					verdict: "correct",
					rationale: "Chinese answer is semantically equivalent and respects the isolated-system condition.",
					matchedConcepts: ["Entropy increases"],
					missedConcepts: [],
					conditionsSatisfied: ["isolated_system"],
					conditionsMissed: [],
				};
			},
		});
		assert.equal(seenRequests.length, 1);
		assert.deepEqual(seenRequests[0]!.concepts, drill.concepts);
		assert.deepEqual(seenRequests[0]!.conditions, drill.conditions);
		assert.equal(seenRequests[0]!.learnerAnswer, "孤立系统中熵永不减少");
		assert.equal(result.graded, true);
		assert.equal(result.ungraded, false);
		assert.equal(result.correct, true);
		assert.match(result.rationale ?? "", /semantically equivalent/);
		assert.deepEqual(result.conditionsSatisfied, ["isolated_system"]);

		const events = stores.epistemicStore
			.readEvents()
			.filter((event) => event.nodeId === drill.nodeId);
		assert.equal(events.length, 1);
		assert.ok(events[0]!.eventId.startsWith("verified_drill:"));
		assert.equal(events[0]!.status, "demonstrated");
		assert.equal(events[0]!.latencyMs, 1234);
		assert.equal(events[0]!.confidence, 0.8);
	});

	it("returns ungraded retry and records no evidence for uncertain verdicts", async () => {
		const drill = baseDrill({ drillId: "d_sem_uncertain", nodeId: "n_sem_uncertain" });
		stores.drillBankStore.appendDrills([drill]);
		const before = stores.epistemicStore.readEvents().length;
		const result = await gradeAndRecordDrillAttempt({
			drillId: drill.drillId,
			answer: "maybe something about disorder",
			latencyMs: 500,
			gradeFn: async () => ({
				verdict: "uncertain",
				rationale: "Answer is too vague to judge confidently.",
				matchedConcepts: [],
				missedConcepts: ["Entropy increases"],
				conditionsSatisfied: [],
				conditionsMissed: ["isolated_system"],
			}),
		});
		assert.equal(result.graded, false);
		assert.equal(result.ungraded, true);
		assert.equal(result.correct, null);
		assert.equal(result.retry, true);
		assert.equal(result.reason, "uncertain");
		assert.equal(result.expectedAnswer, "");
		assert.match(result.rationale ?? "", /too vague/);
		assert.equal(stores.epistemicStore.readEvents().length, before);
	});

	it("returns ungraded retry and records no evidence when the grader is unavailable or malformed", async () => {
		const drill = baseDrill({ drillId: "d_sem_unavailable", nodeId: "n_sem_unavailable" });
		stores.drillBankStore.appendDrills([drill]);
		const before = stores.epistemicStore.readEvents().length;

		const thrown = await gradeAndRecordDrillAttempt({
			drillId: drill.drillId,
			answer: "some answer",
			latencyMs: 400,
			gradeFn: async () => {
				throw new Error("model offline");
			},
		});
		assert.equal(thrown.graded, false);
		assert.equal(thrown.ungraded, true);
		assert.equal(thrown.correct, null);
		assert.equal(thrown.retry, true);
		assert.equal(thrown.reason, "unavailable");

		const malformed = await gradeAndRecordDrillAttempt({
			drillId: drill.drillId,
			answer: "some answer",
			latencyMs: 400,
			gradeFn: async () => "not valid json",
		});
		assert.equal(malformed.graded, false);
		assert.equal(malformed.retry, true);
		assert.equal(malformed.reason, "unavailable");
		assert.equal(stores.epistemicStore.readEvents().length, before);
	});
});

describe("gradeAndRecordDrillAttempt — fixed option ids only", () => {
	it("accepts only the exact option id without calling the semantic model", async () => {
		const drill = baseDrill({
			drillId: "d_opt_only",
			nodeId: "n_opt_only",
			prompt: "Which invariant prevents circular wait?",
			correctAnswer: "a",
			options: [
				{ id: "a", label: "Global lock ordering" },
				{ id: "b", label: "Random backoff" },
			],
			concepts: undefined,
			conditions: undefined,
			drillKind: "discrimination",
		});
		stores.drillBankStore.appendDrills([drill]);
		let graderCalls = 0;
		const gradeFn = async () => {
			graderCalls++;
			throw new Error("must not grade fixed-option drills semantically");
		};

		const byLabel = await gradeAndRecordDrillAttempt({
			drillId: drill.drillId,
			answer: "Global lock ordering",
			latencyMs: 200,
			gradeFn,
		});
		assert.equal(byLabel.graded, true);
		assert.equal(byLabel.correct, false);
		assert.equal(byLabel.expectedAnswer, "a");

		const byId = await gradeAndRecordDrillAttempt({
			drillId: drill.drillId,
			answer: " a ",
			latencyMs: 300,
			gradeFn,
		});
		assert.equal(byId.graded, true);
		assert.equal(byId.correct, true);
		assert.equal(graderCalls, 0);

		const events = stores.epistemicStore
			.readEvents()
			.filter((event) => event.nodeId === drill.nodeId);
		assert.equal(events.length, 2);
		assert.ok(events.every((event) => event.eventId.startsWith("verified_drill:")));
		assert.equal(events[0]!.status, "failed");
		assert.equal(events[1]!.status, "demonstrated");
	});
});

describe("gradeAndRecordDrillAttempt — configured model path", () => {
	it("uses the configured strong model when no grader override is injected", async () => {
		const provider = "drill-grader-fixture";
		const faux = createFauxCore({});
		const model = { ...faux.getModel(), provider, id: "grader" };
		faux.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					verdict: "incorrect",
					rationale: "Answer misses the applicability condition.",
					matchedConcepts: ["Entropy increases"],
					missedConcepts: [],
					conditionsSatisfied: [],
					conditionsMissed: ["isolated_system"],
				}),
			),
		]);
		piModels().setProvider(
			createProvider({
				id: provider,
				models: [model],
				auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
				api: { stream: faux.streamSimple, streamSimple: faux.streamSimple },
			}),
		);
		stores.settingsStore.writeSettings({
			version: 1,
			graph: { enabled: false },
			models: { strong: { model: { provider, id: model.id } } },
		});
		const drill = baseDrill({ drillId: "d_model_path", nodeId: "n_model_path" });
		stores.drillBankStore.appendDrills([drill]);
		const result = await gradeAndRecordDrillAttempt({
			drillId: drill.drillId,
			answer: "Entropy increases in every system.",
			latencyMs: 900,
		});
		assert.equal(faux.state.callCount, 1);
		assert.equal(result.graded, true);
		assert.equal(result.correct, false);
		assert.deepEqual(result.conditionsMissed, ["isolated_system"]);
		const events = stores.epistemicStore
			.readEvents()
			.filter((event) => event.nodeId === drill.nodeId);
		assert.equal(events.length, 1);
		assert.ok(events[0]!.eventId.startsWith("verified_drill:"));
		assert.equal(events[0]!.status, "failed");
	});
});

it("resolves unique legacy option keys without guessing ambiguous ones", async () => {
	for (const ambiguous of [false, true]) {
		const drill = baseDrill({
			drillId: "legacy_key_" + ambiguous, nodeId: "legacy_node_" + ambiguous,
			correctAnswer: "Stable", options: [
				{ id: "one", label: "Stable" },
				{ id: "two", label: ambiguous ? "Stable" : "Unstable" },
			],
		});
		stores.drillBankStore.appendDrills([drill]);
		const result = await gradeAndRecordDrillAttempt({ drillId: drill.drillId, answer: "one", latencyMs: 50 });
		assert.equal(result.graded, !ambiguous);
		if (!ambiguous) assert.equal(result.correct, true);
		assert.equal(stores.epistemicStore.readEvents().some(e => e.nodeId === drill.nodeId), !ambiguous);
	}
});
