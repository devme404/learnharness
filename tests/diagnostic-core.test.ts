import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatRecord, DerivedNodeState, EpistemicEvent, NaturalChapter } from "../src/core/index.ts";
import {
	buildDiagnosticEvidenceSummary,
	buildDiagnosticPlan,
	DIAGNOSTIC_DELAYED_RETEST_MS,
	filterDiagnosticEvidenceEvents,
	isKnownDiagnosticNode,
	selectMixedPracticeTargets,
} from "../src/core/diagnostic.ts";
import { createInitialDerivedNodeState } from "../src/core/epistemic/replay.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const COURSE = "course_diag";
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

function node(id: string, courseIds: string[] = [COURSE], name = id) {
	return {
		id,
		name,
		statement: `Statement ${id}`,
		courseIds,
		nodeRole: "concept" as const,
	};
}

function chapter(
	chapterId: string,
	order: number,
	nodeIds: string[],
	mls: NaturalChapter["materializationStatus"] = "materialized",
): NaturalChapter {
	return {
		chapterId,
		courseId: COURSE,
		order,
		title: `Chapter ${order}`,
		materializationStatus: mls,
		nodeIds,
	};
}

function ev(partial: Partial<EpistemicEvent> & Pick<EpistemicEvent, "eventId" | "nodeId">): EpistemicEvent {
	return {
		timestamp: iso(0),
		courseId: COURSE,
		sourceKind: "practice",
		status: "failed",
		tierEvaluated: 1,
		directAttempt: true,
		hintRung: 0,
		...partial,
	};
}

function assistant(
	id: string,
	timestamp: number,
	call: { id: string; name: string; arguments: Record<string, unknown> },
): LhMessage {
	return {
		id,
		timestamp,
		role: "assistant",
		content: [{ type: "toolCall", ...call } as never],
		api: "openai-completions",
		provider: "openai",
		model: "fixture",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
	} as LhMessage;
}

function toolResult(id: string, timestamp: number, toolCallId: string, toolName: string): LhMessage {
	return {
		id,
		timestamp,
		role: "toolResult",
		toolCallId,
		toolName,
		content: [],
		details: null,
		isError: false,
	} as LhMessage;
}

function practiceChat(input: {
	id: string;
	courseId?: string;
	chapterId?: string;
	targetNodeIds?: string[];
	problems: Array<{ mode?: string; targets?: string[]; outcome: string; rung?: string | null; dismissed?: boolean }>;
}): ChatRecord {
	const messages: LhMessage[] = [];
	let cursor = T0;
	for (const [index, problem] of input.problems.entries()) {
		const problemCallId = `call_problem_${index}`;
		const concludeCallId = `call_conclude_${index}`;
		const problemArgs: Record<string, unknown> = {
			statement: `Problem ${index}`,
			...(problem.mode ? { mode: problem.mode } : {}),
			...(problem.targets ? { target: problem.targets } : {}),
			modelSolution: "solution",
		};
		messages.push(assistant(`msg_problem_${index}`, cursor, { id: problemCallId, name: "problem", arguments: problemArgs }));
		messages.push(toolResult(`msg_problem_ack_${index}`, cursor, problemCallId, "problem"));
		cursor += 60_000;
		if (problem.dismissed) {
			messages.push({
				id: `msg_dismissed_${index}`,
				timestamp: cursor,
				role: "custom",
				customType: "problem-dismissed",
				content: "",
				display: true,
				details: { problemCallId },
			} as LhMessage);
		} else {
			messages.push(
				assistant(`msg_conclude_${index}`, cursor, {
					id: concludeCallId,
					name: "conclude",
					arguments: {
						outcome: problem.outcome,
						verdict: "verdict",
						rung: problem.rung ?? null,
						missClass: null,
						retest: false,
					},
				}),
			);
			messages.push(toolResult(`msg_conclude_ack_${index}`, cursor, concludeCallId, "conclude"));
		}
		cursor += 60_000;
	}
	return {
		id: input.id,
		title: input.id,
		createdAt: iso(0),
		updatedAt: iso(cursor),
		messages,
		kind: "practice",
		learningContext: {
			courseId: input.courseId ?? COURSE,
			...(input.chapterId ? { chapterId: input.chapterId } : {}),
			source: input.chapterId ? "chapter" : "nodes",
			targetNodeIds: input.targetNodeIds ?? [],
		},
	};
}

function state(overrides: Partial<DerivedNodeState>): DerivedNodeState {
	return { ...createInitialDerivedNodeState("n"), ...overrides };
}

describe("diagnostic planning", () => {
	it("builds bounded batches, includes skeleton chapters, and skips known material", () => {
		const chapters = [
			chapter("ch_1", 1, ["n_a", "n_b", "n_c", "n_d", "n_e"]),
			chapter("ch_skeleton", 2, [], "skeleton"),
		];
		const nodes = ["n_a", "n_b", "n_c", "n_d", "n_e"].map((id) => node(id));
		const states = new Map<string, DerivedNodeState>([
			["n_a", state({ grounding: "multiply_grounded", tier: 3, fsrs: { ...createInitialDerivedNodeState("n_a").fsrs, reps: 3, stability: 8 } })],
			["n_b", state({ grounding: "externally_covered", tier: 0 })],
		]);
		const plan = buildDiagnosticPlan({
			courseId: COURSE,
			chapters,
			nodes,
			states,
			batchSize: 2,
		});
		assert.deepEqual(plan.skippedNodeIds, ["n_a"]);
		assert.deepEqual(plan.plannedNodeIds, ["n_b", "n_c", "n_d", "n_e"]);
		assert.deepEqual(plan.allChapterIds, ["ch_1", "ch_skeleton"]);
		assert.deepEqual(plan.skeletonChapterIds, ["ch_skeleton"]);
		assert.equal(plan.batches.length, 3);
		assert.deepEqual(plan.batches[0]!.nodeIds, ["n_b", "n_c"]);
		assert.deepEqual(plan.batches[1]!.nodeIds, ["n_d", "n_e"]);
		assert.equal(plan.batches[2]!.outlineOnlyChapterIds[0], "ch_skeleton");
		assert.equal(plan.batches[2]!.nodeIds.length, 0);
		for (const batch of plan.batches) {
			assert.ok(batch.nodeIds.length <= 2);
			for (const id of batch.nodeIds) {
				assert.ok(["recall", "discrimination", "composition"].includes(batch.hiddenMethods[id]!));
			}
		}
		assert.equal(isKnownDiagnosticNode(states.get("n_a")), true);
		assert.equal(isKnownDiagnosticNode(states.get("n_b")), false, "lecture coverage alone is not known mastery");
	});

	it("selects weak targets interleaved across chapters with hidden methods", () => {
		const chapters = [chapter("ch_1", 1, ["n1", "n2"]), chapter("ch_2", 2, ["n3"])];
		const nodes = [node("n1"), node("n2"), node("n3")];
		const plan = selectMixedPracticeTargets({
			courseId: COURSE,
			chapters,
			nodes,
			limit: 3,
		});
		assert.equal(plan.targets.length, 3);
		assert.deepEqual(plan.chapterIds.sort(), ["ch_1", "ch_2"]);
		assert.equal(Object.keys(plan.hiddenMethods).length, 3);
		assert.equal(plan.targets.filter((target) => target.chapterId === "ch_2").length, 1);
	});
});

describe("diagnostic evidence filtering and outcome stats", () => {
	it("excludes section summaries, external sync, legacy drill ids and foreign scopes", () => {
		const events: EpistemicEvent[] = [
			ev({ eventId: "ok", nodeId: "n1" }),
			ev({ eventId: "summary", nodeId: "n1", sourceKind: "section_summary" }),
			ev({ eventId: "ext", nodeId: "n1", sourceKind: "external_sync" }),
			ev({ eventId: "drill:abc:1", nodeId: "n1" }),
			ev({ eventId: "verified_drill:x", nodeId: "n1", sourceKind: "practice" }),
			ev({ eventId: "other_course", nodeId: "n1", courseId: "other" }),
			ev({ eventId: "other_node", nodeId: "n_elsewhere" }),
		];
		const filtered = filterDiagnosticEvidenceEvents(events, {
			courseId: COURSE,
			allowedNodeIds: new Set(["n1"]),
		});
		assert.deepEqual(filtered.map((event) => event.eventId), ["ok", "verified_drill:x"]);
	});

	it("computes evidence-based stats with denominators and delayed retest entries", () => {
		const chapters = [
			chapter("ch_1", 1, ["n_delay", "n_immediate", "n_recur", "n_recovered", "n_waiting"]),
			chapter("ch_2", 2, ["n_recent"]),
			chapter("ch_skeleton", 3, [], "skeleton"),
		];
		const nodes = [
			node("n_delay"),
			node("n_immediate"),
			node("n_recur"),
			node("n_recovered"),
			node("n_waiting"),
			node("n_recent"),
		];
		const day = DIAGNOSTIC_DELAYED_RETEST_MS;
		const events: EpistemicEvent[] = [
			// delayed independent pass: 1/1
			ev({ eventId: "delay_fail", nodeId: "n_delay", timestamp: iso(0), status: "failed" }),
			ev({ eventId: "delay_pass", nodeId: "n_delay", timestamp: iso(day + 3_600_000), status: "demonstrated" }),
			// immediate retest is not delayed
			ev({ eventId: "imm_fail", nodeId: "n_immediate", timestamp: iso(0), status: "failed" }),
			ev({ eventId: "imm_pass", nodeId: "n_immediate", timestamp: iso(3_600_000), status: "demonstrated" }),
			// high-confidence recurrence: 1/2 (n_recur recurs, n_recovered recovers)
			ev({ eventId: "rec_1", nodeId: "n_recur", timestamp: iso(0), status: "failed", confidence: 0.9 }),
			ev({ eventId: "rec_2", nodeId: "n_recur", timestamp: iso(day), status: "failed", confidence: 0.2, directAttempt: false, hintRung: 2 }),
			ev({ eventId: "recovered_1", nodeId: "n_recovered", timestamp: iso(0), status: "failed", confidence: 0.8 }),
			ev({ eventId: "recovered_2", nodeId: "n_recovered", timestamp: iso(day), status: "demonstrated" }),
			// waiting high-confidence mistake has no later evidence -> not in recurrence denominator, but is a delayed retest
			ev({ eventId: "waiting_1", nodeId: "n_waiting", timestamp: iso(0), status: "failed", confidence: 0.9 }),
			// recent high-confidence mistake is not delayed yet
			ev({ eventId: "recent_1", nodeId: "n_recent", timestamp: iso(day * 20 - 3_600_000), status: "failed", confidence: 0.95 }),
			// forbidden evidence must not count toward coverage or stats
			ev({ eventId: "summary_x", nodeId: "n_skeleton_only", sourceKind: "section_summary" }),
			ev({ eventId: "ext_x", nodeId: "n_skeleton_only", sourceKind: "external_sync" }),
			ev({ eventId: "drill:x", nodeId: "n_skeleton_only" }),
		];
		const chats: ChatRecord[] = [
			practiceChat({
				id: "chat_method_ok",
				targetNodeIds: ["n_delay", "n_recovered"],
				problems: [
					{ mode: "recall", targets: ["n_delay"], outcome: "solved", rung: null },
					{ mode: "discrimination", targets: ["n_recovered"], outcome: "solvedWithHints", rung: "R2" },
					{ mode: "composition", outcome: "solved", rung: null }, // no explicit target -> not identifiable
				],
			}),
			practiceChat({ id: "chat_other_course", courseId: "other", problems: [{ mode: "recall", targets: ["n_delay"], outcome: "solved", rung: null }] }),
			// skeleton chapter real outline response -> chapter assessed
			practiceChat({
				id: "chat_outline",
				chapterId: "ch_skeleton",
				targetNodeIds: [],
				problems: [{ outcome: "solved", rung: null }],
			}),
		];
		const summary = buildDiagnosticEvidenceSummary({
			courseId: COURSE,
			chapters,
			nodes,
			events,
			chats,
			skippedNodeIds: ["n_waiting", "foreign_node"],
			nowMs: T0 + day * 20,
		});
		assert.deepEqual(summary.stats.delayedIndependentPasses, {
			numerator: 2,
			denominator: 2,
			percent: 100,
		});
		assert.deepEqual(summary.stats.highConfidenceMistakeRecurrence, {
			numerator: 1,
			denominator: 2,
			percent: 50,
		});
		assert.deepEqual(summary.stats.independentMethodChoice, {
			numerator: 1,
			denominator: 1,
			percent: 100,
		});
		assert.deepEqual(summary.stats.skippedPractice, {
			numerator: 1,
			denominator: 6,
			percent: 17,
		});
		assert.deepEqual(summary.stats.assessedCourseCoverage, {
			numerator: 6,
			denominator: 6,
			percent: 100,
		});
		assert.deepEqual(summary.stats.assessedChapterCoverage, {
			numerator: 3,
			denominator: 3,
			percent: 100,
		});
		assert.equal(summary.stats.skeletonChapters, 1);
		assert.deepEqual(
			summary.delayedRetestEntries.map((entry) => entry.nodeId).sort(),
			["n_recur", "n_waiting"],
		);
		assert.equal(
			summary.delayedRetestEntries.find((entry) => entry.nodeId === "n_recur")?.chapterId,
			"ch_1",
		);
	});

	it("does not attribute a whole batch scope to a method-identified outcome", () => {
		const chapters = [chapter("ch_1", 1, ["n1", "n2"])];
		const nodes = [node("n1"), node("n2")];
		const chat = practiceChat({
			id: "chat_batch_scope",
			targetNodeIds: ["n1", "n2"],
			problems: [{ mode: "recall", outcome: "solved", rung: null }],
		});
		const summary = buildDiagnosticEvidenceSummary({
			courseId: COURSE,
			chapters,
			nodes,
			events: [],
			chats: [chat],
		});
		assert.deepEqual(summary.stats.independentMethodChoice, {
			numerator: 0,
			denominator: 0,
			percent: null,
		});
	});
});
