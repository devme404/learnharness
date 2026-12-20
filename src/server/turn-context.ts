/**
 * Server-only turn context helpers for Phase 3 evidence focus, the Phase 4
 * opt-in scope projection seam, and shared scope-note construction.
 */

import { isSubscriptionProvider } from "../agent/subscription-connections.ts";
import type { ChatRecord } from "../core/contracts/chat.ts";
import { ANTIGRAVITY_PROVIDER } from "../core/contracts/antigravity.ts";
import { CLAUDE_CODE_PROVIDER } from "../core/contracts/claude-code.ts";
import {
  activeProblemOf,
  hasProbeDone,
  type LhMessage,
} from "../core/native-messages.ts";
import {
  projectScopeForPrompt,
  type ScopeProjectionInput,
  type ScopeProjectionReason,
} from "../core/scope-projection.ts";
import { buildSessionScopePrompt, type ResolvedSessionScope } from "../core/session-scope.ts";
import {
  buildDynamicScopeNote,
  currentTeachingStep,
  openScopedTurnGraph,
  selectDirectPrerequisite,
  type ChatScopeDeps,
  type ScopedTurnGraphSession,
} from "./session-scope.ts";

export const CONTEXT_SCOPE_ENV = "LH_CONTEXT_SCOPE";

/** Opt-in Phase 4 rollout switch, independent from Phase 3's evidence flag. */
export function scopeProjectionEnabled(): boolean {
  return process.env[CONTEXT_SCOPE_ENV] === "1";
}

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

function providerAllowsScopeProjection(provider: string | undefined): boolean {
  // Conservative: CLI/native transports and subscription wrappers keep the
  // full scope prompt. Ordinary API/custom providers use the scoped view.
  if (!provider) return true;
  return (
    provider !== ANTIGRAVITY_PROVIDER &&
    provider !== CLAUDE_CODE_PROVIDER &&
    !isSubscriptionProvider(provider)
  );
}

export type TurnScopeManifestReason = ScopeProjectionReason | "helper_present_fallback";

/** Observable per-turn manifest: fixed enums/numbers/booleans only. Never
 * include node ids/names, goals, messages, paths or other user content. */
export interface TurnScopeManifest {
  reason: TurnScopeManifestReason;
  mode: "projected" | "full" | "not_applicable";
  queryable: boolean;
  visibleNodeCount: number;
  targetCount: number;
  prerequisiteCount: number;
  confusionCount: number;
  permissionFallback: boolean;
  extraReads: number;
}

export interface TurnScopeContext {
  note?: string;
  directPrerequisite?: { id: string; name: string; statement: string };
  manifest?: TurnScopeManifest;
}

export interface TurnScopeContextOptions {
  /** Phase 3 optimized evidence seam (LH_CONTEXT_EVIDENCE), independent. */
  optimized?: boolean;
  includeHelper?: boolean;
  /** Current agent messages when they differ from the persisted record. */
  messages?: readonly ChatRecord["messages"][number][];
  /** Selected provider for the CLI/native conservative gate. */
  provider?: string;
  /** Server-verified availability of list_sessions/list_propositions (tool
   * toggles, role, scope restrictions) for this turn. Defaults to scope read. */
  canLookup?: boolean;
  phase?: "planning" | "execution";
  /** Test seam for server graph/curriculum/epistemic readers. */
  deps?: ChatScopeDeps;
}

function baselineVisibleNodeCount(scope: ResolvedSessionScope): number {
  if (scope.status !== "active" || !scope.graphReadable) return 0;
  const seen = new Set<string>();
  for (const node of scope.targetNodes) {
    if (scope.allowedNodeIds !== null && !scope.allowedNodeIds.has(node.id)) continue;
    seen.add(node.id);
  }
  return seen.size;
}

function hasExplicitGraphPicks(record: Pick<ChatRecord, "messages">): boolean {
  for (const raw of record.messages) {
    const msg = raw as {
      role?: string;
      customType?: string;
      details?: { propositions?: unknown } | null;
    };
    if (msg.role !== "custom" || msg.customType !== "graph-context") continue;
    const props = msg.details?.propositions;
    if (Array.isArray(props) && props.length > 0) return true;
  }
  return false;
}

function hasExplicitSelection(
  scope: ResolvedSessionScope,
  record: Pick<ChatRecord, "messages" | "learningContext">,
): boolean {
  const explicitIds = record.learningContext?.targetNodeIds;
  return (
    scope.source !== "course" ||
    scope.courseBound === false ||
    (Array.isArray(explicitIds) && explicitIds.length > 0) ||
    (record.learningContext?.source !== undefined && record.learningContext.source !== "course") ||
    hasExplicitGraphPicks(record)
  );
}

function permissionFallbackReason(reason: TurnScopeManifestReason): boolean {
  switch (reason) {
    case "restricted_scope_fallback":
    case "graph_unavailable_fallback":
    case "explicit_selection_fallback":
    case "material_scope_fallback":
    case "chapter_scope_fallback":
    case "lookup_unavailable_fallback":
      return true;
    default:
      return false;
  }
}

function fullManifest(
  scope: ResolvedSessionScope,
  reason: TurnScopeManifestReason,
  options: { mode?: "full" | "not_applicable"; queryable?: boolean; extraReads?: number } = {},
): TurnScopeManifest {
  const mode = options.mode ?? "full";
  return {
    reason,
    mode,
    queryable: options.queryable ?? false,
    visibleNodeCount: mode === "not_applicable" ? 0 : baselineVisibleNodeCount(scope),
    targetCount: 0,
    prerequisiteCount: 0,
    confusionCount: 0,
    permissionFallback: permissionFallbackReason(reason),
    extraReads: options.extraReads ?? 0,
  };
}

function buildProjectedTurnScope(
  record: Pick<ChatRecord, "id" | "messages" | "kind" | "learningContext" | "tree">,
  scope: ResolvedSessionScope,
  options: TurnScopeContextOptions & { step?: string },
): TurnScopeContext {
  const messages = options.messages ?? record.messages;
  const step = options.step;
  if (scope.status === "free") {
    return {
      manifest: fullManifest(scope, "free_scope_unchanged", { mode: "not_applicable" }),
    };
  }
  const fallbackText = (helper?: { id: string; name: string; statement: string }) =>
    buildSessionScopePrompt(scope, {
      ...(helper ? { helper } : {}),
      ...(step ? { currentStep: step } : {}),
    });
  let graphSession: ScopedTurnGraphSession;
  try {
    graphSession = openScopedTurnGraph(record, scope, {
      includeHelper: options.includeHelper !== false,
      ...(options.deps ? { deps: options.deps } : {}),
    });
  } catch {
    return {
      ...(fallbackText() ? { note: fallbackText() } : {}),
      manifest: fullManifest(scope, "graph_unavailable_fallback", { queryable: false }),
    };
  }
  const helper = graphSession.directPrerequisite;
  const fallback = (
    reason: TurnScopeManifestReason,
    extra: { queryable?: boolean; extraReads?: number } = {},
  ): TurnScopeContext => {
    const note = fallbackText(helper);
    return {
      ...(note ? { note } : {}),
      ...(helper ? { directPrerequisite: helper } : {}),
      manifest: fullManifest(scope, reason, {
        queryable: extra.queryable ?? false,
        extraReads: extra.extraReads ?? 0,
      }),
    };
  };

  const providerOk = providerAllowsScopeProjection(options.provider);
  const roleOk = record.kind === "practice";
  // Lookup must be explicitly confirmed true by the server; an injected
  // agent factory or unverified tool set leaves the full authorized scope.
  const toolsOk = options.canLookup === true;
  const graphOk = scopeAllowsGraphRead(scope);
  const canLookup = providerOk && roleOk && toolsOk && graphOk;
  const phase =
    options.phase ??
    (record.kind === "practice"
      ? activeProblemOf(messages as readonly LhMessage[]) !== null
        ? "execution"
        : "planning"
      : hasProbeDone(messages as readonly LhMessage[])
        ? "execution"
        : "planning");

  // Zero-graph gates mirror the pure projector and keep the full authorized
  // prompt (plus any helper/current step) with an explicit reason.
  if (scope.status === "restricted") return fallback("restricted_scope_fallback");
  if (!scope.graphReadable) return fallback("graph_unavailable_fallback");
  if (scope.allowedNodeIds === null) {
    return fallback("explicit_selection_fallback", { queryable: canLookup });
  }
  if (scope.source === "material" || scope.material) {
    return fallback("material_scope_fallback", { queryable: canLookup });
  }
  if (scope.source === "chapter" || scope.chapterId || record.learningContext?.chapterId) {
    return fallback("chapter_scope_fallback", { queryable: canLookup });
  }
  if (hasExplicitSelection(scope, record)) {
    return fallback("explicit_selection_fallback", { queryable: canLookup });
  }
  if (phase !== "execution") {
    return fallback("planning_full_scope", { queryable: canLookup });
  }
  if (!canLookup) return fallback("lookup_unavailable_fallback");
  if (helper) {
    return fallback("helper_present_fallback", {
      queryable: canLookup,
      extraReads: graphSession.extraReads(),
    });
  }

  try {
    const projectionGraph = graphSession.projectionGraph();
    const projectionRecord = {
      ...record,
      messages: messages as ChatRecord["messages"],
    };
    const input: ScopeProjectionInput = {
      scope,
      record: projectionRecord,
      chains: projectionGraph.chains,
      crossEdges: projectionGraph.crossEdges,
      canLookup: true,
      phase: "execution",
      ...(step ? { currentStep: step } : {}),
      resolveNodeId: graphSession.resolveNodeId,
    };
    const result = projectScopeForPrompt(input);
    const manifest: TurnScopeManifest = {
      reason: result.manifest.reason,
      mode: result.manifest.mode,
      queryable: result.manifest.queryable,
      visibleNodeCount: result.manifest.visibleNodeCount,
      targetCount: result.manifest.targetCount,
      prerequisiteCount: result.manifest.prerequisiteCount,
      confusionCount: result.manifest.confusionCount,
      permissionFallback: permissionFallbackReason(result.manifest.reason),
      extraReads: graphSession.extraReads(),
    };
    return {
      ...(result.text !== undefined ? { note: result.text } : {}),
      ...(helper ? { directPrerequisite: helper } : {}),
      manifest,
    };
  } catch {
    return fallback("graph_unavailable_fallback", {
      queryable: false,
      extraReads: graphSession.extraReads(),
    });
  }
}

/** One reusable scope-note path for optimized and legacy turns. */
export function buildTurnScopeContext(
  record: Pick<ChatRecord, "id" | "messages" | "kind" | "learningContext" | "tree">,
  scope: ResolvedSessionScope,
  options: TurnScopeContextOptions = {},
): TurnScopeContext {
  if (!scopeProjectionEnabled()) {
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
        ? selectDirectPrerequisite(scope, record, options.deps)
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
  const step = currentTeachingStep(record);
  return buildProjectedTurnScope(record, scope, {
    ...options,
    ...(step ? { step } : {}),
  });
}
