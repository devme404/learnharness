"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
	ArrowLeftIcon,
	ArrowRightIcon,
	CheckCircle2Icon,
	ClockIcon,
	FlameIcon,
	RefreshCwIcon,
	RotateCcwIcon,
	SparklesIcon,
	TrophyIcon,
	XCircleIcon,
	ZapIcon,
} from "lucide-react";
import {
	computeDrillSessionStats,
	type DrillAttemptRecord,
	type DrillSubmissionFeedback,
} from "@/components/harness/drill-session-stats";
import { useAppearance } from "@/components/settings/appearance";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { StatusBadge } from "@/components/ui/status-badge";
import { StatusDot } from "@/components/ui/badge";
import { ProgressBar } from "@/components/ui/primitives";
import { EmptyState } from "@/components/ui/empty-state";
import { useSidebarAutoCollapse } from "@/components/sidebar-context";
import { Select } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import type { CompiledDrillItem } from "@/src/core";

export interface DrillsWorkspaceProps {
	initialCourseId?: string;
}

interface SessionAttemptDetail extends DrillAttemptRecord {
	prompt: string;
	questionType: string;
	expectedTimeLimitMs?: number;
}

const CONFIDENCE_LEVELS = [1, 2, 3, 4, 5] as const;

function formatQuestionType(questionType: string, telemetryMode: boolean): string {
	if (telemetryMode) return questionType;
	switch (questionType) {
		case "recall_mcq":
			return "Multiple Choice";
		case "short_answer":
			return "Short Answer";
		case "cloze":
			return "Fill in the Blank";
		case "true_false":
			return "True / False";
		default:
			return questionType
				.split("_")
				.filter(Boolean)
				.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
				.join(" ");
	}
}

function formatSeconds(ms: number): string {
	return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

function computeBestStreak(attempts: ReadonlyArray<DrillAttemptRecord>): number {
	let best = 0;
	let current = 0;
	for (const attempt of attempts) {
		if (attempt.correct) {
			current += 1;
			if (current > best) best = current;
		} else {
			current = 0;
		}
	}
	return best;
}

function resolveExpectedAnswerDisplay(
	drill: CompiledDrillItem | null,
	expectedAnswer: string,
): string {
	if (!expectedAnswer) return "";
	const matchedOption = drill?.options?.find((opt) => opt.id === expectedAnswer);
	return matchedOption ? matchedOption.label : expectedAnswer;
}

/** A readable course label for the filter's options; the id is the key, never
 *  the label. Pure and local — no catalog dependency. */
function humanizeCourseId(courseId: string): string {
	const words = courseId.replace(/[_\-]+/g, " ").trim();
	return words ? words.charAt(0).toUpperCase() + words.slice(1) : courseId;
}

/**
 * Full-screen, keyboard-first flow-state arena for Q6 timed recall drills.
 * Fetches compiled drills (`GET /api/drills`), grades attempts (`POST /api/drills`),
 * precompiles missing drills (`POST /api/maintenance`), and renders a per-item
 * latency summary when a session finishes.
 */
export function DrillsWorkspace({ initialCourseId }: DrillsWorkspaceProps) {
	const { appearance } = useAppearance();
	const telemetryMode = appearance.telemetryMode;

	const [selectedCourseId, setSelectedCourseId] = useState<string>(initialCourseId ?? "");
	const [knownCourseIds, setKnownCourseIds] = useState<string[]>(() =>
		initialCourseId ? [initialCourseId] : [],
	);
	/** courseId → title, so the filter reads "Signals & Systems", not "ee201".
	 *  Quiet: a failed read leaves the humanized id in place. */
	const [courseTitlesById, setCourseTitlesById] = useState<Record<string, string>>({});
	useEffect(() => {
		let cancelled = false;
		void fetch("/api/curriculum", { cache: "no-store" })
			.then((res) => (res.ok ? (res.json() as Promise<{ courses?: Array<{ courseId?: string; title?: string }> }>) : null))
			.then((body) => {
				if (cancelled || !body) return;
				const titles: Record<string, string> = {};
				for (const course of body.courses ?? []) {
					if (course.courseId && course.title) titles[course.courseId] = course.title;
				}
				setCourseTitlesById(titles);
			})
			.catch(() => {
				/* offline or a test environment without a backend */
			});
		return () => {
			cancelled = true;
		};
	}, []);
	const [drills, setDrills] = useState<CompiledDrillItem[]>([]);
	const [loading, setLoading] = useState(true);
	const [fetchError, setFetchError] = useState<string | null>(null);

	const [precompiling, setPrecompiling] = useState(false);
	const [precompileMessage, setPrecompileMessage] = useState<string | null>(null);
	const [precompileError, setPrecompileError] = useState<string | null>(null);

	const [currentIndex, setCurrentIndex] = useState(0);
	const [answerText, setAnswerText] = useState("");
	const [confidenceLevel, setConfidenceLevel] = useState<number | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [submitError, setSubmitError] = useState<string | null>(null);
	const [feedback, setFeedback] = useState<DrillSubmissionFeedback | null>(null);
	const [attempts, setAttempts] = useState<SessionAttemptDetail[]>([]);
	const [sessionComplete, setSessionComplete] = useState(false);
	const [elapsedMs, setElapsedMs] = useState(0);

	const startPerfRef = useRef<number>(
		typeof performance !== "undefined" ? performance.now() : 0,
	);
	const inputRef = useRef<HTMLInputElement | null>(null);

	useEffect(() => {
		setSelectedCourseId(initialCourseId ?? "");
		if (initialCourseId) {
			setKnownCourseIds((prev) =>
				prev.includes(initialCourseId) ? prev : [...prev, initialCourseId].sort(),
			);
		}
	}, [initialCourseId]);

	const loadDrills = useCallback(async (courseFilter: string) => {
		setLoading(true);
		setFetchError(null);
		try {
			const query = courseFilter ? `?courseId=${encodeURIComponent(courseFilter)}` : "";
			const res = await fetch(`/api/drills${query}`, { cache: "no-store" });
			const payload = (await res.json().catch(() => ({}))) as {
				drills?: CompiledDrillItem[];
				error?: string;
			};
			if (!res.ok) {
				throw new Error(payload.error || `Failed to load drills (${res.status})`);
			}
			const loaded = Array.isArray(payload.drills) ? payload.drills : [];
			setDrills(loaded);
			setKnownCourseIds((prev) => {
				const next = new Set(prev);
				if (courseFilter) next.add(courseFilter);
				for (const item of loaded) {
					if (item.courseId) next.add(item.courseId);
				}
				return Array.from(next).sort();
			});
			setCurrentIndex(0);
			setAnswerText("");
			setConfidenceLevel(null);
			setFeedback(null);
			setSubmitError(null);
			setAttempts([]);
			setSessionComplete(false);
			setElapsedMs(0);
		} catch (err) {
			setFetchError(err instanceof Error ? err.message : "Failed to load timed drills");
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadDrills(selectedCourseId);
	}, [selectedCourseId, loadDrills]);

	const currentDrill = drills[currentIndex] ?? null;
	const currentDrillId = currentDrill?.drillId;

	useEffect(() => {
		if (loading || sessionComplete || !currentDrillId || feedback) return;
		const startedAt = typeof performance !== "undefined" ? performance.now() : 0;
		startPerfRef.current = startedAt;
		setElapsedMs(0);

		const intervalId = window.setInterval(() => {
			if (typeof performance !== "undefined") {
				setElapsedMs(Math.max(0, Math.round(performance.now() - startPerfRef.current)));
			}
		}, 80);
		return () => window.clearInterval(intervalId);
	}, [loading, sessionComplete, currentDrillId, currentIndex, feedback]);

	const submitAnswer = useCallback(
		async (rawAnswer: string) => {
			if (!currentDrill || submitting || feedback || sessionComplete) return;
			const trimmed = rawAnswer.trim();
			if (!trimmed) return;

			const measuredMs =
				typeof performance !== "undefined"
					? Math.max(0, Math.round(performance.now() - startPerfRef.current))
					: elapsedMs;
			setElapsedMs(measuredMs);
			setSubmitting(true);
			setSubmitError(null);

			try {
				const body: {
					drillId: string;
					answer: string;
					latencyMs: number;
					confidence?: number;
				} = {
					drillId: currentDrill.drillId,
					answer: trimmed,
					latencyMs: measuredMs,
					...(confidenceLevel !== null ? { confidence: (confidenceLevel - 1) / 4 } : {}),
				};
				const res = await fetch("/api/drills", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});
				const payload = (await res.json().catch(() => ({}))) as Partial<DrillSubmissionFeedback> & {
					error?: string;
				};
				if (!res.ok) {
					throw new Error(payload.error || `Drill submission failed (${res.status})`);
				}
				const graded =
					payload.graded === true ||
					(payload.graded === undefined && typeof payload.correct === "boolean");
				const normalizedCorrect =
					graded && typeof payload.correct === "boolean" ? payload.correct : null;
				const resolvedFeedback: DrillSubmissionFeedback = {
					ok: true,
					drillId: payload.drillId ?? currentDrill.drillId,
					graded,
					ungraded: !graded,
					correct: normalizedCorrect,
					expectedAnswer: typeof payload.expectedAnswer === "string" ? payload.expectedAnswer : "",
					latencyMs: typeof payload.latencyMs === "number" ? payload.latencyMs : measuredMs,
					...(typeof payload.rationale === "string" ? { rationale: payload.rationale } : {}),
					...(Array.isArray(payload.matchedConcepts)
						? { matchedConcepts: payload.matchedConcepts }
						: {}),
					...(Array.isArray(payload.missedConcepts)
						? { missedConcepts: payload.missedConcepts }
						: {}),
					...(Array.isArray(payload.conditionsSatisfied)
						? { conditionsSatisfied: payload.conditionsSatisfied }
						: {}),
					...(Array.isArray(payload.conditionsMissed)
						? { conditionsMissed: payload.conditionsMissed }
						: {}),
					...(typeof payload.retry === "boolean" ? { retry: payload.retry } : {}),
					...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
				};
				setFeedback(resolvedFeedback);
				if (resolvedFeedback.graded && resolvedFeedback.correct !== null) {
					setAttempts((prev) => [
						...prev,
						{
							drillId: resolvedFeedback.drillId,
							correct: resolvedFeedback.correct!,
							latencyMs: resolvedFeedback.latencyMs,
							prompt: currentDrill.prompt,
							questionType: currentDrill.questionType,
							expectedTimeLimitMs: currentDrill.expectedTimeLimitMs,
						},
					]);
				}
			} catch (err) {
				setSubmitError(err instanceof Error ? err.message : "Failed to grade drill attempt");
			} finally {
				setSubmitting(false);
			}
		},
		[currentDrill, submitting, feedback, sessionComplete, elapsedMs, confidenceLevel],
	);

	const handleRetry = useCallback(() => {
		setFeedback(null);
		setSubmitError(null);
		setAnswerText("");
		setConfidenceLevel(null);
		setElapsedMs(0);
		if (typeof requestAnimationFrame !== "undefined") {
			requestAnimationFrame(() => inputRef.current?.focus());
		}
	}, []);

	const handleAdvance = useCallback(() => {
		if (drills.length === 0) return;
		if (currentIndex + 1 >= drills.length) {
			setSessionComplete(true);
			setFeedback(null);
			return;
		}
		setCurrentIndex((prev) => prev + 1);
		setAnswerText("");
		setConfidenceLevel(null);
		setFeedback(null);
		setSubmitError(null);
		setElapsedMs(0);
		if (typeof requestAnimationFrame !== "undefined") {
			requestAnimationFrame(() => inputRef.current?.focus());
		}
	}, [drills.length, currentIndex]);

	const handleRunAgain = useCallback(() => {
		setCurrentIndex(0);
		setAnswerText("");
		setConfidenceLevel(null);
		setFeedback(null);
		setSubmitError(null);
		setAttempts([]);
		setSessionComplete(false);
		setElapsedMs(0);
		if (typeof requestAnimationFrame !== "undefined") {
			requestAnimationFrame(() => inputRef.current?.focus());
		}
	}, []);

	const handlePrecompile = useCallback(async () => {
		if (precompiling) return;
		setPrecompiling(true);
		setPrecompileError(null);
		setPrecompileMessage(null);
		try {
			const res = await fetch("/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "run",
					kind: "drill_precompile",
					deterministic: true,
					...(selectedCourseId ? { courseId: selectedCourseId } : {}),
				}),
			});
			const payload = (await res.json().catch(() => ({}))) as {
				error?: string;
				result?: {
					createdCount?: number;
					appendedCount?: number;
					accepted?: unknown[];
				};
			};
			if (!res.ok) {
				throw new Error(payload.error || `Failed to precompile drills (${res.status})`);
			}
			const result = payload.result;
			const createdCount =
				typeof result?.createdCount === "number"
					? result.createdCount
					: typeof result?.appendedCount === "number"
						? result.appendedCount
						: Array.isArray(result?.accepted)
							? result.accepted.length
							: 0;
			if (createdCount === 0) {
				setPrecompileMessage(
					"No new drills could be compiled yet. Materialize a course chapter or promote concepts from a chat first.",
				);
			} else {
				setPrecompileMessage(`Compiled ${createdCount} new drill${createdCount === 1 ? "" : "s"}.`);
				await loadDrills(selectedCourseId);
			}
		} catch (err) {
			setPrecompileError(err instanceof Error ? err.message : "Failed to precompile drills");
		} finally {
			setPrecompiling(false);
		}
	}, [precompiling, selectedCourseId, loadDrills]);

	// Keyboard shortcuts: Enter advances when feedback is visible; 1–5 sets confidence outside inputs.
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.metaKey || e.ctrlKey || e.altKey) return;
			const activeEl = document.activeElement;
			const tagName = activeEl?.tagName?.toUpperCase();
			const insideField =
				tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT";

			if (feedback && e.key === "Enter" && !e.repeat) {
				e.preventDefault();
				if (feedback.graded) handleAdvance();
				else handleRetry();
				return;
			}

			if (!insideField && !feedback && !submitting && !sessionComplete && currentDrill) {
				if (e.key >= "1" && e.key <= "5") {
					const level = Number(e.key);
					e.preventDefault();
					setConfidenceLevel((prev) => (prev === level ? null : level));
					return;
				}
				if (currentDrill.options && currentDrill.options.length > 0 && e.key.length === 1) {
					const idx = e.key.toLowerCase().charCodeAt(0) - 97;
					if (idx >= 0 && idx < currentDrill.options.length) {
						e.preventDefault();
						void submitAnswer(currentDrill.options[idx]!.id);
						return;
					}
				}
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [feedback, submitting, sessionComplete, currentDrill, handleAdvance, handleRetry, submitAnswer]);

	const stats = useMemo(() => computeDrillSessionStats(attempts), [attempts]);
	const bestStreak = useMemo(() => computeBestStreak(attempts), [attempts]);
	const maxAttemptLatency = useMemo(() => {
		let max = 1000;
		for (const item of attempts) {
			if (item.latencyMs > max) max = item.latencyMs;
		}
		return max;
	}, [attempts]);

	const hasOptions = Boolean(currentDrill?.options && currentDrill.options.length > 0);
	const displayProgress =
		drills.length === 0
			? "0 / 0"
			: sessionComplete
				? `${drills.length} / ${drills.length}`
				: `${currentIndex + 1} / ${drills.length}`;

	// Focus mode (plan P3): a live round owns the window; the shell collapses
	// to the rail and comes back when the summary lands.
	useSidebarAutoCollapse(drills.length > 0 && !sessionComplete && !loading && !fetchError);

	return (
		<div
			data-testid="drills-workspace"
			className="flex h-dvh min-h-0 flex-col bg-background font-ui text-foreground"
		>
			<PageHeader
				title="Timed Recall Drills"
				actions={
					<>

					<label htmlFor="drills-course-filter" className="sr-only">
						Filter drills by course
					</label>
					<Select
						id="drills-course-filter"
						data-testid="drills-course-filter"
						value={selectedCourseId}
						onChange={(e) => setSelectedCourseId(e.target.value)}
					>
						<option value="">All Courses</option>
						{knownCourseIds.map((courseId) => (
							<option key={courseId} value={courseId}>
								{courseTitlesById[courseId] ?? humanizeCourseId(courseId)}
							</option>
						))}
					</Select>
					<Button
						type="button"
						size="sm"
						variant="outline"
						data-testid="drills-precompile-btn"
						disabled={precompiling}
						onClick={() => void handlePrecompile()}
					>
						<SparklesIcon className="size-3.5" />
						{precompiling ? "Precompiling…" : "Precompile Drills"}
					</Button>
					<Button
						type="button"
						size="icon-sm"
						variant="ghost"
						aria-label="Refresh drills"
						data-testid="drills-refresh-btn"
						disabled={loading}
						onClick={() => void loadDrills(selectedCourseId)}
					>
						<RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
					</Button>
					</>
				}
			/>

			<div className="flex-1 overflow-y-auto">
				<div className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-6 py-10">
					{/* One quiet progress line while drilling; the full stats live
					    in the round summary. */}
					{drills.length > 0 && !sessionComplete && (
						<section data-testid="drills-telemetry-strip" className="flex items-center gap-4">
							<div className="min-w-0 flex-1">
								<div className="mb-1.5 flex items-baseline justify-between gap-3 text-xs text-ink-secondary">
									<span className="tabular-nums">{displayProgress}</span>
									<span data-testid="drills-timer" className="tabular-nums">
										{feedback
											? `${formatSeconds(feedback.latencyMs)} (${feedback.latencyMs} ms)`
											: formatSeconds(elapsedMs)}
									</span>
								</div>
								<ProgressBar
									label="Drill progress"
									value={drills.length > 0 ? (attempts.length / drills.length) * 100 : 0}
									className="h-0.5"
								/>
							</div>
							<StatusDot tone="warning" label={`Streak ${stats.streak}`} />
							<span className="text-xs tabular-nums text-ink-secondary">
								{stats.accuracyPct !== null ? `${stats.accuracyPct}% correct` : "—"}
							</span>
						</section>
					)}

					{precompileError && (
						<p
							role="alert"
							data-testid="drills-precompile-error"
							className="rounded-card border border-danger-border bg-danger-subtle px-4 py-2.5 text-xs text-danger-fg"
						>
							{precompileError}
						</p>
					)}

					{precompileMessage && !precompileError && (
						<div
							data-testid="drills-precompile-message"
							className="rounded-card border border-border-subtle bg-card px-4 py-2.5 text-xs text-foreground"
						>
							{precompileMessage}
						</div>
					)}

					{loading ? (
						<Card tone="elevated" padding="lg" data-testid="drills-loading" className="flex flex-col gap-5">
							<span className="sr-only">Loading timed recall drills…</span>
							<div className="flex items-center justify-between border-b border-border-subtle pb-3.5">
								<div className="h-4 w-32 animate-pulse rounded-control bg-surface-hover" />
								<div className="h-4 w-16 animate-pulse rounded-control bg-surface-hover" />
							</div>
							<div className="flex flex-col gap-2.5 py-2">
								<div className="h-5 w-4/5 animate-pulse rounded-control bg-surface-hover" />
								<div className="h-5 w-3/5 animate-pulse rounded-control bg-surface-hover" />
							</div>
							<div className="h-10 w-full animate-pulse rounded-control bg-surface-hover" />
						</Card>
					) : fetchError ? (
						<div
							role="alert"
							data-testid="drills-fetch-error"
							className="flex items-center justify-between gap-3 rounded-card border border-danger-border bg-danger-subtle px-4 py-3 text-xs text-danger-fg"
						>
							<span>{fetchError}</span>
							<Button
								type="button"
								variant="outline"
								size="xs"
								onClick={() => void loadDrills(selectedCourseId)}
							>
								<RotateCcwIcon className="size-3" />
								Retry
							</Button>
						</div>
					) : drills.length === 0 ? (
						<EmptyState
							testid="drills-empty"
							icon={ZapIcon}
							title="No timed drills ready"
							description="Recall, discrimination, application, and transfer drills are compiled from your active courses and due reviews; free-text answers are graded semantically."
							actions={
								<>
									<Button
										type="button"
										size="sm"
										data-testid="drills-empty-precompile-btn"
										disabled={precompiling}
										onClick={() => void handlePrecompile()}
									>
										<SparklesIcon className="size-3.5" aria-hidden />
										{precompiling ? "Precompiling…" : "Precompile timed drills"}
									</Button>
									<Button type="button" variant="outline" size="sm" asChild>
										<Link href="/">
											<ArrowLeftIcon className="size-3.5" aria-hidden />
											Back to Today
										</Link>
									</Button>
								</>
							}
						/>
					) : sessionComplete ? (
						<section
							data-testid="drills-summary"
							className="rounded-card border border-border-subtle bg-surface-elevated flex flex-col gap-6 p-6"
						>
							<div className="flex items-start justify-between gap-4 border-b border-border-subtle pb-4">
								<div>
									<div className="flex items-center gap-2">
										<TrophyIcon className="size-4 text-[var(--lh-success)]" aria-hidden />
										<span className="text-xs font-medium text-ink-secondary">Session complete</span>
									</div>
									<h2 className="mt-1 text-xl font-semibold tracking-tight text-ink-primary">
										Recall round summary
									</h2>
								</div>
								<StatusBadge
									text={`${attempts.length} Answered`}
									color="var(--lh-accent)"
								/>
							</div>

							<div className="grid grid-cols-3 gap-3">
								<div className="rounded-card bg-surface-subtle p-3.5">
									<span className="text-xs text-muted-foreground">Accuracy</span>
									<div className="mt-1 text-xl font-semibold tabular-nums text-ink-primary">
										{stats.accuracyPct !== null ? `${stats.accuracyPct}%` : "—"}
									</div>
								</div>
								<div className="rounded-card bg-surface-subtle p-3.5">
									<span className="text-xs text-muted-foreground">Best Streak</span>
									<div className="mt-1 flex items-center gap-1.5 text-xl font-semibold tabular-nums text-ink-primary">
										<FlameIcon className="size-4 text-[var(--lh-warning)]" aria-hidden />
										{bestStreak}
									</div>
								</div>
								<div className="rounded-card bg-surface-subtle p-3.5">
									<span className="text-xs text-muted-foreground">Median Latency</span>
									<div className="mt-1 text-xl font-semibold tabular-nums text-ink-primary">
										{stats.medianLatencyMs !== null ? `${stats.medianLatencyMs} ms` : "—"}
									</div>
								</div>
							</div>

							<div className="flex flex-col gap-2.5">
								<h3 className="text-sm font-medium text-ink-primary">Per-item timing</h3>
								<ul className="flex flex-col gap-2">
									{attempts.map((item, idx) => {
										const pct = Math.max(
											6,
											Math.min(100, Math.round((item.latencyMs / maxAttemptLatency) * 100)),
										);
										return (
											<li
												key={`${item.drillId}-${idx}`}
												className="rounded-card bg-surface-subtle flex flex-col gap-1.5 p-3 text-xs"
											>
												<div className="flex items-center justify-between gap-3">
													<div className="flex min-w-0 items-center gap-2">
														{item.correct ? (
															<CheckCircle2Icon
																className="size-3.5 shrink-0 text-[var(--lh-success)]"
																aria-hidden
															/>
														) : (
															<XCircleIcon
																className="size-3.5 shrink-0 text-[var(--lh-error)]"
																aria-hidden
															/>
														)}
														<span className="truncate text-foreground">
															{idx + 1}. {item.prompt}
														</span>
													</div>
													<span className="shrink-0 tabular-nums text-ink-secondary">
														{item.latencyMs} ms
													</span>
												</div>
												<div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
													<div
														className="h-full rounded-full transition-all"
														style={{
															width: `${pct}%`,
															backgroundColor: item.correct
																? "var(--lh-success)"
																: "var(--lh-error)",
														}}
													/>
												</div>
											</li>
										);
									})}
								</ul>
							</div>

							<div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-4">
								<Button type="button" variant="outline" size="sm" asChild>
									<Link href="/">
										<ArrowLeftIcon className="size-3.5" aria-hidden />
										Back to Today
									</Link>
								</Button>
								<Button
									type="button"
									size="sm"
									data-testid="drills-run-again-btn"
									onClick={handleRunAgain}
								>
									<RotateCcwIcon className="size-3.5" aria-hidden />
									Run Again
								</Button>
							</div>
						</section>
					) : (
						currentDrill && (
							<section
								data-testid="drills-prompt-card"
								className="rounded-card border border-border-subtle bg-surface-elevated flex flex-col gap-5 p-6 shadow-[var(--shadow-card)]"
							>
								<div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3.5">
									<div className="flex flex-wrap items-center gap-2">
										<StatusBadge
											text={formatQuestionType(currentDrill.questionType, telemetryMode)}
										/>
										{currentDrill.courseId && (
											<StatusDot
												label={courseTitlesById[currentDrill.courseId] ?? humanizeCourseId(currentDrill.courseId)}
											/>
										)}
										{telemetryMode && currentDrill.repTag && (
											<StatusBadge text={currentDrill.repTag} />
										)}
									</div>
									{typeof currentDrill.expectedTimeLimitMs === "number" && (
										<span className="tabular-nums text-xs text-ink-secondary">
											Target {Math.round(currentDrill.expectedTimeLimitMs / 1000)}s
										</span>
									)}
								</div>

								<div
									data-testid="drills-prompt-text"
									className="font-prose text-lg leading-relaxed text-foreground"
								>
									{currentDrill.prompt}
								</div>

								{hasOptions ? (
									<div data-testid="drills-options" className="grid gap-2">
										{currentDrill.options!.map((opt, idx) => {
											const isExpected =
												feedback && opt.id === feedback.expectedAnswer;
											return (
												<Button
													key={opt.id}
													type="button"
													variant="outline"
													disabled={Boolean(feedback) || submitting}
													data-testid={`drills-option-${opt.id}`}
													onClick={() => void submitAnswer(opt.id)}
													className={cn(
														"h-auto justify-start gap-3 whitespace-normal px-4 py-3 text-left text-sm transition-colors",
														isExpected &&
															"border-[var(--lh-success)] bg-success-subtle text-foreground",
													)}
												>
													<span className="text-xs tabular-nums text-ink-tertiary">
														{String.fromCharCode(65 + idx)}
													</span>
													<span>{opt.label}</span>
												</Button>
											);
										})}
									</div>
								) : (
									<div className="flex items-center gap-2">
										<Input
											ref={inputRef}
											autoFocus
											type="text"
											value={answerText}
											disabled={Boolean(feedback) || submitting}
											data-testid="drills-answer-input"
											onChange={(e) => setAnswerText(e.target.value)}
											onKeyDown={(e) => {
												if (e.key === "Enter" && !feedback && answerText.trim()) {
													e.preventDefault();
													e.stopPropagation();
													void submitAnswer(answerText);
												}
											}}
											placeholder="Type your answer and press Enter…"
											className="h-10 flex-1"
										/>
										<Button
											type="button"
											size="default"
											data-testid="drills-submit-btn"
											disabled={Boolean(feedback) || submitting || !answerText.trim()}
											onClick={() => void submitAnswer(answerText)}
										>
											{submitting ? "Checking…" : "Submit"}
										</Button>
									</div>
								)}

								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="flex items-center gap-2">
										<span className="text-xs text-muted-foreground">Confidence:</span>
										<div className="flex items-center gap-1" role="group" aria-label="Confidence 1 to 5">
											{CONFIDENCE_LEVELS.map((level) => {
												const selected = confidenceLevel === level;
												return (
													<button
														key={level}
														type="button"
														disabled={Boolean(feedback) || submitting}
														data-testid={`drills-confidence-${level}`}
														aria-pressed={selected}
														onClick={() =>
															setConfidenceLevel((prev) => (prev === level ? null : level))
														}
														className={cn(
															"size-7 cursor-pointer rounded-control border text-xs tabular-nums transition-colors disabled:cursor-default disabled:opacity-60",
															selected
																? "border-[var(--lh-accent)] bg-accent-subtle font-semibold text-foreground"
																: "border-border-subtle bg-surface-canvas text-muted-foreground hover:border-accent-border hover:text-foreground",
														)}
													>
														{level}
													</button>
												);
											})}
										</div>
									</div>
									<span className="text-xs text-ink-tertiary">
										Keys 1–5 confidence · Enter to {feedback ? "advance" : "submit"}
									</span>
								</div>

								{submitError && (
									<p
										role="alert"
										data-testid="drills-submit-error"
										className="rounded-card border border-danger-border bg-danger-subtle px-3 py-2 text-xs text-danger-fg"
									>
										{submitError}
									</p>
								)}

								{feedback && (
									<div
										data-testid="drills-feedback"
										data-graded={feedback.graded ? "true" : "false"}
										className="flex flex-col gap-3 rounded-card border p-4 text-xs"
										style={{
											borderColor: !feedback.graded
												? "color-mix(in oklab, var(--lh-warning) 45%, transparent)"
												: feedback.correct
													? "color-mix(in oklab, var(--lh-success) 45%, transparent)"
													: "color-mix(in oklab, var(--lh-error) 45%, transparent)",
											backgroundColor: !feedback.graded
												? "color-mix(in oklab, var(--lh-warning) 10%, transparent)"
												: feedback.correct
													? "color-mix(in oklab, var(--lh-success) 10%, transparent)"
													: "color-mix(in oklab, var(--lh-error) 10%, transparent)",
										}}
									>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div className="flex items-center gap-2 font-medium">
												{!feedback.graded ? (
													<RotateCcwIcon className="size-4 text-[var(--lh-warning)]" aria-hidden />
												) : feedback.correct ? (
													<CheckCircle2Icon
														className="size-4 text-[var(--lh-success)]"
														aria-hidden
													/>
												) : (
													<XCircleIcon
														className="size-4 text-[var(--lh-error)]"
														aria-hidden
													/>
												)}
												<StatusBadge
													text={
														!feedback.graded
															? "Ungraded"
															: feedback.correct
																? "Correct"
																: "Incorrect"
													}
													color={
														!feedback.graded
															? "var(--lh-warning)"
															: feedback.correct
																? "var(--lh-success)"
																: "var(--lh-error)"
													}
												/>
											</div>
											<span className="tabular-nums text-ink-secondary">
												{feedback.latencyMs} ms
											</span>
										</div>

										{!feedback.graded && (
											<p className="text-sm text-muted-foreground">
												Not graded; no evidence was recorded. Retry this drill.
											</p>
										)}
										{feedback.graded && feedback.expectedAnswer && (
											<p className="text-sm text-muted-foreground">
												Expected:{" "}
												<span className="font-medium text-foreground">
													{resolveExpectedAnswerDisplay(
														currentDrill,
														feedback.expectedAnswer,
													)}
												</span>
											</p>
										)}
										{feedback.rationale && (
											<div data-testid="drills-rationale" className="flex flex-col gap-1 rounded-card bg-surface-canvas p-3">
												<p className="text-sm text-foreground">{feedback.rationale}</p>
												{feedback.matchedConcepts && feedback.matchedConcepts.length > 0 && (
													<p className="text-xs text-muted-foreground">
														Matched concepts: {feedback.matchedConcepts.join(", ")}
													</p>
												)}
												{feedback.missedConcepts && feedback.missedConcepts.length > 0 && (
													<p className="text-xs text-muted-foreground">
														Missed concepts: {feedback.missedConcepts.join(", ")}
													</p>
												)}
												{feedback.conditionsSatisfied && feedback.conditionsSatisfied.length > 0 && (
													<p className="text-xs text-muted-foreground">
														Conditions satisfied: {feedback.conditionsSatisfied.join(", ")}
													</p>
												)}
												{feedback.conditionsMissed && feedback.conditionsMissed.length > 0 && (
													<p className="text-xs text-muted-foreground">
														Conditions missed: {feedback.conditionsMissed.join(", ")}
													</p>
												)}
											</div>
										)}

										<div className="flex items-center justify-between gap-2 pt-1">
											<span className="text-xs text-ink-tertiary">
												Press Enter to {feedback.graded ? "continue" : "retry"}
											</span>
											<Button
												type="button"
												size="sm"
												data-testid={feedback.graded ? "drills-next-btn" : "drills-retry-btn"}
												onClick={feedback.graded ? handleAdvance : handleRetry}
											>
												{feedback.graded
													? currentIndex + 1 >= drills.length
														? "Finish Session"
														: "Next Drill"
													: "Retry Drill"}
												{feedback.graded && <ArrowRightIcon className="size-3.5" aria-hidden />}
											</Button>
										</div>
									</div>
								)}
							</section>
						)
					)}
				</div>
			</div>
		</div>
	);
}
