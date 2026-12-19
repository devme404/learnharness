/**
 * Exact queue activity resolution and idempotent start (A2).
 *
 * A deep link or Today button carries only an opaque activity reference. The
 * server re-resolves it against the current Shanghai learning day and the
 * latest queue, reuses one active session per reference, and returns explicit
 * states for stale, archived, expired, completed and unavailable activities.
 * Nothing is created until a currently valid queue item is resolved.
 */

import {
  chapterProbeOpeningPrompt,
  decodeActivityReference,
  isChapterProbeGoal,
  learningDateIso,
  queueItemLaunchPayload,
  queueItemOpeningPrompt,
  type QueueItem,
} from "../core/index.ts";
import type { ChatSummary } from "../core/contracts.ts";
import { createChatFromBody } from "./chat-creation.ts";
import { getTodayQueue } from "./queue-service.ts";
import { stores } from "./stores.ts";

export type QueueActivityStatus =
  | "ready"
  | "started"
  | "resumed"
  | "completed"
  | "invalid"
  | "stale_day"
  | "archived"
  | "expired"
  | "unavailable";

export interface QueueActivityResolution {
  status: QueueActivityStatus;
  activityRef: string;
  message?: string;
  item?: QueueItem;
  chatId?: string;
  title?: string;
  /** Explicit first-message instructions for activities that own one. */
  openingPrompt?: string;
}

function messageFor(status: QueueActivityStatus): string | undefined {
  switch (status) {
    case "completed":
      return "这项学习活动已完成，已回到今天的有效队列。";
    case "invalid":
      return "学习活动链接无效。";
    case "stale_day":
      return "这项学习活动属于其他日期，请从今天的队列重新选择。";
    case "archived":
      return "所属课程已归档或不可用，无法启动这项活动。";
    case "expired":
      return "这项学习活动已不在当前队列中（可能已完成或已调整）。";
    case "unavailable":
      return "暂时无法读取当前学习队列。";
    default:
      return undefined;
  }
}

function existingActivityChat(activityRef: string): ChatSummary | undefined {
  return stores.chatStore
    .listChats()
    .filter((chat) => chat.activityRef === activityRef)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
}

export async function resolveQueueActivity(
  rawRef: unknown,
  nowMs: number = Date.now(),
): Promise<QueueActivityResolution> {
  const activityRef = typeof rawRef === "string" ? rawRef : "";
  const decoded = decodeActivityReference(activityRef);
  if (!decoded) {
    return {
      status: "invalid",
      activityRef,
      message: messageFor("invalid"),
    };
  }
  const today = learningDateIso(nowMs);
  if (decoded.date !== today) {
    return {
      status: "stale_day",
      activityRef,
      message: messageFor("stale_day"),
    };
  }
  if (decoded.courseId) {
    const state = stores.curriculumStore.readCourses();
    const course = state.courses.find(
      (candidate) => candidate.courseId === decoded.courseId,
    );
    if (!course || course.lifecycle !== "active") {
      return {
        status: "archived",
        activityRef,
        message: messageFor("archived"),
      };
    }
  }
  const existing = existingActivityChat(activityRef);
  if (existing) {
    if (existing.completedAt) {
      return {
        status: "completed",
        activityRef,
        chatId: existing.id,
        title: existing.title,
        message: messageFor("completed"),
      };
    }
    return {
      status: "resumed",
      activityRef,
      chatId: existing.id,
      title: existing.title,
      ...(isChapterProbeGoal(existing.learningContext?.goal)
        ? {
            openingPrompt: chapterProbeOpeningPrompt(
              existing.learningContext?.budgetMinutes,
            ),
          }
        : {}),
    };
  }
  let queue;
  try {
    queue = await getTodayQueue({ nowMs, onBeforeQueueRead: () => {} });
  } catch {
    return {
      status: "unavailable",
      activityRef,
      message: messageFor("unavailable"),
    };
  }
  const item = queue.items.find(
    (candidate) =>
      candidate.itemId === decoded.itemId &&
      (candidate.courseId ?? undefined) === (decoded.courseId ?? undefined),
  );
  if (!item) {
    return {
      status: "expired",
      activityRef,
      message: messageFor("expired"),
    };
  }
  const openingPrompt = queueItemOpeningPrompt(item);
  return {
    status: "ready",
    activityRef,
    item,
    ...(openingPrompt ? { openingPrompt } : {}),
  };
}

interface ActivityStartGlobals {
  __lhActivityStartLocks?: Map<string, Promise<void>>;
}

async function withActivityLock<T>(
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const globals = globalThis as typeof globalThis & ActivityStartGlobals;
  const locks = (globals.__lhActivityStartLocks ??= new Map());
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.catch(() => {}).then(() => gate);
  locks.set(key, chained);
  await previous.catch(() => {});
  try {
    return await work();
  } finally {
    release();
    if (locks.get(key) === chained) locks.delete(key);
  }
}

/**
 * Resolve then create/reuse the one session for this activity reference.
 * Concurrent identical requests serialize behind one lock and re-check the
 * existing sessions, so a double click creates at most one session.
 */
export async function startQueueActivity(
  rawRef: unknown,
  nowMs: number = Date.now(),
): Promise<QueueActivityResolution> {
  const activityRef = typeof rawRef === "string" ? rawRef : "";
  return withActivityLock(activityRef || "__invalid__", async () => {
    const resolved = await resolveQueueActivity(rawRef, nowMs);
    if (resolved.status !== "ready" || !resolved.item) return resolved;
    const created = await createChatFromBody(
      queueItemLaunchPayload(resolved.item),
      { activityRef },
    );
    if (created.status !== 200) {
      const message =
        typeof created.body.error === "string"
          ? created.body.error
          : "无法创建学习会话。";
      return {
        ...resolved,
        status: "expired",
        message,
      };
    }
    const id = typeof created.body.id === "string" ? created.body.id : undefined;
    const title =
      typeof created.body.title === "string"
        ? created.body.title
        : resolved.item.title;
    if (!id) {
      return {
        ...resolved,
        status: "unavailable",
        message: messageFor("unavailable"),
      };
    }
    const openingPrompt =
      queueItemOpeningPrompt(resolved.item) ?? resolved.openingPrompt;
    return {
      ...resolved,
      status: "started",
      chatId: id,
      title,
      ...(openingPrompt ? { openingPrompt } : {}),
    };
  });
}
