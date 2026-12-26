/**
 * Knowledge-based chapter auto-completion: reconciliation service and its
 * session-lifecycle / epistemic-sync triggers. Synthetic isolated fixtures.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-chapter-auto-complete-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { stores } = await import("../src/server/stores.ts");
const { reconcileAutoChapterCompletion } = await import(
	"../src/server/chapter-auto-complete.ts"
);
const { completeChatSession } = await import("../src/server/session-lifecycle.ts");
const { syncChatEpistemicEvents } = await import("../src/server/epistemic-sync.ts");
const { newGraphContextMessage } = await import("../src/core/native-messages.ts");
import type { LhMessage } from "../src/core/native-messages.ts";
import type { NaturalChapter } from "../src/core/contracts/curriculum.ts";

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

const NOW = "2026-12-20T10:00:00.000Z";
let seq = 0;

function uid(prefix: string): string {
	seq += 1;
	return `${prefix}_${seq}`;
}

function scopedNode(
	id: string,
	courseIds: string[],
	nodeRole: "concept" | "supporting" = "concept",
) {
	return {
		id,
		canonicalKey: id,
		name: `Node ${id}`,
		statement: `Statement ${id}`,
		courseIds,
		nodeRole,
		bearer: { kind: "abstract_formal" as const, entity: "test" },
		regime: ["standard"],
		corePolarity: "positive",
		kliType: "principle" as const,
		repTags: ["symbolic"],
		surfaceTerms: [{ term: id, lang: "en" }],
		aliases: [],
		provenance: [],
		createdAt: "2026-12-01T00:00:00.000Z",
	};
}

function seedCourse(input: {
	courseId: string;
	chapters: Array<NaturalChapter>;
	nodes: Array<ReturnType<typeof scopedNode>>;
	currentChapterId?: string;
}) {
	stores.curriculumStore.writeState({
		terms: [],
		courses: [
			{
				courseId: input.courseId,
				title: `Course ${input.courseId}`,
				memoryPoolId: "formal_derivation",
				lifecycle: "active",
				...(input.currentChapterId
					? { currentChapterId: input.currentChapterId }
					: {}),
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: [] },
				targetRetentionBand: [0.8, 0.9],
			},
		],
		chapters: input.chapters,
		milestones: [],
		constraints: [],
	});
	for (const node of input.nodes) stores.graphStore.appendScopedNode(node);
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
		title: `Chapter ${chapterId}`,
		materializationStatus: "materialized",
		nodeIds,
		...overrides,
	};
}

function demonstrateNode(nodeId: string, courseId: string): void {
	stores.epistemicStore.appendEvents([
		{
			eventId: uid(`ev_${nodeId}`),
			timestamp: "2026-12-10T00:00:00.000Z",
			courseId,
			sourceKind: "practice",
			nodeId,
			status: "demonstrated",
			tierEvaluated: 2,
			directAttempt: true,
			hintRung: 0,
		},
	]);
}

describe("reconcileAutoChapterCompletion", () => {
	it("auto-completes a mastered chapter and advances to the next non-skipped incomplete chapter", async () => {
		const courseId = uid("course_advance");
		const ch1 = uid("ch1");
		const ch2 = uid("ch2");
		const ch3 = uid("ch3");
		const n1 = uid("n1");
		const n3 = uid("n3");
		seedCourse({
			courseId,
			currentChapterId: ch1,
			chapters: [
				chapter(courseId, ch1, 1, [n1]),
				chapter(courseId, ch2, 2, [], {
					materializationStatus: "skipped",
				}),
				chapter(courseId, ch3, 3, [n3]),
			],
			nodes: [scopedNode(n1, [courseId]), scopedNode(n3, [courseId])],
		});
		demonstrateNode(n1, courseId);

		const result = await reconcileAutoChapterCompletion({
			courseId,
			nowIso: NOW,
		});
		assert.equal(result.autoCompleted.length, 1);
		assert.deepEqual(result.autoCompleted[0], {
			courseId,
			chapterId: ch1,
			chapterTitle: `Chapter ${ch1}`,
			nextChapterId: ch3,
			nextChapterTitle: `Chapter ${ch3}`,
		});
		const state = stores.curriculumStore.readState();
		const completed = state.chapters.find((ch) => ch.chapterId === ch1)!;
		assert.equal(completed.completedAt, NOW);
		assert.equal(completed.completionSource, "auto");
		assert.equal(state.courses.find((c) => c.courseId === courseId)!.currentChapterId, ch3);
	});

	it("leaves the current pointer untouched when it points at another chapter", async () => {
		const courseId = uid("course_pointer");
		const ch1 = uid("ch1");
		const ch2 = uid("ch2");
		const n1 = uid("n1");
		const n2 = uid("n2");
		seedCourse({
			courseId,
			currentChapterId: ch2,
			chapters: [
				chapter(courseId, ch1, 1, [n1]),
				chapter(courseId, ch2, 2, [n2]),
			],
			nodes: [scopedNode(n1, [courseId]), scopedNode(n2, [courseId])],
		});
		demonstrateNode(n1, courseId);

		const result = await reconcileAutoChapterCompletion({
			courseId,
			nowIso: NOW,
		});
		assert.equal(result.autoCompleted.length, 1);
		assert.equal(result.autoCompleted[0]!.nextChapterId, null);
		assert.equal(result.autoCompleted[0]!.nextChapterTitle, null);
		const state = stores.curriculumStore.readState();
		assert.equal(state.courses.find((c) => c.courseId === courseId)!.currentChapterId, ch2);
	});

	it("clears the current pointer when no next incomplete chapter remains", async () => {
		const courseId = uid("course_last");
		const ch1 = uid("ch1");
		const n1 = uid("n1");
		seedCourse({
			courseId,
			currentChapterId: ch1,
			chapters: [chapter(courseId, ch1, 1, [n1])],
			nodes: [scopedNode(n1, [courseId])],
		});
		demonstrateNode(n1, courseId);

		const result = await reconcileAutoChapterCompletion({
			courseId,
			nowIso: NOW,
		});
		assert.equal(result.autoCompleted.length, 1);
		assert.equal(result.autoCompleted[0]!.nextChapterId, null);
		const state = stores.curriculumStore.readState();
		assert.equal(
			state.courses.find((c) => c.courseId === courseId)!.currentChapterId,
			undefined,
		);
	});

	it("respects autoCompletionDismissedAt after an explicit undo", async () => {
		const courseId = uid("course_dismissed");
		const ch1 = uid("ch1");
		const n1 = uid("n1");
		seedCourse({
			courseId,
			currentChapterId: ch1,
			chapters: [
				chapter(courseId, ch1, 1, [n1], {
					autoCompletionDismissedAt: "2026-12-19T00:00:00.000Z",
				}),
			],
			nodes: [scopedNode(n1, [courseId])],
		});
		demonstrateNode(n1, courseId);

		const result = await reconcileAutoChapterCompletion({
			courseId,
			nowIso: NOW,
		});
		assert.deepEqual(result.autoCompleted, []);
		const state = stores.curriculumStore.readState();
		const ch = state.chapters.find((candidate) => candidate.chapterId === ch1)!;
		assert.equal(ch.completedAt, undefined);
		assert.equal(ch.completionSource, undefined);
	});

	it("is triggered by completeChatSession and returns chapterProgress plus autoCompletedChapter", async () => {
		const courseId = uid("course_session");
		const ch1 = uid("ch1");
		const ch2 = uid("ch2");
		const n1 = uid("n1");
		const n2 = uid("n2");
		seedCourse({
			courseId,
			currentChapterId: ch1,
			chapters: [
				chapter(courseId, ch1, 1, [n1]),
				chapter(courseId, ch2, 2, [n2]),
			],
			nodes: [scopedNode(n1, [courseId]), scopedNode(n2, [courseId])],
		});
		demonstrateNode(n1, courseId);

		const chat = stores.chatStore.createChat("Chapter finish", undefined, {
			courseId,
			chapterId: ch1,
			targetNodeIds: [n1],
			source: "chapter",
		});
		const result = await completeChatSession(chat.id, {
			nowIso: NOW,
			skipExtraction: true,
		});
		assert.equal(result.ok, true);
		if (!result.ok) return;
		assert.ok(result.chapterProgress, "chapterProgress is returned");
		assert.equal(result.chapterProgress!.totalNodes, 1);
		assert.equal(result.chapterProgress!.demonstratedNodes, 1);
		assert.equal(result.chapterProgress!.readyToMarkDone, true);
		assert.equal(result.autoCompletedChapter?.chapterId, ch1);
		assert.equal(result.autoCompletedChapter?.nextChapterId, ch2);
		assert.equal(result.autoCompletedChapter?.nextChapterTitle, `Chapter ${ch2}`);

		const state = stores.curriculumStore.readState();
		const chapterState = state.chapters.find((ch) => ch.chapterId === ch1)!;
		assert.equal(chapterState.completedAt, NOW);
		assert.equal(chapterState.completionSource, "auto");
		assert.equal(
			state.courses.find((c) => c.courseId === courseId)!.currentChapterId,
			ch2,
		);
	});

	it("is triggered by syncChatEpistemicEvents when new mastery events land", async () => {
		const courseId = uid("course_sync");
		const ch1 = uid("ch1");
		const n1 = uid("n1");
		seedCourse({
			courseId,
			currentChapterId: ch1,
			chapters: [chapter(courseId, ch1, 1, [n1])],
			nodes: [scopedNode(n1, [courseId])],
		});

		const chat = stores.chatStore.createChat("Sync auto-complete", undefined, {
			courseId,
			chapterId: ch1,
			targetNodeIds: [n1],
			source: "chapter",
		});
		const messages: LhMessage[] = [
			newGraphContextMessage(
				[{ id: n1, name: `Node ${n1}`, statement: `Statement ${n1}` }],
				[],
			) as LhMessage,
			{
				id: "m_quiz",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_quiz",
						name: "quiz",
						arguments: { question: "Apply it?", type: "apply", nodeId: n1 },
					},
				],
				timestamp: Date.now(),
				stopReason: "toolUse",
				api: "faux",
				provider: "synthetic",
				model: "synthetic-test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			} as LhMessage,
			{
				id: "m_result",
				role: "toolResult",
				toolCallId: "call_quiz",
				toolName: "quiz",
				content: [{ type: "text", text: "{}" }],
				details: { correct: true, confidence: 100 },
				isError: false,
				timestamp: Date.now(),
			} as LhMessage,
		];
		stores.chatStore.saveMessages(chat.id, messages);

		const sync = await syncChatEpistemicEvents(
			{
				chatStore: stores.chatStore,
				graphStore: stores.graphStore,
				epistemicStore: stores.epistemicStore,
				curriculumStore: stores.curriculumStore,
			},
			chat.id,
		);
		assert.ok(sync.appendedEvents >= 1, "the quiz event was appended");
		const state = stores.curriculumStore.readState();
		const chapterState = state.chapters.find((ch) => ch.chapterId === ch1)!;
		assert.ok(chapterState.completedAt, "the mastered chapter was auto-completed");
		assert.equal(chapterState.completionSource, "auto");
		assert.equal(
			state.courses.find((c) => c.courseId === courseId)!.currentChapterId,
			undefined,
		);
	});
	it("preserves autoCompletedChapter in completeChatSession when turn-time sync already completed the chapter", async () => {
		const courseId = uid("course_sync_complete");
		const ch1 = uid("ch1");
		const ch2 = uid("ch2");
		const n1 = uid("n1");
		const n2 = uid("n2");
		seedCourse({
			courseId,
			currentChapterId: ch1,
			chapters: [
				chapter(courseId, ch1, 1, [n1]),
				chapter(courseId, ch2, 2, [n2]),
			],
			nodes: [scopedNode(n1, [courseId]), scopedNode(n2, [courseId])],
		});

		const chat = stores.chatStore.createChat("Sync then complete", undefined, {
			courseId,
			chapterId: ch1,
			targetNodeIds: [n1],
			source: "chapter",
		});
		const messages: LhMessage[] = [
			newGraphContextMessage(
				[{ id: n1, name: `Node ${n1}`, statement: `Statement ${n1}` }],
				[],
			) as LhMessage,
			{
				id: "m_quiz",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_quiz",
						name: "quiz",
						arguments: { question: "Apply it?", type: "apply", nodeId: n1 },
					},
				],
				timestamp: Date.now(),
				stopReason: "toolUse",
				api: "faux",
				provider: "synthetic",
				model: "synthetic-test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			} as LhMessage,
			{
				id: "m_result",
				role: "toolResult",
				toolCallId: "call_quiz",
				toolName: "quiz",
				content: [{ type: "text", text: "{}" }],
				details: { correct: true, confidence: 100 },
				isError: false,
				timestamp: Date.now(),
			} as LhMessage,
		];
		stores.chatStore.saveMessages(chat.id, messages);

		const sync = await syncChatEpistemicEvents(
			{
				chatStore: stores.chatStore,
				graphStore: stores.graphStore,
				epistemicStore: stores.epistemicStore,
				curriculumStore: stores.curriculumStore,
			},
			chat.id,
		);
		assert.ok(sync.appendedEvents >= 1, "the quiz event was appended");
		const syncedState = stores.curriculumStore.readState();
		assert.equal(
			syncedState.chapters.find((ch) => ch.chapterId === ch1)!.completionSource,
			"auto",
		);
		assert.equal(
			syncedState.courses.find((c) => c.courseId === courseId)!.currentChapterId,
			ch2,
		);

		const result = await completeChatSession(chat.id, {
			nowIso: new Date().toISOString(),
			skipExtraction: true,
		});
		assert.equal(result.ok, true);
		if (!result.ok) return;
		assert.deepEqual(result.autoCompletedChapter, {
			courseId,
			chapterId: ch1,
			chapterTitle: `Chapter ${ch1}`,
			nextChapterId: ch2,
			nextChapterTitle: `Chapter ${ch2}`,
		});
	});

});
