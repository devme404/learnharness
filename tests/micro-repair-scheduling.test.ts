/**
 * Spaced micro-repair scheduling: next business date first, then 1/3/7 day
 * intervals, exit on independent pass, high-confidence priority, and the
 * shared 20% / 10% deadline-risk auto-repair cap in queues and forecasts.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	computeCalibrationStats,
	createInitialDerivedNodeState,
	learningDateIso,
	microRepairCapMinutes,
	replayEpistemicState,
	simulateHorizonFeasibility,
	solveDailyQueue,
	type CourseScope,
	type DerivedNodeState,
	type EpistemicEvent,
	type Milestone,
	type NaturalChapter,
	type ScopedGraphNode,
} from "../src/core/index.ts";

const MS_PER_DAY = 86_400_000;

function makeNode(id: string, courseIds = ["c1"]): ScopedGraphNode {
	return {
		id,
		canonicalKey: id,
		name: id,
		statement: `Proposition ${id}`,
		courseIds,
		nodeRole: "concept",
		bearer: { kind: "abstract_formal", entity: "test" },
		regime: ["standard"],
		corePolarity: "positive",
		kliType: "principle",
		repTags: ["symbolic"],
		surfaceTerms: [],
		aliases: [],
		provenance: [],
		createdAt: "2026-12-01T00:00:00.000Z",
	};
}

function makeCourse(courseId = "c1"): CourseScope {
	return {
		courseId,
		termId: "t1",
		title: courseId,
		memoryPoolId: "formal_derivation",
		lifecycle: "active",
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: ["exam"] },
		targetRetentionBand: [0.82, 0.92],
	};
}

function chapter(nodeIds: string[], courseId = "c1"): NaturalChapter {
	return {
		chapterId: "ch1",
		courseId,
		order: 1,
		title: "Chapter",
		materializationStatus: "materialized",
		nodeIds,
		estimatedMinutes: 60,
	};
}

function ev(
	overrides: Partial<EpistemicEvent> & { eventId: string; nodeId: string },
): EpistemicEvent {
	return {
		timestamp: "2026-12-05T04:00:00.000Z",
		sourceKind: "practice",
		status: "demonstrated",
		tierEvaluated: 2,
		directAttempt: true,
		hintRung: 0,
		...overrides,
	};
}

function groundedState(nodeId: string): DerivedNodeState {
	return {
		...createInitialDerivedNodeState(nodeId),
		grounding: "derived_once",
		tier: 1,
		regimeVerified: true,
		fsrs: {
			due: Date.parse("2026-12-10T04:00:00.000Z"),
			stability: 10,
			difficulty: 5,
			lastAnchorMs: Date.parse("2026-12-05T04:00:00.000Z"),
			implicitStreak: 0,
			reps: 2,
			lapses: 0,
			state: 2,
		},
		fluencyEma: 0.8,
	};
}

describe("shared micro-repair cap helper", () => {
	it("uses 20% of available minutes normally and 10% under deadline risk, flooring", () => {
		assert.equal(microRepairCapMinutes(60), 12);
		assert.equal(microRepairCapMinutes(60, { deadlineRisk: true }), 6);
		assert.equal(microRepairCapMinutes(100), 20);
		assert.equal(microRepairCapMinutes(100, { deadlineRisk: true }), 10);
		assert.equal(microRepairCapMinutes(45), 9);
		assert.equal(microRepairCapMinutes(45, { deadlineRisk: true }), 4);
		assert.equal(microRepairCapMinutes(0), 0);
		assert.equal(microRepairCapMinutes(Number.NaN), 0);
	});
});

describe("spaced micro-repair schedule", () => {
	const baseEvent = ev({
		eventId: "base:n1",
		nodeId: "n1",
		timestamp: "2026-12-05T04:00:00.000Z",
	});

	function queueAt(events: EpistemicEvent[], nowMs: number, nodes = [makeNode("n1")], budgetMinutes = 60) {
		const states = replayEpistemicState(events, [], [], nowMs);
		return solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse()],
			budgetMinutes,
			nowMs,
		});
	}

	it("waits for the next business date, then spaces failed repairs at 1/3/7 days", () => {
		const errorMs = Date.parse("2026-12-07T04:00:00.000Z"); // Monday 12:00 Shanghai
		const firstError = ev({
			eventId: "fail:1",
			nodeId: "n1",
			timestamp: new Date(errorMs).toISOString(),
			status: "failed",
			errorKind: "structural",
		});
		const events = [baseEvent, firstError];

		// Same business date: never schedule the automatic repair yet.
		const sameDay = queueAt(events, Date.parse("2026-12-07T10:00:00.000Z"));
		assert.equal(sameDay.items.some((item) => item.nodeId === "n1"), false, "no early review under another action kind");

		const repeated = [...events, { ...firstError, eventId: "fail:repeat" }];
		assert.equal(replayEpistemicState(repeated).get("n1")?.microRepair?.stage, 0);
		const firstDueMs = Date.parse("2026-12-08T02:00:00.000Z"); // Tuesday 10:00 Shanghai
		const firstDue = queueAt(events, firstDueMs);
		assert.equal(firstDue.items[0]?.actionKind, "micro_repair");
		assert.equal(firstDue.microRepairMinutes, 7);

		// Failed repair on Tuesday advances to the 1-day interval (Wednesday).
		const fail2 = ev({
			eventId: "micro_repair:fail:2",
			nodeId: "n1",
			sourceKind: "micro_repair",
			timestamp: "2026-12-08T04:00:00.000Z",
			status: "failed",
			errorKind: "structural",
		});
		const afterFail2 = [...events, fail2];
		assert.equal(
			queueAt(afterFail2, Date.parse("2026-12-08T06:00:00.000Z")).items.some(
				(item) => item.actionKind === "micro_repair",
			),
			false,
			"no same-day second repair",
		);
		assert.equal(
			queueAt(afterFail2, Date.parse("2026-12-09T02:00:00.000Z")).items[0]?.actionKind,
			"micro_repair",
		);

		// Failed repair on Wednesday advances to the 3-day interval (Saturday).
		const fail3 = ev({
			eventId: "micro_repair:fail:3",
			nodeId: "n1",
			sourceKind: "micro_repair",
			timestamp: "2026-12-09T04:00:00.000Z",
			status: "failed",
			errorKind: "structural",
		});
		const afterFail3 = [...afterFail2, fail3];
		assert.equal(
			queueAt(afterFail3, Date.parse("2026-12-11T02:00:00.000Z")).items.some(
				(item) => item.actionKind === "micro_repair",
			),
			false,
			"3-day interval not due on Friday",
		);
		assert.equal(
			queueAt(afterFail3, Date.parse("2026-12-12T02:00:00.000Z")).items[0]?.actionKind,
			"micro_repair",
		);

		// Failed repair on Saturday advances to the 7-day interval (next Saturday).
		const fail4 = ev({
			eventId: "micro_repair:fail:4",
			nodeId: "n1",
			sourceKind: "micro_repair",
			timestamp: "2026-12-12T04:00:00.000Z",
			status: "failed",
			errorKind: "structural",
		});
		const afterFail4 = [...afterFail3, fail4];
		assert.equal(
			queueAt(afterFail4, Date.parse("2026-12-18T02:00:00.000Z")).items.some(
				(item) => item.actionKind === "micro_repair",
			),
			false,
			"7-day interval not due early",
		);
		assert.equal(
			queueAt(afterFail4, Date.parse("2026-12-19T02:00:00.000Z")).items[0]?.actionKind,
			"micro_repair",
		);
	});

	it("exits only on an independent pass; hinted success keeps the repair cycle", () => {
		const errorMs = Date.parse("2026-12-07T04:00:00.000Z");
		const events = [
			baseEvent,
			ev({
				eventId: "fail:n1",
				nodeId: "n1",
				timestamp: new Date(errorMs).toISOString(),
				status: "failed",
				errorKind: "structural",
				misconceptionTag: "confused_with_alt",
			}),
		];
		const stateAfterError = replayEpistemicState(events, [], [], errorMs).get("n1")!;
		assert.equal(stateAfterError.microRepair?.active, true);
		assert.equal(stateAfterError.microRepair?.stage, 0);

		const hinted = [
			...events,
			ev({
				eventId: "hinted:n1",
				nodeId: "n1",
				timestamp: "2026-12-08T04:00:00.000Z",
				status: "demonstrated",
				hintRung: 2,
				directAttempt: false,
			}),
		];
		assert.equal(queueAt(hinted, Date.parse("2026-12-08T05:00:00Z")).items.some(item => item.nodeId === "n1"), false);
		const hintedState = replayEpistemicState(hinted, [], [], Date.parse("2026-12-09T02:00:00.000Z")).get("n1")!;
		assert.equal(hintedState.microRepair?.active, true, "hinted success does not exit repair");
		assert.equal(
			queueAt(hinted, Date.parse("2026-12-09T02:00:00.000Z")).items.some(
				(item) => item.actionKind === "micro_repair",
			),
			true,
		);

		const independent = [
			...hinted,
			ev({
				eventId: "clean:n1",
				nodeId: "n1",
				timestamp: "2026-12-09T04:00:00.000Z",
				status: "demonstrated",
				hintRung: 0,
				directAttempt: true,
			}),
		];
		const independentState = replayEpistemicState(
			independent,
			[],
			[],
			Date.parse("2026-12-10T02:00:00.000Z"),
		).get("n1")!;
		assert.equal(independentState.microRepair?.active, false);
		assert.equal(
			queueAt(independent, Date.parse("2026-12-10T02:00:00.000Z")).items.some(
				(item) => item.actionKind === "micro_repair",
			),
			false,
		);
	});

	it("calibration ignores diagnostic section summaries and legacy drills too", () => {
		const stats = computeCalibrationStats([
			ev({
				eventId: "section_summary:ch:n1:2026-12-06",
				nodeId: "n1",
				sourceKind: "section_summary",
				status: "failed",
				confidence: 0.9,
			}),
			ev({
				eventId: "drill:old:n1:2026-12-06",
				nodeId: "n1",
				sourceKind: "practice",
				status: "failed",
				confidence: 0.9,
			}),
			ev({
				eventId: "verified_drill:new:n1:2026-12-06",
				nodeId: "n1",
				sourceKind: "practice",
				status: "demonstrated",
				confidence: 0.8,
			}),
		]);
		assert.equal(stats.overall.sampleCount, 1);
		assert.equal(stats.overall.accuracyRate, 1);
	});
});

describe("micro-repair cap enforcement", () => {
	it("prioritizes high-confidence errors under the repair cap while keeping normal learning", () => {
		const dueMs = Date.parse("2026-12-08T02:00:00.000Z");
		const baseHigh = ev({
			eventId: "base:high",
			nodeId: "high",
			timestamp: "2026-12-05T04:00:00.000Z",
		});
		const baseLow = ev({
			eventId: "base:low",
			nodeId: "low",
			timestamp: "2026-12-05T04:00:00.000Z",
		});
		const failHigh = ev({
			eventId: "fail:high",
			nodeId: "high",
			timestamp: "2026-12-07T04:00:00.000Z",
			status: "failed",
			errorKind: "structural",
			confidence: 0.95,
		});
		const failLow = ev({
			eventId: "fail:low",
			nodeId: "low",
			timestamp: "2026-12-07T04:00:00.000Z",
			status: "failed",
			errorKind: "structural",
			confidence: 0.2,
		});
		const normalBase = groundedState("normal");
		const normalState = {
			...normalBase,
			fsrs: { ...normalBase.fsrs, due: dueMs - 1000 },
		};
		const states = replayEpistemicState(
			[baseHigh, baseLow, failHigh, failLow],
			[],
			[],
			dueMs,
		);
		states.set("normal", normalState);
		const queue = solveDailyQueue({
			nodes: [makeNode("high"), makeNode("low"), makeNode("normal")],
			chains: [],
			states,
			courses: [makeCourse()],
			chapters: [chapter(["high", "low", "normal"])],
			budgetMinutes: 60,
			nowMs: dueMs,
		});
		const repairs = queue.items.filter((item) => item.actionKind === "micro_repair");
		assert.equal(queue.microRepairCapMinutes, 12);
		assert.equal(repairs.length, 1);
		assert.equal(repairs[0]!.nodeId, "high", "high-confidence error wins the delayed retest slot");
		assert.ok(queue.microRepairMinutes <= 12);
		assert.ok(
			queue.unplacedItems.some(
				(item) => item.itemId.endsWith(":low") && item.reason === "micro_repair_cap",
			),
		);
		// Normal learning still gets scheduled (not counted toward the repair cap).
		assert.ok(
			queue.items.some((item) => item.nodeId === "normal" && item.actionKind !== "micro_repair"),
		);
	});

	it("tightens the cap to 10% when a deadline is at risk in queues and forecasts", () => {
		const dueMs = Date.parse("2026-12-08T02:00:00.000Z");
		const nodes = [makeNode("n1"), makeNode("n2")];
		const events = nodes.flatMap((node) => [
			ev({ eventId: `base:${node.id}`, nodeId: node.id, timestamp: "2026-12-05T04:00:00.000Z" }),
			ev({
				eventId: `fail:${node.id}`,
				nodeId: node.id,
				timestamp: "2026-12-07T04:00:00.000Z",
				status: "failed",
				errorKind: "structural",
				confidence: 0.9,
			}),
		]);
		const states = replayEpistemicState(events, [], [], dueMs);
		const courses = [makeCourse()];
		const chapters = [chapter(["n1", "n2"])];
		const milestone = (daysFromNow: number): Milestone => ({
			milestoneId: "m1",
			courseId: "c1",
			title: "Exam",
			kind: "exam",
			dueDate: new Date(dueMs + daysFromNow * MS_PER_DAY).toISOString(),
			chapterIds: ["ch1"],
			targetRetention: 0.8,
		});

		const noRisk = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses,
			chapters,
			milestones: [milestone(30)],
			budgetMinutes: 60,
			nowMs: dueMs,
		});
		assert.equal(noRisk.deadlineRisk, false);
		assert.equal(noRisk.microRepairCapMinutes, 12);
		assert.equal(noRisk.items.filter((item) => item.actionKind === "micro_repair").length, 1);

		const riskQueue = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses,
			chapters,
			milestones: [milestone(2)],
			budgetMinutes: 60,
			nowMs: dueMs,
		});
		assert.equal(riskQueue.deadlineRisk, true);
		assert.equal(riskQueue.microRepairCapMinutes, 6);
		assert.equal(riskQueue.microRepairMinutes, 0, "no 7-min repair fits a 6-min cap");

		const forecast = simulateHorizonFeasibility({
			nodes,
			chains: [],
			states,
			courses,
			chapters,
			milestones: [milestone(2)],
			dailyBudgetMinutes: 60,
			horizonDays: 14,
			nowMs: dueMs,
		});
		assert.equal(forecast.dayBudgets[0]!.date, learningDateIso(dueMs));
		assert.equal(
			forecast.dayBudgets[0]!.plannedMinutes,
			0,
			"forecast day 0 enforces the stricter 10% repair cap",
		);
	});

	it("schedules normal review/practice even when a repair cap blocks auto repairs", () => {
		const dueMs = Date.parse("2026-12-08T02:00:00.000Z");
		const normalBase = groundedState("normal");
		const normal = {
			...normalBase,
			fsrs: { ...normalBase.fsrs, due: dueMs - 1000 },
		};
		const repairStates = replayEpistemicState(
			[
				ev({ eventId: "base:r1", nodeId: "r1", timestamp: "2026-12-05T04:00:00.000Z" }),
				ev({ eventId: "base:r2", nodeId: "r2", timestamp: "2026-12-05T04:00:00.000Z" }),
				ev({
					eventId: "fail:r1",
					nodeId: "r1",
					timestamp: "2026-12-07T04:00:00.000Z",
					status: "failed",
					errorKind: "structural",
					confidence: 0.9,
				}),
				ev({
					eventId: "fail:r2",
					nodeId: "r2",
					timestamp: "2026-12-07T04:00:00.000Z",
					status: "failed",
					errorKind: "structural",
					confidence: 0.9,
				}),
			],
			[],
			[],
			dueMs,
		);
		const states = new Map(repairStates);
		states.set("normal", normal);
		const queue = solveDailyQueue({
			nodes: [makeNode("r1"), makeNode("r2"), makeNode("normal")],
			chains: [],
			states,
			courses: [makeCourse()],
			chapters: [chapter(["r1", "r2", "normal"])],
			milestones: [
				{
					milestoneId: "m1",
					courseId: "c1",
					title: "Exam",
					kind: "exam",
					dueDate: new Date(dueMs + 2 * MS_PER_DAY).toISOString(),
					chapterIds: ["ch1"],
					targetRetention: 0.8,
				},
			],
			budgetMinutes: 60,
			nowMs: dueMs,
		});
		assert.equal(queue.microRepairMinutes, 0);
		const normalItem = queue.items.find((item) => item.nodeId === "normal");
		assert.ok(normalItem);
		assert.notEqual(normalItem!.actionKind, "micro_repair");
	});
});
