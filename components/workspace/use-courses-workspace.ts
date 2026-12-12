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
import { useSidebar } from "@/components/sidebar-context";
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


export function chapterStatusBadge(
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

/** Dot tone for a chapter's materialization state. */
export function chapterTone(status: NaturalChapter["materializationStatus"]): "success" | "info" | "neutral" {
	if (status === "materialized") return "success";
	if (status === "skeleton") return "neutral";
	return "info";
}

export function lifecycleColor(lifecycle: CourseScope["lifecycle"]): string | undefined {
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

export function milestoneKindLabel(kind: string): string {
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

export function humanizeId(id: string): string {
	const words = id.replace(/[_\-]+/g, " ").trim();
	return words ? words.charAt(0).toUpperCase() + words.slice(1) : id;
}

export function formatCountdown(dueDate: string): { label: string; urgent: boolean } {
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

export function isPdfFile(file: File): boolean {
	return file.name.toLowerCase().endsWith(".pdf") || file.type === "application/pdf";
}

export function formatFileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function resolveInitialCourseId(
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

/** The workspace model: every piece of data, state and handler the Courses
 *  surfaces render. Extracted from CoursesWorkspace (C5) without behaviour
 *  changes; panels receive this object. */
export function useCoursesWorkspace({
	initialCurriculum = null,
	initialTab = "courses",
	initialCourseId = null,
	initialConfigured = true,
}: CoursesWorkspaceProps) {
	const router = useRouter();
	const notifyHub = useNotifyHub();
	const { appearance } = useAppearance();
	const telemetryMode = appearance.telemetryMode;
	// The sidebar owns the course list on wide screens; the header switcher is
	// the collapsed/narrow fallback. `useSidebar` has a safe default context,
	// so standalone test renders (no provider) still work.
	const { open: sidebarOpen } = useSidebar();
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
				{ title: promptTitle, chapterId: chapter.chapterId },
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

	return {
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
	};
}

export type CoursesWorkspaceModel = ReturnType<typeof useCoursesWorkspace>;
