"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { useNotifyHub } from "@/components/server-events";
import { useLearningRollover } from "@/components/use-learning-rollover";
import type { EnergyLevel, EnergyPreset } from "@/src/core";
import { learningDateIso } from "@/src/core";
import type { TodayQueueData } from "./types";

interface QueueRequest {
	expectedDay?: string;
	energy?: EnergyLevel;
	throwOnError: boolean;
}

export interface UseTodayQueueOptions {
	/** False disables mount fetch, signal subscriptions, and rollover (controlled mode). */
	enabled: boolean;
	/** Optional preloaded Today Queue (SSR/tests); skips the redundant mount fetch when `!force`. */
	initialQueue?: TodayQueueData | null;
	/** Optional explicit energy filter; omitted requests `/api/queue` without a query. */
	energy?: EnergyLevel;
	/** Called after a fetched queue is accepted into state. */
	onQueueData?: (data: TodayQueueData) => void;
	/** Event-signal subscriptions; defaults to `enabled`. */
	subscribeSignals?: boolean;
	/** Preserve the `Array.isArray(data.items)` guard used by Home seeds/responses. */
	requireValidItems?: boolean;
}

export interface UseTodayQueueResult {
	queue: TodayQueueData | null;
	setQueue: Dispatch<SetStateAction<TodayQueueData | null>>;
	loading: boolean;
	/** Fetch the current scope; rejects on failure. */
	fetchQueue: (expectedDay?: string, force?: boolean) => Promise<boolean>;
	/** Force a refresh and swallow failures (Home's controlled refresh callback). */
	reloadQueue: () => Promise<void>;
	/** Fetch an explicit energy scope without throwing on transient failure. */
	fetchQueueForEnergy: (energy: EnergyLevel) => Promise<boolean>;
	rollover: ReturnType<typeof useLearningRollover>;
}

/**
 * One coalesced Today queue-fetch engine shared by Home (which owns queue
 * state) and standalone uncontrolled TodayQueueHome. Event bursts coalesce in
 * a microtask; an event during an in-flight read queues exactly one trailing
 * read for the latest scope, and stale responses never overwrite newer state.
 */
export function useTodayQueue(options: UseTodayQueueOptions): UseTodayQueueResult {
	const {
		enabled,
		initialQueue,
		energy,
		onQueueData,
		requireValidItems = false,
	} = options;
	const subscribeSignals = options.subscribeSignals ?? enabled;
	const notifyHub = useNotifyHub();

	const [queue, setQueue] = useState<TodayQueueData | null>(
		initialQueue ?? null,
	);
	const [loading, setLoading] = useState(enabled);

	const queueRequestSeq = useRef(0);
	const queueLoopRef = useRef<{
		active: Promise<boolean> | null;
		pending: QueueRequest | null;
		dirty: boolean;
	}>({ active: null, pending: null, dirty: false });
	const performQueueFetchRef = useRef<
		(request: QueueRequest) => Promise<boolean>
	>(async () => false);
	const mountedRef = useRef(true);
	const scheduledRefreshRef = useRef<(() => void) | null>(null);
	const refreshScheduledRef = useRef(false);
	const onQueueDataRef = useRef(onQueueData);
	onQueueDataRef.current = onQueueData;
	const activeEnergyRef = useRef<EnergyLevel | undefined>(energy);
	useEffect(() => {
		activeEnergyRef.current = energy;
	}, [energy]);
	const energySaveLoopRef = useRef<{
		active: Promise<void> | null;
		pending: EnergyPreset | null;
	}>({ active: null, pending: null });

	const persistDailyEnergy = useCallback((nextEnergy: EnergyLevel): void => {
		if (nextEnergy !== "low" && nextEnergy !== "normal" && nextEnergy !== "high") {
			return;
		}
		const loop = energySaveLoopRef.current;
		if (loop.active) {
			loop.pending = nextEnergy;
			return;
		}
		let run!: Promise<void>;
		run = (async () => {
			let current: EnergyPreset | null = nextEnergy;
			try {
				while (current !== null) {
					loop.pending = null;
					try {
						await fetch("/api/learning/energy", {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({ energyLevel: current }),
						});
					} catch {
						/* Keep local pacing responsive if persistence fails transiently. */
					}
					current = loop.pending;
				}
			} finally {
				if (loop.active === run) loop.active = null;
			}
		})();
		loop.active = run;
	}, []);

	const performQueueFetch = useCallback(
		async (request: QueueRequest): Promise<boolean> => {
			const seq = ++queueRequestSeq.current;
			const url =
				request.energy === undefined
					? "/api/queue"
					: `/api/queue?energyLevel=${encodeURIComponent(String(request.energy))}`;
			try {
				const res = await fetch(url, { cache: "no-store" });
				if (!res.ok) {
					if (request.throwOnError) {
						throw new Error(`Queue request failed (${res.status})`);
					}
					return false;
				}
				const data = (await res.json()) as TodayQueueData;
				if (seq !== queueRequestSeq.current) return true;
				if (request.expectedDay && learningDateIso() !== request.expectedDay) {
					return true;
				}
				if (requireValidItems && !(data && Array.isArray(data.items))) {
					return false;
				}
				if (mountedRef.current) {
					setQueue(data);
					onQueueDataRef.current?.(data);
				}
				return true;
			} catch (err) {
				if (request.throwOnError) throw err;
				/* Keep the current queue if the pacing refresh fails. */
				return false;
			} finally {
				if (seq === queueRequestSeq.current && mountedRef.current) {
					setLoading(false);
				}
			}
		},
		[requireValidItems],
	);
	performQueueFetchRef.current = performQueueFetch;

	const runQueueRequest = useCallback(
		(request: QueueRequest): Promise<boolean> => {
			const loop = queueLoopRef.current;
			if (loop.active) {
				loop.pending = request;
				loop.dirty = true;
				// A newer scope/update supersedes the in-flight response.
				queueRequestSeq.current += 1;
				return loop.active;
			}
			let run!: Promise<boolean>;
			run = (async () => {
				let current = request;
				let lastError: unknown;
				let ok = false;
				try {
					while (true) {
						loop.dirty = false;
						loop.pending = null;
						lastError = undefined;
						try {
							ok = await performQueueFetchRef.current(current);
						} catch (err) {
							lastError = err;
							ok = false;
						}
						if (!loop.dirty && !loop.pending) {
							if (lastError !== undefined) throw lastError;
							return ok;
						}
						current = loop.pending ?? current;
					}
				} finally {
					if (loop.active === run) loop.active = null;
				}
			})();
			loop.active = run;
			return run;
		},
		[],
	);

	const fetchQueue = useCallback(
		(expectedDay?: string, force = false): Promise<boolean> => {
			if (initialQueue !== undefined && !expectedDay && !force) {
				return Promise.resolve(true);
			}
			const requestEnergy = activeEnergyRef.current ?? energy;
			return runQueueRequest({
				expectedDay,
				...(requestEnergy !== undefined ? { energy: requestEnergy } : {}),
				throwOnError: true,
			});
		},
		[energy, initialQueue, runQueueRequest],
	);

	const reloadQueue = useCallback(async (): Promise<void> => {
		try {
			await fetchQueue(undefined, true);
		} catch {
			/* Today keeps its locally resolved action state if refresh fails. */
		}
	}, [fetchQueue]);

	const fetchQueueForEnergy = useCallback(
		(nextEnergy: EnergyLevel): Promise<boolean> => {
			activeEnergyRef.current = nextEnergy;
			persistDailyEnergy(nextEnergy);
			return runQueueRequest({
				energy: nextEnergy,
				throwOnError: false,
			});
		},
		[persistDailyEnergy, runQueueRequest],
	);

	const rolloverFetchQueue = useCallback(
		async (expectedDay: string): Promise<void> => {
			activeEnergyRef.current = undefined;
			await runQueueRequest({
				expectedDay,
				throwOnError: true,
			});
		},
		[runQueueRequest],
	);
	const rollover = useLearningRollover({
		enabled,
		fetchQueue: rolloverFetchQueue,
	});

	const scheduleRefresh = useCallback((action: () => void) => {
		scheduledRefreshRef.current = action;
		if (refreshScheduledRef.current) return;
		refreshScheduledRef.current = true;
		queueMicrotask(() => {
			refreshScheduledRef.current = false;
			const run = scheduledRefreshRef.current;
			scheduledRefreshRef.current = null;
			if (mountedRef.current) run?.();
		});
	}, []);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			refreshScheduledRef.current = false;
			scheduledRefreshRef.current = null;
		};
	}, []);

	useEffect(() => {
		if (!enabled) {
			setLoading(false);
			return;
		}
		void fetchQueue().catch(() => {});
	}, [enabled, fetchQueue]);

	useEffect(() => {
		if (!notifyHub || !subscribeSignals) return;
		const refresh = () =>
			scheduleRefresh(() => {
				void fetchQueue(undefined, true).catch(() => {});
			});
		const offs = [
			notifyHub.subscribe("queue-changed", refresh),
			notifyHub.subscribe("curriculum-changed", refresh),
			notifyHub.subscribe("epistemic-changed", refresh),
			notifyHub.subscribe("code-defense-changed", refresh),
			notifyHub.subscribe("turn-settled", refresh),
			notifyHub.subscribe("chats-changed", refresh),
			notifyHub.onResync(refresh),
		];
		return () => {
			for (const off of offs) off();
		};
	}, [notifyHub, subscribeSignals, fetchQueue, scheduleRefresh]);

	return {
		queue,
		setQueue,
		loading,
		fetchQueue,
		reloadQueue,
		fetchQueueForEnergy,
		rollover,
	};
}
