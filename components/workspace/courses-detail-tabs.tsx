"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { NetworkIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/badge";
import type { CourseScope } from "@/src/core";
import type { CoursesWorkspaceModel } from "@/components/workspace/use-courses-workspace";
import { CourseAssignments } from "@/components/workspace/course-assignments";
import { CourseMaterials } from "@/components/workspace/course-materials";
import { CourseResearchWorkspace } from "@/components/workspace/dtudy-course-research";
import {
  OPENING_PROMPT_FAILURE,
  stashOpeningPrompt,
} from "@/components/opening-prompt";
import { WholeCourseDiagnostic } from "@/components/whole-course-diagnostic";

export interface CoursesDetailTabsProps {
  model: CoursesWorkspaceModel;
  selectedCourse: CourseScope;
}

export function CoursesDetailTabs({
  model,
  selectedCourse,
}: CoursesDetailTabsProps) {
  const router = useRouter();
  const {
    configured,
    zeroKeys,
    setNotice,
    setSetupOpen,
    detailTab,
    setDetailTab,
    selectedCourseChapters,
    courseSessions,
    handleContinueSession,
    refreshWorkspace,
    setChapterFilter,
    jumpToChapter,
    updateCourseFields,
  } = model;

  if (detailTab === "assignments") {
    return (
      <CourseAssignments
        course={selectedCourse}
        chapters={selectedCourseChapters}
        onChanged={() => refreshWorkspace(true)}
        onOpenMaterials={() => setDetailTab("materials")}
      />
    );
  }

  if (detailTab === "materials") {
    return (
      <CourseMaterials
        course={selectedCourse}
        onSave={(patch) => updateCourseFields(selectedCourse.courseId, patch)}
      />
    );
  }

  if (detailTab === "research") {
    return (
      <CourseResearchWorkspace
        key={selectedCourse.courseId}
        courseId={selectedCourse.courseId}
        onChanged={() => void refreshWorkspace(true)}
        onOpenChapter={(chapterId) => {
          void refreshWorkspace(true).then(() => {
            setDetailTab("outline");
            setChapterFilter("all");
            jumpToChapter(chapterId);
          });
        }}
      />
    );
  }

  if (detailTab === "sessions") {
    return (
      <div data-testid="course-sessions-tab" className="flex flex-col gap-2">
        {courseSessions.length === 0 ? (
          <div className="rounded-card border border-border-subtle bg-surface-elevated p-6 text-center text-xs text-muted-foreground">
            No sessions belong to this course yet. Start one from a chapter in
            the outline.
          </div>
        ) : (
          <ul className="flex flex-col divide-y divide-border-subtle">
            {courseSessions.map((session) => {
              const chapter = session.learningContext?.chapterId
                ? selectedCourseChapters.find(
                    (candidate) =>
                      candidate.chapterId ===
                      session.learningContext?.chapterId,
                  )
                : undefined;
              const chapterRemoved =
                Boolean(session.learningContext?.chapterId) && !chapter;
              return (
                <li
                  key={session.id}
                  data-testid={`course-session-${session.id}`}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-ink-primary">
                      {session.title}
                    </p>
                    <p className="truncate text-xs text-ink-tertiary">
                      {session.kind === "practice" ? "Practice" : "Teaching"}
                      {" · "}
                      {chapter
                        ? chapter.title
                        : chapterRemoved
                          ? "Original chapter removed"
                          : "Whole course"}
                      {" · "}
                      <span className="tabular-nums">
                        {session.updatedAt.slice(0, 10)}
                      </span>
                    </p>
                  </div>
                  {session.completedAt ? (
                    <StatusDot tone="success" label="Finished" />
                  ) : (
                    <StatusDot tone="info" label="Open" />
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid={`course-session-open-${session.id}`}
                    onClick={() => handleContinueSession(session.id)}
                  >
                    {session.completedAt ? "Open" : "Continue"}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    );
  }

  if (detailTab === "knowledge") {
    return (
      <div data-testid="course-knowledge-tab" className="flex flex-col gap-3">
        <div className="flex flex-col items-start gap-3 rounded-card border border-border-subtle bg-surface-elevated p-6">
          <p className="text-sm text-ink-primary">
            {selectedCourseChapters.reduce(
              (total, chapter) => total + chapter.nodeIds.length,
              0,
            )}{" "}
            concepts are linked to this course&apos;s chapters.
          </p>
          <Button asChild size="sm" variant="outline">
            <Link
              href={`/graph?course=${encodeURIComponent(selectedCourse.courseId)}`}
            >
              <NetworkIcon className="size-3.5" />
              Open the graph
            </Link>
          </Button>
        </div>
        <WholeCourseDiagnostic
          courseId={selectedCourse.courseId}
          embedded
          configured={configured && !zeroKeys}
          onOpenSetup={() => setSetupOpen(true)}
          onOpenSession={(session) => {
            if (
              session.openingPrompt &&
              !stashOpeningPrompt(session.chatId, session.openingPrompt, false)
            ) {
              setNotice(OPENING_PROMPT_FAILURE);
              return;
            }
            router.push(`/chat/${session.chatId}`);
          }}
        />
      </div>
    );
  }

  return null;
}
