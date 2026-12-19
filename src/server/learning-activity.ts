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
  isStudyBlockGoal,
  isTargetedTeachingGoal,
  learningDateIso,
  queueItemLaunchPayload,
  queueItemOpeningPrompt,
  targetedTeachingOpeningPrompt,
  type QueueItem,
  type QueueProbeTarget,
} from "../core/index.ts";
import type { ChatSummary, ScopedGraphNode } from "../core/contracts.ts";
import { courseNodeIdSet } from "../core/epistemic/course-scope.ts";
import { upgradeLegacyGraphNode } from "../core/hypergraph/projection.ts";
import { resolveTombstoneChain } from "../core/hypergraph/tombstones.ts";
import {
  studyBlockItemIds,
  studyBlockOf,
  type StudyBlockMember,
  type StudyBlockQueueItem,
} from "../core/study-blocks.ts";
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

function readScopedNodesSafe(): ScopedGraphNode[] {
  const graphStore = stores.graphStore as unknown as {
    readScopedNodes?: () => ScopedGraphNode[];
    readNodes?: () => Parameters<typeof upgradeLegacyGraphNode>[0][];
  };
  try {
    if (typeof graphStore.readScopedNodes === "function") {
      return graphStore.readScopedNodes();
    }
    if (typeof graphStore.readNodes === "function") {
      return graphStore.readNodes().map((node) => upgradeLegacyGraphNode(node));
    }
  } catch {
    // A broken graph read must not make an activity reference unresolvable;
    // targets are simply not enriched beyond the queue item metadata.
  }
  return [];
}

function readTombstonesSafe() {
  const graphStore = stores.graphStore as unknown as {
    readTombstones?: () => import("../core/contracts.ts").TombstoneEntry[];
  };
  try {
    return typeof graphStore.readTombstones === "function"
      ? graphStore.readTombstones()
      : [];
  } catch {
    return [];
  }
}

function readChaptersSafe() {
  try {
    return stores.curriculumStore.readCourses().chapters;
  } catch {
    return [];
  }
}

/**
 * Scope-validates and enriches a grouped queue item before launch. Bound
 * targets come only from the group's own members and only when they still
 * belong to the item's course; probe targets get canonical graph statements,
 * and review/practice member nodes become explicit bound targets too.
 */
export function prepareQueueItemForActivity(item: QueueItem): StudyBlockQueueItem {
  const metadata = studyBlockOf(item);
  if (!metadata) return item;
  const courseId = typeof item.courseId === "string" ? item.courseId.trim() : "";
  if (!courseId) return item;
  const tombstones = readTombstonesSafe();
  const nodes = readScopedNodesSafe();
  const chapters = readChaptersSafe();
  const allowed = courseNodeIdSet(courseId, { nodes, chapters }, tombstones);
  const nodeById = new Map<string, ScopedGraphNode>();
  for (const node of nodes) {
    const id = resolveTombstoneChain(node.id, tombstones);
    if (!nodeById.has(id)) nodeById.set(id, node);
  }
  const members: StudyBlockMember[] = [];
  for (const member of metadata.members) {
    const rawTargets: ReadonlyArray<QueueProbeTarget> =
      member.actionKind === "l2_probe" && member.probeTargets?.length
        ? member.probeTargets
        : [
            {
              id: member.nodeId,
              name: member.title,
              statement: member.title,
            },
          ];
    const targets: QueueProbeTarget[] = [];
    const seen = new Set<string>();
    for (const rawTarget of rawTargets) {
      const id = resolveTombstoneChain(rawTarget.id, tombstones);
      if (!allowed.has(id) || seen.has(id)) continue;
      const node = nodeById.get(id);
      if (!node) continue;
      seen.add(id);
      targets.push({ id, name: node.name, statement: node.statement });
    }
    if (targets.length === 0) continue;
    members.push({
      ...member,
      nodeId: resolveTombstoneChain(member.nodeId, tombstones),
      probeTargets: targets,
    });
  }
  if (members.length === 0) return item;
  const unionTargets: QueueProbeTarget[] = [];
  const seenTargets = new Set<string>();
  for (const member of members) {
    for (const target of member.probeTargets ?? []) {
      if (seenTargets.has(target.id)) continue;
      seenTargets.add(target.id);
      unionTargets.push({ ...target });
    }
  }
  return {
    ...item,
    ...(item.actionKind === "l2_probe" ? { probeTargets: unionTargets } : {}),
    studyBlock: {
      ...metadata,
      members,
    },
  };
}


function memberFromQueueItem(item: QueueItem): StudyBlockMember {
  return {
    itemId: item.itemId,
    nodeId: item.nodeId,
    title: item.title,
    ...(item.courseId ? { courseId: item.courseId } : {}),
    ...(item.chapterId ? { chapterId: item.chapterId } : {}),
    actionKind: item.actionKind,
    estimatedMinutes: item.estimatedMinutes,
    ...(item.probeTargets?.length
      ? { probeTargets: item.probeTargets.map((target) => ({ ...target })) }
      : {}),
    ...(item.reasons?.length ? { reasons: [...item.reasons] } : {}),
  };
}

/**
 * Reconstructs the referenced block when the current queue groups its atomic
 * members differently (for example when the UI read the queue under an
 * explicit budget while /api/queue/start resolves the day's default queue).
 * Every referenced atomic member must still be pending; otherwise the
 * reference is expired.
 */
function resolveStudyBlockAcrossQueue(
  items: ReadonlyArray<QueueItem>,
  decodedItemIds: ReadonlyArray<string>,
  courseId: string | undefined,
  activityRef: string,
  decodedItemId: string,
): QueueItem | undefined {
  if (decodedItemIds.length < 2) return undefined;
  const wanted = new Set(decodedItemIds);
  const memberById = new Map<string, StudyBlockMember>();
  const matchedItems: QueueItem[] = [];
  for (const item of items) {
    if ((item.courseId ?? undefined) !== (courseId ?? undefined)) continue;
    const metadata = studyBlockOf(item);
    let matched = false;
    if (metadata) {
      for (const member of metadata.members) {
        if (wanted.has(member.itemId) && !memberById.has(member.itemId)) {
          memberById.set(member.itemId, {
            ...member,
            ...(member.probeTargets?.length
              ? {
                  probeTargets: member.probeTargets.map((target) => ({
                    ...target,
                  })),
                }
              : {}),
            ...(member.reasons?.length ? { reasons: [...member.reasons] } : {}),
          });
          matched = true;
        }
      }
    } else if (wanted.has(item.itemId) && !memberById.has(item.itemId)) {
      memberById.set(item.itemId, memberFromQueueItem(item));
      matched = true;
    }
    if (matched) matchedItems.push(item);
  }
  if (memberById.size !== wanted.size || matchedItems.length === 0) {
    return undefined;
  }
  const members = decodedItemIds
    .map((itemId) => memberById.get(itemId))
    .filter((member): member is StudyBlockMember => member !== undefined);
  if (members.length !== decodedItemIds.length) return undefined;
  const base = matchedItems[0]!;
  const first = members[0]!;
  const actionKind = first.actionKind;
  const sharedChapter =
    members.every((member) => (member.chapterId ?? "") === (first.chapterId ?? "")) &&
    first.chapterId
      ? first.chapterId
      : undefined;
  const uniqueTitles = [...new Set(members.map((member) => member.title))];
  const title =
    uniqueTitles.length === 1 ? uniqueTitles[0]! : uniqueTitles.join(" · ");
  const totalMinutes = members.reduce(
    (sum, member) => sum + Math.max(0, member.estimatedMinutes),
    0,
  );
  const totalGain = matchedItems.reduce(
    (sum, item) => sum + item.expectedReadinessGain,
    0,
  );
  const milestoneIds = [
    ...new Set(members.flatMap((member) => matchedItems
      .filter((item) =>
        studyBlockOf(item)
          ? studyBlockOf(item)!.members.some((m) => m.itemId === member.itemId)
          : item.itemId === member.itemId,
      )
      .flatMap((item) => item.milestoneIds ?? []))),
  ];
  const reasons = [
    ...new Set([
      ...base.reasons,
      ...members.flatMap((member) => member.reasons ?? []),
    ]),
  ];
  let probeTargets: QueueItem["probeTargets"];
  if (actionKind === "l2_probe") {
    const seen = new Set<string>();
    probeTargets = [];
    for (const member of members) {
      const targets = member.probeTargets?.length
        ? member.probeTargets
        : [{ id: member.nodeId, name: member.title, statement: member.title }];
      for (const target of targets) {
        if (seen.has(target.id)) continue;
        seen.add(target.id);
        probeTargets.push({ ...target });
      }
    }
  }
  const { activityRef: _baseRef, chapterId: _baseChapter, probeTargets: _baseProbe, ...baseRest } = base;
  const reconstructed: StudyBlockQueueItem = {
    ...baseRest,
    itemId: "",
    nodeId: first.nodeId,
    title,
    ...(sharedChapter ? { chapterId: sharedChapter } : {}),
    actionKind,
    phase: base.phase,
    estimatedMinutes: totalMinutes,
    expectedReadinessGain: +totalGain.toFixed(6),
    priorityScore: +(totalGain / Math.max(1, totalMinutes)).toFixed(6),
    milestoneIds,
    reasons,
    activityRef,
    ...(probeTargets ? { probeTargets } : {}),
    studyBlock: {
      itemIds: [...decodedItemIds],
      minutes: totalMinutes,
      members,
    },
  };
  return { ...reconstructed, itemId: decodedItemId };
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
    const goal = existing.learningContext?.goal;
    const budgetMinutes = existing.learningContext?.budgetMinutes;
    const resumedOpeningPrompt = isChapterProbeGoal(goal)
      ? chapterProbeOpeningPrompt(budgetMinutes)
      : isStudyBlockGoal(goal)
        ? goal
        : isTargetedTeachingGoal(goal)
          ? targetedTeachingOpeningPrompt({
              title: existing.title,
              estimatedMinutes: budgetMinutes,
            })
          : undefined;
    return {
      status: "resumed",
      activityRef,
      chatId: existing.id,
      title: existing.title,
      ...(resumedOpeningPrompt ? { openingPrompt: resumedOpeningPrompt } : {}),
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
  let rawItem = queue.items.find(
    (candidate) =>
      candidate.itemId === decoded.itemId &&
      (candidate.courseId ?? undefined) === (decoded.courseId ?? undefined),
  );
  if (!rawItem) {
    const atomicIds = studyBlockItemIds(decoded.itemId);
    if (atomicIds.length >= 2) {
      rawItem = resolveStudyBlockAcrossQueue(
        queue.items,
        atomicIds,
        decoded.courseId,
        activityRef,
        decoded.itemId,
      );
    }
  }
  if (!rawItem) {
    return {
      status: "expired",
      activityRef,
      message: messageFor("expired"),
    };
  }
  const item = prepareQueueItemForActivity(rawItem);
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
