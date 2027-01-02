import assert from "node:assert/strict";
import { after, it } from "node:test";
import { CHAPTER_SPRINT_ACTIVITY_PREFIX, appendGraphContextLearningLines, decodeActivityReference, learningDateIso, newUserMessage } from "../src/core/index.ts";
import type { ScopedGraphNode } from "../src/core/contracts.ts";
import { stores } from "../src/server/stores.ts";
import { startChapterSprint } from "../src/server/dtudy-sprint.ts";
import { getTodayQueue } from "../src/server/queue-service.ts";
import { completeChatSession, reopenChatSession } from "../src/server/session-lifecycle.ts";
import { POST } from "../app/api/queue/sprint/route.ts";

after(async () => stores.derivedIndex.close());

const NOW = Date.parse("2030-03-05T12:00:00Z");
const courseId = "course_sprint";
const chapterId = "chapter_sprint";
const input = { courseId, chapterId };

function node(id: string): ScopedGraphNode {
	return {
		id,
		canonicalKey: id,
		name: id,
		statement: `Statement ${id}`,
		courseIds: [courseId],
		nodeRole: "concept",
		bearer: { kind: "abstract_formal", entity: "test" },
		regime: ["standard"],
		corePolarity: "positive",
		kliType: "principle",
		repTags: ["symbolic"],
		surfaceTerms: [{ term: id, lang: "en" }],
		aliases: [],
		provenance: [],
		createdAt: new Date(NOW).toISOString(),
	};
}

it("shares chapter sprint identity, scopes targets, and accounts each launch once on its start day", async () => {
	stores.curriculumStore.writeState({
		terms: [],
		courses: [{ courseId, title: "Course", memoryPoolId: "formal_derivation", lifecycle: "active", prerequisiteCourseIds: [], assessmentProfile: { formats: [] }, targetRetentionBand: [0.8, 0.9], currentChapterId: chapterId }],
		chapters: [
			{ chapterId, courseId, order: 1, title: "The chapter", materializationStatus: "materialized", nodeIds: ["n1", "n2"] },
			{ chapterId: "other", courseId, order: 2, title: "Other chapter", materializationStatus: "materialized", nodeIds: ["n3"] },
		],
		milestones: [],
		constraints: [],
	});
	for (const id of ["n1", "n2", "n3"]) stores.graphStore.appendScopedNode(node(id));
	const queueOptions = { nowMs: NOW, budgetMinutes: 120, onBeforeQueueRead: () => {} };
	const before = await getTodayQueue(queueOptions);
	const scheduled = before.items.find((item) => item.chapterId === chapterId);
	assert.ok(scheduled);
	const legacy = stores.chatStore.createChat("Legacy sprint", "teach", { ...input, goal: "整章冲刺：The chapter", targetNodeIds: ["n1", "n2"], budgetMinutes: 25 });
	const [first, duplicate] = await Promise.all([
		startChapterSprint(input, NOW),
		startChapterSprint({ ...input, targetNodeIds: ["n2", "n1", "n2"] }, NOW),
	]);
	assert.equal(first.status, 200);
	assert.equal(duplicate.status, 200);
	const firstId = first.body.id as string;
	assert.equal(firstId, duplicate.body.id);
	assert.notEqual(firstId, legacy.id);
	const record = stores.chatStore.getChat(firstId)!;
	assert.equal(record.learningContext?.mode, "chapter-sprint");
	assert.equal(record.learningContext?.budgetMinutes, 25);
	assert.deepEqual(record.learningContext?.targetNodeIds, ["n1", "n2"]);
	assert.equal(stores.chatStore.listChats().find((chat) => chat.id === firstId)?.learningContext?.mode, "chapter-sprint");
	const ref = decodeActivityReference(record.activityRef);
	assert.equal(ref?.date, learningDateIso(NOW));
	assert.ok(ref?.itemId.startsWith(CHAPTER_SPRINT_ACTIVITY_PREFIX));
	assert.notEqual(record.activityRef, scheduled.activityRef);
	const marker = record.messages[0];
	assert.ok(marker?.role === "custom" && marker.customType === "graph-context");
	assert.match(marker.content, /\[Chapter Sprint Mode\]/);
	assert.deepEqual((marker.details as { learning: { mode: string; targetNodeIds: string[] } }).learning.mode, "chapter-sprint");
	assert.deepEqual((marker.details as { learning: { targetNodeIds: string[] } }).learning.targetNodeIds, ["n1", "n2"]);

	const queue = await getTodayQueue(queueOptions);
	assert.deepEqual(queue.progress?.active.map((row) => [row.chatId, row.minutes]), [[firstId, 25]]);
	assert.equal(queue.progress?.usedMinutes, 25);
	assert.ok(queue.items.some((item) => item.itemId === scheduled.itemId));
	const measured = await getTodayQueue(queueOptions, { readPracticeTiming: (id) => id === firstId ? [{ submitted: true, activeMs: 7 * 60_000 }] : [] });
	assert.equal(measured.progress?.usedMinutes, 7);
	assert.equal(measured.progress?.estimatedMinutes, 0);
	assert.equal(measured.progress?.measuredMinutes, 7);

	stores.chatStore.saveMessages(firstId, [...record.messages, newUserMessage("Start")]);
	const resumed = await startChapterSprint(input, NOW);
	assert.equal(resumed.body.id, firstId);
	assert.equal(resumed.body.openingPrompt, undefined);
	assert.equal((await startChapterSprint({ ...input, targetNodeIds: ["n3"] }, NOW)).status, 400);
	assert.equal((await startChapterSprint({ ...input, targetNodeIds: [] }, NOW)).status, 400);
	const subset = await startChapterSprint({ ...input, targetNodeIds: ["n2"] }, NOW);
	assert.equal(subset.status, 200);
	assert.notEqual(subset.body.id, firstId);
	assert.deepEqual(stores.chatStore.getChat(subset.body.id as string)?.learningContext?.targetNodeIds, ["n2"]);
	assert.equal((await completeChatSession(firstId, { skipExtraction: true, nowIso: new Date(NOW).toISOString() })).ok, true);
	const finishedQueue = await getTodayQueue(queueOptions);
	assert.equal(finishedQueue.progress?.completed[0]?.chatId, firstId);
	assert.ok(finishedQueue.items.some((item) => item.itemId === scheduled.itemId));
	const repeated = await startChapterSprint(input, NOW);
	assert.notEqual(repeated.body.id, firstId);
	assert.notEqual(stores.chatStore.getChat(repeated.body.id as string)?.activityRef, record.activityRef);
	assert.equal(reopenChatSession(firstId).ok, true);
	assert.equal(stores.chatStore.getChat(firstId)?.activityRef, record.activityRef);
	assert.equal((await getTodayQueue(queueOptions)).progress?.usedMinutes, 75);
	const nextDay = NOW + 86_400_000;
	assert.equal((await getTodayQueue({ ...queueOptions, nowMs: nextDay })).progress?.usedMinutes, 0);
	assert.notEqual((await startChapterSprint(input, nextDay)).body.id, repeated.body.id);
	assert.equal((await getTodayQueue({ ...queueOptions, nowMs: nextDay })).progress?.usedMinutes, 25);

	const response = await POST(new Request("http://localhost/api/queue/sprint", { method: "POST", body: JSON.stringify({ ...input, chapterId: "missing" }) }));
	assert.equal(response.status, 400);
});

it("appendGraphContextLearningLines injects Chapter Sprint directive for sprint goals", () => {
	const lines: string[] = [];
	appendGraphContextLearningLines(lines, {
		courseTitle: "University Physics II",
		chapterTitle: "08 · Dielectric Polarization",
		goal: "整章冲刺：08 · Dielectric Polarization",
	});
	const text = lines.join("\n");
	assert.ok(text.includes("[Chapter Sprint Mode]"));
	assert.ok(text.includes("graphNodeId"));
});
