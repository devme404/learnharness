"use client";

import { CoursesImportPanel } from "@/components/workspace/courses-import-panel";
import { CoursesChapterList } from "@/components/workspace/courses-chapter-list";
import { humanizeId, useCoursesWorkspace, type CoursesWorkspaceProps } from "@/components/workspace/use-courses-workspace";
import { ScheduleNegotiateDrawer } from "@/components/harness/schedule-negotiate-drawer";
import { SetupDialog } from "@/components/setup-dialog";
import { PageHeader } from "@/components/page-header";
import { Select } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { CalendarClockIcon, LayersIcon, PlusIcon, RefreshCwIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * The Courses workspace shell. Data/state/handlers live in
 * use-courses-workspace.ts; the importer and the chapter detail live in
 * their own presentational modules. This file owns the header, the scroll
 * container and the two overlays.
 */
export function CoursesWorkspace(props: CoursesWorkspaceProps) {
	const model = useCoursesWorkspace(props);
	const {
		activeTab,
		setActiveTab,
		courses,
		selectedCourse,
		selectCourse,
		sidebarOpen,
		loading,
		error,
		refreshWorkspace,
		negotiateOpen,
		setNegotiateOpen,
		setupOpen,
		setSetupOpen,
		contentScrollRef,
	} = model;
	return (
		<div
			data-testid="courses-workspace"
			className="flex h-dvh min-h-0 flex-col bg-background font-ui text-foreground"
		>
			<PageHeader
				title="Courses"
				children={
					activeTab === "courses" && courses.length > 0 ? (
						<Select
							data-testid="courses-course-switcher"
							aria-label="Select course"
							value={selectedCourse?.courseId ?? ""}
							onChange={(e) => selectCourse(e.target.value)}
							className={cn("h-7 max-w-80 shrink-0 rounded-control border border-border-subtle bg-surface-elevated px-2 text-sm text-ink-secondary outline-none", sidebarOpen && "md:sr-only")}
						>
							{courses.map((course) => (
								<option
									key={course.courseId}
									value={course.courseId}
									data-testid={`workspace-course-${course.courseId}`}
								>
									{course.title || humanizeId(course.courseId)}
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
						variant={activeTab === "import" ? "secondary" : "outline"}
						data-testid="courses-import-toggle-btn"
						onClick={() => setActiveTab((prev) => (prev === "import" ? "courses" : "import"))}
					>
						{activeTab === "import" ? (
							<>
								<LayersIcon className="size-3.5" />
								Back to Courses
							</>
						) : (
							<>
								<PlusIcon className="size-3.5" />
								Import Syllabus
							</>
						)}
					</Button>
					<Button
						type="button"
						size="sm"
						variant="outline"
						data-testid="courses-negotiate-btn"
						onClick={() => setNegotiateOpen(true)}
					>
						<CalendarClockIcon className="size-3.5" />
						Negotiate Schedule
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

			<div ref={contentScrollRef} className="flex-1 overflow-y-auto px-5 md:px-8">
				<div className="mx-auto flex w-full max-w-6xl flex-col gap-6 py-6">
					{error && (
						<p
							role="alert"
							data-testid="courses-error"
							className="rounded-card border border-destructive/50 bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
						>
							{error}
						</p>
					)}

					{activeTab === "import" ? (
						<CoursesImportPanel model={model} />
					) : (
						<CoursesChapterList model={model} />
					)}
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
