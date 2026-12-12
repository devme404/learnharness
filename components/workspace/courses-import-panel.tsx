"use client";

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
	BookOpenIcon,
	CalendarClockIcon,
	CheckCircle2Icon,
	ChevronDownIcon,
	ChevronRightIcon,
	FileTextIcon,
	FileUpIcon,
	LayersIcon,
	PlayIcon,
	PlusIcon,
	RefreshCwIcon,
	SparklesIcon,
	Trash2Icon,
} from "lucide-react";
import type { CurriculumOverviewData } from "@/components/harness/curriculum-manager-drawer";
import { ScheduleNegotiateDrawer } from "@/components/harness/schedule-negotiate-drawer";
import { SyllabusPromptHelper } from "@/components/harness/syllabus-prompt-helper";
import { useNotifyHub } from "@/components/server-events";
import { useAppearance } from "@/components/settings/appearance";
import {
	openModelPicker,
	selectedModelUnavailable,
	useModelSetup,
} from "@/components/setup-cta";
import { SetupDialog } from "@/components/setup-dialog";
import { SessionStarter } from "@/components/start-session";
import { PageHeader } from "@/components/page-header";
import { useSidebar } from "@/components/sidebar";
import { Select } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { StatusDot } from "@/components/ui/badge";
import { ProgressBar } from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import { groupChapters } from "@/src/core";
import type {
	CourseScope,
	MaterializationStatus,
	Milestone,
	MilestoneForecast,
	NaturalChapter,
} from "@/src/core";

export interface CoursesWorkspaceProps {
	initialCurriculum?: CurriculumOverviewData | null;
	initialTab?: "courses" | "import";
	initialCourseId?: string | null;
	initialConfigured?: boolean;
}

interface DraftMilestone {
	title: string;
	dueDate: string;
	kind: "exam" | "homework" | "project" | "checkpoint" | "quiz" | "assignment";
}

interface ImportSummary {
	courseId?: string;
	courseTitle: string;
	chapterCount: number;
	milestoneCount: number;
	chapterTitles: string[];
}

import type { CoursesWorkspaceModel } from "./use-courses-workspace";
import { formatFileSize, isPdfFile, milestoneKindLabel } from "./use-courses-workspace";

/** Syllabus importer tab (C5 split): the same form and handlers, driven by
 *  the workspace model; the caller owns the surrounding page. */
export function CoursesImportPanel({ model }: { model: CoursesWorkspaceModel }) {
	const {
		telemetryMode,
		sidebarOpen,
		catalog,
		configured,
		zeroKeys,
		curriculum,
		forecasts,
		activeTab,
		setActiveTab,
		selectedCourseId,
		setSelectedCourseId,
		loading,
		error,
		contentScrollRef,
		materializeFormRef,
		materializeFeedbackRef,
		startingChapterId,
		setupOpen,
		setSetupOpen,
		negotiateOpen,
		setNegotiateOpen,
		expandedChapterId,
		setExpandedChapterId,
		collapsedChapterGroups,
		setCollapsedChapterGroups,
		sourceText,
		setSourceText,
		deterministic,
		setDeterministic,
		materializing,
		setMaterializing,
		materializeFeedback,
		setMaterializeFeedback,
		courseTitle,
		setCourseTitle,
		courseCode,
		setCourseCode,
		termTitle,
		setTermTitle,
		startDate,
		setStartDate,
		endDate,
		setEndDate,
		syllabusText,
		setSyllabusText,
		selectedFile,
		setSelectedFile,
		dragActive,
		setDragActive,
		fileInputRef,
		milestones,
		setMilestones,
		msTitle,
		setMsTitle,
		msDueDate,
		setMsDueDate,
		msKind,
		setMsKind,
		importing,
		setImporting,
		importSummary,
		setImportSummary,
		refreshWorkspace,
		terms,
		courses,
		chapters,
		allMilestones,
		deferredByCourse,
		termsById,
		coursesById,
		forecastsByMilestoneId,
		sortedMilestones,
		selectedCourse,
		selectedCourseChapters,
		selectedCourseGroups,
		toggleChapterGroup,
		selectCourse,
		selectedCourseMilestones,
		handleStudyChapter,
		handleMaterialize,
		handleClearSelectedFile,
		handleFileSelect,
		handleAddMilestone,
		handleImportSubmit,
	} = model;
	return (
						<section
							data-testid="courses-import-view"
							className="mx-auto w-full max-w-3xl rounded-overlay border border-border-subtle bg-surface-elevated p-6"
						>
							<div className="mb-5 border-b border-border-subtle pb-4">
								<h2 className="font-title text-2xl tracking-tight text-foreground">
									Import Syllabus
								</h2>
								<p className="mt-1 text-xs leading-relaxed text-muted-foreground">
									Upload a syllabus PDF, Markdown, or text file — or paste an outline directly — to build a course timeline and exam milestones.
								</p>
							</div>

							{importSummary && (
								<div
									data-testid="courses-import-summary"
									className="mb-5 rounded-card border border-success-border bg-success-subtle p-4 text-xs"
								>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="flex items-center gap-2 font-semibold text-foreground">
											<CheckCircle2Icon className="size-4 text-[var(--lh-success)]" />
											Imported &ldquo;{importSummary.courseTitle}&rdquo;
										</div>
										<Button
											type="button"
											size="xs"
											variant="outline"
											onClick={() => setActiveTab("courses")}
										>
											View Course Timeline
										</Button>
									</div>
									<p className="mt-1.5 tabular-nums text-ink-secondary">
										{importSummary.chapterCount} chapter(s) · {importSummary.milestoneCount}{" "}
										milestone(s) saved.
									</p>
									{importSummary.chapterTitles.length > 0 && (
										<ul className="mt-2 list-inside list-disc space-y-0.5 text-muted-foreground">
											{importSummary.chapterTitles.slice(0, 6).map((title, idx) => (
												<li key={idx}>{title}</li>
											))}
											{importSummary.chapterTitles.length > 6 && (
												<li>+{importSummary.chapterTitles.length - 6} more…</li>
											)}
										</ul>
									)}
								</div>
							)}

							<form
								onSubmit={(e) => void handleImportSubmit(e)}
								className="flex flex-col gap-4"
							>
								<div className="grid gap-3.5 sm:grid-cols-2">
									<div>
										<label
											htmlFor="ws-import-course-title"
											className="mb-1.5 block text-xs font-medium text-muted-foreground"
										>
											Course Title *
										</label>
										<input
											id="ws-import-course-title"
											data-testid="ws-import-course-title"
											type="text"
											required
											value={courseTitle}
											onChange={(e) => setCourseTitle(e.target.value)}
											placeholder="e.g. Signals & Systems"
											className="h-9 w-full rounded-card border border-border-subtle bg-surface-canvas px-3 text-xs outline-none transition-colors focus:border-[var(--lh-accent)]"
										/>
									</div>
									<div>
										<label
											htmlFor="ws-import-course-code"
											className="mb-1.5 block text-xs font-medium text-muted-foreground"
										>
											Course Code (optional)
										</label>
										<input
											id="ws-import-course-code"
											type="text"
											value={courseCode}
											onChange={(e) => setCourseCode(e.target.value)}
											placeholder="e.g. EE201"
											className="h-9 w-full rounded-card border border-border-subtle bg-surface-canvas px-3 text-xs outline-none transition-colors focus:border-[var(--lh-accent)]"
										/>
									</div>
								</div>

								<div className="grid gap-3.5 sm:grid-cols-3">
									<div>
										<label
											htmlFor="ws-import-term-title"
											className="mb-1.5 block text-xs font-medium text-muted-foreground"
										>
											Term (optional)
										</label>
										<input
											id="ws-import-term-title"
											type="text"
											value={termTitle}
											onChange={(e) => setTermTitle(e.target.value)}
											placeholder="e.g. Fall 2026"
											className="h-9 w-full rounded-card border border-border-subtle bg-surface-canvas px-3 text-xs outline-none transition-colors focus:border-[var(--lh-accent)]"
										/>
									</div>
									<div>
										<label
											htmlFor="ws-import-start-date"
											className="mb-1.5 block text-xs font-medium text-muted-foreground"
										>
											Start Date
										</label>
										<input
											id="ws-import-start-date"
											type="date"
											value={startDate}
											onChange={(e) => setStartDate(e.target.value)}
											className="h-9 w-full rounded-card border border-border-subtle bg-surface-canvas px-3 text-xs outline-none transition-colors focus:border-[var(--lh-accent)]"
										/>
									</div>
									<div>
										<label
											htmlFor="ws-import-end-date"
											className="mb-1.5 block text-xs font-medium text-muted-foreground"
										>
											End Date
										</label>
										<input
											id="ws-import-end-date"
											type="date"
											value={endDate}
											onChange={(e) => setEndDate(e.target.value)}
											className="h-9 w-full rounded-card border border-border-subtle bg-surface-canvas px-3 text-xs outline-none transition-colors focus:border-[var(--lh-accent)]"
										/>
									</div>
								</div>

								{/* Dynamic Milestone Rows */}
								<div className="rounded-card border border-border-subtle bg-surface-subtle p-3.5">
									<div className="mb-2 text-xs font-medium text-muted-foreground">
										Milestones &amp; Exam Dates (optional)
									</div>
									{milestones.length > 0 && (
										<ul className="mb-2.5 flex flex-col gap-1.5">
											{milestones.map((ms, idx) => (
												<li
													key={idx}
													className="flex items-center justify-between gap-2 rounded-card border border-border-subtle bg-card px-2.5 py-1.5 text-xs"
												>
													<span className="flex items-center gap-2">
														<StatusBadge text={milestoneKindLabel(ms.kind)} color="var(--lh-accent)" />
														<span className="font-medium text-foreground">{ms.title}</span>
														<span className="tabular-nums text-ink-secondary">{ms.dueDate}</span>
													</span>
													<button
														type="button"
														aria-label={`Remove milestone ${ms.title}`}
														onClick={() =>
															setMilestones((prev) => prev.filter((_, i) => i !== idx))
														}
														className="text-muted-foreground transition-colors hover:text-destructive"
													>
														<Trash2Icon className="size-3.5" />
													</button>
												</li>
											))}
										</ul>
									)}
									<div className="flex flex-wrap items-center gap-2">
										<input
											type="text"
											aria-label="Milestone Title"
											value={msTitle}
											onChange={(e) => setMsTitle(e.target.value)}
											placeholder="Milestone title (e.g. Midterm Exam)"
											className="h-8 min-w-44 flex-1 rounded-card border border-border-subtle bg-background px-2.5 text-xs outline-none focus:border-[var(--lh-accent)]"
										/>
										<input
											type="date"
											aria-label="Milestone Due Date"
											value={msDueDate}
											onChange={(e) => setMsDueDate(e.target.value)}
											className="h-8 rounded-card border border-border-subtle bg-background px-2.5 text-xs outline-none focus:border-[var(--lh-accent)]"
										/>
										<select
											aria-label="Milestone Kind"
											value={msKind}
											onChange={(e) => setMsKind(e.target.value as DraftMilestone["kind"])}
											className="h-8 rounded-card border border-border-subtle bg-background px-2.5 text-xs outline-none focus:border-[var(--lh-accent)]"
										>
											<option value="exam">Exam</option>
											<option value="quiz">Quiz</option>
											<option value="homework">Homework</option>
											<option value="project">Project</option>
											<option value="checkpoint">Checkpoint</option>
										</select>
										<Button
											type="button"
											size="xs"
											variant="outline"
											disabled={!msTitle.trim() || !msDueDate.trim()}
											onClick={handleAddMilestone}
										>
											<PlusIcon className="size-3" />
											Add
										</Button>
									</div>
								</div>

								{/* Drag-and-drop file picker + pasted syllabus text */}
								<div>
									<div className="mb-1.5 flex items-center justify-between gap-2">
										<label
											htmlFor="ws-import-syllabus-text"
											className="text-xs font-medium text-muted-foreground"
										>
											Syllabus File or Outline{selectedFile ? " (notes optional with PDF)" : " *"}
										</label>
									</div>
									<div className="mb-2.5">
										<SyllabusPromptHelper testIdPrefix="ws-syllabus-prompt" />
									</div>

									<div
										onDragOver={(e) => {
											e.preventDefault();
											setDragActive(true);
										}}
										onDragLeave={() => setDragActive(false)}
										onDrop={(e) => {
											e.preventDefault();
											setDragActive(false);
											handleFileSelect(e.dataTransfer.files?.[0]);
										}}
										className={cn(
											"mb-2.5 flex flex-wrap items-center justify-between gap-3 rounded-card border border-dashed px-4 py-3 text-xs transition-colors",
											dragActive
												? "border-[var(--lh-accent)] bg-accent-subtle"
												: "border-border-subtle bg-surface-subtle",
										)}
									>
										<div className="flex items-center gap-2.5 text-muted-foreground">
											<FileUpIcon className="size-4 shrink-0 text-[var(--lh-accent)]" />
											<span>
												Drop a <code className="text-ink-primary">.pdf</code>,{" "}
												<code className="text-ink-primary">.md</code>, or{" "}
												<code className="text-ink-primary">.txt</code> syllabus here
											</span>
										</div>
										<label className="inline-flex cursor-pointer items-center gap-1.5 rounded-card border border-border-subtle bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent">
											<FileUpIcon className="size-3.5" />
											Choose File
											<input
												ref={fileInputRef}
												type="file"
												accept=".pdf,.md,.txt,text/markdown,text/plain,application/pdf"
												className="sr-only"
												onChange={(e) => handleFileSelect(e.target.files?.[0])}
											/>
										</label>
									</div>

									{selectedFile && (
										<div className="mb-2.5 flex items-center justify-between gap-2 rounded-card border border-border-subtle bg-surface-subtle px-3 py-2 text-xs">
											<div className="flex min-w-0 items-center gap-2">
												<FileTextIcon className="size-3.5 shrink-0 text-[var(--lh-accent)]" />
												<span className="truncate font-medium text-foreground">
													{selectedFile.name}
												</span>
												<span className="shrink-0 tabular-nums text-xs text-ink-secondary">
													{formatFileSize(selectedFile.size)}
												</span>
											</div>
											<Button
												type="button"
												size="xs"
												variant="ghost"
												onClick={handleClearSelectedFile}
											>
												Clear
											</Button>
										</div>
									)}

									<textarea
										id="ws-import-syllabus-text"
										data-testid="ws-import-syllabus-text"
										required={!selectedFile}
										rows={8}
										value={syllabusText}
										onChange={(e) => setSyllabusText(e.target.value)}
										placeholder={
											selectedFile
												? "PDF attached — optionally add notes or extra chapters…"
												: "# Week 1: Linear Time-Invariant Systems\n# Week 2: Fourier Series\n# Week 3: Laplace Transform"
										}
										className="w-full resize-y rounded-card border border-border-subtle bg-surface-canvas px-3.5 py-2.5 text-xs outline-none transition-colors focus:border-[var(--lh-accent)]"
									/>
								</div>

								<div className="flex items-center justify-end gap-2 pt-1">
									<Button
										type="button"
										variant="ghost"
										size="sm"
										onClick={() => setActiveTab("courses")}
									>
										Cancel
									</Button>
									<Button
										type="submit"
										size="sm"
										data-testid="ws-import-submit-btn"
										disabled={
											!courseTitle.trim() ||
											(!syllabusText.trim() && !selectedFile) ||
											importing
										}
									>
										<FileUpIcon className="size-3.5" />
										{importing ? "Importing…" : "Import Syllabus"}
									</Button>
								</div>
							</form>
						</section>
	);
}
