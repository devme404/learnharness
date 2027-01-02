"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type {
  CourseScope,
  CurriculumOverviewData,
  NaturalChapter,
} from "@/src/core";
import {
  chapterReferences,
  chaptersOf,
  firstIncompleteChapterOf,
  type ChapterEditDraft,
  type ChapterFilter,
} from "@/components/workspace/courses-workspace-helpers";

interface ChapterGroupEntry {
  group: { key: string; title: string | null; chapters: NaturalChapter[] };
  groupIndex: number;
}

export interface UseChapterCrudDeps {
  curriculum: CurriculumOverviewData | null;
  chapters: NaturalChapter[];
  selectedCourse: CourseScope | null;
  selectedCourseChapters: NaturalChapter[];
  selectedCourseGroups: ChapterGroupEntry[];
  selectedCurrentChapter: NaturalChapter | null;
  explicitChapterId: string | null;
  notFoundChapterId: string | null;
  runAction: <T>(
    key: string,
    body: Record<string, unknown>,
  ) => Promise<T | null>;
  setError: Dispatch<SetStateAction<string | null>>;
  setNotice: (text: string | null) => void;
  showNoticeAction: (text: string, label: string, run: () => void) => void;
}

export function useChapterCrud({
  curriculum,
  chapters,
  selectedCourse,
  selectedCourseChapters,
  selectedCourseGroups,
  selectedCurrentChapter,
  explicitChapterId,
  notFoundChapterId,
  runAction,
  setError,
  setNotice,
  showNoticeAction,
}: UseChapterCrudDeps) {
  const lastLocatedKeyRef = useRef<string | null>(null);
  const [collapsedChapterGroups, setCollapsedChapterGroups] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [showCompleted, setShowCompleted] = useState(false);
  const [chapterFilter, setChapterFilter] = useState<ChapterFilter>("all");
  const [pendingScrollChapterId, setPendingScrollChapterId] = useState<
    string | null
  >(null);
  const [locatedChapterId, setLocatedChapterId] = useState<string | null>(null);

  const [editingChapterId, setEditingChapterId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<ChapterEditDraft>({
    title: "",
    groupTitle: "",
    keyPoints: "",
    targetDate: "",
  });
  const [addingChapter, setAddingChapter] = useState(false);
  const [newChapterTitle, setNewChapterTitle] = useState("");
  const [newChapterGroup, setNewChapterGroup] = useState("");
  const [pendingDelete, setPendingDelete] = useState<NaturalChapter | null>(
    null,
  );

  const resetForCourseSwitch = useCallback(() => {
    setEditingChapterId(null);
    setPendingDelete(null);
    setChapterFilter("all");
    setPendingScrollChapterId(null);
    setLocatedChapterId(null);
    lastLocatedKeyRef.current = null;
  }, []);

  // Deep links and the chapter spine reveal the exact row, even when it is a
  // completed chapter hidden behind “Show completed” or inside a collapsed
  // module. Once per link/page target; manual filters are preserved afterwards.
  useEffect(() => {
    if (!explicitChapterId || notFoundChapterId || !selectedCourse) {
      if (!explicitChapterId) lastLocatedKeyRef.current = null;
      return;
    }
    const key = `${selectedCourse.courseId}:${explicitChapterId}`;
    if (lastLocatedKeyRef.current === key) return;
    const chapter = selectedCourseChapters.find(
      (candidate) => candidate.chapterId === explicitChapterId,
    );
    if (!chapter) return;
    const groupEntry = selectedCourseGroups.find((entry) =>
      entry.group.chapters.some(
        (candidate) => candidate.chapterId === explicitChapterId,
      ),
    );
    if (chapter.completedAt && !showCompleted) {
      setShowCompleted(true);
      return;
    }
    if (groupEntry && collapsedChapterGroups.has(groupEntry.group.key)) {
      setCollapsedChapterGroups((prev) => {
        const next = new Set(prev);
        next.delete(groupEntry.group.key);
        return next;
      });
      return;
    }
    if (chapterFilter !== "all") {
      setChapterFilter("all");
      return;
    }
    lastLocatedKeyRef.current = key;
    setPendingScrollChapterId(explicitChapterId);
  }, [
    chapterFilter,
    collapsedChapterGroups,
    explicitChapterId,
    notFoundChapterId,
    selectedCourse,
    selectedCourseChapters,
    selectedCourseGroups,
    showCompleted,
  ]);

  useEffect(() => {
    if (!pendingScrollChapterId) return;
    const chapter = selectedCourseChapters.find(
      (candidate) => candidate.chapterId === pendingScrollChapterId,
    );
    if (!chapter) {
      setPendingScrollChapterId(null);
      return;
    }
    const groupEntry = selectedCourseGroups.find((entry) =>
      entry.group.chapters.some(
        (candidate) => candidate.chapterId === pendingScrollChapterId,
      ),
    );
    if (chapter.completedAt && !showCompleted) {
      setShowCompleted(true);
      return;
    }
    if (groupEntry && collapsedChapterGroups.has(groupEntry.group.key)) {
      setCollapsedChapterGroups((prev) => {
        const next = new Set(prev);
        next.delete(groupEntry.group.key);
        return next;
      });
      return;
    }
    const scroll = () => {
      setLocatedChapterId(pendingScrollChapterId);
      document
        .querySelector(
          `[data-testid="workspace-chapter-${pendingScrollChapterId}"]`,
        )
        ?.scrollIntoView?.({ block: "center" });
      setPendingScrollChapterId(null);
    };
    if (typeof requestAnimationFrame === "function") {
      const handle = requestAnimationFrame(scroll);
      return () => cancelAnimationFrame(handle);
    }
    const handle = setTimeout(scroll, 0);
    return () => clearTimeout(handle);
  }, [
    collapsedChapterGroups,
    pendingScrollChapterId,
    selectedCourseChapters,
    selectedCourseGroups,
    showCompleted,
  ]);

  const toggleChapterGroup = useCallback((key: string) => {
    setCollapsedChapterGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleShowCompleted = useCallback(
    () => setShowCompleted((prev) => !prev),
    [],
  );

  const openChapterEditor = useCallback((chapter: NaturalChapter) => {
    setEditingChapterId(chapter.chapterId);
    setEditDraft({
      title: chapter.title,
      groupTitle: chapter.groupTitle ?? "",
      keyPoints: (chapter.keyPoints ?? []).join("\n"),
      targetDate: chapter.targetDate?.slice(0, 10) ?? "",
    });
  }, []);

  const closeChapterEditor = useCallback(() => setEditingChapterId(null), []);

  const saveChapterEditor = useCallback(
    async (courseId: string, chapterId: string) => {
      if (!editDraft.title.trim()) {
        setError("A chapter needs a title");
        return;
      }
      const value = await runAction("edit:" + chapterId, {
        action: "editChapter",
        courseId,
        chapterId,
        title: editDraft.title.trim(),
        groupTitle: editDraft.groupTitle.trim()
          ? editDraft.groupTitle.trim()
          : null,
        keyPoints: editDraft.keyPoints
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
        targetDate: editDraft.targetDate.trim()
          ? editDraft.targetDate.trim()
          : null,
      });
      if (value !== null) setEditingChapterId(null);
    },
    [editDraft, runAction, setError],
  );

  const addChapter = useCallback(
    async (courseId: string) => {
      const title = newChapterTitle.trim();
      if (!title) return;
      const value = await runAction("add-chapter", {
        action: "addChapter",
        courseId,
        title,
        ...(newChapterGroup.trim()
          ? { groupTitle: newChapterGroup.trim() }
          : {}),
      });
      if (value !== null) {
        setNewChapterTitle("");
        setAddingChapter(false);
        setNotice(`Added "${title}".`);
      }
    },
    [newChapterGroup, newChapterTitle, runAction, setNotice],
  );

  const moveChapter = useCallback(
    async (course: CourseScope, chapter: NaturalChapter, direction: -1 | 1) => {
      const own = chaptersOf(chapters, course.courseId);
      const index = own.findIndex((ch) => ch.chapterId === chapter.chapterId);
      const target = own[index + direction];
      if (index < 0 || !target) return;
      const reordered = [...own];
      reordered.splice(index, 1);
      reordered.splice(index + direction, 0, chapter);
      const groupTitle = target.groupTitle ?? null;
      await runAction("move:" + chapter.chapterId, {
        action: "reorderChapters",
        courseId: course.courseId,
        chapterIds: reordered.map((ch) => ch.chapterId),
        movedChapterId: chapter.chapterId,
        groupTitle,
      });
    },
    [chapters, runAction],
  );

  const setCurrentChapter = useCallback(
    async (courseId: string, chapterId: string | null) => {
      return runAction("current:" + (chapterId ?? "clear"), {
        action: "setCurrentChapter",
        courseId,
        chapterId,
      });
    },
    [runAction],
  );

  const startFirstChapter = useCallback(
    async (course: CourseScope) => {
      const next = firstIncompleteChapterOf(chapters, course.courseId);
      if (!next) return;
      const value = await setCurrentChapter(course.courseId, next.chapterId);
      if (value !== null) setPendingScrollChapterId(next.chapterId);
    },
    [chapters, setCurrentChapter],
  );

  const jumpToChapter = useCallback((chapterId: string) => {
    setPendingScrollChapterId(chapterId);
  }, []);

  const jumpToCurrentChapter = useCallback(() => {
    if (!selectedCurrentChapter) return;
    setPendingScrollChapterId(selectedCurrentChapter.chapterId);
  }, [selectedCurrentChapter]);

  const setChapterCompleted = useCallback(
    async (course: CourseScope, chapter: NaturalChapter, completed: boolean) =>
      runAction<{ chapter: NaturalChapter; courseId: string }>(
        "complete:" + chapter.chapterId,
        {
          action: "completeChapter",
          courseId: course.courseId,
          chapterId: chapter.chapterId,
          completed,
        },
      ),
    [runAction],
  );

  const toggleComplete = useCallback(
    async (course: CourseScope, chapter: NaturalChapter) => {
      const completed = !chapter.completedAt;
      const value = await setChapterCompleted(course, chapter, completed);
      if (value === null) return;
      if (completed) {
        const message = showCompleted
          ? `Marked "${chapter.title}" done.`
          : `Marked "${chapter.title}" done. Hidden under Show completed.`;
        showNoticeAction(message, "Undo", () => {
          void setChapterCompleted(course, chapter, false).then((restored) => {
            if (restored !== null) {
              setNotice(`Restored "${chapter.title}" to the outline.`);
            }
          });
        });
      } else {
        setNotice(`Restored "${chapter.title}" to the outline.`);
      }
    },
    [setChapterCompleted, setNotice, showCompleted, showNoticeAction],
  );

  const completeAndAdvance = useCallback(
    async (course: CourseScope, chapter: NaturalChapter) => {
      const value = await runAction<{ currentChapterId: string | null }>(
        "advance:" + chapter.chapterId,
        {
          action: "completeAndAdvance",
          courseId: course.courseId,
          chapterId: chapter.chapterId,
        },
      );
      if (value === null) return;
      const remaining = chaptersOf(chapters, course.courseId).filter(
        (ch) => ch.chapterId !== chapter.chapterId && !ch.completedAt,
      );
      if (!value.currentChapterId && remaining.length === 0) {
        setNotice(
          "Outline complete. Mark another chapter current whenever you come back.",
        );
      } else {
        const message = showCompleted
          ? `Marked "${chapter.title}" done.`
          : `Marked "${chapter.title}" done. Hidden under Show completed.`;
        showNoticeAction(message, "Undo", () => {
          void setChapterCompleted(course, chapter, false).then((restored) => {
            if (restored !== null) {
              setNotice(`Restored "${chapter.title}" to the outline.`);
            }
          });
        });
      }
    },
    [
      chapters,
      runAction,
      setChapterCompleted,
      setNotice,
      showCompleted,
      showNoticeAction,
    ],
  );

  const confirmDeleteChapter = useCallback(async () => {
    if (!pendingDelete || !selectedCourse) return;
    const value = await runAction("delete:" + pendingDelete.chapterId, {
      action: "deleteChapter",
      courseId: selectedCourse.courseId,
      chapterId: pendingDelete.chapterId,
    });
    if (value !== null) {
      setPendingDelete(null);
      setNotice("Chapter removed from the outline.");
    }
  }, [pendingDelete, runAction, selectedCourse, setNotice]);

  const pendingDeleteReferences = useMemo(
    () =>
      pendingDelete
        ? chapterReferences(curriculum, selectedCourse, pendingDelete.chapterId)
        : { milestones: [], prerequisites: [], isCurrent: false },
    [curriculum, pendingDelete, selectedCourse],
  );

  return {
    resetForCourseSwitch,
    locatedChapterId,
    editingChapterId,
    editDraft,
    setEditDraft,
    openChapterEditor,
    closeChapterEditor,
    saveChapterEditor,
    addingChapter,
    setAddingChapter,
    newChapterTitle,
    setNewChapterTitle,
    newChapterGroup,
    setNewChapterGroup,
    addChapter,
    moveChapter,
    setCurrentChapter,
    startFirstChapter,
    jumpToChapter,
    jumpToCurrentChapter,
    toggleComplete,
    completeAndAdvance,
    pendingDelete,
    setPendingDelete,
    pendingDeleteReferences,
    confirmDeleteChapter,
    showCompleted,
    toggleShowCompleted,
    chapterFilter,
    setChapterFilter,
    collapsedChapterGroups,
    toggleChapterGroup,
  };
}
