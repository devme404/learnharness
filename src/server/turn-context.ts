/**
 * Server-only turn context helpers for Phase 3 evidence focus and the
 * reusable scope-note seam (Phase 4 entry point).
 */

import { isSubscriptionProvider } from "../agent/subscription-connections.ts";
import type { ChatRecord } from "../core/contracts/chat.ts";
import { ANTIGRAVITY_PROVIDER } from "../core/contracts/antigravity.ts";
import { CLAUDE_CODE_PROVIDER } from "../core/contracts/claude-code.ts";
import type { LhMessage } from "../core/native-messages.ts";
import { buildSessionScopePrompt, type ResolvedSessionScope } from "../core/session-scope.ts";
import {
  buildDynamicScopeNote,
  currentTeachingStep,
  selectDirectPrerequisite,
} from "./session-scope.ts";

/** A scoped node lookup is allowed only for active, non-material scopes
 * with a non-empty resolved allow-list and readable graph permission. */
export function scopeAllowsGraphRead(
  scope: ResolvedSessionScope | null | undefined,
): scope is ResolvedSessionScope & { allowedNodeIds: ReadonlySet<string> } {
  return Boolean(
    scope &&
    scope.status === "active" &&
    scope.source !== "material" &&
    scope.graphReadable &&
    scope.allowedNodeIds !== null &&
    scope.allowedNodeIds.size > 0,
  );
}

/** Pass the raw current messages only when the SELECTED model is known to
 * preserve them. CLI/native providers do not guarantee complete raw text. */
export function evidenceVisibleMessagesForCurrentModel(
  provider: string | undefined,
  messages: readonly LhMessage[],
): readonly LhMessage[] {
  if (
    !provider ||
    provider === ANTIGRAVITY_PROVIDER ||
    provider === CLAUDE_CODE_PROVIDER ||
    isSubscriptionProvider(provider)
  ) {
    return [];
  }
  return messages;
}

export interface TurnScopeContext {
  note?: string;
  directPrerequisite?: { id: string; name: string; statement: string };
}

/** One reusable scope-note path for optimized and legacy turns. */
export function buildTurnScopeContext(
  record: Pick<ChatRecord, "id" | "messages" | "kind" | "learningContext" | "tree">,
  scope: ResolvedSessionScope,
  options: { optimized?: boolean; includeHelper?: boolean } = {},
): TurnScopeContext {
  if (!options.optimized) {
    const note = buildDynamicScopeNote(
      record,
      scope,
      options.includeHelper === false ? { includeHelper: false } : {},
    );
    return note ? { note } : {};
  }
  const directPrerequisite =
    options.includeHelper !== false && scopeAllowsGraphRead(scope)
      ? selectDirectPrerequisite(scope, record)
      : undefined;
  const step = currentTeachingStep(record);
  const note = buildSessionScopePrompt(scope, {
    ...(directPrerequisite ? { helper: directPrerequisite } : {}),
    ...(step ? { currentStep: step } : {}),
  });
  return {
    ...(note ? { note } : {}),
    ...(directPrerequisite ? { directPrerequisite } : {}),
  };
}
