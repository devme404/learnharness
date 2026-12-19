"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { PauseIcon, PlayIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface PracticeTimingEntry {
	problemCallId: string;
	activeMs: number;
	submitted: boolean;
}

export interface PracticeTimerView {
	problemCallId: string;
	activeMs: number;
	running: boolean;
	submitted: boolean;
	budgetMinutes?: number;
	onStart(): void;
	onPause(): void;
}

export function readPracticeBudgetMinutes(learningContext: unknown): number | undefined {
	if (!learningContext || typeof learningContext !== "object") return undefined;
	const value = (learningContext as { budgetMinutes?: unknown }).budgetMinutes;
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Formats measured milliseconds as `MM:SS` (or `H:MM:SS` when >= 1h). */
export function formatPracticeClock(rawMs: number): string {
	const totalSeconds = Math.max(0, Math.floor(rawMs / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	const pad = (value: number) => String(value).padStart(2, "0");
	if (hours > 0) return `${hours}:${pad(minutes)}:${pad(seconds)}`;
	return `${pad(minutes)}:${pad(seconds)}`;
}

/** Manual native practice stopwatch: Start/Pause/Resume only. The clock is
 *  driven by explicit active segments (never inferred from wall time), pauses
 *  whenever the page is left or hidden, restores paused across reloads, and
 *  stops on committed submission, skip or session completion. */
export function PracticeTimer({ timer }: { timer: PracticeTimerView }) {
	const budgetMs =
		timer.budgetMinutes !== undefined ? Math.max(0, timer.budgetMinutes) * 60_000 : undefined;
	const overtime = budgetMs !== undefined && timer.activeMs > budgetMs;
	const overtimeMs = overtime ? Math.max(0, timer.activeMs - budgetMs!) : 0;
	const pausedLabel = timer.activeMs > 0 ? "Resume" : "Start";
	const label = timer.running ? "Pause" : pausedLabel;
	const testId = timer.running
		? "practice-timer-pause"
		: timer.activeMs > 0
			? "practice-timer-resume"
			: "practice-timer-start";
	const onClick = timer.running ? timer.onPause : timer.onStart;
	return (
		<div
			data-testid="practice-timer"
			data-state={timer.running ? "running" : timer.submitted ? "submitted" : "paused"}
			className="mx-1.5 mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-card border border-border-subtle bg-surface-subtle px-2.5 py-2 text-xs text-ink-secondary"
		>
			<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
				<span className="font-ui text-xs font-medium uppercase tracking-wide text-muted-foreground">
					Practice timer
				</span>
				<span
					role="timer"
					aria-live="off"
					data-testid="practice-timer-elapsed"
					className="font-ui text-sm font-semibold tabular-nums text-ink-primary"
				>
					{formatPracticeClock(timer.activeMs)}
				</span>
				{budgetMs !== undefined && (
					<span data-testid="practice-timer-budget" className="font-ui text-xs tabular-nums text-ink-secondary">
						/ {formatPracticeClock(budgetMs)}
					</span>
				)}
				{overtime && (
					<span
						data-testid="practice-timer-overtime"
						className="font-ui text-xs font-medium tabular-nums text-warning"
					>
						Overtime +{formatPracticeClock(overtimeMs)}
					</span>
				)}
				{timer.submitted && (
					<span
						data-testid="practice-timer-submitted"
						className="rounded-control border border-border-subtle bg-surface-elevated px-1.5 py-0.5 font-ui text-[11px] text-ink-secondary"
					>
						Submitted
					</span>
				)}
			</div>
			<Button
				type="button"
				variant="outline"
				size="xs"
				data-testid={testId}
				aria-label={`${label} practice timer`}
				onClick={onClick}
				className={cn("h-7 gap-1 rounded-control px-2.5 font-ui text-xs")}
			>
				{timer.running ? (
					<PauseIcon className="size-3" aria-hidden />
				) : (
					<PlayIcon className="size-3" aria-hidden />
				)}
				{label}
			</Button>
		</div>
	);
}

interface TimerState {
	key: string | null;
	problemCallId: string | null;
	chatId: string | null;
	baseMs: number;
	runningSince: number | null;
	submitted: boolean;
	started: boolean;
}

const IDLE_TIMER: TimerState = {
	key: null,
	problemCallId: null,
	chatId: null,
	baseMs: 0,
	runningSince: null,
	submitted: false,
	started: false,
};

const TIMER_KEY_SEPARATOR = "\u0000";

function makeTimerKey(chatId: string, problemCallId: string): string {
	return `${chatId}${TIMER_KEY_SEPARATOR}${problemCallId}`;
}

function activeMsOf(state: Pick<TimerState, "baseMs" | "runningSince">, now: number): number {
	const live = state.runningSince === null ? 0 : Math.max(0, now - state.runningSince);
	return Math.max(0, Math.floor(state.baseMs + live));
}

export interface UsePracticeStopwatchOptions {
	chatId: string;
	problemCallId: string | null;
	budgetMinutes?: number;
}

export interface PracticeStopwatchController {
	view?: PracticeTimerView;
	/** Stop (pause + flush) the active timer without marking submitted. */
	stop(): void;
	/** Stop and mark the exact problem submitted after a committed submission. */
	commitSubmission(problemCallId?: string): void;
}

export function usePracticeStopwatch({
	chatId,
	problemCallId,
	budgetMinutes,
}: UsePracticeStopwatchOptions): PracticeStopwatchController {
	const activeKey = problemCallId ? makeTimerKey(chatId, problemCallId) : null;
	const [state, setState] = useState<TimerState>(IDLE_TIMER);
	const stateRef = useRef<TimerState>(state);
	const setTimerState = useCallback((next: TimerState) => {
		stateRef.current = next;
		setState(next);
	}, []);
	const cacheRef = useRef(new Map<string, { activeMs: number; submitted: boolean }>());
	const pendingReportsRef = useRef(new Map<string, { activeMs: number; submitted: boolean }>());
	const reportingRef = useRef(new Set<string>());
	const [, forceRender] = useReducer((value: number) => value + 1, 0);

	const cacheTiming = useCallback((key: string, activeMs: number, submitted: boolean) => {
		const previous = cacheRef.current.get(key);
		cacheRef.current.set(key, {
			activeMs: Math.max(previous?.activeMs ?? 0, Math.max(0, Math.floor(activeMs))),
			submitted: Boolean(previous?.submitted || submitted),
		});
	}, []);

	const postReport = useCallback(
		async (key: string, payload: { activeMs: number; submitted: boolean }) => {
			const separator = key.indexOf(TIMER_KEY_SEPARATOR);
			if (separator < 0) return;
			const reportChatId = key.slice(0, separator);
			const reportProblemCallId = key.slice(separator + 1);
			try {
				await fetch(`/api/chats/${encodeURIComponent(reportChatId)}/practice-timing`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						problemCallId: reportProblemCallId,
						activeMs: payload.activeMs,
						submitted: payload.submitted,
					}),
					keepalive: true,
				});
			} catch {
				/* Best effort: the next tick or lifecycle flush retries. */
			}
		},
		[],
	);

	const drainReports = useCallback(
		(key: string) => {
			if (reportingRef.current.has(key)) return;
			reportingRef.current.add(key);
			void (async () => {
				try {
					for (;;) {
						const payload = pendingReportsRef.current.get(key);
						if (!payload) break;
						pendingReportsRef.current.delete(key);
						await postReport(key, payload);
					}
				} finally {
					reportingRef.current.delete(key);
				}
			})();
		},
		[postReport],
	);

	const queueReport = useCallback(
		(key: string, activeMs: number, submitted: boolean) => {
			const rounded = Math.max(0, Math.floor(activeMs));
			const previous = pendingReportsRef.current.get(key);
			pendingReportsRef.current.set(key, {
				activeMs: Math.max(previous?.activeMs ?? 0, rounded),
				submitted: Boolean(previous?.submitted || submitted),
			});
			cacheTiming(key, rounded, submitted);
			drainReports(key);
		},
		[cacheTiming, drainReports],
	);

	// One lifecycle per exact chat/problem occurrence. Entering always starts
	// paused from persisted truth (never auto-runs across reloads); leaving
	// pauses, flushes the measured segment and never turns absent time into
	// active time.
	useEffect(() => {
		if (!activeKey || !problemCallId) {
			if (stateRef.current.key !== null) setTimerState(IDLE_TIMER);
			return;
		}
		let cancelled = false;
		const controller = typeof AbortController === "function" ? new AbortController() : undefined;
		const cached = cacheRef.current.get(activeKey);
		const existing = stateRef.current.key === activeKey ? stateRef.current : undefined;
		const initial: TimerState = existing
			? { ...existing, baseMs: activeMsOf(existing, Date.now()), runningSince: null }
			: {
					key: activeKey,
					chatId,
					problemCallId,
					baseMs: cached?.activeMs ?? 0,
					runningSince: null,
					submitted: cached?.submitted ?? false,
					started: cached !== undefined,
				};
		setTimerState(initial);

		const pauseAndFlush = () => {
			const current = stateRef.current;
			if (current.key !== activeKey) return;
			const elapsed = activeMsOf(current, Date.now());
			if (current.runningSince !== null) {
				setTimerState({ ...current, baseMs: elapsed, runningSince: null });
			}
			if (current.started || current.submitted || elapsed > 0) {
				queueReport(activeKey, elapsed, current.submitted);
			}
		};
		const onVisibilityChange = () => {
			if (typeof document !== "undefined" && document.visibilityState === "hidden") pauseAndFlush();
		};
		const onPageHide = () => pauseAndFlush();
		if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
		if (typeof window !== "undefined") {
			window.addEventListener("pagehide", onPageHide);
			window.addEventListener("beforeunload", onPageHide);
		}

		void (async () => {
			try {
				const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/practice-timing`, {
					cache: "no-store",
					...(controller ? { signal: controller.signal } : {}),
				});
				if (!res.ok) return;
				const body = (await res.json().catch(() => null)) as unknown;
				if (cancelled) return;
				const entries = Array.isArray(body)
					? body
					: body && typeof body === "object" && Array.isArray((body as { timings?: unknown }).timings)
						? (body as { timings: unknown[] }).timings
						: null;
				if (!entries) return;
				const entry = entries.find(
					(item): item is PracticeTimingEntry =>
						!!item &&
						typeof item === "object" &&
						(item as { problemCallId?: unknown }).problemCallId === problemCallId,
				);
				if (!entry) return;
				const serverActiveMs =
					typeof entry.activeMs === "number" && Number.isFinite(entry.activeMs) && entry.activeMs >= 0
						? Math.floor(entry.activeMs)
						: 0;
				const serverSubmitted = entry.submitted === true;
				cacheTiming(activeKey, serverActiveMs, serverSubmitted);
				const current = stateRef.current;
				if (cancelled || current.key !== activeKey) return;
				const nextBase = Math.max(current.baseMs, serverActiveMs);
				const nextSubmitted = current.submitted || serverSubmitted;
				const nextStarted = current.started || serverActiveMs > 0 || serverSubmitted;
				if (
					nextBase === current.baseMs &&
					nextSubmitted === current.submitted &&
					nextStarted === current.started
				) {
					return;
				}
				setTimerState({
					...current,
					baseMs: nextBase,
					submitted: nextSubmitted,
					started: nextStarted,
				});
			} catch {
				/* Hydration is best effort; manual starts still persist. */
			}
		})();

		return () => {
			cancelled = true;
			controller?.abort();
			if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
			if (typeof window !== "undefined") {
				window.removeEventListener("pagehide", onPageHide);
				window.removeEventListener("beforeunload", onPageHide);
			}
			const current = stateRef.current;
			if (current.key !== activeKey) return;
			const elapsed = activeMsOf(current, Date.now());
			if (current.runningSince !== null) stateRef.current = { ...current, baseMs: elapsed, runningSince: null };
			if (current.started || current.submitted || elapsed > 0) {
				queueReport(activeKey, elapsed, current.submitted);
			}
		};
	}, [activeKey, chatId, problemCallId, cacheTiming, queueReport, setTimerState]);

	// Live display + periodic measured-seconds persistence while running.
	useEffect(() => {
		if (!activeKey || state.runningSince === null) return;
		const interval = setInterval(() => {
			const current = stateRef.current;
			if (current.key !== activeKey || current.runningSince === null) return;
			const elapsed = activeMsOf(current, Date.now());
			queueReport(activeKey, elapsed, current.submitted);
			forceRender();
		}, 1000);
		return () => clearInterval(interval);
	}, [activeKey, state.runningSince, queueReport]);

	const start = useCallback(() => {
		const current = stateRef.current;
		if (!current.key || current.runningSince !== null) return;
		const now = Date.now();
		const baseMs = activeMsOf(current, now);
		setTimerState({ ...current, baseMs, runningSince: now, started: true });
		queueReport(current.key, baseMs, current.submitted);
	}, [queueReport, setTimerState]);

	const pause = useCallback(() => {
		const current = stateRef.current;
		if (!current.key) return;
		const elapsed = activeMsOf(current, Date.now());
		if (current.runningSince !== null) {
			setTimerState({ ...current, baseMs: elapsed, runningSince: null });
		}
		if (current.started || current.submitted || elapsed > 0) {
			queueReport(current.key, elapsed, current.submitted);
		}
	}, [queueReport, setTimerState]);

	const stop = useCallback(() => {
		const current = stateRef.current;
		if (!current.key) return;
		const elapsed = activeMsOf(current, Date.now());
		if (current.runningSince !== null) {
			setTimerState({ ...current, baseMs: elapsed, runningSince: null });
		}
		if (current.started || current.submitted || elapsed > 0) {
			queueReport(current.key, elapsed, current.submitted);
		}
	}, [queueReport, setTimerState]);

	const commitSubmission = useCallback(
		(expectedProblemCallId?: string) => {
			const current = stateRef.current;
			if (!current.key) return;
			if (expectedProblemCallId !== undefined && current.problemCallId !== expectedProblemCallId) return;
			// A never-started timer records nothing: no measured duration owes
			// persistence and completion must not infer wall time.
			if (!current.started && !current.submitted) return;
			const elapsed = activeMsOf(current, Date.now());
			setTimerState({ ...current, baseMs: elapsed, runningSince: null, submitted: true });
			queueReport(current.key, elapsed, true);
		},
		[queueReport, setTimerState],
	);

	const now = Date.now();
	const activeState = activeKey && state.key === activeKey ? state : null;
	let view: PracticeTimerView | undefined;
	if (activeKey && problemCallId) {
		const cached = cacheRef.current.get(activeKey);
		const source = activeState ?? {
			baseMs: cached?.activeMs ?? 0,
			runningSince: null,
			submitted: cached?.submitted ?? false,
		};
		view = {
			problemCallId,
			activeMs: activeMsOf(source, now),
			running: source.runningSince !== null,
			submitted: source.submitted,
			...(budgetMinutes !== undefined ? { budgetMinutes } : {}),
			onStart: start,
			onPause: pause,
		};
	}

	return { view, stop, commitSubmission };
}
