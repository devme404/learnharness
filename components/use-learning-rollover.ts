"use client";

/**
 * The one Home learning-day rollover / resume check.
 *
 * Owned by the real Home (the component that owns queue state). TodayQueueHome
 * reuses the same hook ONLY when it is rendered uncontrolled on its own. A
 * single midnight timer plus visibility/focus listeners call the same
 * idempotent path: read the summary; if it is already today fetch the queue,
 * otherwise recompute the summary once, then fetch the queue. Concurrent
 * events coalesce; old responses cannot overwrite a newer day; cleanup removes
 * timers/listeners and aborts in-flight requests on unmount.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  learningDateIso,
  nextLearningMidnightMs,
} from "@/src/core";

export type LearningRolloverStatus = "idle" | "refreshing" | "error";

export interface LearningRolloverState {
  status: LearningRolloverStatus;
  /** True when the queue currently shown belongs to an earlier learning day. */
  stale: boolean;
  error?: string;
}

/** Minimal response shape of GET/POST /api/learning/summary. */
interface SummaryProbe {
  status?: string;
  error?: string;
}

async function probeSummary(signal: AbortSignal): Promise<string> {
  const res = await fetch("/api/learning/summary", {
    cache: "no-store",
    signal,
  });
  if (!res.ok) throw new Error(`Learning summary answered ${res.status}`);
  const payload = (await res.json().catch(() => null)) as SummaryProbe | null;
  return typeof payload?.status === "string" ? payload.status : "invalid";
}

async function refreshSummary(signal: AbortSignal): Promise<string> {
  const res = await fetch("/api/learning/summary", {
    method: "POST",
    cache: "no-store",
    signal,
  });
  if (!res.ok) throw new Error(`Learning summary refresh answered ${res.status}`);
  const payload = (await res.json().catch(() => null)) as SummaryProbe | null;
  if (payload?.status !== "current") {
    throw new Error(payload?.error ?? "Learning summary is still not current");
  }
  return payload.status;
}

export function useLearningRollover(options: {
  enabled: boolean;
  /** Fetch and commit the queue for the expected learning day; rejects on failure. */
  fetchQueue: (expectedDay: string) => Promise<void>;
}): LearningRolloverState & { retry: () => void } {
  const { enabled, fetchQueue } = options;
  const [state, setState] = useState<LearningRolloverState>({
    status: "idle",
    stale: false,
  });
  const dayRef = useRef<string>(learningDateIso());
  const inFlightRef = useRef<Promise<void> | null>(null);
  const inFlightDayRef = useRef<string>("");
  const rerunRef = useRef(false);
  const mountedRef = useRef(true);
  const fetchQueueRef = useRef(fetchQueue);
  fetchQueueRef.current = fetchQueue;
  const controllerRef = useRef<AbortController | null>(null);

  const runResume = useCallback((): Promise<void> | undefined => {
    if (!enabled) return undefined;
    const startedDay = learningDateIso();
    if (inFlightRef.current) {
      if (startedDay !== inFlightDayRef.current) rerunRef.current = true;
      return inFlightRef.current;
    }
    const stale = startedDay !== dayRef.current;
    if (stale) {
      setState({ status: "refreshing", stale: true });
    } else {
      setState((current) =>
        current.status === "error"
          ? { status: "idle", stale: false }
          : current,
      );
    }
    const controller = new AbortController();
    controllerRef.current = controller;
    inFlightDayRef.current = startedDay;
    let run!: Promise<void>;
    run = (async () => {
      try {
        // A fresh page/resume reads the summary first: already today means one
        // queue read; otherwise recompute once before reading the queue.
        const status = await probeSummary(controller.signal);
        if (controller.signal.aborted) return;
        if (status !== "current") {
          await refreshSummary(controller.signal);
          if (controller.signal.aborted) return;
        }
        // A slow response from an earlier day must never become the visible
        // queue for a newer day.
        if (learningDateIso() !== startedDay) {
          rerunRef.current = true;
          return;
        }
        if (stale) setState({ status: "refreshing", stale: true });
        await fetchQueueRef.current(startedDay);
        if (controller.signal.aborted) return;
        if (learningDateIso() !== startedDay) {
          rerunRef.current = true;
          return;
        }
        dayRef.current = startedDay;
        if (mountedRef.current) setState({ status: "idle", stale: false });
      } catch (err) {
        if (controller.signal.aborted) return;
        if (!mountedRef.current) return;
        if (learningDateIso() !== startedDay) {
          rerunRef.current = true;
          return;
        }
        if (stale) {
          setState({
            status: "error",
            stale: true,
            error:
              err instanceof Error
                ? err.message
                : "Could not refresh today's learning plan",
          });
        } else {
          // Same-day background refresh failed: keep the already-valid queue.
          setState({ status: "idle", stale: false });
        }
      } finally {
        if (controllerRef.current === controller) controllerRef.current = null;
        if (inFlightRef.current === run) inFlightRef.current = null;
        if (rerunRef.current && mountedRef.current && enabled) {
          rerunRef.current = false;
          void runResume();
        }
      }
    })();
    inFlightRef.current = run;
    return run;
  }, [enabled]);

  useEffect(() => {
    mountedRef.current = true;
    if (!enabled) return () => {
      mountedRef.current = false;
      controllerRef.current?.abort();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") void runResume();
    };
    const onFocus = () => {
      if (document.visibilityState === "visible") void runResume();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleMidnight = () => {
      if (timer !== undefined) clearTimeout(timer);
      const now = Date.now();
      const delay = Math.max(0, nextLearningMidnightMs(now) - now);
      timer = setTimeout(() => {
        if (!mountedRef.current) return;
        scheduleMidnight();
        if (document.visibilityState === "visible") void runResume();
      }, delay);
    };
    scheduleMidnight();
    return () => {
      mountedRef.current = false;
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
      controllerRef.current?.abort();
      controllerRef.current = null;
      inFlightRef.current = null;
    };
  }, [enabled, runResume]);

  const retry = useCallback(() => {
    void runResume();
  }, [runResume]);

  return { ...state, retry };
}
