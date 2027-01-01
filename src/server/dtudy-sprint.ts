import {
	CHAPTER_SPRINT_ACTIVITY_PREFIX,
	CHAPTER_SPRINT_BUDGET_MINUTES,
	decodeActivityReference,
	encodeActivityReference,
	learningDateIso,
	prepareSessionCreation,
	resolveTombstoneChain,
} from "../core/index.ts";
import { getGraph } from "../core/graph.ts";
import { randomHex } from "../core/random-id.ts";
import { createChatFromBody, type ChatCreationResult } from "./chat-creation.ts";
import { stores, withLedgerWriteLock } from "./stores.ts";

export async function startChapterSprint(raw: unknown, nowMs = Date.now()): Promise<ChatCreationResult> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { status: 400, body: { error: "A course and chapter are required" } };
	}
	const { courseId, chapterId, targetNodeIds } = raw as Record<string, unknown>;
	if (typeof courseId !== "string" || !courseId.trim() || typeof chapterId !== "string" || !chapterId.trim()) {
		return { status: 400, body: { error: "A course and chapter are required" } };
	}
	return withLedgerWriteLock(async () => {
		const date = learningDateIso(nowMs);
		const curriculum = stores.curriculumStore.readCourses();
		const course = curriculum.courses.find((entry) => entry.courseId === courseId.trim());
		const chapter = curriculum.chapters.find((entry) => entry.courseId === course?.courseId && entry.chapterId === chapterId.trim());
		if (!course || !chapter) {
			return { status: 400, body: { error: "Chapter not found in this course" } };
		}
		const title = `Chapter Sprint: ${chapter.title}`;
		const body = {
			title,
			learningContext: {
				courseId: course.courseId,
				chapterId: chapter.chapterId,
				mode: "chapter-sprint" as const,
				goal: title,
				budgetMinutes: CHAPTER_SPRINT_BUDGET_MINUTES,
				...(targetNodeIds === undefined ? {} : { targetNodeIds }),
			},
		};
		const graph = getGraph(stores.graphStore);
		const tombstones = stores.graphStore.readTombstones();
		const prepared = prepareSessionCreation({ ...body, graph, curriculum, tombstones });
		if (!prepared.ok) {
			return { status: prepared.status, body: { error: prepared.error, code: prepared.code } };
		}
		const targets = new Set(prepared.learningContext?.targetNodeIds);
		const existing = stores.chatStore.listChats().find((chat) => {
			const context = chat.learningContext;
			const ref = decodeActivityReference(chat.activityRef);
			if (chat.completedAt || context?.mode !== "chapter-sprint" || context.courseId !== course.courseId || context.chapterId !== chapter.chapterId || !ref?.itemId.startsWith(CHAPTER_SPRINT_ACTIVITY_PREFIX) || ref.date !== date) {
				return false;
			}
			if (!context.targetNodeIds) return false;
			const savedTargets = new Set(context.targetNodeIds.map((id) => resolveTombstoneChain(id, tombstones)));
			return savedTargets.size === targets.size && [...savedTargets].every((id) => targets.has(id));
		});
		if (existing) {
			const record = stores.chatStore.getChat(existing.id);
			const owesOpening = record && !record.messages.some((message) => message.role === "user" || message.role === "assistant");
			return {
				status: 200,
				body: { id: existing.id, title: existing.title, ...(owesOpening ? { openingPrompt: record.learningContext?.goal ?? title } : {}) },
			};
		}
		// A new item identity for every sprint, disjoint from scheduled item ids.
		const activityRef = encodeActivityReference({
			date,
			courseId: course.courseId,
			itemId: `${CHAPTER_SPRINT_ACTIVITY_PREFIX}${randomHex(12)}`,
		});
		const created = await createChatFromBody(body, { activityRef });
		return created.status === 200
			? { ...created, body: { ...created.body, openingPrompt: title } }
			: created;
	});
}
