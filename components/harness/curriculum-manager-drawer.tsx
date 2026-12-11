"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
	BookOpenIcon,
	CheckCircle2Icon,
	ChevronDownIcon,
	FileTextIcon,
	FileUpIcon,
	LayersIcon,
	PlusIcon,
	RefreshCwIcon,
	SparklesIcon,
	Trash2Icon,
	XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { useOptionalInteractionLayers } from "@/components/interaction-layers";
import type {
	CourseScope,
	MaterializationStatus,
	Milestone,
	NaturalChapter,
	ScheduleConstraint,
	SchedulePatch,
	Term,
} from "@/src/core";
import { buildChapterTimeline, groupChapters } from "@/src/core";
import { cn } from "@/lib/utils";

export interface CurriculumOverviewData {
	terms: Term[];
	courses: CourseScope[];
	chapters: NaturalChapter[];
	milestones: Milestone[];
	constraints: ScheduleConstraint[];
	patches: SchedulePatch[];
	deferredNodeIdsByCourse?: Record<string, string[]>;
}

export interface CurriculumManagerDrawerProps {
	open: boolean;
	onClose: () => void;
	onCurriculumUpdated?: () => void;
	initialTab?: "courses" | "import";
	/** Optional SSR/test seed; when omitted, fetches `GET /api/curriculum` on open. */
	initialCurriculum?: CurriculumOverviewData | null;
}

interface DraftMilestone {
	title: string;
	dueDate: string;
	kind: "exam" | "homework" | "project" | "checkpoint" | "quiz" | "assignment";
}

interface ImportSummary {
	courseTitle: string;
	chapterCount: number;
	milestoneCount: number;
	chapterTitles: string[];
}

function statusBadgeMeta(status: MaterializationStatus): { text: string; color?: string } {
	switch (status) {
		case "materialized":
			return { text: "L1 · Materialized", color: "var(--lh-success)" };
		case "queued":
			return { text: "L0 · Queued", color: "var(--lh-warning)" };
		case "skipped":
			return { text: "Skipped" };
		case "skeleton":
		default:
			return { text: "L0 · Skeleton", color: "var(--lh-warning)" };
	}
}

function lifecycleBadgeColor(lifecycle: CourseScope["lifecycle"]): string | undefined {
	switch (lifecycle) {
		case "active":
			return "var(--lh-success)";
		case "paused":
			return "var(--lh-warning)";
		case "planned":
			return "var(--lh-accent)";
		case "archived":
		default:
			return undefined;
	}
}

/**
 * Curriculum & Syllabus Manager Drawer:
 * - Tab 1 (`courses`): inspects Terms, Courses, Milestones, and NaturalChapters
 *   with L0/L1/L2 badges and inline L1 chapter materialization via `POST /api/maintenance`.
 * - Tab 2 (`import`): imports a syllabus (`POST /api/curriculum/import-syllabus`)
 *   from pasted text or a local `.pdf`/`.md`/`.txt` file.
 */
export function CurriculumManagerDrawer({
	open,
	onClose,
	onCurriculumUpdated,
	initialTab = "courses",
	initialCurriculum,
}: CurriculumManagerDrawerProps) {
	const controller = useOptionalInteractionLayers();
	const drawerRef = useRef<HTMLElement>(null);
	const [activeTab, setActiveTab] = useState<"courses" | "import">(initialTab);
	const [curriculum, setCurriculum] = useState<CurriculumOverviewData | null>(
		initialCurriculum ?? null,
	);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	// Inline L1 materialization state
	const [expandedChapterId, setExpandedChapterId] = useState<string | null>(null);
	const [collapsedChapterGroups, setCollapsedChapterGroups] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const [sourceText, setSourceText] = useState("");
	const [deterministic, setDeterministic] = useState(true);
	const [materializing, setMaterializing] = useState(false);

	const toggleChapterGroup = (key: string) => {
		setCollapsedChapterGroups((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	// Import Syllabus form state
	const [courseTitle, setCourseTitle] = useState("");
	const [termTitle, setTermTitle] = useState("");
	const [startDate, setStartDate] = useState("");
	const [endDate, setEndDate] = useState("");
	const [syllabusText, setSyllabusText] = useState("");
	const [selectedFile, setSelectedFile] = useState<File | null>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const [milestones, setMilestones] = useState<DraftMilestone[]>([]);
	const [msTitle, setMsTitle] = useState("");
	const [msDueDate, setMsDueDate] = useState("");
	const [msKind, setMsKind] = useState<DraftMilestone["kind"]>("exam");
	const [importing, setImporting] = useState(false);
	const [importSummary, setImportSummary] = useState<ImportSummary | null>(null);

	useEffect(() => {
		setActiveTab(initialTab);
	}, [initialTab]);

	useEffect(() => {
		if (initialCurriculum !== undefined) {
			setCurriculum(initialCurriculum);
		}
	}, [initialCurriculum]);

	const fetchCurriculum = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await fetch("/api/curriculum");
			const data = (await res.json().catch(() => ({}))) as CurriculumOverviewData & {
				error?: string;
			};
			if (!res.ok) {
				throw new Error(data.error || `Failed to load curriculum (${res.status})`);
			}
			setCurriculum(data);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to load curriculum");
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		if (!open) return;
		if (initialCurriculum === undefined) {
			void fetchCurriculum();
		}
	}, [open, initialCurriculum, fetchCurriculum]);

	useEffect(() => {
		if (!open) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				controller?.claimEscape(e);
				e.preventDefault();
				onClose();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [open, onClose, controller]);

	if (!open) return null;

	const handleMaterialize = async (chapter: NaturalChapter) => {
		const trimmed = sourceText.trim();
		if (!trimmed || materializing) return;
		setMaterializing(true);
		setError(null);
		setNotice(null);
		try {
			const res = await fetch("/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "run",
					kind: "chapter_materialize",
					chapterId: chapter.chapterId,
					sourceText: trimmed,
					...(deterministic ? { deterministic: true } : {}),
				}),
			});
			const data = (await res.json().catch(() => ({}))) as {
				error?: string;
				result?: { materialized?: boolean; createdNodeIds?: string[]; linkedNodeIds?: string[] };
			};
			if (!res.ok) {
				throw new Error(data.error || `Materialization failed (${res.status})`);
			}
			const createdCount = data.result?.createdNodeIds?.length ?? 0;
			const linkedCount = data.result?.linkedNodeIds?.length ?? 0;
			setNotice(
				`Materialized "${chapter.title}" (${createdCount} created, ${linkedCount} linked).`,
			);
			setExpandedChapterId(null);
			setSourceText("");
			await fetchCurriculum();
			onCurriculumUpdated?.();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to materialize chapter");
		} finally {
			setMaterializing(false);
		}
	};

	const isPdfFile = (file: File): boolean =>
		file.name.toLowerCase().endsWith(".pdf") || file.type === "application/pdf";

	const formatFileSize = (bytes: number): string => {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	};

	const handleClearSelectedFile = () => {
		setSelectedFile(null);
		if (fileInputRef.current) {
			try {
				fileInputRef.current.value = "";
			} catch {
				// Ignore in synthetic DOM implementations that disallow clearing file input value.
			}
		}
	};

	const handleFileChange = (file: File | undefined) => {
		if (!file) return;
		setError(null);
		if (isPdfFile(file)) {
			setSelectedFile(file);
			if (!courseTitle.trim()) {
				setCourseTitle(file.name.replace(/\.pdf$/i, ""));
			}
			return;
		}
		setSelectedFile(null);
		const reader = new FileReader();
		reader.onload = () => {
			const content = typeof reader.result === "string" ? reader.result : "";
			if (content) {
				setSyllabusText(content);
				if (!courseTitle.trim()) {
					setCourseTitle(file.name.replace(/\.(md|markdown|txt)$/i, ""));
				}
			}
		};
		reader.onerror = () => {
			setError("Failed to read selected file");
		};
		reader.readAsText(file);
	};

	const handleAddMilestone = () => {
		const title = msTitle.trim();
		const dueDate = msDueDate.trim();
		if (!title || !dueDate) return;
		setMilestones((prev) => [...prev, { title, dueDate, kind: msKind }]);
		setMsTitle("");
		setMsDueDate("");
	};

	const handleImportSubmit = async (e?: React.FormEvent) => {
		e?.preventDefault();
		const trimmedCourse = courseTitle.trim();
		const trimmedSyllabus = syllabusText.trim();
		if (!trimmedCourse || (!trimmedSyllabus && !selectedFile) || importing) return;

		const pendingMilestone: DraftMilestone[] =
			msTitle.trim() && msDueDate.trim()
				? [...milestones, { title: msTitle.trim(), dueDate: msDueDate.trim(), kind: msKind }]
				: milestones;

		setImporting(true);
		setError(null);
		setNotice(null);
		setImportSummary(null);
		try {
			let res: Response;
			if (selectedFile) {
				const formData = new FormData();
				formData.append("file", selectedFile);
				formData.append("courseTitle", trimmedCourse);
				if (termTitle.trim()) formData.append("termTitle", termTitle.trim());
				if (startDate.trim()) formData.append("startDate", startDate.trim());
				if (endDate.trim()) formData.append("endDate", endDate.trim());
				if (pendingMilestone.length > 0) {
					formData.append("milestones", JSON.stringify(pendingMilestone));
				}
				if (trimmedSyllabus) {
					formData.append("syllabusText", trimmedSyllabus);
				}
				res = await fetch("/api/curriculum/import-syllabus", {
					method: "POST",
					body: formData,
				});
			} else {
				res = await fetch("/api/curriculum/import-syllabus", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						courseTitle: trimmedCourse,
						...(termTitle.trim() ? { termTitle: termTitle.trim() } : {}),
						...(startDate.trim() ? { startDate: startDate.trim() } : {}),
						...(endDate.trim() ? { endDate: endDate.trim() } : {}),
						...(pendingMilestone.length > 0 ? { milestones: pendingMilestone } : {}),
						syllabusText: trimmedSyllabus,
					}),
				});
			}
			const data = (await res.json().catch(() => ({}))) as {
				error?: string;
				course?: CourseScope;
				chapters?: NaturalChapter[];
				milestones?: Milestone[];
			};
			if (!res.ok) {
				throw new Error(data.error || `Import failed (${res.status})`);
			}
			const importedChapters = data.chapters ?? [];
			const importedMilestones = data.milestones ?? [];
			setImportSummary({
				courseTitle: data.course?.title ?? trimmedCourse,
				chapterCount: importedChapters.length,
				milestoneCount: importedMilestones.length,
				chapterTitles: importedChapters.map((c) => c.title),
			});
			setCourseTitle("");
			setTermTitle("");
			setStartDate("");
			setEndDate("");
			setSyllabusText("");
			handleClearSelectedFile();
			setMilestones([]);
			setMsTitle("");
			setMsDueDate("");
			await fetchCurriculum();
			onCurriculumUpdated?.();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to import syllabus");
		} finally {
			setImporting(false);
		}
	};

	const termsById = new Map((curriculum?.terms ?? []).map((t) => [t.termId, t]));
	const courses = curriculum?.courses ?? [];
	const chapters = curriculum?.chapters ?? [];
	const milestonesList = curriculum?.milestones ?? [];

	return (
		<div className="fixed inset-0 z-50 flex justify-end font-ui">
			<div
				aria-hidden="true"
				data-testid="curriculum-backdrop"
				onClick={onClose}
				className="fixed inset-0 bg-background/70 backdrop-blur-xs"
			/>
			<aside
				ref={drawerRef}
				role="dialog"
				aria-modal="true"
				aria-label="Curriculum & Syllabus Manager"
				data-testid="curriculum-manager-drawer"
				className="relative z-10 flex h-full w-full max-w-xl flex-col border-l border-border/80 bg-card text-card-foreground shadow-[var(--shadow-popover)]"
			>
				<div className="flex items-center justify-between border-b border-border/80 px-5 py-3.5">
					<div className="flex items-center gap-2.5">
						<BookOpenIcon className="size-4 text-[var(--lh-accent)]" />
						<h2 className="font-title text-lg tracking-tight text-foreground">
							Curriculum &amp; Syllabus
						</h2>
					</div>
					<div className="flex items-center gap-1">
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label="Refresh curriculum"
							data-testid="curriculum-refresh-btn"
							disabled={loading}
							onClick={() => void fetchCurriculum()}
						>
							<RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label="Close curriculum drawer"
							data-testid="curriculum-close-btn"
							onClick={onClose}
						>
							<XIcon className="size-4" />
						</Button>
					</div>
				</div>

				{/* Tab Bar */}
				<div className="flex items-center gap-1 border-b border-border/70 bg-background/30 px-5 py-2">
					<button
						type="button"
						data-testid="curriculum-tab-courses"
						onClick={() => setActiveTab("courses")}
						className={cn(
							"flex items-center gap-1.5 rounded-card px-3 py-1.5 text-xs font-medium transition-colors",
							activeTab === "courses"
								? "border border-border/80 bg-card text-foreground shadow-xs"
								: "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
						)}
					>
						<LayersIcon className="size-3.5" />
						Courses &amp; Chapters
					</button>
					<button
						type="button"
						data-testid="curriculum-tab-import"
						onClick={() => setActiveTab("import")}
						className={cn(
							"flex items-center gap-1.5 rounded-card px-3 py-1.5 text-xs font-medium transition-colors",
							activeTab === "import"
								? "border border-border/80 bg-card text-foreground shadow-xs"
								: "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
						)}
					>
						<FileUpIcon className="size-3.5" />
						Import Syllabus
					</button>
				</div>

				<div className="flex-1 overflow-y-auto px-5 py-4">
					{error && (
						<p
							role="alert"
							data-testid="curriculum-error"
							className="mb-3 rounded-card border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive"
						>
							{error}
						</p>
					)}

					{notice && (
						<div
							data-testid="curriculum-notice"
							className="mb-3 flex items-center gap-2 rounded-card border border-success/40 bg-success/10 px-3 py-2 text-xs text-foreground"
						>
							<CheckCircle2Icon className="size-4 shrink-0 text-success" />
							<span>{notice}</span>
						</div>
					)}

					{activeTab === "courses" ? (
						<div data-testid="curriculum-courses-view" className="flex flex-col gap-5">
							{/* Terms Overview */}
							{curriculum && curriculum.terms.length > 0 && (
								<section>
									<h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
										Terms <span className="font-mono">({curriculum.terms.length})</span>
									</h3>
									<div className="flex flex-wrap gap-2">
										{curriculum.terms.map((term) => (
											<div
												key={term.termId}
												data-testid={`term-card-${term.termId}`}
												className="flex items-center gap-2 rounded-card border border-border/75 bg-background/50 px-3 py-1.5 text-xs"
											>
												<span className="font-medium text-foreground">{term.name}</span>
												<span className="font-mono text-xs text-muted-foreground">
													{term.startDate.slice(0, 10)} → {term.endDate.slice(0, 10)}
												</span>
												{term.active && (
													<StatusBadge text="Active" color="var(--lh-success)" />
												)}
											</div>
										))}
									</div>
								</section>
							)}

							{loading && !curriculum ? (
								<p className="rounded-card border border-border/70 bg-background/40 p-4 text-xs text-muted-foreground">
									Loading curriculum skeleton…
								</p>
							) : courses.length === 0 ? (
								<div
									data-testid="curriculum-empty"
									className="rounded-card border border-dashed border-border/80 bg-background/40 p-6 text-center"
								>
									<p className="font-title text-base text-foreground">
										No courses imported yet.
									</p>
									<p className="mt-1 text-xs text-muted-foreground">
										Switch to Import Syllabus to create an L0 course skeleton and ordered chapters.
									</p>
									<Button
										type="button"
										size="sm"
										variant="outline"
										className="mt-3"
										onClick={() => setActiveTab("import")}
									>
										Import Syllabus
									</Button>
								</div>
							) : (
								<div className="flex flex-col gap-4">
									{courses.map((course) => {
										const term = termsById.get(course.termId);
										const courseChapters = chapters
											.filter((ch) => ch.courseId === course.courseId)
											.sort((a, b) => a.order - b.order);
										const courseMilestones = milestonesList
											.filter((ms) => ms.courseId === course.courseId)
											.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
										const courseChapterTimeline = buildChapterTimeline(
											groupChapters(courseChapters),
											(group) => collapsedChapterGroups.has(`${course.courseId}:${group.key}`),
										);

										return (
											<section
												key={course.courseId}
												data-testid={`course-card-${course.courseId}`}
												className="rounded-card border border-border/80 bg-background/50 p-4"
											>
												<div className="flex flex-wrap items-start justify-between gap-2">
													<div>
														<div className="flex flex-wrap items-center gap-2">
															<h4 className="font-title text-base tracking-tight text-foreground">
																{course.title || course.courseId}
															</h4>
															<StatusBadge
																text={course.lifecycle}
																color={lifecycleBadgeColor(course.lifecycle)}
															/>
														</div>
														<p className="mt-0.5 font-mono text-xs text-muted-foreground">
															{course.courseId}
															{term ? ` · ${term.name}` : ""}
															{` · pool: ${course.memoryPoolId}`}
														</p>
													</div>
													<span className="rounded-control border border-border/60 bg-card px-2 py-0.5 font-mono text-xs text-muted-foreground">
														{courseChapters.length} chapter(s)
													</span>
												</div>

												{/* Milestones */}
												{courseMilestones.length > 0 && (
													<div className="mt-3 flex flex-wrap gap-1.5 border-t border-border/60 pt-2.5">
														{courseMilestones.map((ms) => (
															<span
																key={ms.milestoneId}
																data-testid={`milestone-chip-${ms.milestoneId}`}
																className="inline-flex items-center gap-1.5 rounded-card border border-border/70 bg-card px-2 py-0.5 text-xs"
															>
																<StatusBadge text={ms.kind} color="var(--lh-accent)" />
																<span className="font-medium text-foreground">{ms.title}</span>
																<span className="font-mono text-muted-foreground">
																	{ms.dueDate.slice(0, 10)}
																</span>
															</span>
														))}
													</div>
												)}

												{/* Chapters */}
												{courseChapters.length > 0 && (
													<ul className="mt-3 flex flex-col gap-2">
														{courseChapterTimeline.map((entry) => {
															if (entry.kind === "group") {
																return (
																	<li
																		key={entry.key}
																		data-testid={`chapter-group-${course.courseId}-${entry.groupIndex}`}
																		className="rounded-card border border-border/60 bg-background/40 px-3 py-2"
																	>
																		<button
																			type="button"
																			aria-expanded={!entry.collapsed}
																			data-testid={`chapter-group-toggle-${course.courseId}-${entry.groupIndex}`}
																			onClick={() =>
																				toggleChapterGroup(`${course.courseId}:${entry.key}`)
																			}
																			className="flex w-full items-center gap-2 text-left"
																		>
																			<ChevronDownIcon
																				className={cn(
																					"size-3.5 shrink-0 text-muted-foreground transition-transform",
																					entry.collapsed && "-rotate-90",
																				)}
																			/>
																			<span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
																				{entry.title}
																			</span>
																			<span className="font-mono text-xs text-muted-foreground">
																				{entry.chapterCount} ch
																			</span>
																		</button>
																	</li>
																);
															}
															const ch = entry.chapter;
															const badge = statusBadgeMeta(ch.materializationStatus);
															const isUnmaterialized =
																ch.materializationStatus !== "materialized";
															const isExpanded = expandedChapterId === ch.chapterId;
															const hasL2 = (ch.prerequisiteNodeIds?.length ?? 0) > 0;

															return (
																<li
																	key={ch.chapterId}
																	data-testid={`chapter-row-${ch.chapterId}`}
																	className="rounded-card border border-border/75 bg-card p-3 text-xs transition-colors"
																>
																	<div className="flex flex-wrap items-center justify-between gap-2">
																		<div className="min-w-0 flex-1">
																			<div className="flex flex-wrap items-center gap-1.5">
																				<span className="font-mono text-muted-foreground">
																					#{ch.order}
																				</span>
																				<span className="font-medium text-foreground">
																					{ch.title}
																				</span>
																				<StatusBadge text={badge.text} color={badge.color} />
																				{hasL2 && (
																					<StatusBadge
																						text={`L2 · ${ch.prerequisiteNodeIds!.length} prereq`}
																						color="var(--lh-accent)"
																					/>
																				)}
																			</div>
																			<div className="mt-0.5 font-mono text-xs text-muted-foreground">
																				Target {ch.targetDate.slice(0, 10)}
																				{ch.nodeIds.length > 0
																					? ` · ${ch.nodeIds.length} concept(s)`
																					: ""}
																			</div>
																		</div>
																		{isUnmaterialized && (
																			<Button
																				type="button"
																				size="xs"
																				variant={isExpanded ? "secondary" : "outline"}
																				data-testid={`materialize-toggle-${ch.chapterId}`}
																				onClick={() => {
																					if (isExpanded) {
																						setExpandedChapterId(null);
																					} else {
																						setExpandedChapterId(ch.chapterId);
																						setSourceText(
																							(ch.keyPoints ?? []).map((point) => `- ${point}`).join("\n"),
																						);
																					}
																				}}
																			>
																				<SparklesIcon className="size-3" />
																				Materialize L1
																			</Button>
																		)}
																	</div>

																	{isExpanded && (
																		<div
																			data-testid={`materialize-form-${ch.chapterId}`}
																			className="mt-2.5 flex flex-col gap-2 border-t border-border/60 pt-2.5"
																		>
																			<label
																				htmlFor={`materialize-src-${ch.chapterId}`}
																				className="text-xs font-medium text-muted-foreground"
																			>
																				Chapter notes / excerpt for L1 concept extraction
																			</label>
																			{ch.keyPoints && ch.keyPoints.length > 0 ? (
																				<p className="text-xs text-muted-foreground">
																					Prefilled from the imported syllabus outline.
																				</p>
																			) : null}
																			<textarea
																				id={`materialize-src-${ch.chapterId}`}
																				data-testid={`materialize-source-${ch.chapterId}`}
																				rows={4}
																				value={sourceText}
																				onChange={(e) => setSourceText(e.target.value)}
																				placeholder="Paste lecture notes, textbook section, or bullet outline…"
																				className="w-full resize-y rounded-control border border-border bg-background px-2.5 py-1.5 text-xs outline-none focus:border-primary"
																			/>
																			<div className="flex flex-wrap items-center justify-between gap-2">
																				<label className="flex items-center gap-1.5 text-xs text-muted-foreground">
																					<input
																						type="checkbox"
																						data-testid={`materialize-deterministic-${ch.chapterId}`}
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
																						data-testid={`materialize-submit-${ch.chapterId}`}
																						disabled={!sourceText.trim() || materializing}
																						onClick={() => void handleMaterialize(ch)}
																					>
																						{materializing ? "Materializing…" : "Run L1 Materialization"}
																					</Button>
																				</div>
																			</div>
																		</div>
																	)}
																</li>
															);
														})}
													</ul>
												)}
											</section>
										);
									})}
								</div>
							)}
						</div>
					) : (
						<form
							data-testid="curriculum-import-form"
							onSubmit={(e) => void handleImportSubmit(e)}
							className="flex flex-col gap-3.5"
						>
							{importSummary && (
								<div
									data-testid="import-summary-banner"
									className="rounded-card border border-success/40 bg-success/10 p-3 text-xs"
								>
									<div className="flex items-center gap-2 font-semibold text-foreground">
										<CheckCircle2Icon className="size-4 text-success" />
										Imported &ldquo;{importSummary.courseTitle}&rdquo;
									</div>
									<p className="mt-1 text-muted-foreground">
										{importSummary.chapterCount} L0 chapter(s) and {importSummary.milestoneCount}{" "}
										milestone(s) saved.
									</p>
									{importSummary.chapterTitles.length > 0 && (
										<ul className="mt-1.5 list-inside list-disc text-muted-foreground">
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

							<div className="grid gap-3 sm:grid-cols-2">
								<div>
									<label
										htmlFor="import-course-title"
										className="mb-1 block text-xs font-medium text-muted-foreground"
									>
										Course Title *
									</label>
									<input
										id="import-course-title"
										data-testid="import-course-title"
										type="text"
										required
										value={courseTitle}
										onChange={(e) => setCourseTitle(e.target.value)}
										placeholder="e.g. Signals & Systems (EE201)"
										className="h-8 w-full rounded-control border border-border bg-background px-2.5 text-xs outline-none focus:border-primary"
									/>
								</div>
								<div>
									<label
										htmlFor="import-term-title"
										className="mb-1 block text-xs font-medium text-muted-foreground"
									>
										Term Title (optional)
									</label>
									<input
										id="import-term-title"
										data-testid="import-term-title"
										type="text"
										value={termTitle}
										onChange={(e) => setTermTitle(e.target.value)}
										placeholder="e.g. Fall 2026"
										className="h-8 w-full rounded-control border border-border bg-background px-2.5 text-xs outline-none focus:border-primary"
									/>
								</div>
							</div>

							<div className="grid gap-3 sm:grid-cols-2">
								<div>
									<label
										htmlFor="import-start-date"
										className="mb-1 block text-xs font-medium text-muted-foreground"
									>
										Start Date (optional)
									</label>
									<input
										id="import-start-date"
										data-testid="import-start-date"
										type="date"
										value={startDate}
										onChange={(e) => setStartDate(e.target.value)}
										className="h-8 w-full rounded-control border border-border bg-background px-2.5 text-xs outline-none focus:border-primary"
									/>
								</div>
								<div>
									<label
										htmlFor="import-end-date"
										className="mb-1 block text-xs font-medium text-muted-foreground"
									>
										End Date (optional)
									</label>
									<input
										id="import-end-date"
										data-testid="import-end-date"
										type="date"
										value={endDate}
										onChange={(e) => setEndDate(e.target.value)}
										className="h-8 w-full rounded-control border border-border bg-background px-2.5 text-xs outline-none focus:border-primary"
									/>
								</div>
							</div>

							{/* Optional Milestones */}
							<div className="rounded-card border border-border/80 bg-background/40 p-3">
								<div className="mb-2 text-xs font-medium text-muted-foreground">
									Milestones (optional)
								</div>
								{milestones.length > 0 && (
									<ul className="mb-2 flex flex-col gap-1">
										{milestones.map((ms, idx) => (
											<li
												key={idx}
												className="flex items-center justify-between gap-2 rounded border border-border/70 bg-card px-2 py-1 text-xs"
											>
												<span>
													<span className="font-medium">{ms.title}</span>{" "}
													<span className="font-mono text-muted-foreground">
														({ms.kind} · {ms.dueDate})
													</span>
												</span>
												<button
													type="button"
													aria-label={`Remove milestone ${ms.title}`}
													onClick={() =>
														setMilestones((prev) => prev.filter((_, i) => i !== idx))
													}
													className="text-muted-foreground hover:text-destructive"
												>
													<Trash2Icon className="size-3.5" />
												</button>
											</li>
										))}
									</ul>
								)}
								<div className="flex flex-wrap items-center gap-1.5">
									<input
										type="text"
										aria-label="Milestone Title"
										data-testid="import-milestone-title"
										value={msTitle}
										onChange={(e) => setMsTitle(e.target.value)}
										placeholder="Milestone title (e.g. Midterm)"
										className="h-7 min-w-36 flex-1 rounded-control border border-border bg-background px-2 text-xs outline-none focus:border-primary"
									/>
									<input
										type="date"
										aria-label="Milestone Due Date"
										data-testid="import-milestone-date"
										value={msDueDate}
										onChange={(e) => setMsDueDate(e.target.value)}
										className="h-7 rounded-control border border-border bg-background px-2 text-xs outline-none focus:border-primary"
									/>
									<select
										aria-label="Milestone Kind"
										data-testid="import-milestone-kind"
										value={msKind}
										onChange={(e) => setMsKind(e.target.value as DraftMilestone["kind"])}
										className="h-7 rounded-control border border-border bg-background px-2 text-xs outline-none focus:border-primary"
									>
										<option value="exam">exam</option>
										<option value="quiz">quiz</option>
										<option value="homework">homework</option>
										<option value="project">project</option>
										<option value="checkpoint">checkpoint</option>
									</select>
									<Button
										type="button"
										size="xs"
										variant="outline"
										data-testid="import-add-milestone"
										disabled={!msTitle.trim() || !msDueDate.trim()}
										onClick={handleAddMilestone}
									>
										<PlusIcon className="size-3" />
										Add
									</Button>
								</div>
							</div>

							<div>
								<div className="mb-1 flex flex-wrap items-center justify-between gap-2">
									<label
										htmlFor="import-syllabus-text"
										className="text-xs font-medium text-muted-foreground"
									>
										Syllabus / Chapters{selectedFile ? " (optional with PDF)" : " *"}
									</label>
									<label className="inline-flex cursor-pointer items-center gap-1 rounded-control border border-border bg-background px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground">
										<FileUpIcon className="size-3" />
										Load .pdf / .md / .txt
										<input
											ref={fileInputRef}
											type="file"
											accept=".pdf,.md,.txt,text/markdown,text/plain,application/pdf"
											data-testid="import-file-input"
											className="sr-only"
											onChange={(e) => handleFileChange(e.target.files?.[0])}
										/>
									</label>
								</div>
								{selectedFile && (
									<div
										data-testid="import-selected-pdf"
										className="mb-2 flex items-center justify-between gap-2 rounded-card border border-border bg-muted/50 px-2.5 py-1.5 text-xs"
									>
										<div className="flex min-w-0 items-center gap-2">
											<FileTextIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
											<span className="truncate font-medium text-foreground">
												{selectedFile.name}
											</span>
											<span className="shrink-0 font-mono text-xs text-muted-foreground">
												{formatFileSize(selectedFile.size)}
											</span>
										</div>
										<Button
											type="button"
											size="xs"
											variant="ghost"
											data-testid="import-clear-pdf-btn"
											onClick={handleClearSelectedFile}
										>
											Clear
										</Button>
									</div>
								)}
								<textarea
									id="import-syllabus-text"
									data-testid="import-syllabus-text"
									required={!selectedFile}
									rows={7}
									value={syllabusText}
									onChange={(e) => setSyllabusText(e.target.value)}
									placeholder={
										selectedFile
											? "PDF attached — optionally add notes or fallback syllabus text…"
											: "# Week 1: Linear Time-Invariant Systems\n# Week 2: Fourier Series\n# Week 3: Laplace Transform"
									}
									className="w-full resize-y rounded-card border border-border bg-background px-3 py-2 font-mono text-xs outline-none focus:border-primary"
								/>
							</div>

							<div className="flex items-center justify-end gap-2 pt-1">
								<Button
									type="button"
									size="sm"
									data-testid="import-submit-btn"
									disabled={
										!courseTitle.trim() ||
										(!syllabusText.trim() && !selectedFile) ||
										importing
									}
									onClick={() => void handleImportSubmit()}
								>
									<FileUpIcon className="size-3.5" />
									{importing ? "Importing…" : "Import Syllabus"}
								</Button>
							</div>
						</form>
					)}
				</div>
			</aside>
		</div>
	);
}
