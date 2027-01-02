import assert from "node:assert/strict";
import { after, it } from "node:test";
import {
	emptyCourseResearch,
	learningDateIso,
	type CourseScope,
	type CurriculumState,
	type ResearchAction,
	type ScopedGraphNode,
} from "../src/core/index.ts";
import { stores } from "../src/server/stores.ts";
import { getTodayQueue } from "../src/server/queue-service.ts";
import { getCourseResearch, runResearchAction } from "../src/server/dtudy-course-research.ts";
import { startResearchActivity } from "../src/server/dtudy-research-start.ts";
import { buildTodayResearchPlan } from "../src/server/dtudy-research-plan.ts";
import { getOutlineVersions } from "../src/server/dtudy-outline-versions.ts";
import { writeExplicitBudget, clearExplicitBudget } from "../src/server/daily-budget.ts";
import { POST } from "../app/api/curriculum/research/start/route.ts";

const nowMs = Date.parse("2030-06-01T03:00:00Z");
const courseId = "evolving_research";
const fixedId = "fixed_course";
const course: CourseScope = {
	courseId,
	title: "Research course",
	goal: "Investigate new concepts",
	lifecycle: "active",
	memoryPoolId: "formal_derivation",
	prerequisiteCourseIds: [],
	assessmentProfile: { formats: [] },
	targetRetentionBand: [0.8, 0.9],
};
const fixed: CourseScope = { ...course, courseId: fixedId, title: "Fixed course" };
const node = (id: string, owner: string): ScopedGraphNode => ({
	id,
	canonicalKey: id,
	name: id,
	statement: `Synthetic ${id}`,
	courseIds: [owner],
	nodeRole: "concept",
	bearer: { kind: "abstract_formal", entity: "test" },
	regime: ["standard"],
	corePolarity: "positive",
	kliType: "principle",
	repTags: [],
	surfaceTerms: [],
	aliases: [],
	provenance: [],
	createdAt: "2030-01-01T00:00:00Z",
});
const fixedNode = node("fixed_node", fixedId);
const state: CurriculumState = {
	terms: [],
	courses: [course, fixed],
	chapters: [
		{
			chapterId: "fixed_chapter",
			courseId: fixedId,
			title: "Fixed chapter",
			order: 1,
			materializationStatus: "materialized",
			nodeIds: [fixedNode.id],
		},
	],
	milestones: [],
	constraints: [],
};
const day = learningDateIso(nowMs);

after(async () => {
	clearExplicitBudget();
	await stores.derivedIndex.close();
});

async function change(input: ResearchAction) {
	const result = await runResearchAction({
		courseId,
		expectedRevision: getCourseResearch(courseId).profile.revision,
		...input,
	});
	assert.equal(result.kind, "overview");
	return result.overview;
}

it("allocates capped research from real spare queue capacity, records once and resets on the launch day", async () => {
	stores.curriculumStore.writeState(state);
	stores.graphStore.appendScopedNode(fixedNode);
	writeExplicitBudget(90, nowMs);
	const before = await getTodayQueue({ nowMs });
	assert.equal(before.research, undefined);
	assert.ok(
		before.items.some((item) => item.courseId === fixedId),
		"ordinary fixed-course teaching remains in the plan",
	);
	await change({ action: "setMode", mode: "evolving" });
	const topic = (await change({ action: "saveTopic", title: "Emerging results" })).profile.topics[0]!;
	const question = (await change({ action: "saveQuestion", title: "Open issue", topicId: topic.id })).profile
		.questions[0]!;
	const goal = (
		await change({ action: "saveStageGoal", title: "Stage checkpoint", targetDate: day, topicId: topic.id })
	).profile.stageGoals[0]!;
	await change({ action: "setDailyLimit", minutes: 10 });
	const queue = await getTodayQueue({ nowMs });
	assert.deepEqual(queue.items, before.items);
	assert.equal(queue.research?.totalMinutes, 10);
	assert.equal(queue.research?.items[0]?.workId, goal.id);
	assert.equal(queue.remainingMinutes, before.remainingMinutes - 10);
	assert.ok(
		queue.progress!.usedMinutes +
			queue.totalMinutes +
			queue.continuation!.totalMinutes +
			queue.research!.totalMinutes <=
			queue.budgetMinutes,
	);
	const recommendation = queue.research!.items[0]!;
	await assert.rejects(
		startResearchActivity({ activityRef: recommendation.activityRef, estimatedMinutes: 5 }, nowMs),
		/plan changed/,
	);
	const start = { activityRef: recommendation.activityRef, estimatedMinutes: recommendation.estimatedMinutes };
	const responses = await Promise.all([startResearchActivity(start, nowMs), startResearchActivity(start, nowMs)]);
	assert.deepEqual(new Set(responses.map((entry) => entry.status)), new Set(["started", "resumed"]));
	assert.equal(responses[0]?.chatId, responses[1]?.chatId);
	const chatId = responses[0]!.chatId;
	const record = stores.chatStore.getChat(chatId)!;
	assert.equal(record.kind, "free_explore");
	assert.equal(record.learningContext?.budgetMinutes, 10);
	assert.equal(record.activityRef, recommendation.activityRef);
	assert.equal(
		stores.chatStore.listChats().filter((chat) => chat.activityRef === recommendation.activityRef).length,
		1,
	);
	const active = await getTodayQueue({ nowMs });
	assert.equal(active.progress?.usedMinutes, 10);
	assert.equal(active.research?.courses[0]?.usedMinutes, 10);
	assert.equal(active.research?.courses[0]?.status, "limit-reached");
	assert.equal(active.research?.items.length, 0);
	assert.deepEqual(active.items, before.items);
	stores.chatStore.setChatCompleted(chatId, "2030-06-01T03:10:00Z");
	await assert.rejects(startResearchActivity(start, nowMs), /already finished/);
	const done = await getTodayQueue({ nowMs });
	assert.equal(done.progress?.usedMinutes, 10);
	assert.equal(done.progress?.completed.filter((row) => row.chatId === chatId).length, 1);
	assert.equal(done.research?.courses[0]?.usedMinutes, 10);
	const versionCount = getOutlineVersions(courseId).versions.length;
	const outlineBefore = stores.curriculumStore.readCourses().chapters;
	const feedback = await change({
		action: "saveFeedback",
		chatId,
		outcome: "progressed",
		finding: "Synthetic finding for review",
		suggestedPoints: [],
	});
	assert.deepEqual(feedback.profile.feedback?.[0]?.suggestedPoints, ["Synthetic finding for review"]);
	const suggested = await change({ action: "prepareFeedbackSuggestion", chatId });
	const suggestion = suggested.profile.inbox.find(
		(entry) => entry.id === suggested.profile.feedback?.[0]?.suggestionItemId,
	)!;
	assert.equal(suggestion.status, "ready");
	assert.equal(suggestion.title, "Research feedback: Stage checkpoint");
	assert.deepEqual(suggestion.organizedPoints, ["Synthetic finding for review"]);
	assert.deepEqual(stores.curriculumStore.readCourses().chapters, outlineBefore);
	assert.equal(getOutlineVersions(courseId).versions.length, versionCount);
	const repeated = await change({ action: "prepareFeedbackSuggestion", chatId });
	assert.equal(repeated.profile.inbox.filter((entry) => entry.id === suggestion.id).length, 1);
	await assert.rejects(
		change({ action: "saveFeedback", chatId: "unknown", outcome: "answered", finding: "Unknown", suggestedPoints: [] }),
		/Finish a research session/,
	);
	await change({ action: "setDailyLimit", minutes: 20 });
	const more = await getTodayQueue({ nowMs });
	assert.ok(more.research?.items.some((item) => item.workId === question.id || item.workId === topic.id));
	assert.ok(!more.research?.items.some((item) => item.workId === goal.id || item.workId === suggestion.id));
	const nextItem = more.research!.items[0]!;
	const nextResponse = await startResearchActivity(
		{ activityRef: nextItem.activityRef, estimatedMinutes: nextItem.estimatedMinutes },
		nowMs,
	);
	const tomorrow = nowMs + 86_400_000;
	writeExplicitBudget(90, tomorrow);
	const nextDay = await getTodayQueue({ nowMs: tomorrow });
	assert.equal(nextDay.progress?.usedMinutes, 0, "the prior day's charge is not applied again");
	assert.equal(nextDay.research?.courses[0]?.usedMinutes, 0);
	assert.ok(nextDay.research?.totalMinutes);
	assert.ok(
		!nextDay.research?.items.some((item) => item.workId === nextItem.workId),
		"unfinished prior-day work is not offered again",
	);
	assert.ok(nextDay.research?.items.every((item) => item.activityRef !== recommendation.activityRef));
	assert.equal(
		getCourseResearch(courseId).activityHistory.find((entry) => entry.chatId === nextResponse.chatId)?.completed,
		false,
	);
	await assert.rejects(startResearchActivity(start, tomorrow), /another learning day/);
	writeExplicitBudget(0, tomorrow);
	const zero = await getTodayQueue({ nowMs: tomorrow });
	assert.equal(zero.research?.totalMinutes, 0);
	assert.equal(zero.research?.courses[0]?.status, "no-spare-time");
	writeExplicitBudget(90, tomorrow);
	const curriculum = stores.curriculumStore.readCourses();
	stores.curriculumStore.writeCourses({ ...curriculum, milestones: [{ milestoneId: "fixed_due", courseId: fixedId, title: "Fixed assessment", kind: "exam", dueDate: learningDateIso(tomorrow), chapterIds: ["fixed_chapter"] }] });
	const atRisk = await getTodayQueue({ nowMs: tomorrow });
	assert.equal(atRisk.research?.courses[0]?.status, "deadline-risk");
	assert.equal(atRisk.research?.totalMinutes, 0);
	stores.curriculumStore.writeCourses({ ...stores.curriculumStore.readCourses(), milestones: [] });
	await change({ action: "setTopicStatus", id: topic.id, status: "paused" });
	writeExplicitBudget(90, tomorrow);
	assert.equal((await getTodayQueue({ nowMs: tomorrow })).research?.totalMinutes, 0);
	await change({ action: "setMode", mode: "fixed" });
	assert.equal((await getTodayQueue({ nowMs: tomorrow })).research, undefined);
	const response = await POST(
		new Request("http://localhost/api/curriculum/research/start", {
			method: "POST",
			body: JSON.stringify({ activityRef: "invalid", estimatedMinutes: 10 }),
		}),
	);
	assert.equal(response.status, 400);
});

it("reserves fixed deadline and continuation minutes, filters known queued nodes and respects course constraints", () => {
	const weak = node("weak_gap", courseId);
	const evolving = { ...course, learningMode: "evolving" as const };
	const profile = { ...emptyCourseResearch(courseId), dailyLimitMinutes: 20 };
	const current: CurriculumState = {
		...state,
		courses: [evolving, fixed],
		chapters: [
			...state.chapters,
			{
				chapterId: "gap_chapter",
				courseId,
				title: "Gap chapter",
				order: 1,
				materializationStatus: "materialized",
				nodeIds: [weak.id],
			},
		],
	};
	const input: Parameters<typeof buildTodayResearchPlan>[0] = {
		state: current,
		profiles: [profile],
		nodes: [weak, fixedNode],
		states: {},
		tombstones: [],
		items: [],
		continuation: { items: [], totalMinutes: 0, unallocatedMinutes: 30, blockers: [] },
		forecasts: [],
		deadlineRisk: false,
		remainingMinutes: 30,
		chats: [],
		progressRows: [],
		date: day,
		nowMs,
	};
	const plan = buildTodayResearchPlan(input)!;
	assert.equal(plan.items[0]?.kind, "knowledge-gap");
	assert.equal(plan.items[0]?.nodeId, weak.id);
	assert.equal(plan.totalMinutes, 10);
	const dueState = { ...current, milestones: [{ milestoneId: "upcoming", courseId: fixedId, title: "Fixed deadline", dueDate: day, kind: "exam" as const, chapterIds: ["fixed_chapter"] }] };
	assert.equal(buildTodayResearchPlan({ ...input, state: dueState, deadlineRisk: true })?.courses[0]?.status, "deadline-risk");
	const pastState = { ...dueState, milestones: [{ ...dueState.milestones[0]!, dueDate: "2030-05-01" }] };
	assert.equal(buildTodayResearchPlan({ ...input, state: pastState, deadlineRisk: true })?.totalMinutes, 10);
	assert.equal(
		buildTodayResearchPlan({ ...input, continuation: { ...input.continuation, totalMinutes: 28 } })?.courses[0]?.status,
		"no-spare-time",
	);
	assert.equal(buildTodayResearchPlan({ ...input, generalMinutesLeft: 0 })?.totalMinutes, 0);
	const capState = {
		...current,
		constraints: [
			{ id: "cap", kind: "course_cap" as const, courseId, maxMinutesPerDay: 4, active: true, createdAt: day },
		],
	};
	assert.equal(buildTodayResearchPlan({ ...input, state: capState })?.courses[0]?.status, "constraints");
	const occupied = {
		itemId: "test",
		nodeId: weak.id,
		courseId,
		title: "Weak concept",
		actionKind: "review_recall" as const,
		phase: "interleave_practice" as const,
		estimatedMinutes: 6,
		expectedReadinessGain: 0,
		priorityScore: 0,
		retrievability: 0,
		milestoneIds: [],
		reasons: [],
	};
	assert.equal(buildTodayResearchPlan({ ...input, items: [occupied] })?.totalMinutes, 0);
	assert.equal(
		buildTodayResearchPlan({ ...input, state: { ...current, courses: [{ ...evolving, lifecycle: "paused" }, fixed] } }),
		undefined,
	);
});
