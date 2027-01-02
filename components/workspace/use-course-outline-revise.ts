"use client";

import { useCallback, useMemo, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import {
  buildRevisionDraft,
  outlineToMarkdown,
  parseOutlineRevision,
} from "@/src/core";
import type {
  CourseScope,
  NaturalChapter,
  RevisionEntry,
} from "@/src/core";

export interface UseCourseOutlineReviseDeps {
  selectedCourse: CourseScope | null;
  runAction: <T>(
    key: string,
    body: Record<string, unknown>,
  ) => Promise<T | null>;
  refreshWorkspace: (preserveError?: boolean) => Promise<void>;
  setError: Dispatch<SetStateAction<string | null>>;
  setNotice: (text: string | null) => void;
}

export function useCourseOutlineRevise({
  selectedCourse,
  runAction,
  refreshWorkspace,
  setError,
  setNotice,
}: UseCourseOutlineReviseDeps) {
  const [reviseOpen, setReviseOpen] = useState(false);
  const [reviseMode, setReviseMode] = useState<"append" | "replace">("append");
  const [reviseText, setReviseText] = useState("");
  const [reviseBaseline, setReviseBaseline] = useState<string | null>(null);
  const [reviseChapters, setReviseChapters] = useState<NaturalChapter[]>([]);
  const [reviseRetains, setReviseRetains] = useState<Record<number, string>>(
    {},
  );
  const [reviseRetainsCleared, setReviseRetainsCleared] = useState(false);
  const [reviseBusy, setReviseBusy] = useState(false);

  const resetForCourseSwitch = useCallback(() => {
    setReviseOpen(false);
  }, []);

  const openReviseOutline = useCallback(
    async (mode: "append" | "replace") => {
      if (!selectedCourse) return;
      setReviseMode(mode);
      setReviseOpen(true);
      setReviseBusy(true);
      setReviseRetains({});
      setReviseRetainsCleared(false);
      setError(null);
      try {
        const res = await fetch(
          `/api/curriculum/baseline?courseId=${encodeURIComponent(selectedCourse.courseId)}`,
          { cache: "no-store" },
        );
        const data = (await res.json().catch(() => ({}))) as {
          baseline?: string;
          chapters?: NaturalChapter[];
          error?: string;
        };
        if (!res.ok || !data.baseline || !Array.isArray(data.chapters)) {
          throw new Error(
            data.error || "Could not prepare the outline preview",
          );
        }
        setReviseBaseline(data.baseline);
        setReviseChapters(data.chapters);
        setReviseText(
          mode === "replace"
            ? outlineToMarkdown(data.chapters, true)
            : "",
        );
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Could not prepare the outline preview",
        );
        setReviseOpen(false);
      } finally {
        setReviseBusy(false);
      }
    },
    [selectedCourse, setError],
  );

  const closeReviseOutline = useCallback(() => {
    setReviseOpen(false);
    setReviseText("");
    setReviseRetains({});
    setReviseRetainsCleared(false);
    setReviseBaseline(null);
    setReviseChapters([]);
  }, []);

  const editRevisionText = useCallback(
    (text: string) => {
      if (text === reviseText) return;
      setReviseText(text);
      if (Object.keys(reviseRetains).length > 0) {
        setReviseRetains({});
        setReviseRetainsCleared(true);
      }
    },
    [reviseRetains, reviseText],
  );

  const parsedRevision = useMemo(
    () => parseOutlineRevision(reviseText, reviseChapters, reviseMode),
    [reviseChapters, reviseMode, reviseText],
  );
  const parsedRevisionEntries = useMemo<RevisionEntry[]>(() => {
    if (!parsedRevision.ok) return [];
    return parsedRevision.entries.map((chapter, index) => {
      const override = reviseRetains[index];
      return {
        ...chapter,
        ...(override ? { retainChapterId: override } : {}),
      };
    });
  }, [parsedRevision, reviseRetains]);
  const revisionError = useMemo(() => {
    if (!parsedRevision.ok) return parsedRevision.error;
    const ids = parsedRevisionEntries.flatMap((entry) =>
      entry.retainChapterId ? [entry.retainChapterId] : [],
    );
    if (new Set(ids).size !== ids.length)
      return "An existing chapter cannot be retained more than once.";
    return null;
  }, [parsedRevision, parsedRevisionEntries]);

  const revisionDraft = useMemo(
    () =>
      buildRevisionDraft(
        reviseChapters,
        parsedRevisionEntries,
        reviseMode,
      ),
    [reviseChapters, parsedRevisionEntries, reviseMode],
  );

  const setRevisionRetain = useCallback((index: number, chapterId: string) => {
    setReviseRetains((prev) => {
      const next = { ...prev };
      // One old chapter can back only one new entry.
      for (const [key, value] of Object.entries(next)) {
        if (value === chapterId) delete next[Number(key)];
      }
      if (chapterId) next[index] = chapterId;
      else delete next[index];
      return next;
    });
  }, []);

  const applyRevision = useCallback(async () => {
    if (!selectedCourse || !reviseBaseline) return;
    if (revisionError) {
      setError(revisionError);
      return;
    }
    if (parsedRevisionEntries.length === 0) {
      setError("The revision has no chapters to apply");
      return;
    }
    setReviseBusy(true);
    const value = await runAction("revise-outline", {
      action: "reviseOutline",
      courseId: selectedCourse.courseId,
      mode: reviseMode,
      baseline: reviseBaseline,
      chapters: revisionDraft.entries,
    });
    if (value === null) {
      // Keep the learner's text and refresh the baseline so the next apply
      // runs against the outline as it is now.
      try {
        const res = await fetch(
          `/api/curriculum/baseline?courseId=${encodeURIComponent(selectedCourse.courseId)}`,
          { cache: "no-store" },
        );
        const data = (await res.json().catch(() => ({}))) as {
          baseline?: string;
          chapters?: NaturalChapter[];
        };
        if (res.ok && data.baseline && Array.isArray(data.chapters)) {
          if (
            data.baseline !== reviseBaseline &&
            Object.keys(reviseRetains).length > 0
          ) {
            setReviseRetains({});
            setReviseRetainsCleared(true);
          }
          setReviseBaseline(data.baseline);
          setReviseChapters(data.chapters);
        }
      } catch {
        // The visible error already explains the failed apply.
      }
      await refreshWorkspace(true);
    }
    setReviseBusy(false);
    if (value !== null) {
      setNotice(
        reviseMode === "append"
          ? `Added ${revisionDraft.created} chapter${revisionDraft.created === 1 ? "" : "s"}.`
          : `Outline updated: ${revisionDraft.created} new, ${revisionDraft.retainedChapterIds.length} kept, ${revisionDraft.removed.length} removed.`,
      );
      closeReviseOutline();
    }
  }, [
    closeReviseOutline,
    parsedRevisionEntries.length,
    revisionDraft,
    revisionError,
    reviseBaseline,
    reviseBusy,
    refreshWorkspace,
    reviseMode,
    reviseRetains,
    runAction,
    selectedCourse,
    setError,
    setNotice,
  ]);

  return {
    resetForCourseSwitch,
    reviseOpen,
    reviseMode,
    reviseText,
    setReviseText: editRevisionText,
    reviseRetainsCleared,
    reviseBaseline,
    reviseChapters,
    revisionError,
    parsedRevision,
    reviseBusy,
    openReviseOutline,
    closeReviseOutline,
    revisionDraft,
    setRevisionRetain,
    applyRevision,
  };
}
