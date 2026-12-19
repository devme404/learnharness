/**
 * Explicit recovery of ordinary text submitted after a skipped native
 * practice problem.
 *
 * The learner sometimes skips a problem and then types their answer as an
 * ordinary chat message instead of using the practice dock. This module
 * reads the canonical saved record, finds exactly that pair (a dismissed
 * native `problem` tool call followed by plain user text), and — only after
 * an explicit confirmed request naming the exact source ids — creates a new
 * LINKED practice session. The original record is never modified.
 *
 * The linked session carries the exact original problem (including its
 * committed solution and target ids), the original scope/context, and the
 * learner's answer committed through the normal `thinking` input pipeline.
 * The client then triggers the normal practice turn (POST /api/chat), so the
 * regular practice agent grading/conclusion/evidence path runs unchanged.
 *
 * Excluded by construction: plugin practice problems, non-practice sessions,
 * restricted source scopes, and client-supplied problem/answer/target data
 * (only the two exact source message ids are accepted from the request).
 */

import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ChatRecord, LearningContext } from "../core/contracts.ts";
import { inputAppends } from "../core/input-events.ts";
import { resolveChatCreationSettings } from "../core/settings-resolution.ts";
import { newGraphContextMessage, newMessageId, PRACTICE_PROBLEM_TOOL, type LhMessage } from "../core/native-messages.ts";
import { createTombstoneChainResolver } from "../core/hypergraph/tombstones.ts";
import { readSettings as readSettingsRecord } from "../store/settings.ts";
import { checkChatMaterial, resolveChatScope } from "./session-scope.ts";
import { stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";

export const RECOVERED_SESSION_TITLE_PREFIX = "Recovered answer · ";

/** Public preview returned to the component. Deliberately omits the
 * committed model solution: the skipped problem's solution must not leak
 * before the confirmed grading turn concludes. */
export interface RecoverableSkippedAnswerPreview {
  chatId: string;
  problemCallId: string;
  answerMessageId: string;
  statement: string;
  answerText: string;
  targetIds: string[];
  skippedAt?: number;
  answeredAt?: number;
}

export interface SkippedAnswerRecoveryLink {
  version: 1;
  sourceChatId: string;
  sourceProblemCallId: string;
  sourceProblemMessageId: string;
  sourceAnswerMessageId: string;
  recoveredAt: string;
}

export type SkippedAnswerRecoverySelection = {
  problemCallId: string;
  answerMessageId: string;
};

export type PreviewSkippedAnswerResult =
  | { ok: true; candidate: RecoverableSkippedAnswerPreview | null; reason?: "none" | "not_practice" | "restricted" }
  | { ok: false; status: 404; code: "not_found"; error: string };

export type ConfirmSkippedAnswerResult =
  | { ok: true; chatId: string; problemCallId: string; answerMessageId: string }
  | {
      ok: false;
      status: 400 | 404 | 409;
      code:
        | "invalid_selection"
        | "not_found"
        | "not_practice"
        | "restricted_scope"
        | "turn_in_flight"
        | "already_recovered"
        | "not_recoverable";
      error: string;
      chatId?: string;
    };

interface ParsedProblemInput {
  statement: string;
  modelSolution: string;
  raw: Record<string, unknown>;
  targetIds: string[];
}

interface SkippedAnswerCandidate {
  problemCallId: string;
  problemMessageId: string;
  problemContentIndex: number;
  problemBlock: ToolCall;
  problemAssistant: LhMessage & AssistantMessage;
  problemAck: LhMessage & ToolResultMessage;
  input: ParsedProblemInput;
  answerMessageId: string;
  answerText: string;
  skippedAt?: number;
  answeredAt?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPluginProblemResult(result: LhMessage & ToolResultMessage): boolean {
  const details = isRecord(result.details) ? result.details : undefined;
  return Boolean(details && isRecord(details.pluginProblem));
}

function plainUserText(message: LhMessage): string | null {
  if (message.role !== "user") return null;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const texts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") return null;
    if ((block as { type?: unknown }).type !== "text") return null;
    const text = (block as { text?: unknown }).text;
    if (typeof text !== "string") return null;
    texts.push(text);
  }
  return texts.join("");
}

function parseProblemInput(raw: unknown): ParsedProblemInput | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.statement !== "string" || raw.statement.trim().length === 0) return null;
  if (typeof raw.modelSolution !== "string" || raw.modelSolution.trim().length === 0) return null;
  if (raw.mode !== "recall" && raw.mode !== "discrimination" && raw.mode !== "composition") return null;
  let targetIds: string[] = [];
  if (raw.target !== undefined) {
    if (!Array.isArray(raw.target)) return null;
    for (const target of raw.target) {
      if (typeof target !== "string" || target.trim().length === 0) return null;
      targetIds.push(target.trim());
    }
  }
  let copy: Record<string, unknown>;
  try {
    copy = structuredClone(raw);
  } catch {
    return null;
  }
  return {
    statement: raw.statement,
    modelSolution: raw.modelSolution,
    raw: copy,
    targetIds,
  };
}

/** Pair a tool call in an assistant message with its clean adjacent result. */
function findCleanAdjacentResult(
  messages: readonly LhMessage[],
  ownerIndex: number,
  callId: string,
  toolName: string,
): { result: LhMessage & ToolResultMessage; index: number } | null {
  for (let i = ownerIndex + 1; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role !== "toolResult") break;
    if (
      !message.isError &&
      message.toolCallId === callId &&
      message.toolName === toolName
    ) {
      return { result: message, index: i };
    }
  }
  return null;
}

/**
 * Pure scan over the canonical native record. Returns every dismissed native
 * `problem` followed by a plain user text answer, in record order. Plugin
 * problems and non-native poses are never candidates.
 */
export function findSkippedAnswerCandidates(
  record: Pick<ChatRecord, "messages">,
): SkippedAnswerCandidate[] {
  const messages = record.messages;
  const candidates: SkippedAnswerCandidate[] = [];

  type ActiveProblem = {
    callId: string;
    messageId: string;
    contentIndex: number;
    assistant: LhMessage & AssistantMessage;
    block: ToolCall;
    ack: LhMessage & ToolResultMessage;
    input: ParsedProblemInput;
  };
  type AwaitingAnswer = {
    problem: ActiveProblem;
    skippedAt?: number;
  };

  let active: ActiveProblem | null = null;
  let awaiting: AwaitingAnswer | null = null;

  for (let mi = 0; mi < messages.length; mi++) {
    const message = messages[mi]!;
    const role = (message as { role?: unknown }).role;

    if (role === "assistant") {
      if (message.role !== "assistant") continue;
      const assistant = message as LhMessage & AssistantMessage;
      if (assistant.stopReason === "error" || assistant.stopReason === "aborted") continue;
      for (const [contentIndex, block] of assistant.content.entries()) {
        if (block.type !== "toolCall") continue;
        if (block.name === PRACTICE_PROBLEM_TOOL) {
          const clean = findCleanAdjacentResult(messages, mi, block.id, PRACTICE_PROBLEM_TOOL);
          if (!clean) continue; // a dangling refused pose never activated
          const plugin = isPluginProblemResult(clean.result);
          const parsed = plugin ? null : parseProblemInput(block.arguments);
          // Any clean pose supersedes the previous awaiting-answer slot.
          awaiting = null;
          active = parsed
            ? {
                callId: block.id,
                messageId: assistant.id,
                contentIndex,
                assistant,
                block,
                ack: clean.result,
                input: parsed,
              }
            : null;
          continue;
        }
        if (block.name === "conclude") {
          const clean = findCleanAdjacentResult(messages, mi, block.id, "conclude");
          if (!clean) continue;
          const args = isRecord(block.arguments) ? block.arguments : {};
          const outcome = typeof args.outcome === "string" ? args.outcome : "";
          if (outcome === "dismissed") {
            if (active && !awaiting) {
              awaiting = {
                problem: active,
                ...(typeof assistant.timestamp === "number" ? { skippedAt: assistant.timestamp } : {}),
              };
            }
            active = null;
          } else {
            active = null;
            awaiting = null;
          }
          continue;
        }
        // A clean plugin problem pose is another problem: clear any pending
        // skipped-answer slot and never make it a native recovery candidate.
        const cleanOther = findCleanAdjacentResult(messages, mi, block.id, block.name);
        if (cleanOther && isPluginProblemResult(cleanOther.result)) {
          active = null;
          awaiting = null;
        }
      }
      continue;
    }

    if (role === "custom") {
      if (message.role !== "custom") continue;
      if (message.customType === "problem-dismissed") {
        const details = isRecord(message.details) ? message.details : undefined;
        const problemCallId = typeof details?.problemCallId === "string" ? details.problemCallId : undefined;
        if (active && active.callId === problemCallId && !awaiting) {
          awaiting = {
            problem: active,
            ...(typeof message.timestamp === "number" ? { skippedAt: message.timestamp } : {}),
          };
        }
        if (active && active.callId === problemCallId) active = null;
        else if (active) active = null;
      } else if (message.customType === "problem-dismissal-undone") {
        // A retracted skip (the immediate Undo Skip affordance) restores the
        // problem; it is NOT a dismissed problem available to historical
        // recovery unless a later dismissal lands again.
        const details = isRecord(message.details) ? message.details : undefined;
        const problemCallId = typeof details?.problemCallId === "string" ? details.problemCallId : undefined;
        if (awaiting && awaiting.problem.callId === problemCallId) {
          active = awaiting.problem;
          awaiting = null;
        }
      }
      continue;
    }

    if (role === "user" && awaiting) {
      const text = plainUserText(message);
      if (text === null || text.trim().length === 0) continue;
      candidates.push({
        problemCallId: awaiting.problem.callId,
        problemMessageId: awaiting.problem.messageId,
        problemContentIndex: awaiting.problem.contentIndex,
        problemBlock: awaiting.problem.block,
        problemAssistant: awaiting.problem.assistant,
        problemAck: awaiting.problem.ack,
        input: awaiting.problem.input,
        answerMessageId: message.id,
        answerText: text,
        ...(awaiting.skippedAt !== undefined ? { skippedAt: awaiting.skippedAt } : {}),
        ...(typeof message.timestamp === "number" ? { answeredAt: message.timestamp } : {}),
      });
      awaiting = null;
    }
  }

  return candidates;
}

export function readSkippedAnswerRecoveryLink(
  messages: readonly LhMessage[],
): SkippedAnswerRecoveryLink | null {
  for (const message of messages) {
    if (message.role !== "custom" || message.customType !== "side-question" || message.content !== "") continue;
    const details = isRecord(message.details) ? message.details : undefined;
    const raw = details && isRecord(details.skippedAnswerRecovery) ? details.skippedAnswerRecovery : undefined;
    if (
      raw &&
      raw.version === 1 &&
      typeof raw.sourceChatId === "string" && raw.sourceChatId.length > 0 &&
      typeof raw.sourceProblemCallId === "string" && raw.sourceProblemCallId.length > 0 &&
      typeof raw.sourceProblemMessageId === "string" && raw.sourceProblemMessageId.length > 0 &&
      typeof raw.sourceAnswerMessageId === "string" && raw.sourceAnswerMessageId.length > 0 &&
      typeof raw.recoveredAt === "string" && raw.recoveredAt.length > 0
    ) {
      return raw as unknown as SkippedAnswerRecoveryLink;
    }
  }
  return null;
}

function recoveryLinkKey(chatId: string, problemCallId: string, answerMessageId: string): string {
  return `${chatId}\u0000${problemCallId}\u0000${answerMessageId}`;
}

function recoveryLinkMarker(link: SkippedAnswerRecoveryLink): LhMessage {
  return {
    id: newMessageId(),
    role: "custom",
    customType: "side-question",
    content: "",
    display: false,
    details: { skippedAnswerRecovery: link },
    timestamp: Date.parse(link.recoveredAt) || Date.now(),
  } as unknown as LhMessage;
}

function readTombstones() {
  const graphStore = stores.graphStore as { readTombstones?: () => ReturnType<typeof stores.graphStore.readTombstones> };
  return typeof graphStore.readTombstones === "function" ? graphStore.readTombstones() : [];
}

function candidateTargetsAllowed(
  candidate: SkippedAnswerCandidate,
  scope: ReturnType<typeof resolveChatScope>,
  tombstones: ReturnType<typeof readTombstones>,
): boolean {
  if (scope.status === "restricted") return false;
  if (scope.allowedNodeIds === null) return true;
  if (candidate.input.targetIds.length === 0) return true;
  const resolveId = createTombstoneChainResolver(tombstones);
  return candidate.input.targetIds.every(
    (id) => scope.allowedNodeIds!.has(id) || scope.allowedNodeIds!.has(resolveId(id)),
  );
}

function toPreview(chatId: string, candidate: SkippedAnswerCandidate): RecoverableSkippedAnswerPreview {
  return {
    chatId,
    problemCallId: candidate.problemCallId,
    answerMessageId: candidate.answerMessageId,
    statement: candidate.input.statement,
    answerText: candidate.answerText,
    targetIds: [...candidate.input.targetIds],
    ...(candidate.skippedAt !== undefined ? { skippedAt: candidate.skippedAt } : {}),
    ...(candidate.answeredAt !== undefined ? { answeredAt: candidate.answeredAt } : {}),
  };
}

function existingRecoveryLinks(): Map<string, string> {
  const links = new Map<string, string>();
  for (const summary of stores.chatStore.listChats()) {
    if (summary.kind !== "practice") continue;
    const record = stores.chatStore.getChat(summary.id);
    if (!record) continue;
    const link = readSkippedAnswerRecoveryLink(record.messages);
    if (!link) continue;
    links.set(
      recoveryLinkKey(link.sourceChatId, link.sourceProblemCallId, link.sourceAnswerMessageId),
      record.id,
    );
  }
  return links;
}

function readGraphContextPickIds(messages: readonly LhMessage[]): string[] {
  const ids: string[] = [];
  for (const message of messages) {
    if (message.role !== "custom" || message.customType !== "graph-context") continue;
    const details = isRecord(message.details) ? message.details : undefined;
    const propositions = Array.isArray(details?.propositions) ? details.propositions : [];
    for (const proposition of propositions) {
      const id = isRecord(proposition) && typeof proposition.id === "string" ? proposition.id.trim() : "";
      if (id && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

function recoveryLearningContext(
  record: ChatRecord,
): LearningContext | undefined {
  if (record.learningContext) return structuredClone(record.learningContext);
  const picks = readGraphContextPickIds(record.messages);
  if (picks.length > 0) return { source: "nodes", targetNodeIds: picks };
  return undefined;
}

function buildRecoveryPoseAssistant(candidate: SkippedAnswerCandidate): LhMessage {
  const block = structuredClone(candidate.problemBlock) as ToolCall;
  block.arguments = structuredClone(candidate.problemBlock.arguments);
  let pose: Record<string, unknown>;
  try {
    pose = structuredClone(candidate.problemAssistant) as unknown as Record<string, unknown>;
  } catch {
    pose = {};
  }
  delete pose.errorMessage;
  delete pose.lhQuestions;
  delete pose.lhQuestionOccurrence;
  pose.id = newMessageId();
  pose.role = "assistant";
  pose.content = [block];
  pose.stopReason = "toolUse";
  pose.timestamp = typeof candidate.problemAssistant.timestamp === "number" ? candidate.problemAssistant.timestamp : Date.now();
  if (typeof pose.api !== "string") pose.api = "faux";
  if (typeof pose.provider !== "string") pose.provider = "synthetic";
  if (typeof pose.model !== "string") pose.model = "synthetic-recovery";
  if (!isRecord(pose.usage)) {
    pose.usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
  }
  return pose as unknown as LhMessage;
}

function buildRecoveryAck(candidate: SkippedAnswerCandidate): LhMessage {
  const original = candidate.problemAck;
  let content: unknown;
  try {
    content = structuredClone(original.content);
  } catch {
    content = [{ type: "text", text: "Problem posed — the turn ends here; the learner's thinking traces and answer commits arrive as labeled messages." }];
  }
  let details: unknown = null;
  try {
    details = original.details === undefined || original.details === null ? null : structuredClone(original.details);
  } catch {
    details = null;
  }
  return {
    id: newMessageId(),
    role: "toolResult",
    toolCallId: candidate.problemCallId,
    toolName: PRACTICE_PROBLEM_TOOL,
    content,
    details,
    isError: false,
    timestamp: typeof original.timestamp === "number" ? original.timestamp : Date.now(),
  } as unknown as LhMessage;
}

function createLinkedPracticeSession(
  original: ChatRecord,
  candidate: SkippedAnswerCandidate,
  scope: ReturnType<typeof resolveChatScope>,
): string {
  const link: SkippedAnswerRecoveryLink = {
    version: 1,
    sourceChatId: original.id,
    sourceProblemCallId: candidate.problemCallId,
    sourceProblemMessageId: candidate.problemMessageId,
    sourceAnswerMessageId: candidate.answerMessageId,
    recoveredAt: new Date().toISOString(),
  };

  const baseMessages: LhMessage[] = [recoveryLinkMarker(link)];
  const originalContextMarkers = original.messages.filter(
    (message) => message.role === "custom" && message.customType === "graph-context",
  );
  for (const marker of originalContextMarkers) {
    try {
      baseMessages.push(structuredClone(marker) as LhMessage);
    } catch {
      baseMessages.push(marker);
    }
  }
  if (originalContextMarkers.length === 0 && scope.status === "active" && scope.targetNodes.length > 0) {
    baseMessages.push(
      newGraphContextMessage(
        scope.targetNodes.map((node) => ({ id: node.id, name: node.name, statement: node.statement })),
        [],
      ) as LhMessage,
    );
  }
  baseMessages.push(buildRecoveryPoseAssistant(candidate), buildRecoveryAck(candidate));

  // Commit the original answer through the normal practice thinking input
  // pipeline. This is the same marker the practice dock would submit.
  const answerAppends = inputAppends(
    { messages: baseMessages, kind: "practice" },
    { type: "thinking", problemCallId: candidate.problemCallId, text: candidate.answerText },
  );

  const linked = stores.chatStore.createChat(
    `${RECOVERED_SESSION_TITLE_PREFIX}${original.title.trim() || "Untitled session"}`,
    "practice",
    recoveryLearningContext(original),
  );
  if (original.settings) {
    // Preserve an explicit per-chat override when the source carries one;
    // the historical source session itself is never modified.
    stores.chatStore.saveSettings(linked.id, structuredClone(original.settings));
  } else {
    const birthSettings = resolveChatCreationSettings(
      "practice",
      readSettingsRecord(),
    );
    if (birthSettings) {
      stores.chatStore.saveSettings(linked.id, birthSettings);
    }
  }
  stores.chatStore.saveMessages(linked.id, [...baseMessages, ...answerAppends]);
  return linked.id;
}

/** Read-only preview of the newest recoverable skipped native problem + plain
 * user text answer. Never writes and never models the answer. */
export async function previewSkippedAnswerRecovery(chatId: string): Promise<PreviewSkippedAnswerResult> {
  const initial = stores.chatStore.getChat(chatId);
  if (!initial) return { ok: false, status: 404, code: "not_found", error: "Unknown chat" };
  if (initial.kind !== "practice") return { ok: true, candidate: null, reason: "not_practice" };

  const materialCheck = await checkChatMaterial(initial);
  const record = stores.chatStore.getChat(chatId);
  if (!record) return { ok: false, status: 404, code: "not_found", error: "Unknown chat" };
  if (record.kind !== "practice") return { ok: true, candidate: null, reason: "not_practice" };
  const scope = resolveChatScope(record, materialCheck ? { materialCheck } : {});
  if (scope.status === "restricted") return { ok: true, candidate: null, reason: "restricted" };

  const tombstones = readTombstones();
  const recovered = existingRecoveryLinks();
  const candidates = findSkippedAnswerCandidates(record)
    .filter((candidate) => candidateTargetsAllowed(candidate, scope, tombstones))
    .filter((candidate) => !recovered.has(recoveryLinkKey(record.id, candidate.problemCallId, candidate.answerMessageId)));
  const chosen = candidates.at(-1);
  return {
    ok: true,
    candidate: chosen ? toPreview(record.id, chosen) : null,
    ...(chosen ? {} : { reason: "none" as const }),
  };
}

/**
 * Explicit confirmed recovery. Creates the linked practice session once and
 * never touches the source record. The client then triggers the normal
 * practice turn via POST /api/chat (`continue`) so the practice agent grades
 * the committed answer through its regular conclude/evidence path.
 */
export async function confirmSkippedAnswerRecovery(
  chatId: string,
  selection: SkippedAnswerRecoverySelection,
): Promise<ConfirmSkippedAnswerResult> {
  if (
    typeof selection?.problemCallId !== "string" || selection.problemCallId.length === 0 ||
    typeof selection?.answerMessageId !== "string" || selection.answerMessageId.length === 0
  ) {
    return {
      ok: false,
      status: 400,
      code: "invalid_selection",
      error: "An exact skipped problem and answer message are required.",
    };
  }

  const initial = stores.chatStore.getChat(chatId);
  if (!initial) return { ok: false, status: 404, code: "not_found", error: "Unknown chat" };
  if (initial.kind !== "practice") {
    return { ok: false, status: 400, code: "not_practice", error: "Only practice sessions can recover a skipped problem answer." };
  }
  if (isTurnRunning(chatId)) {
    return { ok: false, status: 409, code: "turn_in_flight", error: "Wait for the current response to finish before recovering this answer." };
  }

  const materialCheck = await checkChatMaterial(initial);

  // Everything below is synchronous: duplicate check, candidate re-read,
  // linked-session creation and its link marker land atomically in-process.
  const record = stores.chatStore.getChat(chatId);
  if (!record) return { ok: false, status: 404, code: "not_found", error: "Unknown chat" };
  if (record.kind !== "practice") {
    return { ok: false, status: 400, code: "not_practice", error: "Only practice sessions can recover a skipped problem answer." };
  }
  if (isTurnRunning(chatId)) {
    return { ok: false, status: 409, code: "turn_in_flight", error: "Wait for the current response to finish before recovering this answer." };
  }
  const scope = resolveChatScope(record, materialCheck ? { materialCheck } : {});
  if (scope.status === "restricted") {
    return { ok: false, status: 400, code: "restricted_scope", error: "This session's original scope is unavailable, so its evidence cannot be recovered." };
  }

  const recovered = existingRecoveryLinks();
  const key = recoveryLinkKey(record.id, selection.problemCallId, selection.answerMessageId);
  const existingId = recovered.get(key);
  if (existingId) {
    return {
      ok: false,
      status: 409,
      code: "already_recovered",
      error: "This skipped answer was already recovered in a linked session.",
      chatId: existingId,
    };
  }

  const tombstones = readTombstones();
  const candidate = findSkippedAnswerCandidates(record).find(
    (item) =>
      item.problemCallId === selection.problemCallId &&
      item.answerMessageId === selection.answerMessageId &&
      candidateTargetsAllowed(item, scope, tombstones),
  );
  if (!candidate) {
    return {
      ok: false,
      status: 400,
      code: "not_recoverable",
      error: "No skipped native practice problem with that ordinary text answer is available to recover. Refresh the session.",
    };
  }

  const linkedChatId = createLinkedPracticeSession(record, candidate, scope);
  return {
    ok: true,
    chatId: linkedChatId,
    problemCallId: candidate.problemCallId,
    answerMessageId: candidate.answerMessageId,
  };
}
