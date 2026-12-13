"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
	ArrowDownIcon,
	ArrowUpIcon,
	BookOpenIcon,
	CalendarClockIcon,
	CheckCircle2Icon,
	ChevronDownIcon,
	ChevronRightIcon,
	CornerDownRightIcon,
	FolderOpenIcon,
	LayersIcon,
	ListChecksIcon,
	NetworkIcon,
	PencilIcon,
	PlayIcon,
	PlusIcon,
	RotateCcwIcon,
	SparklesIcon,
	Trash2Icon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { StatusDot } from "@/components/ui/badge";
import { ProgressBar } from "@/components/ui/primitives";
import { Select } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { courseDisplayTitle } from "@/src/core";
import type { CourseScope, NaturalChapter } from "@/src/core";
import {
	chapterStatusBadge,
	chapterTone,
	formatCountdown,
	humanizeId,
	milestoneKindLabel,
	type CoursesWorkspaceModel,
} from "@/components/workspace/use-courses-workspace";
import { CoursesOutlineRevise } from "@/components/workspace/courses-outline-revise";

const DETAIL_TABS = [
	{ id: "outline", label: "Outline", icon: ListChecksIcon },
	{ id: "materials", label: "Materials", icon: FolderOpenIcon },
	{ id: "sessions", label: "Sessions", icon: CornerDownRightIcon },
	{ id: "knowledge", label: "Knowledge", icon: NetworkIcon },
] as const;

interface SourceCourseOption {
	id: string;
	name: string;
	code?: string;
	term?: string;
}
interface SourceFileItem {
	id: string;
	name: string;
	courseId: string;
	localPath?: string;
	verified?: boolean;
}
interface SourceInsightItem {
	stem: string;
	courseId: string;
	chapter?: string;
	lectureDate?: string;
	lectureType?: string;
}

type SourceState<T> = { status: "ready" | "unavailable"; items: T[]; reason?: string };

function sourceUnavailable(state: SourceState<unknown> | null): boolean {
	return state?.status === "unavailable";
}

function SourceMaterials({
	course,
	onSave,
}: {
	course: CourseScope;
	onSave: (patch: Record<string, unknown>) => Promise<boolean>;
}) {
	const [directory, setDirectory] = useState(course.materialDirectory ?? "");
	const [query, setQuery] = useState("");
	const [catalog, setCatalog] = useState<SourceState<SourceCourseOption> | null>(null);
	const [candidate, setCandidate] = useState<SourceCourseOption | null>(null);
	const [boundCourse, setBoundCourse] = useState<SourceCourseOption | null>(null);
	const [files, setFiles] = useState<SourceState<SourceFileItem> | null>(null);
	const [insights, setInsights] = useState<SourceState<SourceInsightItem> | null>(null);
	const [loading, setLoading] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);

	const loadSource = useCallback(async () => {
		if (!course.canvasCourseId) {
			setBoundCourse(null);
			setFiles(null);
			setInsights(null);
			return;
		}
		setLoading(true);
		try {
			const [courseRes, filesRes, insightsRes] = await Promise.all([
				fetch(`/api/sources/courses/${encodeURIComponent(course.canvasCourseId)}`, {
					cache: "no-store",
				}),
				fetch("/api/sources/course-files?q=", { cache: "no-store" }),
				fetch(
					`/api/sources/courses/${encodeURIComponent(course.canvasCourseId)}/insights`,
					{ cache: "no-store" },
				),
			]);
			const courseData = (await courseRes.json()) as { course?: SourceCourseOption };
			if (courseRes.ok && courseData.course) setBoundCourse(courseData.course);
			const fileData = (await filesRes.json()) as SourceState<SourceFileItem>;
			setFiles({
				...fileData,
				items: (fileData.items ?? []).filter(
					(item) => item.courseId === course.canvasCourseId,
				),
			});
			setInsights((await insightsRes.json()) as SourceState<SourceInsightItem>);
		} catch {
			setFiles({ status: "unavailable", items: [], reason: "来源暂时不可用" });
			setInsights({ status: "unavailable", items: [], reason: "来源暂时不可用" });
		} finally {
			setLoading(false);
		}
	}, [course.canvasCourseId]);

	useEffect(() => {
		void loadSource();
	}, [loadSource]);

	const search = async () => {
		setError(null);
		setCatalog(null);
		try {
			const res = await fetch(
				`/api/sources/courses?q=${encodeURIComponent(query.trim())}`,
				{ cache: "no-store" },
			);
			setCatalog((await res.json()) as SourceState<SourceCourseOption>);
		} catch {
			setCatalog({ status: "unavailable", items: [], reason: "来源暂时不可用" });
		}
	};

	const save = async (patch: Record<string, unknown>) => {
		setSaving(true);
		setError(null);
		setSaved(false);
		try {
			const ok = await onSave(patch);
			if (ok) setSaved(true);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not save the source");
		} finally {
			setSaving(false);
		}
	};

	const confirmBinding = async () => {
		if (!candidate) return;
		await save({ canvasCourseId: candidate.id });
		setCandidate(null);
		setBoundCourse(null);
		await loadSource();
	};

	return (
		<div className="flex flex-col gap-4" data-testid="course-materials-tab">
			{sourceUnavailable(files) || sourceUnavailable(insights) ? (
				<p
					role="status"
					data-testid="course-source-unavailable"
					className="rounded-card border border-warning-border bg-warning-subtle px-3 py-2 text-xs text-foreground"
				>
					Personal System 来源暂时不可用：已保存的绑定和手动学习仍可继续；这不代表课程没有资料。
				</p>
			) : null}

			<section className="rounded-card border border-border-subtle bg-surface-elevated p-4">
				<h3 className="text-sm font-medium text-ink-primary">Canvas source</h3>
				<p className="mt-1 text-xs text-muted-foreground">
					Binding is an explicit choice: search Personal System&apos;s courses and confirm the
					exact name, code and id. Nothing is matched by name or code automatically.
				</p>
				{course.canvasCourseId ? (
					<div className="mt-3 flex flex-wrap items-center gap-3" data-testid="course-canvas-bound">
						<div className="min-w-0">
							<p className="truncate text-sm text-ink-primary">
								{boundCourse?.name ?? course.canvasCourseId}
							</p>
							<p className="text-xs text-ink-secondary">
								{boundCourse?.code ? `${boundCourse.code} · ` : ""}
								<span className="tabular-nums">{course.canvasCourseId}</span>
							</p>
						</div>
						<Button
							type="button"
							size="sm"
							variant="outline"
							data-testid="course-canvas-unbind"
							disabled={saving}
							onClick={() => void save({ canvasCourseId: null })}
						>
							Unlink
						</Button>
					</div>
				) : (
					<div className="mt-3 flex flex-col gap-2">
						<div className="flex flex-col gap-2 sm:flex-row">
							<input
								type="text"
								data-testid="course-source-search"
								value={query}
								onChange={(event) => setQuery(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter") {
										event.preventDefault();
										void search();
									}
								}}
								placeholder="Course name or code"
								className="min-w-0 flex-1 rounded-card border border-border-subtle bg-surface-canvas px-3 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
							/>
							<Button type="button" size="sm" onClick={() => void search()}>
								Search
							</Button>
						</div>
						{catalog && (
							<div data-testid="course-source-catalog" className="flex flex-col gap-1">
								{catalog.status === "unavailable" ? (
									<p className="text-xs text-ink-secondary">
										{catalog.reason ?? "来源暂时不可用。"}
									</p>
								) : catalog.items.length === 0 ? (
									<p className="text-xs text-ink-secondary">没有匹配的课程来源。</p>
								) : (
									catalog.items.map((item) => (
										<button
											key={item.id}
											type="button"
											data-testid={`course-source-option-${item.id}`}
											onClick={() => setCandidate(item)}
											className={cn(
												"flex w-full items-center justify-between gap-2 rounded-control border px-2.5 py-1.5 text-left text-sm",
												candidate?.id === item.id
													? "border-accent-border bg-surface-subtle"
													: "border-border-subtle hover:bg-surface-hover",
											)}
										>
											<span className="min-w-0 truncate">{item.name}</span>
											<span className="shrink-0 text-xs text-ink-tertiary">
												{item.code ? `${item.code} · ` : ""}
												<span className="tabular-nums">{item.id}</span>
											</span>
										</button>
									))
								)}
							</div>
						)}
						{candidate && (
							<div
								data-testid="course-source-confirm"
								className="rounded-card border border-accent-border bg-surface-subtle p-3"
							>
								<p className="text-sm text-ink-primary">
									{candidate.name}
									{candidate.code ? ` · ${candidate.code}` : ""}
								</p>
								<p className="text-xs text-ink-secondary">
									Canvas course <span className="tabular-nums">{candidate.id}</span>
									{candidate.term ? ` · ${candidate.term}` : ""}
								</p>
								<div className="mt-2 flex gap-2">
									<Button
										type="button"
										size="sm"
										data-testid="course-source-bind"
										disabled={saving}
										onClick={() => void confirmBinding()}
									>
										Bind this course
									</Button>
									<Button
										type="button"
										size="sm"
										variant="ghost"
										onClick={() => setCandidate(null)}
									>
										Cancel
									</Button>
								</div>
							</div>
						)}
					</div>
				)}
			</section>

			<section className="rounded-card border border-border-subtle bg-surface-elevated p-4">
				<h3 className="text-sm font-medium text-ink-primary">本地资料目录</h3>
				<p className="mt-1 text-xs text-muted-foreground">
					Point this course at a folder you already own. Files are read from there on demand;
					nothing is copied or parsed automatically.
				</p>
				<div className="mt-3 flex flex-col gap-2 sm:flex-row">
					<input
						type="text"
						data-testid="course-material-directory"
						value={directory}
						onChange={(event) => setDirectory(event.target.value)}
						placeholder="/home/you/materials/analysis"
						className="min-w-0 flex-1 rounded-card border border-border-subtle bg-surface-canvas px-3 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
					/>
					<div className="flex gap-2">
						<Button
							type="button"
							size="sm"
							disabled={saving}
							data-testid="course-material-directory-save"
							onClick={() => void save({ materialDirectory: directory.trim() || null })}
						>
							{saving ? "Saving…" : "Save"}
						</Button>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							disabled={saving || !course.materialDirectory}
							onClick={() => {
								setDirectory("");
								void save({ materialDirectory: null });
							}}
						>
							Clear
						</Button>
					</div>
				</div>
			</section>

			{course.canvasCourseId && (
				<section
					data-testid="course-source-files"
					className="rounded-card border border-border-subtle bg-surface-elevated p-4"
				>
					<h3 className="text-sm font-medium text-ink-primary">课程资料</h3>
					{loading ? (
						<p className="mt-2 text-xs text-ink-secondary">读取来源…</p>
					) : files && files.status === "ready" && files.items.length > 0 ? (
						<ul className="mt-2 flex flex-col divide-y divide-border-subtle">
							{files.items.slice(0, 20).map((file) => (
								<li
									key={file.id}
									className="flex items-center justify-between gap-2 py-1.5 text-xs"
								>
									<span className="min-w-0 truncate text-ink-primary">{file.name}</span>
									<span className="shrink-0 text-ink-tertiary">
										{file.verified ? "已核验本地副本" : "仅来源索引"}
									</span>
								</li>
							))}
						</ul>
					) : (
						<p className="mt-2 text-xs text-ink-secondary">来源没有列出资料。</p>
					)}
					<p className="mt-2 text-xs text-ink-tertiary">
						只读列表；不会复制目录、自动解析或上传来源文件。
					</p>
				</section>
			)}

			{course.canvasCourseId && insights && insights.status === "ready" && insights.items.length > 0 && (
				<section
					data-testid="course-source-insights"
					className="rounded-card border border-border-subtle bg-surface-elevated p-4"
				>
					<h3 className="text-sm font-medium text-ink-primary">课堂摘要</h3>
					<ul className="mt-2 flex flex-col divide-y divide-border-subtle">
						{insights.items.slice(0, 10).map((insight) => (
							<li
								key={insight.stem}
								className="flex items-center justify-between gap-2 py-1.5 text-xs"
							>
								<span className="min-w-0 truncate text-ink-primary">
									{insight.chapter ?? insight.stem}
								</span>
								<span className="shrink-0 text-ink-tertiary">
									{insight.lectureDate ?? insight.lectureType ?? ""}
								</span>
							</li>
						))}
					</ul>
					<p className="mt-2 text-xs text-ink-tertiary">
						摘要只作为确认依据，不会自动写入覆盖进度。
					</p>
				</section>
			)}

			{error && (
				<p role="alert" className="text-xs text-danger-fg">
					{error}
				</p>
			)}
			{saved && (
				<p role="status" className="text-xs text-ink-secondary">
					Saved.
				</p>
			)}
		</div>
	);
}

export function CoursesChapterList({ model }: { model: CoursesWorkspaceModel }) {
	const {
		telemetryMode,
		activeTab,
		setActiveTab,
		detailTab,
		setDetailTab,
		courses,
		chapters,
		curriculum,
		selectedCourse,
		selectedTerm,
		notFoundCourseId,
		notFoundChapterId,
		selectedCourseChapters,
		selectedCourseGroups,
		selectedCourseMilestones,
		selectedCourseProgress,
		selectedCourseExtracted,
		selectedCurrentChapter,
		selectedFirstIncomplete,
		courseSessions,
		resumableSession,
		handleContinueSession,
		handlePracticeChapter,
		selectCourse,
		loading,
		refreshWorkspace,
		busyAction,
		startingChapterId,
		handleStudyChapter,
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
		jumpToCurrentChapter,
		toggleComplete,
		completeAndAdvance,
		pendingDelete,
		setPendingDelete,
		pendingDeleteReferences,
		confirmDeleteChapter,
		showCompleted,
		toggleShowCompleted,
		collapsedChapterGroups,
		toggleChapterGroup,
		expandedChapterId,
		toggleMaterializePanel,
		materializeFormRef,
		materializeFeedbackRef,
		sourceText,
		setSourceText,
		deterministic,
		setDeterministic,
		materializing,
		materializeFeedback,
		handleMaterialize,
		openReviseOutline,
		updateCourseFields,
	} = model;

	const [deleteArmed, setDeleteArmed] = useState(false);

	if (notFoundCourseId) {
		return (
			<div
				data-testid="course-not-found"
				className="mx-auto flex max-w-lg flex-col items-center gap-3 rounded-overlay border border-border-subtle bg-surface-elevated p-10 text-center"
			>
				<BookOpenIcon className="size-7 text-ink-tertiary" />
				<h2 className="font-title text-xl tracking-tight text-foreground">Course not found</h2>
				<p className="text-xs text-muted-foreground">
					No course has the id <span className="font-mono">{notFoundCourseId}</span>. It may
					have been removed; nothing else was opened in its place.
				</p>
				<Button type="button" size="sm" onClick={() => setActiveTab("courses")}>
					Back to courses
				</Button>
			</div>
		);
	}

	if (loading && !curriculum) {
		return (
			<div className="rounded-overlay border border-border-subtle bg-card p-8 text-center text-xs text-muted-foreground">
				Loading courses and syllabi…
			</div>
		);
	}

	if (courses.length === 0) {
		return (
			<div
				data-testid="courses-empty-state"
				className="rounded-overlay border border-dashed border-border-subtle bg-surface-elevated p-10 text-center"
			>
				<BookOpenIcon className="mx-auto size-7 text-ink-tertiary" />
				<h2 className="mt-3 font-title text-xl tracking-tight text-foreground">
					No courses yet
				</h2>
				<p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-muted-foreground">
					Start with an empty course and add chapters as you go, or import an outline from
					Markdown, a syllabus PDF, or pasted text. No model is needed for either.
				</p>
				<Button type="button" size="sm" className="mt-4" onClick={() => setActiveTab("new")}>
					<PlusIcon className="size-3.5" />
					New Course
				</Button>
			</div>
		);
	}

	if (!selectedCourse) {
		return (
			<div className="rounded-overlay border border-border-subtle bg-surface-elevated p-8 text-center text-xs text-muted-foreground">
				Select a course to see its outline.
			</div>
		);
	}

	const completedChapters = selectedCourseChapters.filter((chapter) => chapter.completedAt);
	const visibleGroups = selectedCourseGroups
		.map((entry) => ({
			...entry,
			chapters: entry.group.chapters.filter(
				(chapter) => showCompleted || !chapter.completedAt,
			),
			completedCount: entry.group.chapters.filter((chapter) => chapter.completedAt).length,
		}))
		.filter((entry) => entry.chapters.length > 0);

	const currentReferences = selectedCurrentChapter
		? null
		: selectedFirstIncomplete;
	const allDone =
		selectedCourseChapters.length > 0 &&
		selectedCourseChapters.every((chapter) => Boolean(chapter.completedAt));

	const renderRow = (course: CourseScope, chapter: NaturalChapter) => {
		const badge = chapterStatusBadge(chapter.materializationStatus, telemetryMode);
		const isCurrent = selectedCurrentChapter?.chapterId === chapter.chapterId;
		const isCompleted = Boolean(chapter.completedAt);
		const isEditing = editingChapterId === chapter.chapterId;
		const isExpanded = expandedChapterId === chapter.chapterId;
		const isStarting = startingChapterId === chapter.chapterId;
		const resumable = resumableSession(chapter.chapterId);
		const canExpand = chapter.materializationStatus !== "materialized";
		const own = selectedCourseChapters;
		const index = own.findIndex((candidate) => candidate.chapterId === chapter.chapterId);

		return (
			<li
				key={chapter.chapterId}
				data-testid={`workspace-chapter-${chapter.chapterId}`}
				data-current={isCurrent ? "true" : undefined}
				className={cn(
					"group scroll-mt-16",
					isCurrent && "rounded-card border-l-2 border-[var(--lh-accent)] bg-surface-subtle",
				)}
			>
				<div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border-subtle px-1 py-1">
					{canExpand ? (
						<button
							type="button"
							dir="ltr"
							data-testid={`ws-materialize-toggle-${chapter.chapterId}`}
							aria-label={isExpanded ? `Collapse ${chapter.title}` : `Expand ${chapter.title}`}
							aria-expanded={isExpanded}
							onClick={() => toggleMaterializePanel(chapter)}
							className="flex size-6 shrink-0 items-center justify-center rounded-control text-ink-tertiary transition-colors hover:bg-surface-hover hover:text-ink-primary"
						>
							<ChevronRightIcon
								className={cn("size-3.5 transition-transform", isExpanded && "rotate-90")}
								strokeWidth={1.6}
							/>
						</button>
					) : (
						<span
							className="flex size-6 shrink-0 items-center justify-center text-success-fg"
							aria-hidden="true"
						>
							<CheckCircle2Icon className="size-3.5" strokeWidth={1.7} />
						</span>
					)}
					<span className="w-5 shrink-0 text-right text-xs tabular-nums text-ink-tertiary">
						{chapter.order}
					</span>
					<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
						<span
							className={cn(
								"truncate text-base text-ink-primary",
								isCompleted && "text-ink-secondary line-through decoration-1",
							)}
						>
							{chapter.title}
						</span>
						{isCurrent && <StatusBadge text="Current" color="var(--lh-accent)" />}
						{isCompleted && <StatusDot tone="success" label="Done" />}
						<StatusDot tone={chapterTone(chapter.materializationStatus)} label={badge.text} />
						{chapter.groupTitle && (
							<span className="truncate text-xs text-ink-tertiary">{chapter.groupTitle}</span>
						)}
					</div>
					<span className="hidden w-32 shrink-0 whitespace-nowrap text-right text-xs tabular-nums text-ink-secondary sm:block">
						{chapter.targetDate ? `Target ${chapter.targetDate.slice(0, 10)}` : "No date"}
					</span>
					<span className="hidden w-20 shrink-0 text-right text-xs tabular-nums text-ink-secondary sm:block">
						{chapter.nodeIds.length} concept{chapter.nodeIds.length === 1 ? "" : "s"}
					</span>
					<span className="flex shrink-0 flex-wrap items-center justify-end gap-1">
						<Button
							type="button"
							size="xs"
							variant="ghost"
							aria-label={`Edit ${chapter.title}`}
							data-testid={`chapter-edit-${chapter.chapterId}`}
							onClick={() => (isEditing ? closeChapterEditor() : openChapterEditor(chapter))}
						>
							<PencilIcon className="size-3" />
						</Button>
						<Button
							type="button"
							size="xs"
							variant="ghost"
							aria-label={`Move ${chapter.title} up`}
							data-testid={`chapter-move-up-${chapter.chapterId}`}
							disabled={index <= 0 || busyAction !== null}
							onKeyDown={(event) => {
								if (event.key === "ArrowUp") {
									event.preventDefault();
									void moveChapter(course, chapter, -1);
								}
							}}
							onClick={() => void moveChapter(course, chapter, -1)}
						>
							<ArrowUpIcon className="size-3" />
						</Button>
						<Button
							type="button"
							size="xs"
							variant="ghost"
							aria-label={`Move ${chapter.title} down`}
							data-testid={`chapter-move-down-${chapter.chapterId}`}
							disabled={index < 0 || index >= own.length - 1 || busyAction !== null}
							onKeyDown={(event) => {
								if (event.key === "ArrowDown") {
									event.preventDefault();
									void moveChapter(course, chapter, 1);
								}
							}}
							onClick={() => void moveChapter(course, chapter, 1)}
						>
							<ArrowDownIcon className="size-3" />
						</Button>
						{!isCompleted && !isCurrent && (
							<Button
								type="button"
								size="xs"
								variant="ghost"
								data-testid={`chapter-set-current-${chapter.chapterId}`}
								disabled={busyAction !== null}
								onClick={() => void setCurrentChapter(course.courseId, chapter.chapterId)}
							>
								Set current
							</Button>
						)}
						<Button
							type="button"
							size="xs"
							variant="ghost"
							data-testid={`chapter-complete-${chapter.chapterId}`}
							disabled={busyAction !== null}
							onClick={() => void toggleComplete(course, chapter)}
						>
							{isCompleted ? (
								<>
									<RotateCcwIcon className="size-3" />
									Undo
								</>
							) : (
								<>
									<CheckCircle2Icon className="size-3" />
									Mark done
								</>
							)}
						</Button>
						<Button
							type="button"
							size="xs"
							variant="outline"
							data-testid={`study-chapter-${chapter.chapterId}`}
							disabled={Boolean(startingChapterId)}
							onClick={() => void handleStudyChapter(course, chapter)}
						>
							<PlayIcon className="size-3" />
							{isStarting ? "Starting…" : resumable ? "Continue" : "Study"}
						</Button>
						<Button
							type="button"
							size="xs"
							variant="ghost"
							data-testid={`practice-chapter-${chapter.chapterId}`}
							disabled={Boolean(startingChapterId)}
							onClick={() => void handlePracticeChapter(course, chapter)}
						>
							Practice
						</Button>
						<Button
							type="button"
							size="xs"
							variant="ghost"
							aria-label={`Delete ${chapter.title}`}
							data-testid={`chapter-delete-${chapter.chapterId}`}
							onClick={() => {
								setDeleteArmed(false);
								setPendingDelete(chapter);
							}}
						>
							<Trash2Icon className="size-3" />
						</Button>
					</span>
				</div>

				{isEditing && (
					<form
						data-testid={`chapter-edit-form-${chapter.chapterId}`}
						className="mt-2 flex flex-col gap-2 rounded-card border border-border-subtle bg-surface-elevated p-3"
						onSubmit={(event) => {
							event.preventDefault();
							void saveChapterEditor(course.courseId, chapter.chapterId);
						}}
					>
						<label className="text-xs text-muted-foreground">
							Title
							<input
								type="text"
								value={editDraft.title}
								onChange={(event) =>
									setEditDraft((prev) => ({ ...prev, title: event.target.value }))
								}
								className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
							/>
						</label>
						<div className="flex flex-col gap-2 sm:flex-row">
							<label className="flex-1 text-xs text-muted-foreground">
								Group
								<input
									type="text"
									value={editDraft.groupTitle}
									placeholder="No group"
									onChange={(event) =>
										setEditDraft((prev) => ({ ...prev, groupTitle: event.target.value }))
									}
									className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
								/>
							</label>
							<label className="w-full text-xs text-muted-foreground sm:w-48">
								Target date
								<input
									type="date"
									value={editDraft.targetDate}
									onChange={(event) =>
										setEditDraft((prev) => ({ ...prev, targetDate: event.target.value }))
									}
									className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
								/>
							</label>
						</div>
						<label className="text-xs text-muted-foreground">
							Key points (one per line)
							<textarea
								rows={3}
								value={editDraft.keyPoints}
								onChange={(event) =>
									setEditDraft((prev) => ({ ...prev, keyPoints: event.target.value }))
								}
								className="mt-1 w-full resize-y rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
							/>
						</label>
						<div className="flex items-center justify-end gap-2">
							<Button type="button" size="xs" variant="ghost" onClick={closeChapterEditor}>
								Cancel
							</Button>
							<Button type="submit" size="xs" disabled={busyAction !== null}>
								Save chapter
							</Button>
						</div>
					</form>
				)}

				{isExpanded && (
					<div
						ref={materializeFormRef}
						data-testid={`ws-materialize-form-${chapter.chapterId}`}
						className="mt-3 flex flex-col gap-2.5 border-t border-border-subtle pt-3"
					>
						<label
							htmlFor={`ws-materialize-src-${chapter.chapterId}`}
							className="text-xs font-medium text-muted-foreground"
						>
							Paste lecture notes or a textbook excerpt to extract concepts
						</label>
						{chapter.keyPoints && chapter.keyPoints.length > 0 ? (
							<p className="text-xs text-muted-foreground">
								Prefilled from the imported syllabus outline.
							</p>
						) : null}
						<textarea
							id={`ws-materialize-src-${chapter.chapterId}`}
							data-testid={`ws-materialize-source-${chapter.chapterId}`}
							rows={4}
							value={sourceText}
							onChange={(event) => setSourceText(event.target.value)}
							placeholder="Paste lecture notes, a textbook section, or a bullet outline…"
							className="w-full resize-y rounded-card border border-border-subtle bg-surface-canvas px-3 py-2 text-xs outline-none focus:border-[var(--lh-accent)]"
						/>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<label className="flex items-center gap-1.5 text-xs text-muted-foreground">
								<input
									type="checkbox"
									checked={deterministic}
									onChange={(event) => setDeterministic(event.target.checked)}
								/>
								Use the deterministic offline parser (no model)
							</label>
							<div className="flex items-center gap-1.5">
								<Button
									type="button"
									size="xs"
									variant="ghost"
									disabled={materializing}
									onClick={() => toggleMaterializePanel(chapter)}
								>
									Cancel
								</Button>
								<Button
									type="button"
									size="xs"
									data-testid={`ws-materialize-submit-${chapter.chapterId}`}
									disabled={!sourceText.trim() || materializing}
									onClick={() => void handleMaterialize(chapter)}
								>
									{materializing ? "Extracting…" : "Extract concepts"}
								</Button>
							</div>
						</div>
					</div>
				)}

				{materializeFeedback?.chapterId === chapter.chapterId && (
					<p
						ref={materializeFeedbackRef}
						role={materializeFeedback.kind === "error" ? "alert" : "status"}
						data-testid={`ws-materialize-feedback-${chapter.chapterId}`}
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
			<section
				data-testid={`course-detail-${selectedCourse.courseId}`}
				className="flex flex-col gap-4"
			>
				{notFoundChapterId && (
					<p
						role="alert"
						data-testid="course-chapter-not-found"
						className="rounded-card border border-danger-border bg-danger-subtle px-3 py-2 text-xs text-danger-fg"
					>
						Chapter <span className="tabular-nums">{notFoundChapterId}</span> is not part of
						this course. Nothing was created.
					</p>
				)}
				<header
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
								label={
									selectedCourse.lifecycle === "active"
										? "Active"
										: selectedCourse.lifecycle[0]!.toUpperCase() +
											selectedCourse.lifecycle.slice(1)
								}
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
								<span>
									{" "}
									· {selectedCourse.courseId} · {selectedCourse.memoryPoolId}
								</span>
							)}
						</p>
						{selectedCourse.goal ? (
							<p
								data-testid="course-goal"
								className="mt-1 max-w-2xl text-sm text-ink-secondary"
							>
								{selectedCourse.goal}
							</p>
						) : null}
						<div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-secondary">
							<span data-testid="course-progress" className="tabular-nums">
								{selectedCourseProgress.completed} / {selectedCourseProgress.total} chapters
								done
							</span>
							<span data-testid="course-concepts" className="tabular-nums text-ink-tertiary">
								{selectedCourseExtracted.extracted} / {selectedCourseExtracted.total} chapters
								· Concepts extracted
							</span>
						</div>
						<ProgressBar
							label="Course completion"
							value={
								selectedCourseProgress.total > 0
									? (selectedCourseProgress.completed / selectedCourseProgress.total) * 100
									: 0
							}
							className="mt-2 h-1 max-w-md"
						/>
					</div>
					<div className="flex shrink-0 flex-col items-start gap-2 md:items-end">
						{selectedCourseMilestones[0] && (
							<StatusDot
								tone={
									formatCountdown(selectedCourseMilestones[0].dueDate).urgent
										? "danger"
										: "info"
								}
								label={`${selectedCourseMilestones[0].title} · ${formatCountdown(selectedCourseMilestones[0].dueDate).label}`}
							/>
						)}
						<div className="flex flex-wrap items-center gap-2">
							<Button
								type="button"
								size="sm"
								variant="ghost"
								data-testid="course-negotiate-btn"
								onClick={() => model.setNegotiateOpen(true)}
							>
								<CalendarClockIcon className="size-3.5" />
								Adjust schedule
							</Button>
							<Button
								type="button"
								size="sm"
								variant="ghost"
								onClick={() => void refreshWorkspace()}
								disabled={loading}
							>
								<LayersIcon className="size-3.5" />
								Refresh
							</Button>
						</div>
					</div>
				</header>

				{/* Current chapter band: one action, no second copy of the row. */}
				<section
					data-testid="course-current-chapter"
					className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-border-subtle bg-surface-elevated px-3 py-2"
				>
					{selectedCurrentChapter ? (
						<div className="min-w-0">
							<p className="text-xs tracking-wide text-ink-tertiary">Current chapter</p>
							<p className="truncate text-sm font-medium text-ink-primary">
								{selectedCurrentChapter.title}
							</p>
						</div>
					) : (
						<div className="min-w-0">
							<p className="text-xs tracking-wide text-ink-tertiary">Current chapter</p>
							<p className="truncate text-sm text-ink-secondary">
								{allDone
									? "All chapters are marked done."
									: currentReferences
										? `Next up: ${currentReferences.title}`
										: "No chapter selected."}
							</p>
						</div>
					)}
					<div className="flex flex-wrap items-center gap-2">
						{selectedCurrentChapter ? (
							<>
								<Button
									type="button"
									size="sm"
									variant="outline"
									onClick={jumpToCurrentChapter}
								>
									Locate
								</Button>
								{resumableSession(selectedCurrentChapter.chapterId) ? (
									<Button
										type="button"
										size="sm"
										variant="outline"
										data-testid="current-chapter-continue"
										onClick={() => {
											const session = resumableSession(selectedCurrentChapter.chapterId);
											if (session) handleContinueSession(session.id);
										}}
									>
										<PlayIcon className="size-3.5" />
										Continue
									</Button>
								) : (
									<Button
										type="button"
										size="sm"
										variant="outline"
										data-testid="current-chapter-study"
										disabled={Boolean(startingChapterId)}
										onClick={() =>
											void handleStudyChapter(selectedCourse, selectedCurrentChapter)
										}
									>
										<PlayIcon className="size-3.5" />
										Study
									</Button>
								)}
								<Button
									type="button"
									size="sm"
									variant="ghost"
									data-testid="current-chapter-practice"
									disabled={Boolean(startingChapterId)}
									onClick={() =>
										void handlePracticeChapter(selectedCourse, selectedCurrentChapter)
									}
								>
									Practice
								</Button>
								<Button
									type="button"
									size="sm"
									data-testid="current-chapter-complete-next"
									disabled={busyAction !== null}
									onClick={() =>
										void completeAndAdvance(selectedCourse, selectedCurrentChapter)
									}
								>
									<CheckCircle2Icon className="size-3.5" />
									Complete &amp; Next
								</Button>
							</>
						) : currentReferences ? (
							<Button
								type="button"
								size="sm"
								data-testid="course-start-first-chapter"
								disabled={busyAction !== null}
								onClick={() => void startFirstChapter(selectedCourse)}
							>
								<CornerDownRightIcon className="size-3.5" />
								Make “{currentReferences.title}” current
							</Button>
						) : null}
					</div>
				</section>

				<nav
					aria-label="Course sections"
					className="flex flex-wrap items-center gap-1 border-b border-border-subtle"
				>
					{DETAIL_TABS.map((tab) => {
						const Icon = tab.icon;
						const active = detailTab === tab.id;
						return (
							<button
								key={tab.id}
								type="button"
								data-testid={`course-tab-${tab.id}`}
								aria-current={active ? "page" : undefined}
								onClick={() => setDetailTab(tab.id)}
								className={cn(
									"flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm transition-colors",
									active
										? "border-[var(--lh-accent)] text-ink-primary"
										: "border-transparent text-ink-secondary hover:text-ink-primary",
								)}
							>
								<Icon className="size-3.5" />
								{tab.label}
							</button>
						);
					})}
				</nav>

				{detailTab === "outline" && (
					<div className="flex flex-col gap-4" data-testid="course-outline-tab">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="flex flex-wrap items-center gap-2">
								<Button
									type="button"
									size="sm"
									variant="outline"
									data-testid="course-add-chapter"
									onClick={() => setAddingChapter((prev) => !prev)}
								>
									<PlusIcon className="size-3.5" />
									Add chapter
								</Button>
								<Button
									type="button"
									size="sm"
									variant="ghost"
									data-testid="course-revise-append"
									onClick={() => void openReviseOutline("append")}
								>
									Append outline
								</Button>
								<Button
									type="button"
									size="sm"
									variant="ghost"
									data-testid="course-revise-replace"
									onClick={() => void openReviseOutline("replace")}
								>
									Revise outline
								</Button>
							</div>
							{completedChapters.length > 0 && (
								<Button
									type="button"
									size="sm"
									variant="ghost"
									data-testid="course-toggle-completed"
									onClick={toggleShowCompleted}
								>
									{showCompleted ? "Hide" : "Show"} completed ({completedChapters.length})
								</Button>
							)}
						</div>

						{addingChapter && (
							<form
								data-testid="course-add-chapter-form"
								className="flex flex-col gap-2 rounded-card border border-border-subtle bg-surface-elevated p-3 sm:flex-row sm:items-end"
								onSubmit={(event) => {
									event.preventDefault();
									void addChapter(selectedCourse.courseId);
								}}
							>
								<label className="flex-1 text-xs text-muted-foreground">
									Chapter title
									<input
										type="text"
										value={newChapterTitle}
										onChange={(event) => setNewChapterTitle(event.target.value)}
										placeholder="Mathematical Expectation"
										className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
									/>
								</label>
								<label className="w-full text-xs text-muted-foreground sm:w-56">
									Group (optional)
									<input
										type="text"
										value={newChapterGroup}
										onChange={(event) => setNewChapterGroup(event.target.value)}
										placeholder="Module 1"
										className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
									/>
								</label>
								<Button type="submit" size="sm" disabled={!newChapterTitle.trim()}>
									Add
								</Button>
							</form>
						)}

						{selectedCourseChapters.length === 0 ? (
							<div className="rounded-card border border-dashed border-border-subtle bg-surface-elevated p-6 text-center text-xs text-muted-foreground">
								This course has no chapters yet. Add one, or revise the outline from a
								syllabus.
							</div>
						) : (
							<div className="flex flex-col gap-3">
								{visibleGroups.map(({ group, groupIndex }) => {
									const collapsed = collapsedChapterGroups.has(group.key);
									return (
										<section key={group.key} className="flex flex-col gap-2">
											{group.title ? (
												<h3
													data-testid={`workspace-chapter-group-${groupIndex}`}
													className="sticky top-0 z-10 bg-surface-canvas py-2 text-xs font-medium text-ink-tertiary"
												>
													<button
														type="button"
														aria-expanded={!collapsed}
														data-testid={`workspace-chapter-group-toggle-${groupIndex}`}
														onClick={() => toggleChapterGroup(group.key)}
														className="flex w-full items-center gap-2 text-left"
													>
														<ChevronDownIcon
															className={cn(
																"size-3.5 shrink-0 text-muted-foreground transition-transform",
																collapsed && "-rotate-90",
															)}
														/>
														<span className="min-w-0 flex-1 truncate">{group.title}</span>
														<span className="shrink-0 normal-case tracking-normal">
															{group.chapters.length} chapter
															{group.chapters.length === 1 ? "" : "s"}
														</span>
													</button>
												</h3>
											) : null}
											{!collapsed && (
												<ol className="flex flex-col border-t border-border-subtle">
													{group.chapters.map((chapter) =>
														renderRow(selectedCourse, chapter),
													)}
												</ol>
											)}
										</section>
									);
								})}
							</div>
						)}
					</div>
				)}

				{detailTab === "materials" && (
					<SourceMaterials
						course={selectedCourse}
						onSave={(patch) => updateCourseFields(selectedCourse.courseId, patch)}
					/>
				)}

				{detailTab === "sessions" && (
					<div data-testid="course-sessions-tab" className="flex flex-col gap-2">
						{courseSessions.length === 0 ? (
							<div className="rounded-card border border-border-subtle bg-surface-elevated p-6 text-center text-xs text-muted-foreground">
								No sessions belong to this course yet. Start one from a chapter in the
								outline.
							</div>
						) : (
							<ul className="flex flex-col divide-y divide-border-subtle">
								{courseSessions.map((session) => {
									const chapter = session.learningContext?.chapterId
										? selectedCourseChapters.find(
												(candidate) =>
													candidate.chapterId === session.learningContext?.chapterId,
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
												<p className="truncate text-sm text-ink-primary">{session.title}</p>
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
				)}

				{detailTab === "knowledge" && (
					<div
						data-testid="course-knowledge-tab"
						className="flex flex-col items-start gap-3 rounded-card border border-border-subtle bg-surface-elevated p-6"
					>
						<p className="text-sm text-ink-primary">
							{selectedCourseChapters.reduce(
								(total, chapter) => total + chapter.nodeIds.length,
								0,
							)}{" "}
							concepts are linked to this course&apos;s chapters.
						</p>
						<Button asChild size="sm" variant="outline">
							<Link href={`/graph?course=${encodeURIComponent(selectedCourse.courseId)}`}>
								<NetworkIcon className="size-3.5" />
								Open the graph
							</Link>
						</Button>
					</div>
				)}
			</section>

			{pendingDelete && (
				<div
					role="dialog"
					aria-modal="true"
					data-testid="chapter-delete-dialog"
					className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
				>
					<div className="w-full max-w-md rounded-overlay border border-border-subtle bg-card p-5">
						<h2 className="font-title text-lg tracking-tight text-foreground">
							Delete “{pendingDelete.title}”?
						</h2>
						<p className="mt-1.5 text-xs text-muted-foreground">
							This removes the chapter from the outline. Graph concepts, past sessions and
							events are kept.
						</p>
						{(pendingDeleteReferences.milestones.length > 0 ||
							pendingDeleteReferences.prerequisites.length > 0 ||
							pendingDeleteReferences.isCurrent) && (
							<div className="mt-3 rounded-card border border-warning-border bg-warning-subtle p-3 text-xs text-foreground">
								<p className="font-medium">These references will be removed:</p>
								<ul className="mt-1 list-disc pl-4">
									{pendingDeleteReferences.isCurrent && <li>It is the current chapter</li>}
									{pendingDeleteReferences.milestones.map((milestone) => (
										<li key={milestone.milestoneId}>
											Milestone “{milestone.title}” no longer lists it
										</li>
									))}
									{pendingDeleteReferences.prerequisites.map((chapter) => (
										<li key={chapter.chapterId}>
											“{chapter.title}” no longer requires it
										</li>
									))}
								</ul>
							</div>
						)}
						<div className="mt-4 flex flex-wrap items-center justify-end gap-2">
							<Button
								type="button"
								size="sm"
								variant="ghost"
								onClick={() => {
									setDeleteArmed(false);
									setPendingDelete(null);
								}}
							>
								Cancel
							</Button>
							{!deleteArmed ? (
								<Button
									type="button"
									size="sm"
									variant="destructive"
									data-testid="chapter-delete-armed"
									onClick={() => setDeleteArmed(true)}
								>
									Delete chapter
								</Button>
							) : (
								<Button
									type="button"
									size="sm"
									variant="destructive"
									data-testid="chapter-delete-confirm"
									disabled={busyAction !== null}
									onClick={() => void confirmDeleteChapter()}
								>
									Confirm delete
								</Button>
							)}
						</div>
					</div>
				</div>
			)}

			<CoursesOutlineRevise model={model} />
		</>
	);
}
