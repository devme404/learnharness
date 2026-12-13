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
import { courseDisplayTitle, groupChapters } from "@/src/core";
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
import {
	chapterStatusBadge,
	chapterTone,
	formatCountdown,
	humanizeId,
	milestoneKindLabel,
} from "./use-courses-workspace";

/** The course detail body (C5 split): overview band, milestone horizon and
 *  the dense chapter rows with their inline materialize panel. */
export function CoursesChapterList({ model }: { model: CoursesWorkspaceModel }) {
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

	const selectedTerm = selectedCourse?.termId ? termsById.get(selectedCourse.termId) : undefined;

	const renderMilestoneReadiness = (ms: Milestone) => {
		const forecast = forecastsByMilestoneId.get(ms.milestoneId);
		if (forecast) {
			const pct = Math.round(forecast.projectedReadiness * 100);
			return (
				<div className="mt-2.5 space-y-1.5">
					<div className="flex items-center justify-between text-xs">
						<span className="tabular-nums text-ink-secondary">{pct}% ready</span>
						<StatusBadge
							text={forecast.feasible ? "On Track" : "At Risk"}
							color={forecast.feasible ? "var(--lh-success)" : "var(--lh-warning)"}
						/>
					</div>
					<div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
						<div
							className="h-full rounded-full transition-all"
							style={{
								width: `${Math.max(0, Math.min(100, pct))}%`,
								backgroundColor: forecast.feasible ? "var(--lh-success)" : "var(--lh-warning)",
							}}
						/>
					</div>
				</div>
			);
		}

		const linkedChapters = chapters.filter((ch) => ms.chapterIds.includes(ch.chapterId));
		const readyChapters = linkedChapters.filter(
			(ch) => ch.materializationStatus === "materialized",
		).length;
		const totalLinked = linkedChapters.length;
		const ratio = totalLinked > 0 ? Math.round((readyChapters / totalLinked) * 100) : 0;

		return (
			<div className="mt-2.5 space-y-1.5">
				<div className="flex items-center justify-between text-xs">
					<span className="tabular-nums text-ink-secondary">
						{totalLinked > 0
							? `${readyChapters}/${totalLinked} chapters ready`
							: "Scheduled"}
					</span>
					<StatusBadge
						text={totalLinked > 0 && readyChapters === totalLinked ? "Prepared" : "Upcoming"}
						color={
							totalLinked > 0 && readyChapters === totalLinked
								? "var(--lh-success)"
								: "var(--lh-accent)"
						}
					/>
				</div>
				{totalLinked > 0 && (
					<div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
						<div
							className="h-full rounded-full bg-[var(--lh-accent)] transition-all"
							style={{ width: `${ratio}%` }}
						/>
					</div>
				)}
			</div>
		);
	};

	const renderChapterRow = (course: CourseScope, ch: NaturalChapter) => {
		const badge = chapterStatusBadge(
			ch.materializationStatus,
			telemetryMode,
		);
		const isUnmaterialized =
			ch.materializationStatus !== "materialized";
		const isExpanded = expandedChapterId === ch.chapterId;
		const prereqCount = ch.prerequisiteNodeIds?.length ?? 0;
		const isStarting = startingChapterId === ch.chapterId;

		return (
			<li
				key={ch.chapterId}
				data-testid={`workspace-chapter-${ch.chapterId}`}
				className="group scroll-mt-16"
			>
				<div className="flex h-11 items-center gap-3 border-b border-border-subtle px-1 transition-colors hover:bg-surface-subtle">
					{isUnmaterialized ? (
						<button
							type="button"
							dir="ltr"
							aria-label={isExpanded ? `Collapse ${ch.title}` : `Expand ${ch.title}`}
							aria-expanded={isExpanded}
							onClick={() => {
								if (isExpanded) {
									setExpandedChapterId(null);
								} else {
									setExpandedChapterId(ch.chapterId);
									setMaterializeFeedback(null);
									setSourceText((ch.keyPoints ?? []).map((point) => `- ${point}`).join("\n"));
								}
							}}
							className="flex size-6 shrink-0 items-center justify-center rounded-control text-ink-tertiary transition-colors hover:bg-surface-hover hover:text-ink-primary"
						>
							<ChevronRightIcon
								className={cn("size-3.5 transition-transform", isExpanded && "rotate-90")}
								strokeWidth={1.6}
							/>
						</button>
					) : (
						/* A materialized chapter has nothing to expand, so the slot
						   reports the state instead of offering a dead click. */
						<span className="flex size-6 shrink-0 items-center justify-center text-success-fg" aria-hidden="true">
							<CheckCircle2Icon className="size-3.5" strokeWidth={1.7} />
						</span>
					)}
					<span className="w-5 shrink-0 text-right text-xs tabular-nums text-ink-tertiary">
						{ch.order}
					</span>
					<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
						<span className="truncate text-base text-ink-primary">{ch.title}</span>
						<StatusDot tone={chapterTone(ch.materializationStatus)} label={badge.text} />
						{prereqCount > 0 && (
							<StatusDot label={telemetryMode ? `L2 · ${prereqCount} prereq` : `${prereqCount} prereq`} />
						)}
						{telemetryMode && (
							<span className="text-xs tabular-nums text-ink-tertiary">
								{ch.chapterId} · ~{ch.estimatedMinutes ?? 0}m
							</span>
						)}
					</div>
					<span className="hidden w-36 shrink-0 whitespace-nowrap text-right text-xs tabular-nums text-ink-secondary sm:block">
						{ch.targetDate ? `Target ${ch.targetDate.slice(0, 10)}` : "No date"}
					</span>
					<span className="w-24 shrink-0 text-right text-xs tabular-nums text-ink-secondary">
						{ch.nodeIds.length} concept{ch.nodeIds.length === 1 ? "" : "s"}
					</span>
					<span className="flex shrink-0 items-center justify-end gap-1">
						{isUnmaterialized && (
							<Button
								type="button"
								size="xs"
								variant="ghost"
								data-testid={`ws-materialize-toggle-${ch.chapterId}`}
								onClick={() => {
									if (isExpanded) {
										setExpandedChapterId(null);
									} else {
										setExpandedChapterId(ch.chapterId);
										setMaterializeFeedback(null);
										setSourceText((ch.keyPoints ?? []).map((point) => `- ${point}`).join("\n"));
									}
								}}
							>
								<SparklesIcon className="size-3" />
								{telemetryMode ? "Materialize L1" : "Materialize"}
							</Button>
						)}
						<Button
							type="button"
							size="xs"
							variant="outline"
							data-testid={`study-chapter-${ch.chapterId}`}
							disabled={Boolean(startingChapterId)}
							onClick={() => void handleStudyChapter(course, ch)}
						>
							<PlayIcon className="size-3" />
							{isStarting ? "Starting…" : "Study"}
						</Button>
					</span>
				</div>

				{isExpanded && (
						<div
							ref={materializeFormRef}
							data-testid={`ws-materialize-form-${ch.chapterId}`}
							className="mt-3.5 flex flex-col gap-2.5 border-t border-border-subtle pt-3.5"
						>
							<label
								htmlFor={`ws-materialize-src-${ch.chapterId}`}
								className="text-xs font-medium text-muted-foreground"
							>
								Paste lecture notes or textbook excerpt to extract concepts
							</label>
							{ch.keyPoints && ch.keyPoints.length > 0 ? (
								<p className="text-xs text-muted-foreground">
									Prefilled from the imported syllabus outline.
								</p>
							) : null}
							<textarea
								id={`ws-materialize-src-${ch.chapterId}`}
								data-testid={`ws-materialize-source-${ch.chapterId}`}
								rows={4}
								value={sourceText}
								onChange={(e) => setSourceText(e.target.value)}
								placeholder="Paste lecture notes, textbook section, or bullet outline…"
								className="w-full resize-y rounded-card border border-border-subtle bg-surface-canvas px-3 py-2 text-xs outline-none focus:border-[var(--lh-accent)]"
							/>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<label className="flex items-center gap-1.5 text-xs text-muted-foreground">
									<input
										type="checkbox"
										checked={deterministic}
										onChange={(e) => setDeterministic(e.target.checked)}
									/>
									Use deterministic offline parser (no LLM)
								</label>
								<div className="flex items-center gap-1.5">
									<Button
										type="button"
										size="xs"
										variant="ghost"
										disabled={materializing}
										onClick={() => setExpandedChapterId(null)}
									>
										Cancel
									</Button>
									<Button
										type="button"
										size="xs"
										data-testid={`ws-materialize-submit-${ch.chapterId}`}
										disabled={!sourceText.trim() || materializing}
										onClick={() => void handleMaterialize(ch)}
									>
										{materializing ? "Extracting…" : "Extract Concepts"}
									</Button>
								</div>
							</div>
						</div>
					)}

					{materializeFeedback?.chapterId === ch.chapterId && (
						<p
							ref={materializeFeedbackRef}
							role={materializeFeedback.kind === "error" ? "alert" : "status"}
							data-testid={`ws-materialize-feedback-${ch.chapterId}`}
							className={cn(
								"mt-3 rounded-card border px-3 py-2 text-xs",
								materializeFeedback.kind === "error"
									? "border-danger-border bg-danger-subtle text-danger-fg"
									: "border-success-border bg-success-subtle text-foreground",
							)}
						>
							{materializeFeedback.text}
						</p>
					)}
			</li>
		);
	};

	return (
		<>
							{/* Milestone horizon: compact facts, accurate lateness. With a
							    single course and a single milestone the course band below
							    already carries it — don't print the same fact twice. */}
							{(courses.length > 1 || sortedMilestones.length > 1) && (
								<section aria-label="Milestone Horizon" data-testid="milestone-horizon-bar">
									<div className="mb-2 flex items-baseline justify-between">
										<h2 className="text-sm font-medium text-ink-primary">Milestones</h2>
										<span className="text-xs tabular-nums text-ink-tertiary">
											{sortedMilestones.length} upcoming
										</span>
									</div>
									<div className="flex gap-2 overflow-x-auto pb-1">
										{sortedMilestones.map((ms) => {
											const course = coursesById.get(ms.courseId);
											const countdown = formatCountdown(ms.dueDate);
											const overdue = countdown.label.includes("overdue");
											const forecast = forecastsByMilestoneId.get(ms.milestoneId);
											const pct = forecast
												? Math.max(0, Math.min(100, Math.round(forecast.projectedReadiness * 100)))
												: null;
											const isSelectedCourse = selectedCourse?.courseId === ms.courseId;
											return (
												<button
													key={ms.milestoneId}
													type="button"
													data-testid={`horizon-milestone-${ms.milestoneId}`}
													onClick={() => selectCourse(ms.courseId)}
													className={cn(
														"flex min-w-64 shrink-0 items-center gap-2 rounded-card border px-3 py-1.5 text-left transition-colors",
														isSelectedCourse
															? "border-accent-border bg-surface-elevated"
															: "border-border-subtle bg-surface-elevated hover:bg-surface-hover",
													)}
												>
													<div className="min-w-0 flex-1">
														<p className="truncate text-sm font-medium text-ink-primary">{ms.title}</p>
														<p className="truncate text-xs text-ink-secondary">
															{course?.title || humanizeId(ms.courseId)} · {milestoneKindLabel(ms.kind)}
														</p>
													</div>
													<span className="shrink-0 text-xs tabular-nums text-ink-secondary">
														{pct === null ? "—" : `${pct}%`}
													</span>
													{overdue ? (
														<span className="shrink-0 whitespace-nowrap rounded-control bg-danger-subtle px-1.5 py-0.5 text-xs font-medium text-danger-fg">
															{countdown.label}
														</span>
													) : (
														<span className="shrink-0 whitespace-nowrap">
															<StatusDot
																tone={countdown.urgent ? "warning" : forecast?.feasible ? "success" : "warning"}
																label={countdown.label}
															/>
														</span>
													)}
												</button>
											);
										})}
									</div>
								</section>
							)}

							{/* Empty state or Master-Detail 2-Column Layout */}
							{loading && !curriculum ? (
								<div className="rounded-overlay border border-border-subtle bg-card p-8 text-center text-xs text-muted-foreground">
									Loading courses and syllabi…
								</div>
							) : courses.length === 0 ? (
								<div
									data-testid="courses-empty-state"
									className="rounded-overlay border border-dashed border-border-subtle bg-surface-elevated p-10 text-center"
								>
									<BookOpenIcon className="mx-auto size-7 text-ink-tertiary" />
									<h2 className="mt-3 font-title text-xl tracking-tight text-foreground">
										No courses added yet
									</h2>
									<p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-muted-foreground">
										Import a course syllabus (PDF, Markdown, or pasted outline) to organize chapters, track milestones, and launch focused study sessions.
									</p>
									<Button
										type="button"
										size="sm"
										className="mt-4"
										onClick={() => setActiveTab("import")}
									>
										<PlusIcon className="size-3.5" />
										Import Syllabus
									</Button>
								</div>
							) : (
								<div className="flex flex-col gap-5">
									{/* Right Column: Selected Course Chapter Timeline */}
									{selectedCourse && (
										<section
											data-testid={`course-detail-${selectedCourse.courseId}`}
											className="flex flex-col gap-4"
										>
											<section
												data-testid={`course-overview-band-${selectedCourse.courseId}`}
												className="flex flex-col gap-4 border-b border-border-subtle pb-5 md:flex-row md:items-end md:justify-between"
											>
												<div className="min-w-0">
													<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
														<h2 className="text-xl font-semibold tracking-tight text-ink-primary">
															{courseDisplayTitle(selectedCourse) || humanizeId(selectedCourse.courseId)}
														</h2>
														<StatusDot
															tone={selectedCourse.lifecycle === "active" ? "success" : "neutral"}
															label={selectedCourse.lifecycle === "active" ? "Active" : selectedCourse.lifecycle}
														/>
													</div>
													<p className="mt-0.5 text-sm text-ink-secondary">
														{selectedTerm?.name ?? "Self-paced"}
														{selectedTerm && (
															<>
																{" · "}
																<span className="tabular-nums">
																	{selectedTerm.startDate.slice(0, 10)} →{" "}
																	{selectedTerm.endDate.slice(0, 10)}
																</span>
															</>
														)}
														{telemetryMode && (
															<span> · {selectedCourse.courseId} · {selectedCourse.memoryPoolId}</span>
														)}
													</p>
												</div>
												<div className="flex shrink-0 flex-col items-start gap-2 md:items-end">
												{selectedCourseMilestones[0] && (
													<StatusDot
														tone={formatCountdown(selectedCourseMilestones[0].dueDate).urgent ? "danger" : "info"}
														label={`${selectedCourseMilestones[0].title} · ${formatCountdown(selectedCourseMilestones[0].dueDate).label}`}
													/>
												)}
												<div className="w-full md:w-64">
													<div className="mb-1 flex items-center justify-between gap-2 text-xs text-ink-secondary">
														<span>Progress</span>
														<span className="tabular-nums">
															{selectedCourseChapters.filter((ch) => ch.materializationStatus === "materialized").length} /{" "}
															{selectedCourseChapters.length} chapters · target{" "}
															{Math.round(selectedCourse.targetRetentionBand[0] * 100)}–
															{Math.round(selectedCourse.targetRetentionBand[1] * 100)}%
														</span>
													</div>
													<ProgressBar
														label="Course materialization progress"
														value={
															selectedCourseChapters.length > 0
																? (selectedCourseChapters.filter((ch) => ch.materializationStatus === "materialized").length /
																		selectedCourseChapters.length) *
																	100
																: 0
														}
														className="h-1"
													/>
												</div>
												</div>
											</section>


											{/* Chapter Timeline */}
											{selectedCourseChapters.length === 0 ? (
												<div className="rounded-card border border-border-subtle bg-surface-elevated p-6 text-center text-xs text-muted-foreground">
													No chapters mapped to this course yet.
												</div>
											) : (
												<div className="flex flex-col">
													{selectedCourseGroups.map(({ group, groupIndex }) => {
														const collapsed = collapsedChapterGroups.has(group.key);
														return (
															<section key={group.key} className="flex flex-col gap-3">
																{group.title ? (
																	<h3
																		data-testid={`workspace-chapter-group-${groupIndex}`}
																		className="sticky top-0 z-10 bg-surface-canvas py-2 text-xs font-medium text-ink-tertiary"
																	>
																		<button
																			type="button"
																			aria-expanded={!collapsed}
																			data-testid={`workspace-chapter-group-toggle-${groupIndex}`}
																			onClick={() => {
																				if (!collapsed) {
																					if (group.chapters.some((c) => c.chapterId === expandedChapterId)) {
																						setExpandedChapterId(null);
																					}
																					if (group.chapters.some((c) => c.chapterId === materializeFeedback?.chapterId)) {
																						setMaterializeFeedback(null);
																					}
																				}
																				toggleChapterGroup(group.key);
																			}}
																			className="flex w-full items-center gap-2 text-left"
																		>
																			<ChevronDownIcon
																				className={cn(
																					"size-3.5 shrink-0 text-muted-foreground transition-transform",
																					collapsed && "-rotate-90",
																				)}
																			/>
																			<span className="min-w-0 flex-1 truncate">
																				{group.title}
																			</span>
																			<span className="shrink-0 normal-case tracking-normal">
																				{group.chapters.length} chapter{group.chapters.length === 1 ? "" : "s"}
																			</span>
																		</button>
																	</h3>
																) : null}
																{!collapsed && (
																	<ol className="flex flex-col border-t border-border-subtle">
																		{group.chapters.map((ch) => renderChapterRow(selectedCourse, ch))}
																	</ol>
																)}
															</section>
														);
													})}
												</div>
											)}
										</section>
									)}
								</div>
							)}
		</>
	);
}
