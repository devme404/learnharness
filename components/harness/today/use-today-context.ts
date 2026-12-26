"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatListItem, CurriculumOverviewData } from "@/src/core";
import { useNotifyHub } from "@/components/server-events";

export type TodayResourceStatus = "idle" | "loading" | "ready" | "error";

function parseChats(data: unknown): ChatListItem[] {
  const chats = (data as { chats?: unknown } | null)?.chats;
  if (!Array.isArray(chats)) throw new Error("Invalid chats payload");
  return chats as ChatListItem[];
}

function parseCurriculum(data: unknown): CurriculumOverviewData {
  const record = data as Partial<CurriculumOverviewData> | null;
  if (
    !record ||
    !Array.isArray(record.courses) ||
    !Array.isArray(record.chapters) ||
    !Array.isArray(record.milestones)
  ) {
    throw new Error("Invalid curriculum payload");
  }
  return {
    terms: Array.isArray(record.terms) ? record.terms : [],
    courses: record.courses,
    chapters: record.chapters,
    milestones: record.milestones,
    constraints: Array.isArray(record.constraints) ? record.constraints : [],
    patches: Array.isArray(record.patches) ? record.patches : [],
    ...(record.deferredNodeIdsByCourse
      ? { deferredNodeIdsByCourse: record.deferredNodeIdsByCourse }
      : {}),
  };
}

interface ResourceState<T> {
  data: T | null;
  status: TodayResourceStatus;
  load: () => Promise<void>;
}

/** One coalesced fetch per resource: mount read + relevant SSE refresh, with
 *  no duplicate in-flight requests and stale updates ignored after unmount. */
function useTodayResource<T>(
  url: string,
  parse: (data: unknown) => T,
): ResourceState<T> {
  const [data, setData] = useState<T | null>(null);
  const [status, setStatus] = useState<TodayResourceStatus>("idle");
  const mountedRef = useRef(true);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const rerunRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback((): Promise<void> => {
    if (inFlightRef.current) {
      rerunRef.current = true;
      return inFlightRef.current;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setStatus((current) => (current === "ready" ? "ready" : "loading"));
    let run!: Promise<void>;
    run = (async () => {
      try {
        const res = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (!res.ok) throw new Error(`Request failed (${res.status})`);
        const parsed = parse(await res.json());
        if (controller.signal.aborted || !mountedRef.current) return;
        setData(parsed);
        setStatus("ready");
      } catch {
        if (controller.signal.aborted || !mountedRef.current) return;
        setStatus("error");
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        if (inFlightRef.current === run) inFlightRef.current = null;
        if (rerunRef.current && mountedRef.current) {
          rerunRef.current = false;
          void load();
        }
      }
    })();
    inFlightRef.current = run;
    return run;
  }, [url, parse]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = null;
      rerunRef.current = false;
    };
  }, [load]);

  return { data, status, load };
}

export interface TodayContext {
  chats: ChatListItem[] | null;
  chatsStatus: TodayResourceStatus;
  refreshChats: () => Promise<void>;
  curriculum: CurriculumOverviewData | null;
  curriculumStatus: TodayResourceStatus;
  refreshCurriculum: () => Promise<void>;
}

/** Today's lightweight context reads: session summaries and curriculum only
 *  (never a full chat transcript). Event names map 1:1 to their resource. */
export function useTodayContext(): TodayContext {
  const notifyHub = useNotifyHub();
  const chats = useTodayResource("/api/chats", parseChats);
  const curriculum = useTodayResource("/api/curriculum", parseCurriculum);
  const mountedRef = useRef(true);
  const chatsScheduledRef = useRef(false);
  const curriculumScheduledRef = useRef(false);

  const scheduleChats = useCallback(() => {
    if (chatsScheduledRef.current) return;
    chatsScheduledRef.current = true;
    queueMicrotask(() => {
      chatsScheduledRef.current = false;
      if (mountedRef.current) void chats.load();
    });
  }, [chats.load]);
  const scheduleCurriculum = useCallback(() => {
    if (curriculumScheduledRef.current) return;
    curriculumScheduledRef.current = true;
    queueMicrotask(() => {
      curriculumScheduledRef.current = false;
      if (mountedRef.current) void curriculum.load();
    });
  }, [curriculum.load]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      chatsScheduledRef.current = false;
      curriculumScheduledRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!notifyHub) return;
    const offs = [
      notifyHub.subscribe("chats-changed", scheduleChats),
      notifyHub.subscribe("curriculum-changed", scheduleCurriculum),
      notifyHub.onResync(() => {
        scheduleChats();
        scheduleCurriculum();
      }),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, [notifyHub, scheduleChats, scheduleCurriculum]);

  return {
    chats: chats.data,
    chatsStatus: chats.status,
    refreshChats: chats.load,
    curriculum: curriculum.data,
    curriculumStatus: curriculum.status,
    refreshCurriculum: curriculum.load,
  };
}
