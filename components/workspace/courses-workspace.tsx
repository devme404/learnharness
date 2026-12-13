"use client";

import Link from "next/link";
import { useMemo } from "react";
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
	const { course, completed, total, currentChapter, nextExam, selfPaced } = item;
	return (
		<button
			type="button"
			data-testid={`course-rail-${course.courseId}`}
			aria-current={selected ? "page" : undefined}
			onClick={onSelect}
			className={cn(
				"flex w-full flex-col gap-0.5 rounded-control border px-2.5 py-2 text-left transition-colors",
				selected
					? "border-accent-border bg-surface-elevated"
					: "border-transparent hover:bg-surface-hover",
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
						: selfPaced
							? "Self-paced"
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
	const { railGroups, railItems, selectedCourseId, selectCourse, setActiveTab } = model;
	return (
		<aside
			data-testid="course-rail"
			data-collapsed={collapsed ? "true" : undefined}
			className={cn(
				"flex shrink-0 flex-col gap-3 border-r border-border-subtle py-4 pr-3",
				collapsed ? "w-12 items-center px-1" : "w-64",
			)}
		>
			<div className={cn("flex items-center gap-2", collapsed ? "flex-col" : "justify-between")}>
				{collapsed ? (
					<span className="text-xs tabular-nums text-ink-tertiary">{railItems.length}</span>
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
			{collapsed ? (
				<Button
					type="button"
					size="icon-sm"
					variant="outline"
					aria-label="New course"
					onClick={() => setActiveTab("new")}
				>
					<PlusIcon className="size-3.5" />
				</Button>
			) : (
				<>
					<Button
						type="button"
						size="sm"
						variant="outline"
						data-testid="course-new-btn"
						onClick={() => setActiveTab("new")}
					>
						<PlusIcon className="size-3.5" />
						New Course
					</Button>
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
						href="/today"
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
	const {
		activeTab,
		setActiveTab,
		courses,
		selectedCourse,
		notFoundCourseId,
		selectCourse,
		sidebarOpen,
		loading,
		error,
		notice,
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
			className="flex h-dvh min-h-0 flex-col bg-background font-ui text-foreground"
		>
			<PageHeader
				title="Courses"
				children={
					activeTab === "courses" && switcherCourses.length > 0 ? (
						<Select
							data-testid="courses-course-switcher"
							aria-label="Select course"
							value={selectedCourse?.courseId ?? ""}
							onChange={(event) => selectCourse(event.target.value)}
							wrapperClassName={cn("shrink-0", sidebarOpen && !railCollapsed && "md:sr-only")}
							className="h-7 max-w-80 text-sm text-ink-secondary"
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
					<>
						<Button
							type="button"
							size="sm"
							variant={activeTab === "new" ? "secondary" : "outline"}
							data-testid="course-new-toggle"
							onClick={() => setActiveTab(activeTab === "new" ? "courses" : "new")}
						>
							{activeTab === "new" ? (
								<>Back to Courses</>
							) : (
								<>
									<PlusIcon className="size-3.5" />
									New Course
								</>
							)}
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
							<RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
						</Button>
					</>
				}
			/>

			<div ref={contentScrollRef} className="min-h-0 flex-1 overflow-y-auto px-5 md:px-8">
				<div className="mx-auto flex w-full max-w-6xl items-start gap-4 py-4">
					{activeTab === "courses" && (
						<div className="sticky top-4 hidden max-h-[calc(100dvh-8rem)] lg:flex">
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
								className="mb-3 flex items-center justify-between gap-2 rounded-card border border-border-subtle bg-surface-elevated px-4 py-2 text-xs text-ink-secondary"
							>
								<span>{notice}</span>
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
