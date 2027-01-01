/**
 * Deterministic L0 syllabus outline parser (Cognitive Harness 2.0, §3.3).
 *
 * A syllabus may carry one or two heading levels. Two levels give the L0
 * skeleton a module grouping over the schedulable natural chapters: the
 * shallowest heading level names the module and every deeper structural entry
 * (heading or `Chapter N` / `第N章` / `N.` marker) is a natural chapter. A module
 * label with no chapter under it is demoted back to a chapter, which keeps
 * single-heading documents flat exactly as before.
 *
 * Bullet lines after a chapter heading become that chapter's `keyPoints`, so L1
 * materialization can be seeded from the imported outline instead of a manual
 * paste. Prose lines are ignored (a chapter's teachable content still comes from
 * the materialization source).
 */

import { UNGROUPED_OUTLINE_MARKER } from "../dtudy-outline.ts";

export interface ParsedSyllabusChapter {
	title: string;
	/** Module label from the syllabus; absent when the document is flat. */
	groupTitle?: string;
	/** Bullet outline belonging to this chapter, in document order. */
	keyPoints: string[];
}

export interface ParsedSyllabusOutline {
	chapters: ParsedSyllabusChapter[];
	/** True when a shallower heading level was consumed as module labels. */
	grouped: boolean;
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/;
const SECTION_RE = /^(?:chapter|week|unit)\s+\d+\s*(?:[:.\-—–]\s*(.+))?$/i;
const CJK_SECTION_RE = /^(第[一二三四五六七八九十百零\d]+[章讲节周单元])(?:\s*[:：.\-—–]\s*(.+))?$/;
const NUMBERED_RE = /^\d+[.)、]\s+(.+)$/;
const BULLET_RE = /^[-*+·•]\s+(.+)$/;

type OutlineEntry =
	| { kind: "heading"; level: number; title: string }
	| { kind: "marker"; title: string }
	| { kind: "ungrouped" }
	| { kind: "bullet"; text: string };

type OutlineSlot =
	| { type: "module"; title: string; chapterCount: number }
	| { type: "chapter"; chapter: ParsedSyllabusChapter };

function collectEntries(lines: string[]): OutlineEntry[] {
	const entries: OutlineEntry[] = [];
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!line) continue;
		if (line === UNGROUPED_OUTLINE_MARKER) {
			entries.push({ kind: "ungrouped" });
			continue;
		}
		const heading = line.match(HEADING_RE);
		if (heading?.[1] && heading[2]) {
			entries.push({ kind: "heading", level: heading[1].length, title: heading[2].trim() });
			continue;
		}
		if (SECTION_RE.test(line) || CJK_SECTION_RE.test(line)) {
			entries.push({ kind: "marker", title: line });
			continue;
		}
		const numbered = line.match(NUMBERED_RE);
		if (numbered?.[1]) {
			entries.push({ kind: "marker", title: numbered[1].trim() });
			continue;
		}
		const bullet = line.match(BULLET_RE);
		if (bullet?.[1]) {
			entries.push({ kind: "bullet", text: bullet[1].trim() });
		}
	}
	return entries;
}

/**
 * Flat fallback for documents with no structural markers at all: every non-empty
 * line is a chapter (the pre-hierarchy behavior).
 */
function fallbackChapters(lines: string[]): ParsedSyllabusChapter[] {
	const chapters: ParsedSyllabusChapter[] = [];
	const seen = new Set<string>();
	for (const rawLine of lines) {
		const title = rawLine.replace(/\s+/g, " ").trim();
		if (!title || title === UNGROUPED_OUTLINE_MARKER) continue;
		const key = title.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		chapters.push({ title, keyPoints: [] });
	}
	return chapters;
}

/**
 * Parses syllabus text into ordered chapters, optional module grouping, and
 * per-chapter bullet outlines.
 */
export function parseSyllabusOutline(syllabusText: string, options: { preserveDuplicates?: boolean } = {}): ParsedSyllabusOutline {
	const lines = syllabusText.split(/\r?\n/);
	const entries = collectEntries(lines);
	const hasStructure = entries.some((entry) => entry.kind === "heading" || entry.kind === "marker");
	if (!hasStructure) {
		return { chapters: fallbackChapters(lines), grouped: false };
	}

	const headingLevels = [
		...new Set(
			entries
				.filter((entry): entry is Extract<OutlineEntry, { kind: "heading" }> => entry.kind === "heading")
				.map((entry) => entry.level),
		),
	].sort((a, b) => a - b);
	const moduleLevel = headingLevels.length >= 2 ? headingLevels[0]! : null;

	const slots: OutlineSlot[] = [];
	let moduleSlotIndex = -1;
	let currentModule: string | null = null;
	let currentChapter: ParsedSyllabusChapter | null = null;

	const pushChapter = (title: string) => {
		const chapter: ParsedSyllabusChapter = {
			title,
			...(currentModule !== null ? { groupTitle: currentModule } : {}),
			keyPoints: [],
		};
		slots.push({ type: "chapter", chapter });
		const moduleSlot = moduleSlotIndex >= 0 ? slots[moduleSlotIndex] : undefined;
		if (moduleSlot?.type === "module") moduleSlot.chapterCount += 1;
		return chapter;
	};

	for (const entry of entries) {
		if (entry.kind === "ungrouped") {
			currentModule = null;
			moduleSlotIndex = -1;
			currentChapter = null;
			continue;
		}
		if (entry.kind === "heading" && moduleLevel !== null && entry.level === moduleLevel) {
			currentModule = entry.title;
			slots.push({ type: "module", title: entry.title, chapterCount: 0 });
			moduleSlotIndex = slots.length - 1;
			currentChapter = null;
			continue;
		}
		if (entry.kind === "heading" || entry.kind === "marker") {
			currentChapter = pushChapter(entry.title);
			continue;
		}
		if (!currentChapter) continue;
		const point = entry.text.replace(/\s+/g, " ").trim();
		if (point && !currentChapter.keyPoints.includes(point)) {
			currentChapter.keyPoints.push(point);
		}
	}

	const chapters: ParsedSyllabusChapter[] = [];
	for (const slot of slots) {
		if (slot.type === "module") {
			// A module label with nothing under it is a chapter, not a grouping:
			// documents that only use a single title still import as before.
			if (slot.chapterCount === 0) chapters.push({ title: slot.title, keyPoints: [] });
			continue;
		}
		chapters.push(slot.chapter);
	}
	if (options.preserveDuplicates) return { chapters, grouped: moduleLevel !== null };

	const deduped: ParsedSyllabusChapter[] = [];
	const byKey = new Map<string, ParsedSyllabusChapter>();
	for (const chapter of chapters) {
		const key = `${chapter.groupTitle ?? ""}\u0000${chapter.title.toLowerCase()}`;
		const existing = byKey.get(key);
		if (existing) {
			for (const point of chapter.keyPoints) {
				if (!existing.keyPoints.includes(point)) existing.keyPoints.push(point);
			}
			continue;
		}
		byKey.set(key, chapter);
		deduped.push(chapter);
	}

	return { chapters: deduped, grouped: moduleLevel !== null };
}
