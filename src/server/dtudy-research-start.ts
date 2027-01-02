import {
	courseLearningMode,
	decodeActivityReference,
	learningDateIso,
	RESEARCH_ACTIVITY_PREFIX,
} from "../core/index.ts";
import { createChatFromBody } from "./chat-creation.ts";
import { ResearchError } from "./dtudy-course-research.ts";
import { getTodayQueue } from "./queue-service.ts";
import { stores, withLedgerWriteLock } from "./stores.ts";

export interface ResearchStartResult {
	status: "started" | "resumed";
	chatId: string;
	openingPrompt?: string;
}

/** Resolve the current recommendation from scratch under the shared ledger
 * lock. Different research starts also serialize against the same budget. */
export async function startResearchActivity(raw: unknown, nowMs = Date.now()): Promise<ResearchStartResult> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new ResearchError("Choose a research recommendation.");
	const { activityRef, estimatedMinutes } = raw as Record<string, unknown>;
	const ref = decodeActivityReference(activityRef);
	if (
		!ref?.courseId ||
		!ref.itemId.startsWith(RESEARCH_ACTIVITY_PREFIX) ||
		typeof estimatedMinutes !== "number" ||
		!Number.isSafeInteger(estimatedMinutes) ||
		estimatedMinutes <= 0
	)
		throw new ResearchError("Invalid research recommendation.");
	if (ref.date !== learningDateIso(nowMs))
		throw new ResearchError("This recommendation belongs to another learning day. Refresh Today.", 409);
	return withLedgerWriteLock(async () => {
		const course = stores.curriculumStore.readCourses().courses.find((entry) => entry.courseId === ref.courseId);
		if (!course || course.lifecycle !== "active" || courseLearningMode(course) !== "evolving")
			throw new ResearchError("The course is no longer available for research.", 409);
		const existing = stores.chatStore.listChats().find((chat) => chat.activityRef === activityRef);
		if (existing) {
			if (existing.completedAt)
				throw new ResearchError("This research activity is already finished. Refresh Today.", 409);
			return { status: "resumed", chatId: existing.id };
		}
		const queue = await getTodayQueue({ nowMs, onBeforeQueueRead: () => {} });
		const item = queue.research?.items.find((candidate) => candidate.activityRef === activityRef);
		if (!item || item.estimatedMinutes !== estimatedMinutes)
			throw new ResearchError("Today's research plan changed. Refresh and review the available time.", 409);
		const title = `Research: ${item.title}`;
		const openingPrompt = `Help me work on ${item.title} within ${item.estimatedMinutes} minutes. ${item.reason} Help me identify what I learn, what remains uncertain, and potential follow-up points. When we finish, summarize findings and open questions for my review.`;
		const created = await createChatFromBody(
			{
				title,
				kind: "free_explore",
				learningContext: {
					courseId: item.courseId,
					...(item.chapterId ? { chapterId: item.chapterId } : {}),
					goal: title.slice(0, 1000),
					budgetMinutes: item.estimatedMinutes,
				},
				...(item.nodeId ? { graphContext: { propositions: [{ id: item.nodeId }] } } : {}),
			},
			{ activityRef: activityRef as string },
		);
		if (created.status !== 200 || typeof created.body.id !== "string")
			throw new ResearchError(
				typeof created.body.error === "string" ? created.body.error : "Could not start research.",
				created.status,
			);
		return { status: "started", chatId: created.body.id, openingPrompt };
	});
}
