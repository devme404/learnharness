import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";
import {
	courseLearningMode,
	emptyCourseResearch,
	type CourseScope,
	type NaturalChapter,
	type ResearchAction,
	type ScopedGraphNode,
} from "../src/core/index.ts";
import { createCurriculumStore } from "../src/store/curriculum.ts";
import { stores } from "../src/server/stores.ts";
import { courseBaseline, getCurriculumOverview } from "../src/server/curriculum-service.ts";
import {
	getCourseResearch,
	listResearchWorkCandidates,
	runResearchAction,
} from "../src/server/dtudy-course-research.ts";
import { getOutlineVersions, previewOutlineRestore } from "../src/server/dtudy-outline-versions.ts";
import { buildOutlineImprovementContext } from "../src/server/dtudy-outline-improvement.ts";
import { GET, POST } from "../app/api/curriculum/research/route.ts";

after(async () => stores.derivedIndex.close());

const courseId = "research_course";
const course: CourseScope = {
	courseId,
	title: "Research course",
	goal: "Study evolving knowledge",
	lifecycle: "active",
	memoryPoolId: "formal_derivation",
	prerequisiteCourseIds: [],
	assessmentProfile: { formats: [] },
	targetRetentionBand: [0.8, 0.9],
};
const completion = "2030-01-02T00:00:00Z";
const chapter = (chapterId: string, order: number, extra: Partial<NaturalChapter> = {}): NaturalChapter => ({
	chapterId,
	order,
	courseId,
	title: chapterId,
	materializationStatus: "skeleton",
	nodeIds: [],
	...extra,
});
const foundation = chapter("foundation", 1, { groupTitle: "Established", keyPoints: ["Fundamental concept"] });
const learned = chapter("learned", 4, {
	keyPoints: ["Known point"],
	nodeIds: ["learned_node"],
	materializationStatus: "materialized",
	completedAt: completion,
	completionSource: "manual",
});

async function action(input: ResearchAction, expectedRevision = getCourseResearch(courseId).profile.revision) {
	return runResearchAction({ courseId, expectedRevision, ...input });
}
async function change(input: ResearchAction) {
	const result = await action(input);
	assert.equal(result.kind, "overview");
	return result.overview;
}

it("reads old courses without migrating them, preserves research on unrelated writes and rejects unsupported records", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dtudy-research-store-"));
	try {
		const paths = {
			courses: path.join(dir, "courses.json"),
			terms: path.join(dir, "terms.json"),
			constraints: path.join(dir, "constraints.json"),
		};
		const legacy = { courses: [course], chapters: [foundation], milestones: [] };
		fs.writeFileSync(paths.courses, JSON.stringify(legacy));
		const store = createCurriculumStore(paths);
		assert.equal(store.readCourses().researchProfiles, undefined);
		assert.equal(courseLearningMode(store.readCourses().courses[0]!), "fixed");
		const profile = { ...emptyCourseResearch(courseId), revision: 1, foundationChapterIds: [foundation.chapterId] };
		store.writeCourses({ ...legacy, courses: [{ ...course, learningMode: "evolving" }] }, { researchProfile: profile });
		store.writeCourses({ ...legacy, courses: [{ ...course, learningMode: "evolving", title: "Edited course" }] });
		assert.deepEqual(store.readCourses().researchProfiles, [profile]);
		const invalid = JSON.stringify({ ...legacy, researchProfiles: [{ ...profile, formatVersion: 99 }] });
		fs.writeFileSync(paths.courses, invalid);
		assert.throws(() => store.writeCourses(legacy), /research records are invalid or unsupported/);
		assert.equal(fs.readFileSync(paths.courses, "utf8"), invalid);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

it("manages evolving research and integrates organized points atomically with preserved chapter identities and evidence", async () => {
	stores.curriculumStore.writeState({
		terms: [],
		courses: [course, { ...course, courseId: "other" }],
		chapters: [foundation, learned, chapter("foreign", 1, { courseId: "other" })],
		milestones: [],
		constraints: [],
	});
	const node: ScopedGraphNode = {
		id: "learned_node",
		canonicalKey: "learned_node",
		name: "Known point",
		statement: "Synthetic statement",
		courseIds: [courseId],
		nodeRole: "concept",
		bearer: { kind: "abstract_formal", entity: "test" },
		regime: ["finite"],
		corePolarity: "positive",
		kliType: "principle",
		repTags: [],
		surfaceTerms: [],
		aliases: [],
		provenance: [],
		createdAt: completion,
	};
	stores.graphStore.appendScopedNode(node);
	stores.epistemicStore.appendEvents([
		{
			eventId: "research_test_evidence",
			timestamp: completion,
			courseId,
			sourceKind: "teach_check",
			nodeId: node.id,
			status: "demonstrated",
			tierEvaluated: 2,
			directAttempt: true,
			hintRung: 0,
		},
	]);
	const beforeGraph = stores.graphStore.readNodes();
	const beforeEvidence = stores.epistemicStore.readEvents();
	const initial = getOutlineVersions(courseId).versions[0]!;
	assert.equal(getCourseResearch(courseId).mode, "fixed");
	assert.deepEqual(getCourseResearch(courseId).profile, emptyCourseResearch(courseId));
	assert.equal(stores.curriculumStore.readCourses().researchProfiles, undefined);
	await assert.rejects(action({ action: "saveTopic", title: "Topic" }), /Enable the evolving course/);
	const enabled = await change({ action: "setMode", mode: "evolving" });
	assert.deepEqual(enabled.profile.foundationChapterIds, [foundation.chapterId, learned.chapterId]);
	assert.equal(enabled.mode, "evolving");
	await assert.rejects(action({ action: "setFoundation", chapterIds: ["foreign"] }), /outside this course/);
	await assert.rejects(action({ action: "setFoundation", chapterIds: [] }, 0), /Research changed/);
	const created = await change({ action: "saveTopic", title: "Emerging area", description: "Track new work" });
	const topicId = created.profile.topics[0]!.id;
	const concurrentRevision = created.profile.revision;
	const concurrentWrites = await Promise.allSettled([
		action({ action: "saveTopic", id: topicId, title: "Emerging results" }, concurrentRevision),
		action({ action: "saveTopic", id: topicId, title: "Competing edit" }, concurrentRevision),
	]);
	assert.equal(concurrentWrites.filter((write) => write.status === "fulfilled").length, 1);
	assert.equal(concurrentWrites.filter((write) => write.status === "rejected").length, 1);
	assert.equal(getCourseResearch(courseId).profile.revision, concurrentRevision + 1);
	await assert.rejects(
		action({ action: "saveQuestion", title: "Foreign topic", topicId: "foreign" }),
		/entry not found/,
	);
	const question = (await change({ action: "saveQuestion", title: "Open question", topicId })).profile.questions[0]!;
	const resolved = await change({
		action: "setQuestionStatus",
		id: question.id,
		status: "resolved",
		resolution: "Early finding",
	});
	assert.ok(!resolved.workCandidates.some((candidate) => candidate.workId === question.id));
	const reopened = await change({ action: "setQuestionStatus", id: question.id, status: "open" });
	assert.equal(reopened.profile.questions[0]?.resolution, "Early finding");
	const goal = (await change({ action: "saveStageGoal", title: "Milestone", targetDate: "2030-03-01", topicId }))
		.profile.stageGoals[0]!;
	await assert.rejects(
		action({ action: "saveStageGoal", title: "Invalid date", targetDate: "2030-02-31" }),
		/valid target date/,
	);
	const achieved = await change({ action: "setStageGoalStatus", id: goal.id, status: "completed" });
	assert.ok(achieved.profile.stageGoals[0]?.completedAt);
	await change({ action: "setStageGoalStatus", id: goal.id, status: "active" });
	const source = "https://example.invalid/private-research-source";
	const content = "RAW RESEARCH EXCERPT FIXTURE";
	const pending = (
		await change({ action: "saveInbox", title: "Finding", source, content, topicId, organizedPoints: [] })
	).profile.inbox[0]!;
	assert.equal(pending.status, "pending");
	await assert.rejects(
		action({ action: "previewIntegration", itemId: pending.id, target: { kind: "new", title: "Finding" } }),
		/Organize the inbox/,
	);
	const ready = await change({
		action: "saveInbox",
		id: pending.id,
		title: pending.title,
		source,
		content,
		topicId,
		organizedPoints: ["Known point", "New finding", "New finding"],
	});
	assert.deepEqual(ready.profile.inbox[0]?.organizedPoints, ["Known point", "New finding"]);
	assert.deepEqual(
		new Set(listResearchWorkCandidates().map((candidate) => candidate.workId)),
		new Set([topicId, question.id, goal.id, pending.id]),
	);
	assert.doesNotMatch(JSON.stringify(listResearchWorkCandidates()), /RAW RESEARCH EXCERPT|private-research-source/);
	assert.deepEqual((await change({ action: "setTopicStatus", id: topicId, status: "paused" })).workCandidates, []);
	await change({ action: "setTopicStatus", id: topicId, status: "active" });
	assert.deepEqual((await change({ action: "setMode", mode: "fixed" })).workCandidates, []);
	const resumed = await change({ action: "setMode", mode: "evolving" });
	assert.equal(resumed.profile.inbox[0]?.content, content);
	assert.equal(resumed.profile.topics[0]?.id, topicId);
	assert.doesNotMatch(JSON.stringify(getCurriculumOverview()), /RAW RESEARCH EXCERPT|private-research-source/);
	const context = await buildOutlineImprovementContext({
		courseId,
		baseline: courseBaseline(courseId),
		intent: "Review chapters",
	});
	assert.doesNotMatch(context.text, /RAW RESEARCH EXCERPT|private-research-source|New finding/);

	const target = { kind: "chapter", chapterId: learned.chapterId } as const;
	await assert.rejects(action({ action: "previewIntegration", itemId: pending.id, target }), /stable foundation/);
	await change({ action: "setFoundation", chapterIds: [foundation.chapterId] });
	const preview = await action({ action: "previewIntegration", itemId: pending.id, target });
	assert.equal(preview.kind, "preview");
	assert.deepEqual(preview.preview.addedPoints, ["New finding"]);
	assert.equal(preview.preview.existingLearning, true);
	assert.deepEqual(
		stores.curriculumStore.readCourses().chapters.find((entry) => entry.chapterId === learned.chapterId),
		learned,
	);
	const revision = getCourseResearch(courseId).profile.revision;
	const versionCount = getOutlineVersions(courseId).versions.length;
	const confirm = {
		action: "applyIntegration",
		itemId: pending.id,
		target,
		previewToken: preview.preview.previewToken,
	} as const;
	const integrated = await action(confirm, revision);
	assert.equal(integrated.kind, "overview");
	assert.equal(integrated.integration?.chapterId, learned.chapterId);
	const changed = stores.curriculumStore.readCourses().chapters.find((entry) => entry.chapterId === learned.chapterId)!;
	assert.deepEqual(changed, {
		...learned,
		keyPoints: ["Known point", "New finding"],
		outlineUnmappedKeyPoints: ["New finding"],
	});
	assert.deepEqual(
		stores.curriculumStore.readCourses().chapters.find((entry) => entry.chapterId === foundation.chapterId),
		foundation,
	);
	assert.equal(getOutlineVersions(courseId).versions.length, versionCount + 1);
	assert.deepEqual(await action(confirm, revision), integrated);
	assert.equal(getOutlineVersions(courseId).versions.length, versionCount + 1);
	assert.deepEqual(stores.graphStore.readNodes(), beforeGraph);
	assert.deepEqual(stores.epistemicStore.readEvents(), beforeEvidence);
	assert.ok(!listResearchWorkCandidates().some((candidate) => candidate.workId === pending.id));

	const second = (
		await change({ action: "saveInbox", title: "Second finding", source, organizedPoints: ["Further concept"] })
	).profile.inbox.at(-1)!;
	const newTarget = { kind: "new", title: "Research chapter", groupTitle: "Research" } as const;
	const first = await action({ action: "previewIntegration", itemId: second.id, target: newTarget });
	assert.equal(first.kind, "preview");
	const snapshot = stores.curriculumStore.readCourses();
	stores.curriculumStore.writeCourses({
		...snapshot,
		courses: snapshot.courses.map((entry) =>
			entry.courseId === courseId ? { ...entry, goal: "Edited elsewhere" } : entry,
		),
	});
	await assert.rejects(
		action({
			action: "applyIntegration",
			itemId: second.id,
			target: newTarget,
			previewToken: first.preview.previewToken,
		}),
		/outline or research changed/,
	);
	assert.equal(getCourseResearch(courseId).profile.inbox.at(-1)?.status, "ready");
	const next = await action({ action: "previewIntegration", itemId: second.id, target: newTarget });
	assert.equal(next.kind, "preview");
	const applied = await action({
		action: "applyIntegration",
		itemId: second.id,
		target: newTarget,
		previewToken: next.preview.previewToken,
	});
	assert.equal(applied.kind, "overview");
	const newId = applied.integration!.chapterId;
	const added = stores.curriculumStore.readCourses().chapters.find((entry) => entry.chapterId === newId)!;
	assert.equal(added.materializationStatus, "skeleton");
	assert.equal(added.groupTitle, "Research");
	assert.deepEqual(added.keyPoints, ["Further concept"]);
	assert.equal(added.order, 5);
	const restore = await previewOutlineRestore(courseId, initial.versionId);
	assert.ok(restore.protectedChapters.some((entry) => entry.chapterId === newId));
	assert.equal(getCourseResearch("other").mode, "fixed");
	assert.deepEqual(getCourseResearch("other").profile.inbox, []);
	const response = await GET(new Request(`http://localhost/api/curriculum/research?courseId=${courseId}`));
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), getCourseResearch(courseId));
	const stale = await POST(
		new Request("http://localhost/api/curriculum/research", {
			method: "POST",
			body: JSON.stringify({ courseId, expectedRevision: 0, action: "saveTopic", title: "Stale" }),
		}),
	);
	assert.equal(stale.status, 409);
});
