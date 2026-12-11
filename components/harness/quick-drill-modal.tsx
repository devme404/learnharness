"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	CheckCircle2Icon,
	ClockIcon,
	FlameIcon,
	RotateCcwIcon,
	SparklesIcon,
	XCircleIcon,
	XIcon,
	ZapIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { useOptionalInteractionLayers } from "@/components/interaction-layers";
import type { CompiledDrillItem } from "@/src/core";
import { cn } from "@/lib/utils";

export interface QuickDrillModalProps {
	open: boolean;
	onClose: () => void;
	courseId?: string;
	initialDrills?: ReadonlyArray<CompiledDrillItem>;
}

export interface DrillAttemptRecord {
	drillId: string;
	correct: boolean;
	latencyMs: number;
}

export interface DrillSubmissionFeedback {
	ok: true;
	drillId: string;
	correct: boolean;
	expectedAnswer: string;
	latencyMs: number;
}

export interface DrillSessionStats {
	answered: number;
	correctCount: number;
	streak: number;
	accuracyPct: number | null;
	medianLatencyMs: number | null;
}

/** Pure session-statistics calculator for timed Q6 micro-drill attempts. */
export function computeDrillSessionStats(
	attempts: ReadonlyArray<DrillAttemptRecord>,
): DrillSessionStats {
	const answered = attempts.length;
	if (answered === 0) {
		return {
			answered: 0,
			correctCount: 0,
			streak: 0,
			accuracyPct: null,
			medianLatencyMs: null,
		};
	}

	let correctCount = 0;
	for (const item of attempts) {
		if (item.correct) correctCount += 1;
	}

	let streak = 0;
	for (let i = attempts.length - 1; i >= 0; i--) {
		if (attempts[i]!.correct) streak += 1;
		else break;
	}

	const sortedLatencies = attempts
		.map((item) => Math.max(0, Math.round(item.latencyMs)))
		.sort((a, b) => a - b);
	const mid = Math.floor(sortedLatencies.length / 2);
	const medianLatencyMs =
		sortedLatencies.length % 2 === 1
			? sortedLatencies[mid]!
			: Math.round((sortedLatencies[mid - 1]! + sortedLatencies[mid]!) / 2);

	return {
		answered,
		correctCount,
		streak,
		accuracyPct: Math.round((correctCount / answered) * 100),
		medianLatencyMs,
	};
}

const CONFIDENCE_LEVELS = [1, 2, 3, 4, 5] as const;

/**
 * Q6 Timed Micro-Drill Modal: fetches compiled drills from `GET /api/drills`,
 * tracks live elapsed response latency via `performance.now()`, submits
 * answers to `POST /api/drills` for instant 0-LLM grading, and summarizes
 * session accuracy, streak, and median latency.
 */
export function QuickDrillModal({
	open,
	onClose,
	courseId,
	initialDrills,
}: QuickDrillModalProps) {
	const controller = useOptionalInteractionLayers();
	const [drills, setDrills] = useState<CompiledDrillItem[]>(() =>
		initialDrills ? [...initialDrills] : [],
	);
	const [loading, setLoading] = useState<boolean>(
		() => open && initialDrills === undefined,
	);
	const [fetchError, setFetchError] = useState<string | null>(null);
	const [generatingDrills, setGeneratingDrills] = useState(false);
	const [generateMessage, setGenerateMessage] = useState<string | null>(null);
	const [generateError, setGenerateError] = useState<string | null>(null);

	const [currentIndex, setCurrentIndex] = useState(0);
	const [answerText, setAnswerText] = useState("");
	const [confidenceLevel, setConfidenceLevel] = useState<number | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [submitError, setSubmitError] = useState<string | null>(null);
	const [feedback, setFeedback] = useState<DrillSubmissionFeedback | null>(null);
	const [attempts, setAttempts] = useState<DrillAttemptRecord[]>([]);
	const [elapsedMs, setElapsedMs] = useState(0);

	const startPerfRef = useRef<number>(
		typeof performance !== "undefined" ? performance.now() : 0,
	);
	const inputRef = useRef<HTMLInputElement | null>(null);

	const loadDrills = useCallback(async () => {
		setLoading(true);
		setFetchError(null);
		try {
			const query = courseId ? `?courseId=${encodeURIComponent(courseId)}` : "";
			const res = await fetch(`/api/drills${query}`);
			const payload = (await res.json().catch(() => ({}))) as {
				drills?: CompiledDrillItem[];
				error?: string;
			};
			if (!res.ok) {
				throw new Error(payload.error || `Failed to load drills (${res.status})`);
			}
			setDrills(Array.isArray(payload.drills) ? payload.drills : []);
			setCurrentIndex(0);
			setAnswerText("");
			setConfidenceLevel(null);
			setFeedback(null);
			setSubmitError(null);
			setGenerateMessage(null);
			setGenerateError(null);
		} catch (err) {
			setFetchError(err instanceof Error ? err.message : "Failed to load compiled drills");
		} finally {
			setLoading(false);
		}
	}, [courseId]);

	useEffect(() => {
		if (!open) return;
		if (initialDrills !== undefined) {
			setDrills([...initialDrills]);
			setLoading(false);
			setFetchError(null);
			setCurrentIndex(0);
			setAnswerText("");
			setConfidenceLevel(null);
			setFeedback(null);
			setSubmitError(null);
			setGenerateMessage(null);
			setGenerateError(null);
			setAttempts([]);
			return;
		}
		setAttempts([]);
		void loadDrills();
	}, [open, initialDrills, loadDrills]);

	const currentDrill = drills[currentIndex] ?? null;
	const currentDrillId = currentDrill?.drillId;

	useEffect(() => {
		if (!open || loading || !currentDrillId || feedback) return;
		const startedAt = typeof performance !== "undefined" ? performance.now() : 0;
		startPerfRef.current = startedAt;
		setElapsedMs(0);

		const intervalId = window.setInterval(() => {
			if (typeof performance !== "undefined") {
				setElapsedMs(Math.max(0, Math.round(performance.now() - startPerfRef.current)));
			}
		}, 100);
		return () => window.clearInterval(intervalId);
	}, [open, loading, currentDrillId, currentIndex, feedback]);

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

	const stats = useMemo(() => computeDrillSessionStats(attempts), [attempts]);

	if (!open) return null;

	const submitAnswer = async (rawAnswer: string) => {
		if (!currentDrill || submitting || feedback) return;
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
			const resolvedFeedback: DrillSubmissionFeedback = {
				ok: true,
				drillId: payload.drillId ?? currentDrill.drillId,
				correct: Boolean(payload.correct),
				expectedAnswer: typeof payload.expectedAnswer === "string" ? payload.expectedAnswer : "",
				latencyMs: typeof payload.latencyMs === "number" ? payload.latencyMs : measuredMs,
			};
			setFeedback(resolvedFeedback);
			setAttempts((prev) => [
				...prev,
				{
					drillId: resolvedFeedback.drillId,
					correct: resolvedFeedback.correct,
					latencyMs: resolvedFeedback.latencyMs,
				},
			]);
		} catch (err) {
			setSubmitError(err instanceof Error ? err.message : "Failed to grade drill attempt");
		} finally {
			setSubmitting(false);
		}
	};

	const handleGenerateDrills = async () => {
		if (generatingDrills) return;
		setGeneratingDrills(true);
		setGenerateError(null);
		setGenerateMessage(null);
		try {
			const res = await fetch("/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "run",
					kind: "drill_precompile",
					deterministic: true,
					...(courseId ? { courseId } : {}),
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
				throw new Error(payload.error || `Failed to generate drills (${res.status})`);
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
				setGenerateMessage(
					"No new drills could be compiled yet (0 created). Scoped concepts in the knowledge graph are needed first — materialize a chapter (L1) or promote concepts from a chat.",
				);
			} else {
				await loadDrills();
			}
		} catch (err) {
			setGenerateError(err instanceof Error ? err.message : "Failed to generate Q6 drills");
		} finally {
			setGeneratingDrills(false);
		}
	};

	const handleNextDrill = () => {
		if (drills.length === 0) return;
		setCurrentIndex((prev) => (prev + 1) % drills.length);
		setAnswerText("");
		setConfidenceLevel(null);
		setFeedback(null);
		setSubmitError(null);
		setElapsedMs(0);
		if (typeof requestAnimationFrame !== "undefined") {
			requestAnimationFrame(() => inputRef.current?.focus());
		}
	};

	const hasOptions = Boolean(currentDrill?.options && currentDrill.options.length > 0);

	return (
		<div className="fixed inset-0 z-50 flex items-center justify-center p-4">
			<div
				aria-hidden="true"
				data-testid="quick-drill-backdrop"
				onClick={onClose}
				className="fixed inset-0 bg-background/70 backdrop-blur-xs"
			/>
			<section
				role="dialog"
				aria-modal="true"
				aria-label="Quick Micro-Drill"
				data-testid="quick-drill-modal"
				className="relative z-10 flex w-full max-w-xl flex-col rounded-overlay border border-border/80 bg-card text-card-foreground shadow-[var(--shadow-popover)]"
			>
				<div className="flex items-center justify-between border-b border-border/70 px-5 py-3.5">
					<div className="flex items-center gap-2.5">
						<ZapIcon className="size-4 text-[var(--lh-accent)]" aria-hidden />
						<h2 className="font-title text-lg tracking-tight text-foreground">
							Quick Micro-Drill
						</h2>
						{courseId && <StatusBadge text={courseId} color="var(--lh-accent)" />}
					</div>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label="Close quick drill modal"
						data-testid="quick-drill-close-btn"
						onClick={onClose}
					>
						<XIcon className="size-4" />
					</Button>
				</div>

				<div
					data-testid="quick-drill-stats"
					className="grid grid-cols-4 gap-3 border-b border-border/60 bg-background/40 px-5 py-2.5 text-xs"
				>
					<div>
						<span className="text-muted-foreground">Answered</span>
						<div className="font-mono font-semibold tabular-nums text-foreground">
							{stats.answered}
						</div>
					</div>
					<div>
						<span className="text-muted-foreground">Streak</span>
						<div className="flex items-center gap-1 font-mono font-semibold tabular-nums text-foreground">
							<FlameIcon className="size-3.5 text-[var(--lh-warning)]" aria-hidden />
							{stats.streak}
						</div>
					</div>
					<div>
						<span className="text-muted-foreground">Accuracy</span>
						<div className="font-mono font-semibold tabular-nums text-foreground">
							{stats.accuracyPct !== null ? `${stats.accuracyPct}%` : "—"}
						</div>
					</div>
					<div>
						<span className="text-muted-foreground">Median</span>
						<div className="font-mono font-semibold tabular-nums text-foreground">
							{stats.medianLatencyMs !== null ? `${stats.medianLatencyMs} ms` : "—"}
						</div>
					</div>
				</div>

				<div className="flex flex-col gap-3.5 p-5">
					{loading ? (
						<div
							data-testid="quick-drill-loading"
							className="rounded-[8px] bg-surface-subtle px-4 py-10 text-center text-sm text-muted-foreground"
						>
							Loading compiled drills…
						</div>
					) : fetchError ? (
						<div
							role="alert"
							data-testid="quick-drill-fetch-error"
							className="flex items-center justify-between gap-3 rounded-card border border-destructive/50 bg-destructive/10 px-4 py-3 text-xs text-destructive"
						>
							<span>{fetchError}</span>
							<Button type="button" variant="outline" size="xs" onClick={() => void loadDrills()}>
								<RotateCcwIcon className="size-3" />
								Retry
							</Button>
						</div>
					) : !currentDrill ? (
						<div
							data-testid="quick-drill-empty"
							className="rounded-[8px] bg-surface-subtle border-dashed px-5 py-9 text-center"
						>
							<p className="font-title text-base tracking-tight text-foreground">
								No compiled drills available yet.
							</p>
							<p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
								Instant recall drills are compiled from your active courses and due review items.
							</p>
							{generateError && (
								<p
									role="alert"
									data-testid="quick-drill-generate-error"
									className="mx-auto mt-3 max-w-md rounded-card border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive"
								>
									{generateError}
								</p>
							)}
							{generateMessage && (
								<p
									data-testid="quick-drill-generate-message"
									className="mx-auto mt-3 max-w-md rounded-card border border-[var(--lh-warning)]/40 bg-[var(--lh-warning)]/10 px-3 py-2 text-xs text-foreground"
								>
									{generateMessage}
								</p>
							)}
							<div className="mt-5 flex flex-wrap items-center justify-center gap-2">
								<Button
									type="button"
									size="sm"
									data-testid="quick-drill-generate-btn"
									disabled={generatingDrills}
									onClick={() => void handleGenerateDrills()}
								>
									<SparklesIcon className="size-3.5" aria-hidden />
									{generatingDrills ? "Generating Drills…" : "Precompile Timed Drills"}
								</Button>
								<Button
									type="button"
									variant="outline"
									size="sm"
									onClick={onClose}
								>
									Close
								</Button>
							</div>
						</div>
					) : (
						<>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div className="flex flex-wrap items-center gap-1.5">
									<StatusBadge text={currentDrill.questionType} />
									{currentDrill.repTag && <StatusBadge text={currentDrill.repTag} />}
									<span className="font-mono text-xs text-muted-foreground">
										Drill {currentIndex + 1} of {drills.length}
									</span>
								</div>
								<div
									data-testid="quick-drill-timer"
									className="rounded-[4px] border border-border-subtle flex items-center gap-1.5 px-2.5 py-0.5 font-mono text-xs tabular-nums text-foreground"
								>
									<ClockIcon className="size-3 text-[var(--lh-accent)]" aria-hidden />
									<span>{feedback ? feedback.latencyMs : elapsedMs} ms</span>
									{typeof currentDrill.expectedTimeLimitMs === "number" && (
										<span className="text-muted-foreground">
											/ {Math.round(currentDrill.expectedTimeLimitMs / 1000)}s
										</span>
									)}
								</div>
							</div>

							<div
								data-testid="quick-drill-prompt"
								className="rounded-[8px] bg-surface-subtle p-4 font-prose text-base leading-relaxed text-foreground"
							>
								{currentDrill.prompt}
							</div>

							<div className="flex flex-wrap items-center gap-2">
								<span className="text-xs text-muted-foreground">Confidence (optional):</span>
								<div className="flex items-center gap-1" role="group" aria-label="Confidence 1 to 5">
									{CONFIDENCE_LEVELS.map((level) => {
										const selected = confidenceLevel === level;
										return (
											<button
												key={level}
												type="button"
												disabled={Boolean(feedback) || submitting}
												data-testid={`quick-drill-confidence-${level}`}
												aria-pressed={selected}
												onClick={() =>
													setConfidenceLevel((prev) => (prev === level ? null : level))
												}
												className={cn(
													"size-7 cursor-pointer rounded-control border font-mono text-xs transition-colors disabled:cursor-default disabled:opacity-60",
													selected
														? "border-[var(--lh-accent)] bg-[var(--lh-accent)]/15 font-semibold text-foreground"
														: "border-border/70 bg-background/80 text-muted-foreground hover:border-[var(--lh-accent)]/50 hover:text-foreground",
												)}
											>
												{level}
											</button>
										);
									})}
								</div>
							</div>

							{hasOptions ? (
								<div data-testid="quick-drill-options" className="grid gap-2">
									{currentDrill.options!.map((opt) => (
										<Button
											key={opt.id}
											type="button"
											variant="outline"
											size="sm"
											disabled={Boolean(feedback) || submitting}
											data-testid={`quick-drill-option-${opt.id}`}
											onClick={() => void submitAnswer(opt.id)}
											className="h-auto justify-start whitespace-normal px-3.5 py-2.5 text-left text-sm"
										>
											{opt.label}
										</Button>
									))}
								</div>
							) : (
								<div className="flex items-center gap-2">
									<input
										ref={inputRef}
										type="text"
										value={answerText}
										disabled={Boolean(feedback) || submitting}
										data-testid="quick-drill-answer-input"
										onChange={(e) => setAnswerText(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === "Enter") {
												e.preventDefault();
												void submitAnswer(answerText);
											}
										}}
										placeholder="Type your answer and press Enter…"
										className="h-9 min-w-0 flex-1 rounded-card border border-border/80 bg-background/80 px-3 text-sm text-foreground outline-none transition-colors focus:border-[var(--lh-accent)] disabled:opacity-60"
									/>
									<Button
										type="button"
										size="sm"
										data-testid="quick-drill-submit-btn"
										disabled={Boolean(feedback) || submitting || !answerText.trim()}
										onClick={() => void submitAnswer(answerText)}
									>
										{submitting ? "Checking…" : "Submit"}
									</Button>
								</div>
							)}

							{submitError && (
								<p
									role="alert"
									data-testid="quick-drill-submit-error"
									className="rounded-card border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive"
								>
									{submitError}
								</p>
							)}

							{feedback && (
								<div
									data-testid="quick-drill-feedback"
									className="flex flex-col gap-2.5 rounded-card border p-3.5 text-xs"
									style={{
										borderColor: feedback.correct
											? "color-mix(in oklab, var(--lh-success) 45%, transparent)"
											: "color-mix(in oklab, var(--lh-error) 45%, transparent)",
										backgroundColor: feedback.correct
											? "color-mix(in oklab, var(--lh-success) 10%, transparent)"
											: "color-mix(in oklab, var(--lh-error) 10%, transparent)",
									}}
								>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="flex items-center gap-1.5 font-medium">
											{feedback.correct ? (
												<CheckCircle2Icon className="size-4 text-[var(--lh-success)]" aria-hidden />
											) : (
												<XCircleIcon className="size-4 text-[var(--lh-error)]" aria-hidden />
											)}
											<StatusBadge
												text={feedback.correct ? "Correct" : "Incorrect"}
												color={feedback.correct ? "var(--lh-success)" : "var(--lh-error)"}
											/>
										</div>
										<span className="font-mono tabular-nums text-muted-foreground">
											{feedback.latencyMs} ms
										</span>
									</div>
									{feedback.expectedAnswer && (
										<p className="text-xs text-muted-foreground">
											Expected:{" "}
											<span className="font-medium text-foreground">
												{feedback.expectedAnswer}
											</span>
										</p>
									)}
									<div className="flex justify-end">
										<Button
											type="button"
											size="sm"
											data-testid="quick-drill-next-btn"
											onClick={handleNextDrill}
										>
											Next Drill
										</Button>
									</div>
								</div>
							)}
						</>
					)}
				</div>
			</section>
		</div>
	);
}
