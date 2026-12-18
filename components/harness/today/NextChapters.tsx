"use client";

import { TodayLink } from "./BriefLink";
import { chapterHref } from "./format";
import type { NextChapter } from "./types";

export function NextChapters({
  chapters,
  courseName,
}: {
  chapters: NextChapter[];
  courseName: (courseId?: string) => string;
}) {
  if (chapters.length === 0) return null;

  return (
    <section
      data-testid="today-next-chapters"
      className="min-w-0 border-t border-border-subtle pt-5"
    >
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-ink-primary">
          Next chapters
        </h2>
      </div>
      <p className="text-sm leading-relaxed text-ink-secondary">
        These chapters are still outlines. Materialize their concepts before
        they can be scheduled. Nothing is generated automatically.
      </p>
      <ul className="mt-2 flex flex-col divide-y divide-border-subtle border-y border-border-subtle">
        {chapters.map((chapter) => (
          <li
            key={`${chapter.courseId}:${chapter.chapterId}`}
            data-testid={`today-next-chapter-${chapter.chapterId}`}
            className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5"
          >
            <div className="min-w-0">
              <p className="truncate text-base text-ink-primary">
                {chapter.title}
              </p>
              <p className="text-xs text-ink-secondary">
                {courseName(chapter.courseId)}
              </p>
            </div>
            <TodayLink
              href={chapterHref(chapter.courseId, chapter.chapterId)}
              data-testid={`today-next-chapter-link-${chapter.chapterId}`}
              className="inline-flex h-6 shrink-0 items-center rounded-control px-1.5 text-xs font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
            >
              Prepare concepts
            </TodayLink>
          </li>
        ))}
      </ul>
    </section>
  );
}
