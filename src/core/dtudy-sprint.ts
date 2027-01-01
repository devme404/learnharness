export const CHAPTER_SPRINT_BUDGET_MINUTES = 25;
export const CHAPTER_SPRINT_ACTIVITY_PREFIX = "dtudy:chapter-sprint:";

/** Older chapter sprints encoded the mode in their Chinese goal. */
export function isChapterSprint(context: { mode?: unknown; goal?: string } | undefined): boolean {
	return context?.mode === "chapter-sprint" || Boolean(context?.goal?.trim().startsWith("整章冲刺"));
}

export interface ChapterSprintRequest {
	courseId: string;
	chapterId: string;
	/** Omitted for the entire chapter. An explicit list limits the scope. */
	targetNodeIds?: readonly string[];
}
