/**
 * Integration fixes for the daily queue: deferred supporting metadata,
 * daily grouped external-probe budget/resume accounting, and deterministic
 * early-chapter/course-fair bundle ordering. Synthetic fixtures only.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const MS_PER_DAY = 86_400_000;
const NOW_MS = Date.parse("2030-03-05T02:00:00.000Z"); // 10:00 Shanghai
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-scheduler-fixes-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

import {
	createInitialDerivedNodeState,
	simulateHorizonFeasibility,
	solveDailyQueue,
	type CourseScope,
	type DerivedNodeState,
	type EpistemicEvent,
	type GraphChain,
	type NaturalChapter,
	type NodeRole,
	type ScopedGraphNode,
} from "../src/core/index.ts";

const { stores } = await import("../src/server/stores.ts");
const { getTodayQueue } = await import("../src/server/queue-service.ts");
const { startQueueActivity } = await import("../src/server/learning-activity.ts");

after(async () => {
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function makeNode(
	id: string,
	name: string,
	courseIds: string[],
	nodeRole: NodeRole = "concept",
): ScopedGraphNode {
	return {
		id,
		canonicalKey: id,
		name,
		statement: `Proposition ${name}`,
		courseIds,
		nodeRole,
		bearer: { kind: "abstract_formal", entity: "test_entity" },
		regime: ["standard"],
		corePolarity: "positive",
		kliType: "principle",
		repTags: ["symbolic"],
		surfaceTerms: [{ term: name, lang: "en" }],
		aliases: [],
		provenance: [],
		createdAt: "2030-03-01T00:00:00.000Z",
	};
}

function makeCourse(courseId: string, dailyWeight = 1): CourseScope {
	return {
		courseId,
		termId: "t1",
		title: courseId,
		memoryPoolId: "formal_derivation",
		lifecycle: "active",
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: ["exam"] },
		targetRetentionBand: [0.82, 0.92],
		dailyWeight,
	};
}

function chapter(
	courseId: string,
	chapterId: string,
	order: number,
	nodeIds: string[],
	overrides: Partial<NaturalChapter> = {},
): NaturalChapter {
	return {
		chapterId,
		courseId,
		order,
		title: chapterId,
		materializationStatus: "materialized",
		nodeIds,
		estimatedMinutes: 30,
		...overrides,
	};
}

function grounded(nodeId: string): DerivedNodeState {
	return {
		...createInitialDerivedNodeState(nodeId),
		grounding: "derived_once",
		tier: 1,
		regimeVerified: true,
		schedulingPolicy: "active",
		fsrs: {
			due: NOW_MS + 5 * MS_PER_DAY,
			stability: 20,
			difficulty: 5,
			lastAnchorMs: NOW_MS,
			implicitStreak: 0,
			reps: 2,
			lapses: 0,
			state: 2,
		},
		fluencyEma: 0.85,
	};
}

function external(nodeId: string): DerivedNodeState {
	return {
		...createInitialDerivedNodeState(nodeId),
		grounding: "externally_covered",
		tier: 0,
		regimeVerified: false,
		schedulingPolicy: "active",
		fsrs: {
			...createInitialDerivedNodeState(nodeId).fsrs,
			reps: 0,
		},
	};
}

function externalEvent(courseId: string, nodeId: string): EpistemicEvent {
	return {
		eventId: `external_sync:${courseId}:${nodeId}:2030-03-01T00:00:00.000Z`,
		timestamp: "2030-03-01T00:00:00.000Z",
		courseId,
		sourceKind: "external_sync",
		nodeId,
		status: "slipped",
		tierEvaluated: 0,
		directAttempt: false,
		hintRung: 0,
	};
}

describe("deferred supporting metadata", () => {
	it("strips deferred supporting premises without scheduling supporting or locking concepts", () => {
		const nodes = [
			makeNode("s", "Analogy", ["c1"], "supporting"),
			makeNode("a", "Concept A", ["c1"]),
			makeNode("b", "Concept B", ["c1"]),
			makeNode("p", "Grounded Premise", ["c1"]),
		];
		const chains: GraphChain[] = [
			{ id: "from_s", premises: ["s"], conclusion: "a", provenance: [], createdAt: "" },
			{ id: "from_sp", premises: ["s", "p"], conclusion: "b", provenance: [], createdAt: "" },
		];
		const states = new Map<string, DerivedNodeState>([["p", grounded("p")]]);
		const chapters = [chapter("c1", "ch1", 1, ["s", "a", "b", "p"], { estimatedMinutes: 40 })];
		const input = {
			nodes,
			chains,
			states,
			courses: [makeCourse("c1")],
			chapters,
			deferredNodeIdsByCourse: { c1: ["s"] },
			budgetMinutes: 120,
			nowMs: NOW_MS,
		};

		for (let pass = 0; pass < 3; pass += 1) {
			const result = solveDailyQueue(input);
			const newIds = result.items
				.filter((item) => item.actionKind === "new_encode")
				.map((item) => item.nodeId)
				.sort();
			assert.deepEqual(newIds, ["a", "b"], `pass ${pass + 1} unlocks both concepts`);
			assert.ok(
				!result.items.some((item) => item.nodeId === "s"),
				"deferred supporting node is never scheduled",
			);
		}

		// Once both concepts are grounded, still never schedule the supporting row.
		const covered = new Map<string, DerivedNodeState>([
			["p", grounded("p")],
			["a", external("a")],
			["b", external("b")],
		]);
		const done = solveDailyQueue({ ...input, states: covered });
		assert.ok(!done.items.some((item) => item.nodeId === "s"));
	});
});

describe("daily grouped probe budget accounting", () => {
	const PROBE_COURSE = "course_probe_budget";
	const MANUAL_COURSE = "course_manual_probe";

	before(() => {
		const state = stores.curriculumStore.readState();
		state.courses.push(makeCourse(PROBE_COURSE));
		state.chapters.push(
			chapter(PROBE_COURSE, "pb_ch1", 1, ["pb_n1"]),
			chapter(PROBE_COURSE, "pb_ch2", 2, ["pb_n2"]),
			chapter(PROBE_COURSE, "pb_ch3", 3, ["pb_n3"]),
			chapter(PROBE_COURSE, "pb_ch4", 4, ["pb_n4"]),
			chapter(PROBE_COURSE, "pb_ch5", 5, ["pb_n5"]),
		);
		stores.curriculumStore.writeState(state);
		const probeIds = ["1", "2", "3", "4", "5"];
		for (const n of probeIds) {
			const id = `pb_n${n}`;
			stores.graphStore.appendScopedNode(makeNode(id, `Probe ${n}`, [PROBE_COURSE]));
			stores.epistemicStore.appendEvents([externalEvent(PROBE_COURSE, id)]);
		}
	});

	it("counts completed and active probes, excludes completed chapters, and resumes without double count", async () => {
		const budgetMinutes = 60; // 20% cap = 12 min = 2 probes
		const initial = await getTodayQueue({ nowMs: NOW_MS, budgetMinutes, horizonDays: 14 });
		const initialProbes = initial.items.filter((item) => item.actionKind === "l2_probe");
		assert.deepEqual(
			initialProbes.map((item) => item.chapterId),
			["pb_ch1", "pb_ch2"],
		);
		const ch1 = initialProbes.find((item) => item.chapterId === "pb_ch1")!;
		assert.ok(ch1.activityRef);
		const started = await startQueueActivity(ch1.activityRef, NOW_MS);
		assert.equal(started.status, "started");
		assert.ok(started.chatId);
		const chatsAfterStart = stores.chatStore.listChats().length;

		const withActive = await getTodayQueue({ nowMs: NOW_MS, budgetMinutes, horizonDays: 14 });
		assert.deepEqual(
			withActive.items
				.filter((item) => item.actionKind === "l2_probe")
				.map((item) => item.chapterId),
			["pb_ch1", "pb_ch2"],
			"active probe stays resumable and still shares the 20% cap",
		);
		const sameActive = withActive.items.find((item) => item.chapterId === "pb_ch1")!;
		assert.equal(sameActive.activityRef, ch1.activityRef, "active activity ref stays stable");
		const resumed = await startQueueActivity(sameActive.activityRef, NOW_MS);
		assert.equal(resumed.status, "resumed");
		assert.equal(resumed.chatId, started.chatId);
		assert.equal(stores.chatStore.listChats().length, chatsAfterStart);

		stores.chatStore.setChatCompleted(
			started.chatId!,
			new Date(NOW_MS + 60_000).toISOString(),
		);
		const afterComplete = await getTodayQueue({
			nowMs: NOW_MS,
			budgetMinutes,
			horizonDays: 14,
		});
		const completedProbes = afterComplete.items.filter(
			(item) => item.actionKind === "l2_probe",
		);
		assert.deepEqual(
			completedProbes.map((item) => item.chapterId),
			["pb_ch2"],
			"completed chapter disappears and consumed minutes reduce today's remaining cap",
		);

		const ch2 = completedProbes[0]!;
		const ch2Start = await startQueueActivity(ch2.activityRef!, NOW_MS);
		assert.equal(ch2Start.status, "started");
		const withActiveAndCompleted = await getTodayQueue({
			nowMs: NOW_MS,
			budgetMinutes,
			horizonDays: 14,
		});
		assert.deepEqual(
			withActiveAndCompleted.items
				.filter((item) => item.actionKind === "l2_probe")
				.map((item) => item.chapterId),
			["pb_ch2"],
			"completed + active already fill the 20% cap; no third new probe",
		);
		assert.equal(
			withActiveAndCompleted.items.filter((item) => item.actionKind === "l2_probe").length,
			1,
		);
	});

	it("leaves manual chapter practice outside the automatic probe cap", async () => {
		const state = stores.curriculumStore.readState();
		state.courses.push(makeCourse(MANUAL_COURSE));
		state.chapters.push(
			chapter(MANUAL_COURSE, "manual_ch1", 1, ["manual_n1"]),
			chapter(MANUAL_COURSE, "manual_ch2", 2, ["manual_n2"]),
		);
		stores.curriculumStore.writeState(state);
		for (const n of ["1", "2"]) {
			const id = `manual_n${n}`;
			stores.graphStore.appendScopedNode(makeNode(id, `Manual ${n}`, [MANUAL_COURSE]));
			stores.epistemicStore.appendEvents([externalEvent(MANUAL_COURSE, id)]);
		}
		const nowMs = Date.parse("2030-03-06T02:00:00.000Z");
		const manual = stores.chatStore.createChat(
			"Chapter probe · manual",
			"practice",
			{
				courseId: MANUAL_COURSE,
				chapterId: "manual_ch1",
				source: "chapter",
				targetNodeIds: ["manual_n1"],
			},
		);
		stores.chatStore.setChatCompleted(manual.id, new Date(nowMs + 60_000).toISOString());
		const queue = await getTodayQueue({ nowMs, budgetMinutes: 120, horizonDays: 14 });
		const probes = queue.items.filter((item) => item.actionKind === "l2_probe");
		assert.equal(probes.length, 4, "manual practice consumes no part of the automatic cap");
		const ids = probes.map((item) => item.chapterId);
		assert.ok(ids.includes("manual_ch1"), "manual practice never excludes the auto chapter");
		assert.ok(ids.includes("manual_ch2"));
		assert.ok(ids.includes("pb_ch1"));
		assert.ok(ids.includes("pb_ch2"));
	});

	it("aligns today's forecast with completed probe usage", () => {
		const nodes = [1, 2, 3, 4, 5].map((n) =>
			makeNode(`fc_n${n}`, `Forecast Probe ${n}`, ["cForecast"]),
		);
		const chapters = nodes.map((node, index) =>
			chapter("cForecast", `fc_ch${index + 1}`, index + 1, [node.id]),
		);
		const states = new Map(nodes.map((node) => [node.id, external(node.id)]));
		const base = {
			nodes,
			chains: [] as GraphChain[],
			states,
			courses: [makeCourse("cForecast")],
			chapters,
			budgetMinutes: 60,
			nowMs: NOW_MS,
		};
		const full = solveDailyQueue(base);
		const completedItemId = full.items.find((item) => item.actionKind === "l2_probe")!.itemId;
		const limited = solveDailyQueue({
			...base,
			completedProbeItemIds: [completedItemId],
		});
		assert.deepEqual(
			limited.items
				.filter((item) => item.actionKind === "l2_probe")
				.map((item) => item.chapterId),
			["fc_ch2"],
		);

		const simFull = simulateHorizonFeasibility({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("cForecast")],
			chapters,
			milestones: [],
			constraints: [],
			dailyBudgetMinutes: 60,
			horizonDays: 14,
			nowMs: NOW_MS,
		});
		const simLimited = simulateHorizonFeasibility({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("cForecast")],
			chapters,
			milestones: [],
			constraints: [],
			dailyBudgetMinutes: 60,
			horizonDays: 14,
			completedProbeItemIds: [completedItemId],
			nowMs: NOW_MS,
		});
		assert.equal(simLimited.dayBudgets[0]!.plannedMinutes, limited.totalMinutes);
		assert.ok(
			simLimited.dayBudgets[0]!.plannedMinutes < simFull.dayBudgets[0]!.plannedMinutes,
		);
	});

	it("tolerates service test chat-store mocks without listChats", async () => {
		const nowMs = Date.parse("2030-03-07T02:00:00.000Z");
		const queue = await getTodayQueue(
			{ nowMs, budgetMinutes: 60, horizonDays: 14 },
			{ chatStore: {} as never },
		);
		assert.equal(
			queue.items.filter((item) => item.actionKind === "l2_probe").length,
			2,
			"queue still computes the capped probe set when mock chat listing is absent",
		);
	});
});

describe("deterministic early-chapter selection", () => {
	it("prioritizes ready new teaching over higher-scoring optional probes", () => {
		const nodes = [
			makeNode("new_concept", "New Concept", ["c1"]),
			makeNode("ext_a", "External A", ["c1"]),
			makeNode("ext_b", "External B", ["c1"]),
			makeNode("ext_c", "External C", ["c1"]),
		];
		const chapters = [
			chapter("c1", "ch_new", 1, ["new_concept"], { estimatedMinutes: 10 }),
			chapter("c1", "ch_ext", 2, ["ext_a", "ext_b", "ext_c"], { estimatedMinutes: 10 }),
		];
		const states = new Map<string, DerivedNodeState>([
			["ext_a", external("ext_a")],
			["ext_b", external("ext_b")],
			["ext_c", external("ext_c")],
		]);
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters,
			budgetMinutes: 10,
			nowMs: NOW_MS,
		});
		assert.equal(result.items.length, 1);
		assert.equal(result.items[0]!.actionKind, "new_encode");
		assert.equal(result.items[0]!.nodeId, "new_concept");
	});

	it("keeps early probe chapters as a per-course prefix", () => {
		const chapterOrders = [2, 3, 4, 8, 10];
		const nodes = chapterOrders.map((order) =>
			makeNode(`p_${order}`, `Probe ${order}`, ["c1"]),
		);
		const chapters = chapterOrders.map((order) =>
			chapter("c1", `ch_${order}`, order, [`p_${order}`]),
		);
		const states = new Map(nodes.map((node) => [node.id, external(node.id)]));
		const result = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses: [makeCourse("c1")],
			chapters,
			budgetMinutes: 90, // 20% cap = 18 min = 3 probes
			nowMs: NOW_MS,
		});
		assert.deepEqual(
			result.items
				.filter((item) => item.actionKind === "l2_probe")
				.map((item) => item.chapterId),
			["ch_2", "ch_3", "ch_4"],
		);
	});

	it("does not starve a third course when six slots are available", () => {
		const courseIds = ["cA", "cB", "cC"];
		const courses = [
			makeCourse("cA", 4),
			makeCourse("cB", 2),
			makeCourse("cC", 0.5),
		];
		const nodes = courseIds.flatMap((courseId) =>
			[1, 2, 3].map((n) =>
				makeNode(`${courseId}_n${n}`, `${courseId} Concept ${n}`, [courseId]),
			),
		);
		const chapters = courseIds.map((courseId) =>
			chapter(
				courseId,
				`${courseId}_ch1`,
				1,
				[1, 2, 3].map((n) => `${courseId}_n${n}`),
				{ estimatedMinutes: 30 },
			),
		);
		const result = solveDailyQueue({
			nodes,
			chains: [],
			courses,
			chapters,
			budgetMinutes: 60, // six 10-minute new teaching slots
			nowMs: NOW_MS,
		});
		assert.equal(result.items.length, 6);
		for (const courseId of courseIds) {
			assert.equal(
				result.items.filter((item) => item.courseId === courseId).length,
				2,
				`${courseId} receives a fair share of six slots`,
			);
		}
		const courseSeq = result.items.map((item) => item.courseId);
		const transitions = courseSeq.filter(
			(course, index) => index > 0 && course !== courseSeq[index - 1],
		);
		assert.equal(transitions.length, courseIds.length - 1, "course blocks stay continuous");
	});
});
