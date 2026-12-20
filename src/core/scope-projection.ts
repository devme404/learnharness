/**
 * Phase 4 pure scope projection for prompt construction.
 *
 * Conservative by design: only an authorized implicit whole-course execution
 * turn with a real lookup path and one verified graph target is focused down
 * to that target, all authorized direct prerequisites, and confirmed
 * confusions/homonym distinctions. Every other case returns the unchanged
 * full authorized scope prompt (or undefined for a free conversation) with an
 * explicit manifest reason. No new permissions, no guessed graph identities.
 */

import type { ChatRecord, CrossScopeEdge, GraphChain } from "./contracts.ts";
import { activeProblemOf, type LhMessage } from "./native-messages.ts";
import { QUESTION_TOOLS } from "./pending.ts";
import {
	buildSessionScopePrompt,
	type ResolvedSessionScope,
	type SessionScopeTarget,
} from "./session-scope.ts";

export type ScopeProjectionPhase = "planning" | "execution";

export interface ScopeProjectionInput {
	scope: ResolvedSessionScope;
	record: Pick<
		ChatRecord,
		"messages" | "kind" | "learningContext" | "tree" | "completedAt"
	>;
	chains: readonly GraphChain[];
	crossEdges: readonly CrossScopeEdge[];
	canLookup: boolean;
	phase: ScopeProjectionPhase;
	currentStep?: string;
	/** Optional tombstone resolver applied to validated raw node ids before
	 * authorization checks. It never skips or repairs malformed input. */
	resolveNodeId?: (id: string) => string;
}

export type ScopeProjectionReason =
	| "focused_execution_projection"
	| "planning_full_scope"
	| "explicit_selection_fallback"
	| "material_scope_fallback"
	| "chapter_scope_fallback"
	| "no_verified_target_fallback"
	| "multiple_targets_fallback"
	| "restricted_scope_fallback"
	| "graph_unavailable_fallback"
	| "lookup_unavailable_fallback"
	| "no_savings_fallback"
	| "free_scope_unchanged";

export interface ScopeProjectionResult {
	text: string | undefined;
	manifest: {
		reason: ScopeProjectionReason;
		visibleNodeCount: number;
		mode: "projected" | "full" | "not_applicable";
		queryable: boolean;
		targetCount: number;
		prerequisiteCount: number;
		confusionCount: number;
	};
	visibleNodeIds: readonly string[];
}

function baselineVisibleNodeIds(scope: ResolvedSessionScope): string[] {
	if (scope.status !== "active" || !scope.graphReadable) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const node of scope.targetNodes) {
		if (scope.allowedNodeIds !== null && !scope.allowedNodeIds.has(node.id)) continue;
		if (seen.has(node.id)) continue;
		seen.add(node.id);
		out.push(node.id);
	}
	return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeMessages(
	record: Pick<ChatRecord, "messages">,
): LhMessage[] {
	if (!Array.isArray(record.messages)) return [];
	return record.messages.filter((message): message is LhMessage =>
		isRecord(message),
	);
}

function isFailedAssistant(message: Record<string, unknown>): boolean {
	const stopReason = message.stopReason;
	return (
		stopReason === "error" ||
		stopReason === "aborted" ||
		stopReason === "pending"
	);
}

function cleanToolResultNames(
	messages: readonly LhMessage[],
): Map<string, string | null> {
	const names = new Map<string, string | null>();
	for (const raw of messages) {
		if (!isRecord(raw) || raw.role !== "toolResult" || raw.isError === true) continue;
		const id = raw.toolCallId;
		const name = raw.toolName;
		if (typeof id !== "string" || !id || typeof name !== "string" || !name) continue;
		const existing = names.get(id);
		if (existing === undefined) names.set(id, name);
		else if (existing !== name) names.set(id, null);
	}
	return names;
}

function resolveProjectionNodeId(
	id: string,
	resolveNodeId?: (id: string) => string,
): string {
	return resolveNodeId ? resolveNodeId(id) : id;
}

function activePracticeTargets(
	messages: readonly LhMessage[],
	nodeById: ReadonlyMap<string, SessionScopeTarget>,
	resolveNodeId?: (id: string) => string,
): { ids: string[]; blocked: boolean } {
	const active = activeProblemOf(messages);
	if (!active) return { ids: [], blocked: false };
	const cleanResults = cleanToolResultNames(messages);
	let verified = false;
	for (const message of messages) {
		const rawMessage: unknown = message;
		if (!isRecord(rawMessage) || rawMessage.role !== "assistant") continue;
		if (isFailedAssistant(rawMessage)) continue;
		const content = Array.isArray(rawMessage.content) ? rawMessage.content : [];
		for (const rawBlock of content) {
			if (
				!isRecord(rawBlock) ||
				rawBlock.type !== "toolCall" ||
				rawBlock.id !== active.toolCallId
			) continue;
			if (
				!rawBlock.argumentsError &&
				typeof rawBlock.name === "string" &&
				cleanResults.get(active.toolCallId) === rawBlock.name
			) {
				verified = true;
			}
		}
	}
	if (!verified) return { ids: [], blocked: true };
	const input = isRecord(active.input) ? active.input : null;
	const rawTarget = input?.target;
	if (!Array.isArray(rawTarget)) return { ids: [], blocked: true };
	const targets: string[] = [];
	for (const item of rawTarget) {
		if (typeof item !== "string") return { ids: [], blocked: true };
		const trimmed = item.trim();
		if (!trimmed) return { ids: [], blocked: true };
		const id = resolveProjectionNodeId(trimmed, resolveNodeId);
		if (!nodeById.has(id)) return { ids: [], blocked: true };
		if (!targets.includes(id)) targets.push(id);
	}
	if (targets.length === 0) return { ids: [], blocked: true };
	return { ids: targets, blocked: false };
}

function currentTeachingTargets(
	messages: readonly LhMessage[],
	nodeById: ReadonlyMap<string, SessionScopeTarget>,
	resolveNodeId?: (id: string) => string,
): { ids: string[]; blocked: boolean } {
	let assistant: Record<string, unknown> | undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const raw = messages[i] as unknown;
		if (isRecord(raw) && raw.role === "assistant") {
			assistant = raw;
			break;
		}
	}
	if (!assistant) return { ids: [], blocked: false };
	if (isFailedAssistant(assistant)) return { ids: [], blocked: true };
	const content = Array.isArray(assistant.content) ? assistant.content : [];
	const cleanResults = cleanToolResultNames(messages);
	const ids: string[] = [];
	let blocked = false;
	for (const rawBlock of content) {
		if (!isRecord(rawBlock) || rawBlock.type !== "toolCall") continue;
		const name = typeof rawBlock.name === "string" ? rawBlock.name : "";
		if (!(QUESTION_TOOLS as readonly string[]).includes(name)) continue;
		if (rawBlock.argumentsError) {
			blocked = true;
			continue;
		}
		const args = isRecord(rawBlock.arguments) ? rawBlock.arguments : null;
		if (!args || !Object.prototype.hasOwnProperty.call(args, "graphNodeId")) continue;
		const rawId = args.graphNodeId;
		if (typeof rawId !== "string" || !rawId.trim()) {
			blocked = true;
			continue;
		}
		const callId = typeof rawBlock.id === "string" ? rawBlock.id : "";
		if (!callId || cleanResults.get(callId) !== name) {
			blocked = true;
			continue;
		}
		const id = resolveProjectionNodeId(rawId.trim(), resolveNodeId);
		if (!nodeById.has(id)) {
			blocked = true;
			continue;
		}
		if (!ids.includes(id)) ids.push(id);
	}
	if (blocked) return { ids: [], blocked: true };
	return { ids, blocked: false };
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

function deriveTargetIds(
	record: Pick<ChatRecord, "messages" | "kind">,
	nodeById: ReadonlyMap<string, SessionScopeTarget>,
	resolveNodeId?: (id: string) => string,
): { ids: string[]; blocked: boolean } {
	const messages = safeMessages(record);
	if (record.kind === "practice") {
		return activePracticeTargets(messages, nodeById, resolveNodeId);
	}
	return currentTeachingTargets(messages, nodeById, resolveNodeId);
}

function fullResult(
	scope: ResolvedSessionScope,
	text: string | undefined,
	reason: ScopeProjectionReason,
	mode: "full" | "not_applicable",
	queryable: boolean,
): ScopeProjectionResult {
	const visibleNodeIds = mode === "full" ? baselineVisibleNodeIds(scope) : [];
	return {
		text,
		manifest: {
			reason,
			visibleNodeCount: visibleNodeIds.length,
			mode,
			queryable,
			targetCount: 0,
			prerequisiteCount: 0,
			confusionCount: 0,
		},
		visibleNodeIds,
	};
}

export function projectScopeForPrompt(input: ScopeProjectionInput): ScopeProjectionResult {
	const { scope, record, chains, crossEdges, canLookup, phase } = input;
	const currentStep =
		typeof input.currentStep === "string" && input.currentStep.trim()
			? input.currentStep.trim()
			: undefined;
	const fullWithStep = buildSessionScopePrompt(
		scope,
		currentStep ? { currentStep } : {},
	);
	if (scope.status === "free") {
		return fullResult(scope, fullWithStep, "free_scope_unchanged", "not_applicable", false);
	}
	if (scope.status === "restricted") {
		return fullResult(scope, fullWithStep, "restricted_scope_fallback", "full", false);
	}
	if (!scope.graphReadable) {
		return fullResult(scope, fullWithStep, "graph_unavailable_fallback", "full", false);
	}
	if (scope.allowedNodeIds === null) {
		return fullResult(scope, fullWithStep, "explicit_selection_fallback", "full", canLookup);
	}
	if (!canLookup) {
		return fullResult(scope, fullWithStep, "lookup_unavailable_fallback", "full", false);
	}
	if (phase !== "execution") {
		return fullResult(scope, fullWithStep, "planning_full_scope", "full", true);
	}
	if (scope.source === "material" || scope.material) {
		return fullResult(scope, fullWithStep, "material_scope_fallback", "full", true);
	}
	if (scope.source === "chapter" || scope.chapterId || record.learningContext?.chapterId) {
		return fullResult(scope, fullWithStep, "chapter_scope_fallback", "full", true);
	}
	const explicitIds = record.learningContext?.targetNodeIds;
	const explicitSelection =
		scope.source !== "course" ||
		scope.courseBound === false ||
		(Array.isArray(explicitIds) && explicitIds.length > 0) ||
		(record.learningContext?.source !== undefined && record.learningContext.source !== "course") ||
		hasExplicitGraphPicks(record);
	if (explicitSelection) {
		return fullResult(scope, fullWithStep, "explicit_selection_fallback", "full", true);
	}
	if (typeof record.completedAt === "string" && record.completedAt.trim()) {
		return fullResult(scope, fullWithStep, "no_verified_target_fallback", "full", true);
	}

	const nodeById = new Map<string, SessionScopeTarget>();
	for (const node of scope.targetNodes) {
		if (scope.allowedNodeIds.has(node.id)) nodeById.set(node.id, node);
	}
	const derived = deriveTargetIds(record, nodeById, input.resolveNodeId);
	if (derived.blocked || derived.ids.length === 0) {
		return fullResult(scope, fullWithStep, "no_verified_target_fallback", "full", true);
	}
	if (derived.ids.length > 1) {
		return fullResult(scope, fullWithStep, "multiple_targets_fallback", "full", true);
	}
	const target = nodeById.get(derived.ids[0]!)!;

	const prerequisiteIds = new Set<string>();
	for (const chain of chains) {
		if (!isRecord(chain) || chain.conclusion !== target.id) continue;
		const premises = Array.isArray(chain.premises) ? chain.premises : [];
		const authorized: string[] = [];
		let unauthorized = false;
		for (const premise of premises) {
			if (typeof premise !== "string" || !nodeById.has(premise)) {
				unauthorized = true;
				continue;
			}
			if (premise !== target.id) authorized.push(premise);
		}
		// A mixed-authorization chain cannot be silently trimmed to its legal
		// premises; keep the full authorized scope when that would omit a
		// legitimate prerequisite.
		if (unauthorized) {
			if (authorized.length > 0) {
				return fullResult(scope, fullWithStep, "no_verified_target_fallback", "full", true);
			}
			continue;
		}
		for (const premise of authorized) prerequisiteIds.add(premise);
	}

	const focusedForEdges = new Set<string>([target.id, ...prerequisiteIds]);
	const confusionIds = new Set<string>();
	for (const edge of crossEdges) {
		if (
			!isRecord(edge) ||
			(edge.kind !== "confusable_with" && edge.kind !== "homonym_conflict")
		) continue;
		const fromNodeId = edge.fromNodeId;
		const toNodeId = edge.toNodeId;
		if (typeof fromNodeId !== "string" || typeof toNodeId !== "string") continue;
		if (!nodeById.has(fromNodeId) || !nodeById.has(toNodeId)) continue;
		if (
			focusedForEdges.has(fromNodeId) &&
			toNodeId !== target.id &&
			!prerequisiteIds.has(toNodeId)
		) {
			confusionIds.add(toNodeId);
		}
		if (
			focusedForEdges.has(toNodeId) &&
			fromNodeId !== target.id &&
			!prerequisiteIds.has(fromNodeId)
		) {
			confusionIds.add(fromNodeId);
		}
	}

	const visibleNodeIds = [target.id, ...prerequisiteIds, ...confusionIds];
	const projection = {
		target: { id: target.id, name: target.name },
		prerequisites: [...prerequisiteIds].map((id) => {
			const node = nodeById.get(id)!;
			return { id, name: node.name };
		}),
		confusions: [...confusionIds].map((id) => {
			const node = nodeById.get(id)!;
			return { id, name: node.name };
		}),
		omittedNodeCount: Math.max(0, baselineVisibleNodeIds(scope).length - visibleNodeIds.length),
	};
	const projectedText = buildSessionScopePrompt(scope, {
		...(currentStep ? { currentStep } : {}),
		projection,
	});
	if (projectedText === undefined || projectedText.length >= (fullWithStep?.length ?? 0)) {
		return fullResult(scope, fullWithStep, "no_savings_fallback", "full", true);
	}
	return {
		text: projectedText,
		manifest: {
			reason: "focused_execution_projection",
			visibleNodeCount: visibleNodeIds.length,
			mode: "projected",
			queryable: true,
			targetCount: 1,
			prerequisiteCount: prerequisiteIds.size,
			confusionCount: confusionIds.size,
		},
		visibleNodeIds,
	};
}
