import type { NaturalChapter } from "./contracts.ts";

/** A standalone Markdown comment resets the current module in mixed outlines. */
export const UNGROUPED_OUTLINE_MARKER = "<!-- dtudy:ungrouped -->";
export const OUTLINE_KEEP_PREFIX = "<!-- dtudy:keep:";

/** Render the current outline as editable Markdown, in its existing order. */
export function outlineToMarkdown(chapters: readonly NaturalChapter[], includeIdentities = false): string {
	const grouped = chapters.some((chapter) => Boolean(chapter.groupTitle));
	let previousGroup: string | undefined;
	const blocks: string[] = [];
	for (const [index, chapter] of chapters.entries()) {
		const group = chapter.groupTitle || undefined;
		if (grouped && (index === 0 || group !== previousGroup)) {
			blocks.push(group ? `## ${group}` : UNGROUPED_OUTLINE_MARKER);
		}
		previousGroup = group;
		const identity = includeIdentities ? ` ${OUTLINE_KEEP_PREFIX}${encodeURIComponent(chapter.chapterId)} -->` : "";
		blocks.push([`### ${chapter.title}${identity}`, ...(chapter.keyPoints ?? []).map((point) => `- ${point}`)].join("\n"));
	}
	return blocks.join("\n\n");
}
