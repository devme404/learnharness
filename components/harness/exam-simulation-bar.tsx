"use client";

import { useEffect, useMemo, useState } from "react";
import {
	CheckCircle2Icon,
	ClockIcon,
	LockIcon,
	ShieldAlertIcon,
	UnlockIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { cn } from "@/lib/utils";

export interface ExamItemTiming {
	id: string;
	label: string;
	elapsedMs: number;
}

export interface ExamTimingSummary {
	totalElapsedMs: number;
	budgetMs: number;
	overBudget: boolean;
	items: ExamItemTiming[];
	averageMsPerItem: number;
}

/** Formats milliseconds cleanly as `MM:SS` (or `H:MM:SS` when >= 1h). */
export function formatExamCountdown(rawMs: number): string {
	const totalSec = Math.max(0, Math.floor(rawMs / 1000));
	const hours = Math.floor(totalSec / 3600);
	const mins = Math.floor((totalSec % 3600) / 60);
	const secs = totalSec % 60;
	const pad = (n: number) => String(n).padStart(2, "0");
	if (hours > 0) return `${hours}:${pad(mins)}:${pad(secs)}`;
	return `${pad(mins)}:${pad(secs)}`;
}

/** Pure summary calculator for post-submission exam time allocation stats. */
export function computeExamTimingSummary(
	items: ReadonlyArray<ExamItemTiming>,
	totalElapsedMs: number,
	budgetMs: number,
): ExamTimingSummary {
	const safeTotal = Math.max(0, Math.round(totalElapsedMs));
	const safeBudget = Math.max(0, Math.round(budgetMs));
	const normalizedItems = items.map((item) => ({
		...item,
		elapsedMs: Math.max(0, Math.round(item.elapsedMs)),
	}));
	const averageMsPerItem =
		normalizedItems.length > 0 ? Math.round(safeTotal / normalizedItems.length) : 0;
	return {
		totalElapsedMs: safeTotal,
		budgetMs: safeBudget,
		overBudget: safeBudget > 0 && safeTotal > safeBudget,
		items: normalizedItems,
		averageMsPerItem,
	};
}

export interface ExamSimulationBarProps {
	active: boolean;
	submitted?: boolean;
	durationMinutes?: number;
	startedAtMs?: number | null;
	nowMs?: number;
	itemTimings?: ReadonlyArray<ExamItemTiming>;
	onDurationChange?: (minutes: number) => void;
	onToggleActive?: (next: boolean) => void;
	onSubmitExam?: (summary: ExamTimingSummary) => void;
	onResetExam?: () => void;
	className?: string;
}

const DURATION_PRESETS = [15, 30, 45, 60] as const;

/**
 * Closed-book pre-exam simulation bar: runs a top countdown timer, indicates
 * that R0–R5 hints and instant explanations are suppressed, and presents a
 * per-item time allocation breakdown once submitted.
 */
export function ExamSimulationBar({
	active,
	submitted = false,
	durationMinutes = 30,
	startedAtMs = null,
	nowMs,
	itemTimings = [],
	onDurationChange,
	onToggleActive,
	onSubmitExam,
	onResetExam,
	className,
}: ExamSimulationBarProps) {
	const [tickNow, setTickNow] = useState<number>(() => nowMs ?? Date.now());

	useEffect(() => {
		if (nowMs !== undefined) {
			setTickNow(nowMs);
			return;
		}
		if (!active || submitted || startedAtMs === null) return;
		setTickNow(Date.now());
		const id = window.setInterval(() => setTickNow(Date.now()), 1000);
		return () => window.clearInterval(id);
	}, [active, submitted, startedAtMs, nowMs]);

	const budgetMs = Math.max(1, durationMinutes) * 60_000;
	const elapsedMs = startedAtMs !== null ? Math.max(0, tickNow - startedAtMs) : 0;
	const remainingMs = Math.max(0, budgetMs - elapsedMs);
	const remainingPct = Math.max(0, Math.min(100, Math.round((remainingMs / budgetMs) * 100)));
	const isLowTime = active && !submitted && startedAtMs !== null && remainingMs > 0 && remainingMs <= budgetMs * 0.2;
	const isTimeUp = active && !submitted && startedAtMs !== null && remainingMs === 0;

	const summary = useMemo(
		() => computeExamTimingSummary(itemTimings, elapsedMs, budgetMs),
		[itemTimings, elapsedMs, budgetMs],
	);

	if (!active && !submitted) {
		return null;
	}

	if (submitted) {
		const denomMs = Math.max(
			1,
			summary.totalElapsedMs,
			summary.items.reduce((acc, item) => acc + item.elapsedMs, 0),
		);
		return (
			<div
				data-testid="exam-summary-panel"
				className={cn(
					"border-b border-border/75 bg-card/95 px-4 py-3 text-sm text-card-foreground",
					className,
				)}
			>
				<div className="mx-auto flex max-w-4xl flex-col gap-2.5">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex flex-wrap items-center gap-2">
							<CheckCircle2Icon className="size-4 text-success" />
							<span className="font-ui font-semibold">Exam Submitted — Time Allocation</span>
							<StatusBadge
								text={summary.overBudget ? "Over budget" : "Within budget"}
								color={summary.overBudget ? "var(--lh-warning)" : "var(--lh-success)"}
							/>
							<span className="inline-flex items-center gap-1 font-ui text-xs text-muted-foreground">
								<UnlockIcon className="size-3" />
								R0–R5 hints &amp; explanations unlocked
							</span>
						</div>
						<Button
							type="button"
							variant="outline"
							size="xs"
							data-testid="exam-reset-btn"
							onClick={onResetExam}
						>
							Close Simulation
						</Button>
					</div>

					<div className="grid gap-2 text-xs sm:grid-cols-3">
						<div className="rounded-card border border-border/75 bg-background/65 px-3 py-2">
							<div className="font-ui text-xs uppercase tracking-wide text-muted-foreground">Total Time Used</div>
							<div data-testid="exam-total-elapsed" className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
								{formatExamCountdown(summary.totalElapsedMs)} / {formatExamCountdown(summary.budgetMs)}
							</div>
						</div>
						<div className="rounded-card border border-border/75 bg-background/65 px-3 py-2">
							<div className="font-ui text-xs uppercase tracking-wide text-muted-foreground">Items Attempted</div>
							<div className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
								{summary.items.length}
							</div>
						</div>
						<div className="rounded-card border border-border/75 bg-background/65 px-3 py-2">
							<div className="font-ui text-xs uppercase tracking-wide text-muted-foreground">Avg Time / Item</div>
							<div className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
								{summary.items.length > 0 ? formatExamCountdown(summary.averageMsPerItem) : "—"}
							</div>
						</div>
					</div>

					{summary.items.length > 0 && (
						<ul data-testid="exam-timing-breakdown" className="flex flex-col gap-1.5">
							{summary.items.map((item) => {
								const pct = Math.min(100, Math.round((item.elapsedMs / denomMs) * 100));
								return (
									<li
										key={item.id}
										data-testid="exam-timing-item"
										className="flex items-center gap-3 rounded-control border border-border/70 bg-background/55 px-2.5 py-1.5 text-xs"
									>
										<span className="min-w-0 flex-1 truncate font-ui font-medium">{item.label}</span>
										<div className="h-1.5 w-28 overflow-hidden rounded-full bg-muted">
											<div
												className="h-full rounded-full transition-all"
												style={{
													width: `${Math.max(4, pct)}%`,
													backgroundColor: "var(--lh-accent)",
												}}
											/>
										</div>
										<span className="w-16 text-right font-mono tabular-nums text-muted-foreground">
											{formatExamCountdown(item.elapsedMs)}
										</span>
										<span className="w-9 text-right font-mono tabular-nums text-muted-foreground">
											{pct}%
										</span>
									</li>
								);
							})}
						</ul>
					)}
				</div>
			</div>
		);
	}

	return (
		<div
			data-testid="exam-simulation-bar"
			className={cn(
				"border-b border-warning/35 bg-warning/10 text-xs text-foreground",
				className,
			)}
		>
			<div className="mx-auto flex flex-wrap items-center justify-between gap-2 px-4 py-2">
				<div className="flex flex-wrap items-center gap-2.5">
					<span className="inline-flex items-center gap-1.5 font-ui font-semibold uppercase tracking-wide">
						<LockIcon className="size-3.5 text-warning" />
						Closed-Book Exam Mode
					</span>
					<span
						data-testid="exam-countdown"
						className={cn(
							"inline-flex items-center gap-1.5 rounded-control border px-2.5 py-0.5 font-mono text-base font-bold tabular-nums",
							isTimeUp
								? "border-error/60 bg-error/15 text-error"
								: isLowTime
									? "border-warning/60 bg-warning/15 text-warning"
									: "border-border/75 bg-card text-foreground",
						)}
					>
						<ClockIcon className="size-3.5" />
						{formatExamCountdown(remainingMs)}
					</span>
					<span
						data-testid="exam-restrictions-badge"
						className="inline-flex items-center gap-1 font-ui text-muted-foreground"
					>
						<ShieldAlertIcon className="size-3.5 text-warning" />
						R0–R5 hints &amp; instant explanations suppressed
					</span>
				</div>

				<div className="flex flex-wrap items-center gap-1.5">
					{onDurationChange && (
						<div className="mr-1 flex items-center gap-0.5 rounded-control border border-border/75 bg-card/80 p-0.5">
							{DURATION_PRESETS.map((mins) => (
								<button
									key={mins}
									type="button"
									data-testid={`exam-duration-${mins}`}
									onClick={() => onDurationChange(mins)}
									className={cn(
										"cursor-pointer rounded px-1.5 py-0.5 font-mono text-xs tabular-nums transition-colors",
										durationMinutes === mins
											? "bg-primary text-primary-foreground"
											: "text-muted-foreground hover:text-foreground",
									)}
								>
									{mins}m
								</button>
							))}
						</div>
					)}
					<Button
						type="button"
						size="xs"
						data-testid="exam-submit-btn"
						onClick={() => onSubmitExam?.(summary)}
					>
						Finish &amp; Submit Exam
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="xs"
						data-testid="exam-exit-btn"
						onClick={() => onToggleActive?.(false)}
					>
						Exit
					</Button>
				</div>
			</div>
			{/* Time budget progress bar */}
			<div className="h-1 w-full bg-warning/15" aria-hidden="true">
				<div
					className="h-full transition-all duration-500"
					style={{
						width: `${remainingPct}%`,
						backgroundColor: isTimeUp
							? "var(--lh-error)"
							: isLowTime
								? "var(--lh-warning)"
								: "var(--lh-accent)",
					}}
				/>
			</div>
		</div>
	);
}
