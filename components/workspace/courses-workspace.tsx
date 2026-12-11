"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
	BookOpenIcon,
	CalendarClockIcon,
	CheckCircle2Icon,
	ChevronDownIcon,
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
import { TopBar } from "@/components/top-bar";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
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

function chapterStatusBadge(
	status: MaterializationStatus,
	telemetryMode: boolean,
): { text: string; color?: string } {
	if (telemetryMode) {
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

	switch (status) {
		case "materialized":
			return { text: "Ready", color: "var(--lh-success)" };
		case "skipped":
			return { text: "Skipped" };
		case "queued":
		case "skeleton":
		default:
			return { text: "Outline", color: "var(--lh-warning)" };
	}
}

function lifecycleColor(lifecycle: CourseScope["lifecycle"]): string | undefined {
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

function milestoneKindLabel(kind: string): string {
	switch (kind) {
		case "exam":
			return "Exam";
		case "homework":
		case "assignment":
			return "Homework";
		case "project":
			return "Project";
		case "quiz":
			return "Quiz";
		case "checkpoint":
			return "Checkpoint";
		default:
			return kind;
	}
}

function formatCountdown(dueDate: string): { label: string; urgent: boolean } {
	const dueMs = Date.parse(dueDate);
	if (!Number.isFinite(dueMs)) return { label: dueDate.slice(0, 10), urgent: false };
	const today = new Date();
	const todayUtc = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
	const dueObj = new Date(dueMs);
	const dueUtc = Date.UTC(dueObj.getUTCFullYear(), dueObj.getUTCMonth(), dueObj.getUTCDate());
	const days = Math.round((dueUtc - todayUtc) / 86_400_000);
	if (days < 0) return { label: `${Math.abs(days)}d overdue`, urgent: true };
	if (days === 0) return { label: "Due today", urgent: true };
	if (days === 1) return { label: "Due tomorrow", urgent: true };
	if (days <= 7) return { label: `In ${days}d`, urgent: true };
	return { label: `In ${days}d`, urgent: false };
}

function isPdfFile(file: File): boolean {
	return file.name.toLowerCase().endsWith(".pdf") || file.type === "application/pdf";
}

function formatFileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function resolveInitialCourseId(
	curriculum: CurriculumOverviewData | null | undefined,
	preferredId?: string | null,
): string | null {
	const courses = curriculum?.courses ?? [];
	if (courses.length === 0) return null;
	if (preferredId && courses.some((c) => c.courseId === preferredId)) {
		return preferredId;
	}
	return courses.find((c) => c.lifecycle === "active")?.courseId ?? courses[0]!.courseId;
}

export function CoursesWorkspace({
	initialCurriculum = null,
	initialTab = "courses",
	initialCourseId = null,
	initialConfigured = true,
}: CoursesWorkspaceProps) {
	const router = useRouter();
	const notifyHub = useNotifyHub();
	const { appearance } = useAppearance();
	const telemetryMode = appearance.telemetryMode;
	const { catalog, configured, zeroKeys } = useModelSetup(initialConfigured);

	const [curriculum, setCurriculum] = useState<CurriculumOverviewData | null>(initialCurriculum);
	const [forecasts, setForecasts] = useState<MilestoneForecast[]>([]);
	const [activeTab, setActiveTab] = useState<"courses" | "import">(initialTab);
	const [selectedCourseId, setSelectedCourseId] = useState<string | null>(() =>
		resolveInitialCourseId(initialCurriculum, initialCourseId),
	);
	const [loading, setLoading] = useState(initialCurriculum === null);
	const [error, setError] = useState<string | null>(null);

	// Study Chapter session launch
	const starterRef = useRef(new SessionStarter());
	const contentScrollRef = useRef<HTMLDivElement | null>(null);
	const materializeFormRef = useRef<HTMLDivElement | null>(null);
	const materializeFeedbackRef = useRef<HTMLParagraphElement | null>(null);
	const [startingChapterId, setStartingChapterId] = useState<string | null>(null);
	const [setupOpen, setSetupOpen] = useState(false);

	// Schedule Simulator drawer
	const [negotiateOpen, setNegotiateOpen] = useState(false);

	// Inline chapter materialization
	const [expandedChapterId, setExpandedChapterId] = useState<string | null>(null);
	const [collapsedChapterGroups, setCollapsedChapterGroups] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const [sourceText, setSourceText] = useState("");
	const [deterministic, setDeterministic] = useState(true);
	const [materializing, setMaterializing] = useState(false);
	const [materializeFeedback, setMaterializeFeedback] = useState<{
		chapterId: string;
		kind: "ok" | "error";
		text: string;
	} | null>(null);

	// Syllabus importer state
	const [courseTitle, setCourseTitle] = useState("");
	const [courseCode, setCourseCode] = useState("");
	const [termTitle, setTermTitle] = useState("");
	const [startDate, setStartDate] = useState("");
	const [endDate, setEndDate] = useState("");
	const [syllabusText, setSyllabusText] = useState("");
	const [selectedFile, setSelectedFile] = useState<File | null>(null);
	const [dragActive, setDragActive] = useState(false);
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
		if (initialCourseId) {
			setSelectedCourseId(initialCourseId);
		}
	}, [initialCourseId]);

	// A chapter deep in a long syllabus must not open its editor off-screen,
	// and the result of the action must be visible where it happened.
	useEffect(() => {
		if (!expandedChapterId) return;
		const form = materializeFormRef.current;
		if (!form) return;
		form.scrollIntoView?.({ block: "nearest" });
		form.querySelector<HTMLTextAreaElement>("textarea")?.focus?.({ preventScroll: true });
	}, [expandedChapterId]);

	useEffect(() => {
		if (!materializeFeedback) return;
		materializeFeedbackRef.current?.scrollIntoView?.({ block: "nearest" });
	}, [materializeFeedback]);

	const refreshWorkspace = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const [currRes, queueRes] = await Promise.all([
				fetch("/api/curriculum", { cache: "no-store" }),
				fetch("/api/queue", { cache: "no-store" }).catch(() => null),
			]);
			const currData = (await currRes.json().catch(() => ({}))) as CurriculumOverviewData & {
				error?: string;
			};
			if (!currRes.ok) {
				throw new Error(currData.error || `Failed to load courses (${currRes.status})`);
			}
			setCurriculum(currData);
			setSelectedCourseId((prev) => {
				if (prev && currData.courses.some((c) => c.courseId === prev)) return prev;
				return resolveInitialCourseId(currData, initialCourseId);
			});

			if (queueRes?.ok) {
				const queueData = (await queueRes.json().catch(() => null)) as {
					milestoneForecasts?: MilestoneForecast[];
				} | null;
				if (Array.isArray(queueData?.milestoneForecasts)) {
					setForecasts(queueData.milestoneForecasts);
				}
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to load curriculum");
		} finally {
			setLoading(false);
		}
	}, [initialCourseId]);

	useEffect(() => {
		if (initialCurriculum === null) {
			void refreshWorkspace();
		} else {
			// Load milestone forecasts non-blockingly when curriculum was SSR-seeded
			void fetch("/api/queue", { cache: "no-store" })
				.then((res) => (res.ok ? res.json() : null))
				.then((data: { milestoneForecasts?: MilestoneForecast[] } | null) => {
					if (Array.isArray(data?.milestoneForecasts)) {
						setForecasts(data.milestoneForecasts);
					}
				})
				.catch(() => {});
		}
	}, [initialCurriculum, refreshWorkspace]);

	useEffect(() => {
		if (!notifyHub) return;
		const offs = [
			notifyHub.subscribe("curriculum-changed", () => void refreshWorkspace()),
			notifyHub.subscribe("queue-changed", () => void refreshWorkspace()),
		];
		return () => {
			for (const off of offs) off();
		};
	}, [notifyHub, refreshWorkspace]);

	const terms = useMemo(() => curriculum?.terms ?? [], [curriculum]);
	const courses = useMemo(() => curriculum?.courses ?? [], [curriculum]);
	const chapters = useMemo(() => curriculum?.chapters ?? [], [curriculum]);
	const allMilestones = useMemo(() => curriculum?.milestones ?? [], [curriculum]);
	const deferredByCourse = useMemo(
		() => curriculum?.deferredNodeIdsByCourse ?? {},
		[curriculum],
	);

	const termsById = useMemo(() => new Map(terms.map((t) => [t.termId, t])), [terms]);
	const coursesById = useMemo(() => new Map(courses.map((c) => [c.courseId, c])), [courses]);
	const forecastsByMilestoneId = useMemo(
		() => new Map(forecasts.map((f) => [f.milestoneId, f])),
		[forecasts],
	);

	const sortedMilestones = useMemo(
		() => [...allMilestones].sort((a, b) => a.dueDate.localeCompare(b.dueDate)),
		[allMilestones],
	);

	const selectedCourse = useMemo(
		() => courses.find((c) => c.courseId === selectedCourseId) ?? courses[0] ?? null,
		[courses, selectedCourseId],
	);

	const selectedCourseChapters = useMemo(() => {
		if (!selectedCourse) return [];
		return chapters
			.filter((ch) => ch.courseId === selectedCourse.courseId)
			.sort((a, b) => a.order - b.order);
	}, [chapters, selectedCourse]);

	const selectedCourseGroups = useMemo(() => {
		let titled = 0;
		return groupChapters(selectedCourseChapters).map((group) => ({
			group,
			groupIndex: group.title ? ++titled : 0,
		}));
	}, [selectedCourseChapters]);

	const toggleChapterGroup = useCallback((key: string) => {
		setCollapsedChapterGroups((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	}, []);

	const selectCourse = useCallback((courseId: string) => {
		setSelectedCourseId(courseId);
		setMaterializeFeedback(null);
		// The rail is sticky: without a reset, switching while deep in one
		// syllabus lands mid-list in the next one.
		contentScrollRef.current?.scrollTo?.({ top: 0 });
	}, []);

	const selectedCourseMilestones = useMemo(() => {
		if (!selectedCourse) return [];
		return sortedMilestones.filter((ms) => ms.courseId === selectedCourse.courseId);
	}, [sortedMilestones, selectedCourse]);

	const handleStudyChapter = async (course: CourseScope, chapter: NaturalChapter) => {
		if (startingChapterId) return;
		if (catalog && (!configured || zeroKeys)) {
			setSetupOpen(true);
			return;
		}
		const strong = catalog?.slots.strong?.model;
		if (selectedModelUnavailable(catalog, strong ? `${strong.provider}:${strong.id}` : undefined)) {
			openModelPicker();
			return;
		}

		setStartingChapterId(chapter.chapterId);
		setError(null);
		const courseLabel = course.title || course.courseId;
		const promptTitle = `Study ${courseLabel}: ${chapter.title}`;
		try {
			const target = await starterRef.current.start(
				{ title: promptTitle },
				fetch,
				JSON.stringify(catalog?.slots.strong),
			);
			router.push(target);
		} catch {
			router.push(`/chat/new?prompt=${encodeURIComponent(promptTitle)}`);
		} finally {
			setStartingChapterId(null);
		}
	};

	const handleMaterialize = async (chapter: NaturalChapter) => {
		const trimmed = sourceText.trim();
		if (!trimmed || materializing) return;
		setMaterializing(true);
		setError(null);
		setMaterializeFeedback(null);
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
				result?: { createdNodeIds?: string[]; linkedNodeIds?: string[] };
			};
			if (!res.ok) {
				throw new Error(data.error || `Materialization failed (${res.status})`);
			}
			const createdCount = data.result?.createdNodeIds?.length ?? 0;
			const linkedCount = data.result?.linkedNodeIds?.length ?? 0;
			setMaterializeFeedback({
				chapterId: chapter.chapterId,
				kind: "ok",
				text: `Extracted concepts for "${chapter.title}" (${createdCount} created, ${linkedCount} linked).`,
			});
			setExpandedChapterId(null);
			setSourceText("");
			await refreshWorkspace();
		} catch (err) {
			setMaterializeFeedback({
				chapterId: chapter.chapterId,
				kind: "error",
				text: err instanceof Error ? err.message : "Failed to materialize chapter",
			});
		} finally {
			setMaterializing(false);
		}
	};

	const handleClearSelectedFile = () => {
		setSelectedFile(null);
		if (fileInputRef.current) {
			try {
				fileInputRef.current.value = "";
			} catch {
				// Ignore synthetic DOM restrictions
			}
		}
	};

	const handleFileSelect = (file: File | undefined) => {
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
		reader.onerror = () => setError("Failed to read selected file");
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

		const allPendingMilestones: DraftMilestone[] =
			msTitle.trim() && msDueDate.trim()
				? [...milestones, { title: msTitle.trim(), dueDate: msDueDate.trim(), kind: msKind }]
				: milestones;

		setImporting(true);
		setError(null);
		setImportSummary(null);
		try {
			let res: Response;
			if (selectedFile) {
				const formData = new FormData();
				formData.append("file", selectedFile);
				formData.append("courseTitle", trimmedCourse);
				if (courseCode.trim()) formData.append("courseId", courseCode.trim());
				if (termTitle.trim()) formData.append("termTitle", termTitle.trim());
				if (startDate.trim()) formData.append("startDate", startDate.trim());
				if (endDate.trim()) formData.append("endDate", endDate.trim());
				if (allPendingMilestones.length > 0) {
					formData.append("milestones", JSON.stringify(allPendingMilestones));
				}
				if (trimmedSyllabus) formData.append("syllabusText", trimmedSyllabus);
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
						...(courseCode.trim() ? { courseId: courseCode.trim() } : {}),
						...(termTitle.trim() ? { termTitle: termTitle.trim() } : {}),
						...(startDate.trim() ? { startDate: startDate.trim() } : {}),
						...(endDate.trim() ? { endDate: endDate.trim() } : {}),
						...(allPendingMilestones.length > 0 ? { milestones: allPendingMilestones } : {}),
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
				courseId: data.course?.courseId,
				courseTitle: data.course?.title ?? trimmedCourse,
				chapterCount: importedChapters.length,
				milestoneCount: importedMilestones.length,
				chapterTitles: importedChapters.map((c) => c.title),
			});
			if (data.course?.courseId) {
				selectCourse(data.course.courseId);
			}
			setCourseTitle("");
			setCourseCode("");
			setTermTitle("");
			setStartDate("");
			setEndDate("");
			setSyllabusText("");
			handleClearSelectedFile();
			setMilestones([]);
			setMsTitle("");
			setMsDueDate("");
			await refreshWorkspace();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to import syllabus");
		} finally {
			setImporting(false);
		}
	};

	const renderMilestoneReadiness = (ms: Milestone) => {
		const forecast = forecastsByMilestoneId.get(ms.milestoneId);
		if (forecast) {
			const pct = Math.round(forecast.projectedReadiness * 100);
			return (
				<div className="mt-2.5 space-y-1.5">
					<div className="flex items-center justify-between text-[11px]">
						<span className="font-mono text-muted-foreground">{pct}% ready</span>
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
				<div className="flex items-center justify-between text-[11px]">
					<span className="font-mono text-muted-foreground">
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
				className="scroll-mt-16 rounded-xl border border-border/80 bg-card p-4 transition-colors"
			>
				<div className="flex flex-wrap items-start justify-between gap-3">
					<div className="min-w-0 flex-1">
						<div className="flex flex-wrap items-center gap-2">
							<span className="inline-flex size-6 items-center justify-center rounded-md border border-border/80 bg-background font-mono text-[11px] font-medium text-muted-foreground">
								{ch.order}
							</span>
							<h3 className="text-sm font-medium text-foreground">
								{ch.title}
							</h3>
							<StatusBadge text={badge.text} color={badge.color} />
							{prereqCount > 0 && (
								<StatusBadge
									text={
										telemetryMode
											? `L2 · ${prereqCount} prereq`
											: `${prereqCount} prereq`
									}
									color="var(--lh-accent)"
								/>
							)}
						</div>
						<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 pl-8 font-mono text-[11px] text-muted-foreground">
							<span>Target {ch.targetDate.slice(0, 10)}</span>
							<span>{ch.nodeIds.length} concept(s)</span>
							{ch.estimatedMinutes ? (
								<span>~{ch.estimatedMinutes}m</span>
							) : null}
							{telemetryMode && <span>{ch.chapterId}</span>}
						</div>
					</div>

					<div className="flex flex-wrap items-center gap-2">
						{isUnmaterialized && (
							<Button
								type="button"
								size="xs"
								variant={isExpanded ? "secondary" : "outline"}
								data-testid={`ws-materialize-toggle-${ch.chapterId}`}
								onClick={() => {
									if (isExpanded) {
										setExpandedChapterId(null);
									} else {
										setExpandedChapterId(ch.chapterId);
										setMaterializeFeedback(null);
										setSourceText(
											(ch.keyPoints ?? []).map((point) => `- ${point}`).join("\n"),
										);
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
							data-testid={`study-chapter-${ch.chapterId}`}
							disabled={Boolean(startingChapterId)}
							onClick={() => void handleStudyChapter(course, ch)}
						>
							<PlayIcon className="size-3" />
							{isStarting ? "Starting…" : "Study Chapter"}
						</Button>
					</div>
				</div>

				{isExpanded && (
					<div
						ref={materializeFormRef}
						data-testid={`ws-materialize-form-${ch.chapterId}`}
						className="mt-3.5 flex flex-col gap-2.5 border-t border-border/60 pt-3.5"
					>
						<label
							htmlFor={`ws-materialize-src-${ch.chapterId}`}
							className="text-xs font-medium text-muted-foreground"
						>
							Paste lecture notes or textbook excerpt to extract concepts
						</label>
						{ch.keyPoints && ch.keyPoints.length > 0 ? (
							<p className="text-[11px] text-muted-foreground">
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
							className="w-full resize-y rounded-lg border border-border/80 bg-background/70 px-3 py-2 text-xs outline-none focus:border-[var(--lh-accent)]"
						/>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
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
							"mt-3 rounded-lg border px-3 py-2 text-[11px]",
							materializeFeedback.kind === "error"
								? "border-destructive/40 bg-destructive/10 text-destructive"
								: "border-[var(--lh-success)]/40 bg-[var(--lh-success)]/10 text-foreground",
						)}
					>
						{materializeFeedback.text}
					</p>
				)}
			</li>
		);
	};

	return (
		<div
			data-testid="courses-workspace"
			className="flex h-dvh min-h-0 flex-col bg-background font-ui text-foreground"
		>
			<TopBar>
				<h1 className="font-title text-2xl tracking-tight text-foreground">
					Courses &amp; Syllabus
				</h1>
				<div className="ml-auto flex items-center gap-2">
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
				</div>
			</TopBar>

			<div ref={contentScrollRef} className="flex-1 overflow-y-auto px-5 md:px-8">
				<div className="mx-auto flex w-full max-w-6xl flex-col gap-6 py-6">
					{error && (
						<p
							role="alert"
							data-testid="courses-error"
							className="rounded-xl border border-destructive/50 bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
						>
							{error}
						</p>
					)}

					{activeTab === "import" ? (
						<section
							data-testid="courses-import-view"
							className="mx-auto w-full max-w-3xl rounded-2xl border border-border/80 bg-card p-6 shadow-xs"
						>
							<div className="mb-5 border-b border-border/70 pb-4">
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
									className="mb-5 rounded-xl border border-[var(--lh-success)]/40 bg-[var(--lh-success)]/10 p-4 text-xs"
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
									<p className="mt-1.5 font-mono text-muted-foreground">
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
											className="h-9 w-full rounded-lg border border-border/80 bg-background/70 px-3 text-xs outline-none transition-colors focus:border-[var(--lh-accent)]"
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
											className="h-9 w-full rounded-lg border border-border/80 bg-background/70 px-3 font-mono text-xs outline-none transition-colors focus:border-[var(--lh-accent)]"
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
											className="h-9 w-full rounded-lg border border-border/80 bg-background/70 px-3 text-xs outline-none transition-colors focus:border-[var(--lh-accent)]"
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
											className="h-9 w-full rounded-lg border border-border/80 bg-background/70 px-3 font-mono text-xs outline-none transition-colors focus:border-[var(--lh-accent)]"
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
											className="h-9 w-full rounded-lg border border-border/80 bg-background/70 px-3 font-mono text-xs outline-none transition-colors focus:border-[var(--lh-accent)]"
										/>
									</div>
								</div>

								{/* Dynamic Milestone Rows */}
								<div className="rounded-xl border border-border/80 bg-background/45 p-3.5">
									<div className="mb-2 text-xs font-medium text-muted-foreground">
										Milestones &amp; Exam Dates (optional)
									</div>
									{milestones.length > 0 && (
										<ul className="mb-2.5 flex flex-col gap-1.5">
											{milestones.map((ms, idx) => (
												<li
													key={idx}
													className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-card px-2.5 py-1.5 text-xs"
												>
													<span className="flex items-center gap-2">
														<StatusBadge text={milestoneKindLabel(ms.kind)} color="var(--lh-accent)" />
														<span className="font-medium text-foreground">{ms.title}</span>
														<span className="font-mono text-muted-foreground">{ms.dueDate}</span>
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
											className="h-8 min-w-44 flex-1 rounded-lg border border-border/80 bg-background px-2.5 text-xs outline-none focus:border-[var(--lh-accent)]"
										/>
										<input
											type="date"
											aria-label="Milestone Due Date"
											value={msDueDate}
											onChange={(e) => setMsDueDate(e.target.value)}
											className="h-8 rounded-lg border border-border/80 bg-background px-2.5 font-mono text-xs outline-none focus:border-[var(--lh-accent)]"
										/>
										<select
											aria-label="Milestone Kind"
											value={msKind}
											onChange={(e) => setMsKind(e.target.value as DraftMilestone["kind"])}
											className="h-8 rounded-lg border border-border/80 bg-background px-2.5 text-xs outline-none focus:border-[var(--lh-accent)]"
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
											"mb-2.5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed px-4 py-3 text-xs transition-colors",
											dragActive
												? "border-[var(--lh-accent)] bg-[var(--lh-accent)]/10"
												: "border-border/80 bg-background/45",
										)}
									>
										<div className="flex items-center gap-2.5 text-muted-foreground">
											<FileUpIcon className="size-4 shrink-0 text-[var(--lh-accent)]" />
											<span>
												Drop a <span className="font-mono text-foreground">.pdf</span>,{" "}
												<span className="font-mono text-foreground">.md</span>, or{" "}
												<span className="font-mono text-foreground">.txt</span> syllabus here
											</span>
										</div>
										<label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border/80 bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent">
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
										<div className="mb-2.5 flex items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/40 px-3 py-2 text-xs">
											<div className="flex min-w-0 items-center gap-2">
												<FileTextIcon className="size-3.5 shrink-0 text-[var(--lh-accent)]" />
												<span className="truncate font-medium text-foreground">
													{selectedFile.name}
												</span>
												<span className="shrink-0 font-mono text-[11px] text-muted-foreground">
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
										className="w-full resize-y rounded-xl border border-border/80 bg-background/70 px-3.5 py-2.5 font-mono text-xs outline-none transition-colors focus:border-[var(--lh-accent)]"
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
					) : (
						<>
							{/* Milestone Horizon Bar */}
							{sortedMilestones.length > 0 && (
								<section aria-label="Milestone Horizon" data-testid="milestone-horizon-bar">
									<div className="mb-2.5 flex items-center justify-between">
										<h2 className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
											Milestone Horizon{" "}
											<span className="font-mono">({sortedMilestones.length})</span>
										</h2>
									</div>
									<div className="grid auto-cols-[minmax(240px,1fr)] grid-flow-col gap-3 overflow-x-auto pb-1">
										{sortedMilestones.map((ms) => {
											const course = coursesById.get(ms.courseId);
											const countdown = formatCountdown(ms.dueDate);
											const isSelectedCourse = selectedCourse?.courseId === ms.courseId;
											return (
												<button
													key={ms.milestoneId}
													type="button"
													data-testid={`horizon-milestone-${ms.milestoneId}`}
													onClick={() => selectCourse(ms.courseId)}
													className={cn(
														"flex flex-col justify-between rounded-xl border p-3.5 text-left transition-colors",
														isSelectedCourse
															? "border-[var(--lh-accent)]/50 bg-card shadow-xs"
															: "border-border/75 bg-card/75 hover:border-border hover:bg-card",
													)}
												>
													<div>
														<div className="flex items-center justify-between gap-2">
															<span className="truncate font-mono text-[11px] text-muted-foreground">
																{course?.title || ms.courseId}
															</span>
															<StatusBadge
																text={milestoneKindLabel(ms.kind)}
																color="var(--lh-accent)"
															/>
														</div>
														<div className="mt-1.5 font-medium text-sm text-foreground">
															{ms.title}
														</div>
														<div className="mt-1 flex items-center gap-2 font-mono text-[11px]">
															<span className="text-muted-foreground">
																{ms.dueDate.slice(0, 10)}
															</span>
															<span
																className={cn(
																	countdown.urgent
																		? "text-[var(--lh-warning)]"
																		: "text-muted-foreground",
																)}
															>
																· {countdown.label}
															</span>
														</div>
													</div>
													{renderMilestoneReadiness(ms)}
												</button>
											);
										})}
									</div>
								</section>
							)}

							{/* Empty state or Master-Detail 2-Column Layout */}
							{loading && !curriculum ? (
								<div className="rounded-2xl border border-border/75 bg-card p-8 text-center text-xs text-muted-foreground">
									Loading courses and syllabi…
								</div>
							) : courses.length === 0 ? (
								<div
									data-testid="courses-empty-state"
									className="rounded-2xl border border-dashed border-border/80 bg-card/60 p-10 text-center"
								>
									<BookOpenIcon className="mx-auto size-7 text-muted-foreground/70" />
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
								<div className="grid grid-cols-1 gap-6 lg:grid-cols-[300px_1fr]">
									{/* Left Column: Terms & Courses */}
									<aside className="flex flex-col gap-4 lg:sticky lg:top-6 lg:max-h-[calc(100dvh-6rem)] lg:self-start lg:overflow-y-auto lg:overscroll-contain lg:pr-2">
										{terms.length > 0 && (
											<div className="rounded-xl border border-border/75 bg-card/70 p-3.5">
												<div className="mb-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
													Active Terms
												</div>
												<div className="flex flex-col gap-2">
													{terms.map((term) => (
														<div
															key={term.termId}
															className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/50 px-2.5 py-2 text-xs"
														>
															<div className="min-w-0">
																<div className="truncate font-medium text-foreground">
																	{term.name}
																</div>
																<div className="mt-0.5 font-mono text-[10.5px] text-muted-foreground">
																	{term.startDate.slice(0, 10)} → {term.endDate.slice(0, 10)}
																</div>
															</div>
															{term.active && (
																<StatusBadge text="Active" color="var(--lh-success)" />
															)}
														</div>
													))}
												</div>
											</div>
										)}

										<div className="flex flex-col gap-2">
											<div className="px-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
												Courses <span className="font-mono">({courses.length})</span>
											</div>
											{courses.map((course) => {
												const isSelected = selectedCourse?.courseId === course.courseId;
												const courseChCount = chapters.filter(
													(ch) => ch.courseId === course.courseId,
												).length;
												const deferredCount = deferredByCourse[course.courseId]?.length ?? 0;
												const term = termsById.get(course.termId);

												return (
													<button
														key={course.courseId}
														type="button"
														data-testid={`workspace-course-${course.courseId}`}
														aria-pressed={isSelected}
														onClick={() => selectCourse(course.courseId)}
														className={cn(
															"flex flex-col gap-1.5 rounded-xl border p-3.5 text-left transition-colors",
															isSelected
																? "border-[var(--lh-accent)]/60 bg-card shadow-xs"
																: "border-border/75 bg-card/60 hover:border-border hover:bg-card",
														)}
													>
														<div className="flex items-start justify-between gap-2">
															<span className="font-title text-base leading-snug tracking-tight text-foreground">
																{course.title || course.courseId}
															</span>
															<StatusBadge
																text={course.lifecycle}
																color={lifecycleColor(course.lifecycle)}
															/>
														</div>
														<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-[11px] text-muted-foreground">
															<span>{courseChCount} chapters</span>
															<span>· {deferredCount} deferred</span>
															{term && <span>· {term.name}</span>}
														</div>
														{telemetryMode && (
															<div className="font-mono text-[10.5px] text-muted-foreground/80">
																{course.courseId} · pool:{course.memoryPoolId}
															</div>
														)}
													</button>
												);
											})}
										</div>
									</aside>

									{/* Right Column: Selected Course Chapter Timeline */}
									{selectedCourse && (
										<section
											data-testid={`course-detail-${selectedCourse.courseId}`}
											className="flex flex-col gap-4"
										>
											<div className="rounded-2xl border border-border/80 bg-card p-5">
												<div className="flex flex-wrap items-start justify-between gap-3">
													<div>
														<div className="flex flex-wrap items-center gap-2.5">
															<h2 className="font-title text-2xl tracking-tight text-foreground">
																{selectedCourse.title || selectedCourse.courseId}
															</h2>
															<StatusBadge
																text={selectedCourse.lifecycle}
																color={lifecycleColor(selectedCourse.lifecycle)}
															/>
														</div>
														<div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-muted-foreground">
															{termsById.get(selectedCourse.termId) && (
																<span>{termsById.get(selectedCourse.termId)!.name}</span>
															)}
															<span>
																Target retention{" "}
																{Math.round(selectedCourse.targetRetentionBand[0] * 100)}%–
																{Math.round(selectedCourse.targetRetentionBand[1] * 100)}%
															</span>
															<span>{selectedCourseChapters.length} chapter(s)</span>
															{telemetryMode && (
																<span>
																	{selectedCourse.courseId} · {selectedCourse.memoryPoolId}
																</span>
															)}
														</div>
													</div>
												</div>

												{selectedCourseMilestones.length > 0 && (
													<div className="mt-4 flex flex-wrap gap-2 border-t border-border/60 pt-3">
														{selectedCourseMilestones.map((ms) => (
															<span
																key={ms.milestoneId}
																className="inline-flex items-center gap-1.5 rounded-lg border border-border/75 bg-background/60 px-2.5 py-1 text-xs"
															>
																<StatusBadge
																	text={milestoneKindLabel(ms.kind)}
																	color="var(--lh-accent)"
																/>
																<span className="font-medium text-foreground">
																	{ms.title}
																</span>
																<span className="font-mono text-[11px] text-muted-foreground">
																	{ms.dueDate.slice(0, 10)}
																</span>
															</span>
														))}
													</div>
												)}
											</div>

											{/* Chapter Timeline */}
											{selectedCourseChapters.length === 0 ? (
												<div className="rounded-xl border border-border/75 bg-card/60 p-6 text-center text-xs text-muted-foreground">
													No chapters mapped to this course yet.
												</div>
											) : (
												<div className="flex flex-col gap-3">
													{selectedCourseGroups.map(({ group, groupIndex }) => {
														const collapsed = collapsedChapterGroups.has(group.key);
														return (
															<section key={group.key} className="flex flex-col gap-3">
																{group.title ? (
																	<h3
																		data-testid={`workspace-chapter-group-${groupIndex}`}
																		className="sticky top-0 z-10 rounded-xl border border-border/60 bg-background px-3.5 py-2.5"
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
																			<span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
																				{group.title}
																			</span>
																			<span className="font-mono text-[11px] text-muted-foreground">
																				{group.chapters.length} chapter(s)
																			</span>
																		</button>
																	</h3>
																) : null}
																{!collapsed && (
																	<ol className="flex flex-col gap-3">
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
