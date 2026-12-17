"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpenIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PlusIcon,
  RefreshCwIcon,
} from "lucide-react";
import { CoursesImportPanel } from "@/components/workspace/courses-import-panel";
import { CoursesChapterList } from "@/components/workspace/courses-chapter-list";
import { ScheduleNegotiateDrawer } from "@/components/harness/schedule-negotiate-drawer";
import { SetupDialog } from "@/components/setup-dialog";
import { PageHeader } from "@/components/page-header";
import { useSidebarAutoCollapse } from "@/components/sidebar-context";
import { Select } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { courseDisplayTitle } from "@/src/core";
import {
  formatCountdown,
  humanizeId,
  milestoneKindLabel,
  type CourseRailItem,
  type CoursesWorkspaceProps,
  useCoursesWorkspace,
  type CoursesWorkspaceModel,
} from "@/components/workspace/use-courses-workspace";

const LIFECYCLE_LABELS: Record<string, string> = {
  active: "Active",
  planned: "Planned",
  paused: "Paused",
  archived: "Archived",
};

function RailItem({
  item,
  selected,
  onSelect,
}: {
  item: CourseRailItem;
  selected: boolean;
  onSelect: () => void;
}) {
  const { course, completed, total, currentChapter, nextExam, selfPaced } =
    item;
  return (
    <button
      type="button"
      data-testid={`course-rail-${course.courseId}`}
      aria-current={selected ? "page" : undefined}
      onClick={onSelect}
      className={cn(
        "flex w-full flex-col gap-0.5 rounded-control border border-l-2 px-2.5 py-2 text-left transition-colors",
        selected
          ? "border-border-subtle border-l-accent-solid bg-surface-elevated"
          : "border-transparent border-l-transparent hover:bg-surface-hover",
      )}
    >
      <span className="flex items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink-primary">
          {courseDisplayTitle(course) || humanizeId(course.courseId)}
        </span>
        <span className="shrink-0 text-xs tabular-nums text-ink-tertiary">
          {completed}/{total}
        </span>
      </span>
      <span className="truncate text-xs text-ink-secondary">
        {currentChapter
          ? currentChapter.title
          : total > 0 && completed === total
            ? "Outline complete"
            : "No current chapter"}
      </span>
      <span className="truncate text-xs text-ink-tertiary">
        {nextExam
          ? `${milestoneKindLabel(nextExam.kind)} · ${nextExam.title} · ${formatCountdown(nextExam.dueDate).label}`
          : selfPaced
            ? "Self-paced"
            : "No exam scheduled"}
      </span>
    </button>
  );
}

function CourseRail({
  model,
  collapsed,
  onToggle,
}: {
  model: CoursesWorkspaceModel;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const { railGroups, railItems, selectedCourseId, selectCourse } = model;
  return (
    <aside
      data-testid="course-rail"
      data-collapsed={collapsed ? "true" : undefined}
      className={cn(
        "flex shrink-0 flex-col gap-3 border-r border-border-subtle py-4 pr-3",
        collapsed ? "w-12 items-center px-1" : "w-64",
      )}
    >
      <div
        className={cn(
          "flex items-center gap-2",
          collapsed ? "flex-col" : "justify-between",
        )}
      >
        {collapsed ? (
          <span className="text-xs tabular-nums text-ink-tertiary">
            {railItems.length}
          </span>
        ) : (
          <span className="text-xs font-medium tracking-wide text-ink-tertiary">
            Courses
          </span>
        )}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={collapsed ? "Expand course list" : "Collapse course list"}
          data-testid="course-rail-toggle"
          onClick={onToggle}
        >
          {collapsed ? (
            <ChevronRightIcon className="size-3.5" />
          ) : (
            <ChevronLeftIcon className="size-3.5" />
          )}
        </Button>
      </div>
      {collapsed ? null : (
        <>
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pb-4">
            {railGroups.map((group) =>
              group.items.length === 0 ? null : (
                <section key={group.lifecycle} className="flex flex-col gap-1">
                  <h2 className="px-1 text-xs font-medium tracking-wide text-ink-tertiary">
                    {LIFECYCLE_LABELS[group.lifecycle]} · {group.items.length}
                  </h2>
                  {group.items.map((item) => (
                    <RailItem
                      key={item.course.courseId}
                      item={item}
                      selected={item.course.courseId === selectedCourseId}
                      onSelect={() => selectCourse(item.course.courseId)}
                    />
                  ))}
                </section>
              ),
            )}
          </div>
          <Link
            href="/"
            className="mt-auto flex items-center gap-1.5 px-1 text-xs text-ink-tertiary hover:text-ink-secondary"
          >
            <BookOpenIcon className="size-3" />
            Today
          </Link>
        </>
      )}
    </aside>
  );
}

/**
 * The Courses workspace shell. Data/state/handlers live in
 * use-courses-workspace.ts; the create form and the course detail live in
 * their own modules. This file owns the header, the rail, the scroll container
 * and the overlays.
 */
export function CoursesWorkspace(props: CoursesWorkspaceProps) {
  const model = useCoursesWorkspace(props);
  const [viewportWidth, setViewportWidth] = useState(1280);
  useEffect(() => {
    const measure = () => setViewportWidth(window.innerWidth);
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  const sidebarOpen = model.sidebarOpen;
  const availableWidth = Math.max(0, viewportWidth - (sidebarOpen ? 240 : 56));
  const layout =
    availableWidth >= 1200
      ? "wide"
      : availableWidth >= 800
        ? "medium"
        : availableWidth >= 600
          ? "narrow"
          : "compact";
  // The course surface needs the shell's width once it is single-column;
  // this is a temporary collapse, never a persisted user preference.
  useSidebarAutoCollapse(viewportWidth < 928);
  const {
    activeTab,
    setActiveTab,
    courses,
    selectedCourse,
    notFoundCourseId,
    selectCourse,
    loading,
    error,
    notice,
    noticeAction,
    setNotice,
    refreshWorkspace,
    negotiateOpen,
    setNegotiateOpen,
    setupOpen,
    setSetupOpen,
    contentScrollRef,
    railCollapsed,
    setRailCollapsed,
  } = model;

  useEffect(() => {
    // Medium and below use the compact rail by default; wide shows the list.
    if (layout === "wide") setRailCollapsed(false);
    else if (layout === "medium") setRailCollapsed(true);
  }, [layout, setRailCollapsed]);

  const closeRailOverlay = () => {
    setRailCollapsed(true);
    const focusToggle = () =>
      document
        .querySelector<HTMLElement>('[data-testid="course-rail-toggle"]')
        ?.focus();
    if (typeof requestAnimationFrame === "function")
      requestAnimationFrame(focusToggle);
    else setTimeout(focusToggle, 0);
  };

  const switcherCourses = useMemo(
    () =>
      courses.map((course) => ({
        courseId: course.courseId,
        label: courseDisplayTitle(course) || humanizeId(course.courseId),
      })),
    [courses],
  );

  return (
    <div
      data-testid="courses-workspace"
      data-layout={layout}
      data-available-width={Math.round(availableWidth)}
      data-viewport={viewportWidth}
      data-sidebar-open={sidebarOpen ? "true" : "false"}
      className="flex h-dvh min-h-0 min-w-0 flex-col bg-background font-ui text-foreground"
    >
      <PageHeader
        title={layout === "compact" ? undefined : "Courses"}
        children={
          activeTab === "courses" && switcherCourses.length > 0 ? (
            <Select
              data-testid="courses-course-switcher"
              aria-label="Select course"
              value={selectedCourse?.courseId ?? ""}
              onChange={(event) => selectCourse(event.target.value)}
              wrapperClassName={cn(
                "min-w-0 max-w-80 flex-1",
                layout === "wide" && sidebarOpen && !railCollapsed && "sr-only",
              )}
              className="h-7 w-full text-sm text-ink-secondary"
            >
              {switcherCourses.map((course) => (
                <option
                  key={course.courseId}
                  value={course.courseId}
                  data-testid={`workspace-course-${course.courseId}`}
                >
                  {course.label}
                </option>
              ))}
            </Select>
          ) : undefined
        }
        actions={
          activeTab === "new" ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="course-new-toggle"
              onClick={() => setActiveTab("courses")}
            >
              Back to Courses
            </Button>
          ) : courses.length > 0 ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="course-new-toggle"
                onClick={() => setActiveTab("new")}
              >
                <PlusIcon className="size-3.5" />
                <span
                  className={layout === "compact" ? "sr-only" : undefined}
                >
                  New Course
                </span>
              </Button>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label="Refresh courses"
                data-testid="courses-refresh-btn"
                disabled={loading}
                onClick={() => void refreshWorkspace()}
              >
                <RefreshCwIcon
                  className={cn("size-3.5", loading && "animate-spin")}
                />
              </Button>
            </>
          ) : undefined
        }
      />

      <div
        ref={contentScrollRef}
        className="min-h-0 flex-1 overflow-y-auto px-5 md:px-8"
      >
        <div
          className={cn(
            "relative mx-auto flex w-full items-start gap-4 py-4",
            model.detailTab === "materials" ? "max-w-[1600px]" : "max-w-6xl",
          )}
        >
          {activeTab === "courses" &&
            courses.length > 0 &&
            layout !== "narrow" &&
            layout !== "compact" && (
              <div
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  event.preventDefault();
                  closeRailOverlay();
                }}
                className={cn(
                  "sticky top-4 flex max-h-[calc(100dvh-8rem)] min-w-0",
                  layout === "medium" &&
                    !railCollapsed &&
                    "absolute left-0 top-0 z-20 max-h-[calc(100dvh-8rem)] overflow-y-auto bg-background shadow-[var(--shadow-popover)]",
                )}
              >
                <CourseRail
                  model={model}
                  collapsed={railCollapsed}
                  onToggle={() => setRailCollapsed((prev) => !prev)}
                />
              </div>
            )}
          <div className="min-w-0 flex-1">
            {error && (
              <p
                role="alert"
                data-testid="courses-error"
                className="mb-3 rounded-card border border-danger-border bg-danger-subtle px-4 py-2.5 text-xs text-danger-fg"
              >
                {error}
              </p>
            )}
            {notice && (
              <div
                role="status"
                data-testid="courses-notice"
                className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-card border border-border-subtle bg-surface-elevated px-4 py-2 text-xs text-ink-secondary"
              >
                <span className="min-w-0 flex-1">{notice}</span>
                {noticeAction ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    data-testid="courses-notice-action"
                    onClick={() => noticeAction.run()}
                  >
                    {noticeAction.label}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="Dismiss notice"
                  onClick={() => setNotice(null)}
                >
                  ×
                </Button>
              </div>
            )}
            {notFoundCourseId ? (
              <CoursesChapterList model={model} />
            ) : activeTab === "new" ? (
              <CoursesImportPanel model={model} />
            ) : (
              <CoursesChapterList model={model} />
            )}
          </div>
        </div>
      </div>

      <ScheduleNegotiateDrawer
        open={negotiateOpen}
        onClose={() => setNegotiateOpen(false)}
        onApplied={() => void refreshWorkspace()}
      />

      <SetupDialog
        open={setupOpen}
        onClose={() => setSetupOpen(false)}
        onDone={() => setSetupOpen(false)}
      />
    </div>
  );
}
