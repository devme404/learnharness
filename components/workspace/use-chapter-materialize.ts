"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  creationModelIdentity,
  creationModelUnavailable,
  openModelPicker,
  type useModelSetup,
} from "@/components/setup-cta";
import { SessionStarter } from "@/components/start-session";
import { launchChapterSprint } from "@/components/dtudy-sprint";
import type {
  ChatListItem,
  CourseScope,
  NaturalChapter,
} from "@/src/core";
import {
  canMaterializeChapter,
  chapterMaterializeSource,
  emptyBatchMaterializeState,
  type BatchMaterializeOutcome,
  type BatchMaterializeState,
} from "@/components/workspace/courses-workspace-helpers";

type ModelCatalog = ReturnType<typeof useModelSetup>["catalog"];

export interface UseChapterMaterializeDeps {
  router: AppRouterInstance;
  catalog: ModelCatalog;
  configured: boolean;
  zeroKeys: boolean;
  selectedCourseChapters: NaturalChapter[];
  resumableSession: (chapterId: string | undefined) => ChatListItem | null;
  refreshWorkspace: (preserveError?: boolean) => Promise<void>;
  setError: Dispatch<SetStateAction<string | null>>;
}

export function useChapterMaterialize({
  router,
  catalog,
  configured,
  zeroKeys,
  selectedCourseChapters,
  resumableSession,
  refreshWorkspace,
  setError,
}: UseChapterMaterializeDeps) {
  const starterRef = useRef(new SessionStarter());
  const materializeFormRef = useRef<HTMLDivElement | null>(null);
  const materializeFeedbackRef = useRef<HTMLParagraphElement | null>(null);
  const [startingChapterId, setStartingChapterId] = useState<string | null>(
    null,
  );
  const [setupOpen, setSetupOpen] = useState(false);
  const [negotiateOpen, setNegotiateOpen] = useState(false);
  const [expandedChapterId, setExpandedChapterId] = useState<string | null>(
    null,
  );
  const [sourceText, setSourceText] = useState("");
  const [deterministic, setDeterministic] = useState(true);
  const [materializing, setMaterializing] = useState(false);
  const [materializeFeedback, setMaterializeFeedback] = useState<{
    chapterId: string;
    kind: "ok" | "error";
    text: string;
  } | null>(null);
  const [selectedMaterializeIds, setSelectedMaterializeIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [materializeAnchorId, setMaterializeAnchorId] = useState<string | null>(
    null,
  );
  const [batchMaterialize, setBatchMaterialize] =
    useState<BatchMaterializeState>(emptyBatchMaterializeState);

  const resetForCourseSwitch = useCallback(() => {
    setMaterializeFeedback(null);
    setSelectedMaterializeIds(new Set());
    setMaterializeAnchorId(null);
    setBatchMaterialize(emptyBatchMaterializeState());
  }, []);

  useEffect(() => {
    setSelectedMaterializeIds((prev) => {
      const next = new Set(
        [...prev].filter((chapterId) => {
          const chapter = selectedCourseChapters.find(
            (candidate) => candidate.chapterId === chapterId,
          );
          return chapter ? canMaterializeChapter(chapter) : false;
        }),
      );
      return next.size === prev.size ? prev : next;
    });
    setMaterializeAnchorId((prev) =>
      prev &&
      selectedCourseChapters.some(
        (candidate) =>
          candidate.chapterId === prev && canMaterializeChapter(candidate),
      )
        ? prev
        : null,
    );
  }, [selectedCourseChapters]);

  useEffect(() => {
    if (!expandedChapterId) return;
    const form = materializeFormRef.current;
    if (!form) return;
    form.scrollIntoView?.({ block: "nearest" });
    form
      .querySelector<HTMLTextAreaElement>("textarea")
      ?.focus?.({ preventScroll: true });
  }, [expandedChapterId]);

  useEffect(() => {
    if (!materializeFeedback) return;
    materializeFeedbackRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [materializeFeedback]);

  const handleContinueSession = useCallback(
    (chatId: string) => {
      router.push(`/chat/${chatId}`);
    },
    [router],
  );

  const handleStudyChapter = useCallback(
    async (course: CourseScope, chapter: NaturalChapter) => {
      if (startingChapterId) return;
      const existing = resumableSession(chapter.chapterId);
      if (existing) {
        // Continue reads the saved session; it never posts a new message.
        router.push(`/chat/${existing.id}`);
        return;
      }
      if (catalog && (!configured || zeroKeys)) {
        setSetupOpen(true);
        return;
      }
      if (creationModelUnavailable(catalog, "teach")) {
        openModelPicker();
        return;
      }

      setStartingChapterId(chapter.chapterId);
      setError(null);
      const courseLabel = course.title ?? course.courseId;
      const promptTitle = `Study ${courseLabel}: ${chapter.title}`;
      try {
        const target = await starterRef.current.start(
          {
            title: promptTitle,
            learningContext: {
              courseId: course.courseId,
              chapterId: chapter.chapterId,
            },
          },
          fetch,
          creationModelIdentity(catalog, "teach"),
        );
        router.push(target);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Could not start a session",
        );
      } finally {
        setStartingChapterId(null);
      }
    },
    [
      catalog,
      configured,
      resumableSession,
      router,
      setError,
      startingChapterId,
      zeroKeys,
    ],
  );

  const handleSprintChapter = useCallback(
    async (
      course: CourseScope,
      chapter: NaturalChapter,
      targetNodeIds?: ReadonlyArray<string>,
    ) => {
      if (startingChapterId) return;
      if (catalog && (!configured || zeroKeys)) {
        setSetupOpen(true);
        return;
      }
      if (creationModelUnavailable(catalog, "teach")) {
        openModelPicker();
        return;
      }

      setStartingChapterId(chapter.chapterId);
      setError(null);
      try {
        const target = await launchChapterSprint({
          courseId: course.courseId,
          chapterId: chapter.chapterId,
          targetNodeIds,
        });
        router.push(target);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Could not start a sprint session",
        );
      } finally {
        setStartingChapterId(null);
      }
    },
    [catalog, configured, router, setError, startingChapterId, zeroKeys],
  );

  const handlePracticeChapter = useCallback(
    async (course: CourseScope, chapter: NaturalChapter) => {
      if (startingChapterId) return;
      if (catalog && (!configured || zeroKeys)) {
        setSetupOpen(true);
        return;
      }
      if (creationModelUnavailable(catalog, "practice")) {
        openModelPicker();
        return;
      }
      setStartingChapterId(chapter.chapterId);
      setError(null);
      const promptTitle = `Practice: ${chapter.title}`;
      try {
        const target = await starterRef.current.start(
          {
            title: promptTitle,
            kind: "practice",
            learningContext: {
              courseId: course.courseId,
              chapterId: chapter.chapterId,
            },
          },
          fetch,
          creationModelIdentity(catalog, "practice"),
        );
        router.push(target);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Could not start a practice session",
        );
      } finally {
        setStartingChapterId(null);
      }
    },
    [catalog, configured, router, setError, startingChapterId, zeroKeys],
  );

  const toggleMaterializePanel = useCallback(
    (chapter: NaturalChapter) => {
      if (expandedChapterId === chapter.chapterId) {
        setExpandedChapterId(null);
        return;
      }
      setExpandedChapterId(chapter.chapterId);
      setMaterializeFeedback(null);
      setSourceText(chapterMaterializeSource(chapter));
    },
    [expandedChapterId],
  );

  const toggleMaterializeSelection = useCallback(
    (
      chapter: NaturalChapter,
      options: { shiftKey?: boolean } = {},
    ) => {
      if (materializing || batchMaterialize.running) return;
      if (!canMaterializeChapter(chapter)) return;
      const anchorIndex = materializeAnchorId
        ? selectedCourseChapters.findIndex(
            (candidate) => candidate.chapterId === materializeAnchorId,
          )
        : -1;
      const chapterIndex = selectedCourseChapters.findIndex(
        (candidate) => candidate.chapterId === chapter.chapterId,
      );
      if (options.shiftKey && anchorIndex >= 0 && chapterIndex >= 0) {
        const [start, end] =
          anchorIndex < chapterIndex
            ? [anchorIndex, chapterIndex]
            : [chapterIndex, anchorIndex];
        setSelectedMaterializeIds((prev) => {
          const next = new Set(prev);
          for (const candidate of selectedCourseChapters.slice(
            start,
            end + 1,
          )) {
            if (canMaterializeChapter(candidate)) {
              next.add(candidate.chapterId);
            }
          }
          return next;
        });
        return;
      }
      setSelectedMaterializeIds((prev) => {
        const next = new Set(prev);
        if (next.has(chapter.chapterId)) next.delete(chapter.chapterId);
        else next.add(chapter.chapterId);
        return next;
      });
      setMaterializeAnchorId(chapter.chapterId);
    },
    [
      batchMaterialize.running,
      materializeAnchorId,
      materializing,
      selectedCourseChapters,
    ],
  );

  const clearMaterializeSelection = useCallback(() => {
    if (materializing || batchMaterialize.running) return;
    setSelectedMaterializeIds(new Set());
    setMaterializeAnchorId(null);
    setBatchMaterialize(emptyBatchMaterializeState());
  }, [batchMaterialize.running, materializing]);

  const requestChapterMaterialize = useCallback(
    async (
      chapter: NaturalChapter,
      sourceTextInput: string,
      useDeterministic: boolean,
    ): Promise<
      | {
          stale: true;
          staleReason?: string;
          createdCount: 0;
          linkedCount: 0;
        }
      | {
          stale: false;
          createdCount: number;
          linkedCount: number;
        }
    > => {
      const trimmed = sourceTextInput.trim();
      const res = await fetch("/api/maintenance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "run",
          kind: "chapter_materialize",
          chapterId: chapter.chapterId,
          sourceText: trimmed,
          ...(useDeterministic ? { deterministic: true } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        result?: {
          addedNodeIds?: string[];
          linkedNodeIds?: string[];
          stale?: boolean;
          staleReason?: string;
        };
      };
      if (!res.ok) {
        throw new Error(
          data.error || `Materialization failed (${res.status})`,
        );
      }
      if (data.result?.stale) {
        return {
          stale: true,
          ...(data.result.staleReason
            ? { staleReason: data.result.staleReason }
            : {}),
          createdCount: 0,
          linkedCount: 0,
        };
      }
      return {
        stale: false,
        createdCount: data.result?.addedNodeIds?.length ?? 0,
        linkedCount: data.result?.linkedNodeIds?.length ?? 0,
      };
    },
    [],
  );

  const handleMaterialize = useCallback(
    async (chapter: NaturalChapter) => {
      const trimmed = sourceText.trim();
      if (!trimmed || materializing) return;
      // The deterministic parser is offline; only a model-backed extraction
      // needs the model setup.
      if (!deterministic && catalog && (!configured || zeroKeys)) {
        setSetupOpen(true);
        return;
      }
      setMaterializing(true);
      setError(null);
      setMaterializeFeedback(null);
      try {
        const result = await requestChapterMaterialize(
          chapter,
          trimmed,
          deterministic,
        );
        if (result.stale) {
          setMaterializeFeedback({
            chapterId: chapter.chapterId,
            kind: "error",
            text:
              result.staleReason ??
              "The chapter changed while concepts were extracted. Review the outline and run it again.",
          });
          await refreshWorkspace();
          return;
        }
        setMaterializeFeedback({
          chapterId: chapter.chapterId,
          kind: "ok",
          text: `Extracted concepts for "${chapter.title}" (${result.createdCount} created, ${result.linkedCount} linked).`,
        });
        setExpandedChapterId(null);
        setSourceText("");
        await refreshWorkspace();
      } catch (err) {
        setMaterializeFeedback({
          chapterId: chapter.chapterId,
          kind: "error",
          text:
            err instanceof Error
              ? err.message
              : "Failed to materialize chapter",
        });
      } finally {
        setMaterializing(false);
      }
    },
    [
      catalog,
      configured,
      deterministic,
      materializing,
      refreshWorkspace,
      requestChapterMaterialize,
      setError,
      sourceText,
      zeroKeys,
    ],
  );

  const handleMaterializeSelected = useCallback(async () => {
    if (materializing || batchMaterialize.running) return;
    const selected = selectedCourseChapters.filter(
      (chapter) =>
        selectedMaterializeIds.has(chapter.chapterId) &&
        canMaterializeChapter(chapter),
    );
    if (selected.length === 0) return;
    if (catalog && (!configured || zeroKeys)) {
      setSetupOpen(true);
      return;
    }

    const initialOutcomes: Record<string, BatchMaterializeOutcome> = {};
    for (const chapter of selected) {
      initialOutcomes[chapter.chapterId] = {
        status: "queued",
        text: "Waiting for serial extraction.",
      };
    }
    const missingSource = selected.find(
      (chapter) => chapterMaterializeSource(chapter).length === 0,
    );
    if (missingSource) {
      setBatchMaterialize({
        running: false,
        currentChapterId: null,
        total: selected.length,
        completed: 0,
        failureMessage: `Stopped before extraction: "${missingSource.title}" has no key points to parse.`,
        outcomes: {
          ...initialOutcomes,
          [missingSource.chapterId]: {
            status: "failed",
            text: "No learning source: add key points to this chapter before running the batch.",
          },
        },
      });
      return;
    }

    setMaterializing(true);
    setError(null);
    setMaterializeFeedback(null);
    setBatchMaterialize({
      running: true,
      currentChapterId: null,
      total: selected.length,
      completed: 0,
      failureMessage: null,
      outcomes: initialOutcomes,
    });

    let completed = 0;
    try {
      for (const chapter of selected) {
        setBatchMaterialize((prev) => ({
          ...prev,
          currentChapterId: chapter.chapterId,
          outcomes: {
            ...prev.outcomes,
            [chapter.chapterId]: {
              status: "running",
              text: `Extracting "${chapter.title}"…`,
            },
          },
        }));
        try {
          const result = await requestChapterMaterialize(
            chapter,
            chapterMaterializeSource(chapter),
            false,
          );
          if (result.stale) {
            throw new Error(
              result.staleReason ??
                "The chapter changed while concepts were extracted. Review the outline and run it again.",
            );
          }
          completed += 1;
          setBatchMaterialize((prev) => ({
            ...prev,
            completed,
            currentChapterId: null,
            outcomes: {
              ...prev.outcomes,
              [chapter.chapterId]: {
                status: "succeeded",
                text: `Extracted "${chapter.title}" (${result.createdCount} created, ${result.linkedCount} linked).`,
              },
            },
          }));
          await refreshWorkspace(true);
        } catch (err) {
          const message =
            err instanceof Error
              ? err.message
              : "Failed to materialize chapter";
          setBatchMaterialize((prev) => ({
            ...prev,
            running: false,
            currentChapterId: null,
            failureMessage: `Stopped at "${chapter.title}": ${message}`,
            outcomes: {
              ...prev.outcomes,
              [chapter.chapterId]: { status: "failed", text: message },
            },
          }));
          return;
        }
      }
      setBatchMaterialize((prev) => ({
        ...prev,
        running: false,
        currentChapterId: null,
      }));
    } finally {
      setMaterializing(false);
    }
  }, [
    batchMaterialize.running,
    catalog,
    configured,
    materializing,
    refreshWorkspace,
    requestChapterMaterialize,
    selectedCourseChapters,
    selectedMaterializeIds,
    setError,
    zeroKeys,
  ]);

  return {
    resetForCourseSwitch,
    startingChapterId,
    handleContinueSession,
    handleStudyChapter,
    handleSprintChapter,
    handlePracticeChapter,
    setupOpen,
    setSetupOpen,
    negotiateOpen,
    setNegotiateOpen,
    expandedChapterId,
    setExpandedChapterId,
    toggleMaterializePanel,
    materializeFormRef,
    materializeFeedbackRef,
    sourceText,
    setSourceText,
    deterministic,
    setDeterministic,
    materializing,
    setMaterializing,
    materializeFeedback,
    setMaterializeFeedback,
    handleMaterialize,
    selectedMaterializeIds,
    toggleMaterializeSelection,
    clearMaterializeSelection,
    batchMaterialize,
    handleMaterializeSelected,
  };
}
