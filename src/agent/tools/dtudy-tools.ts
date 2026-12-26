import type { AgentTool } from "@earendil-works/pi-agent-core";
import { filterEnabledTools, type EnabledTools } from "../../core/pending.ts";
import type { GraphStore } from "../../core/ports.ts";
import type { ToolScope } from "../../core/session-scope.ts";
import type { PlanToolContext } from "./plan.ts";
import { proberGraphTools, promoteSessionCandidatesTool, teacherGraphTools, type PromoteCandidatesContext, type TeacherGraphToolContext } from "./graph.ts";
import { askUserQuestionTool } from "../tools.ts";
import { readTool } from "./read.ts";
import { lsTool } from "./ls.ts";
import { findTool } from "./find.ts";
import { grepTool } from "./grep.ts";
import { healToolRecord } from "./heal.ts";
import { explainInputObjectFor, quizInputObjectFor } from "../../core/question-core.ts";

export interface DtudyProberToolContext {
	toolScope?: ToolScope;
}

export interface DtudyTeacherToolContext {
	graph?: TeacherGraphToolContext;
	toolScope?: ToolScope;
}

export function dtudyScopedQuestionDescription(): string {
	return "When this session is scoped to multiple allowed graph targets, also set `graphNodeId` (required there) to the single exact " +
		"allowed graph target id this question assesses — validated at call time; missing, invalid or out-of-scope ids are rejected for retry. ";
}

export function dtudyExplainParameters(ctx: TeachQuestionContext) {
	return explainInputObjectFor(requiresExplicitGraphNodeId(ctx));
}

export function dtudyQuizParameters(ctx: TeachQuestionContext) {
	return quizInputObjectFor(requiresExplicitGraphNodeId(ctx));
}
export type TeachQuestionContext = Pick<PlanToolContext, "chatId" | "chatStore"> & {
	toolScope?: ToolScope;
};

function requiresExplicitGraphNodeId(ctx: TeachQuestionContext): boolean {
	const allowed = ctx.toolScope?.allowedNodeIds;
	return Boolean(allowed && allowed.size > 1);
}

function allowedGraphList(ids: readonly string[]): string {
	const shown = ids.slice(0, 12).join(", ");
	return `${shown}${ids.length > 12 ? ", …" : ""}`;
}

/** Validate the single assessed primary graph target. In a multi-target
 *  scoped session it is mandatory; in a single-target session omitting it is
 *  the preserved legacy behavior, while an explicit id must still match that
 *  sole allowed target. Free conversations (allowedNodeIds === null) keep
 *  their unrestricted legacy behavior; the extraction layer validates any
 *  explicit id against the live graph there. */
export function dtudyGraphNodeIdProblem(ctx: TeachQuestionContext, graphNodeId: string | undefined): string | null {
	const scope = ctx.toolScope;
	if (!scope) return null;
	if (scope.status === "restricted" || !scope.graphReadable || !scope.graphWritable) {
		return graphNodeId === undefined
			? null
			: `graphNodeId "${graphNodeId}" cannot be bound: this session's graph scope is read-only or unavailable.`;
	}
	const allowed = scope.allowedNodeIds;
	if (allowed === null) return null;
	const ids = [...allowed].sort();
	const list = allowedGraphList(ids);
	if (ids.length > 1) {
		if (graphNodeId === undefined) {
			return (
				"graphNodeId is required when this session is scoped to multiple allowed graph targets. " +
				`Set it to the single exact graph node id this question assesses (allowed: ${list}). ` +
				"nodeId remains the local plan-tree node id."
			);
		}
		if (!allowed.has(graphNodeId)) {
			return (
				`graphNodeId "${graphNodeId}" is not an allowed graph target for this session. ` +
				`Copy one exact id from the Session Scope allowed target nodes (${list}) — never a title or plan nodeId.`
			);
		}
		return null;
	}
	if (ids.length === 1) {
		if (graphNodeId !== undefined && !allowed.has(graphNodeId)) {
			return (
				`graphNodeId "${graphNodeId}" is not an allowed graph target for this session. ` +
				`The only allowed target is "${ids[0]}" — omit graphNodeId or copy that exact id.`
			);
		}
		return null;
	}
	if (graphNodeId !== undefined) {
		return `graphNodeId "${graphNodeId}" cannot be bound: this session has no allowed graph target for evidence.`;
	}
	return null;
}

function dtudyNarrow(ctx: { toolScope?: ToolScope }): boolean {
	return Boolean(
		ctx.toolScope &&
			(ctx.toolScope.materialOnly || ctx.toolScope.status === "restricted"),
	);
}

export function dtudyProberTools<
	T extends { chatStore: GraphToolChatStore; graphStore?: GraphStore; toolScope?: ToolScope },
>(ctx: T, tools: Record<string, any>): Record<string, any> {
	const out: Record<string, any> = { ...tools };
	if (dtudyNarrow(ctx)) {
		for (const name of ["read", "ls", "find", "grep", "research", "pdf", "list_sessions", "list_propositions"]) {
			delete out[name];
		}
		return out;
	}
	if (ctx.graphStore && ctx.toolScope) {
		delete out.list_sessions;
		delete out.list_propositions;
		Object.assign(
			out,
			proberGraphTools({
				chatStore: ctx.chatStore as never,
				graphStore: ctx.graphStore,
				scope: ctx.toolScope,
			}),
		);
	}
	return out;
}

export function dtudyTeacherTools<T extends DtudyTeacherToolContext>(
	ctx: T,
	tools: Record<string, AgentTool<any>>,
): Record<string, AgentTool<any>> {
	const out: Record<string, AgentTool<any>> = { ...tools };
	if (dtudyNarrow(ctx)) {
		for (const name of ["read", "ls", "find", "grep", "show_image", "research", "pdf", "demo", "visual"]) {
			delete out[name];
		}
	}
	if (ctx.graph) {
		Object.assign(out, teacherGraphTools(ctx.graph));
	}
	return out;
}

type GraphToolChatStore = Parameters<typeof proberGraphTools>[0]["chatStore"];

function dtudyWithoutMechanics(enabled?: EnabledTools): EnabledTools | undefined {
	if (!enabled) return undefined;
	const { explain: _e, quiz: _q, ...rest } = enabled;
	return rest;
}

export interface SidecarToolContext {
	graph?: TeacherGraphToolContext;
	promote?: PromoteCandidatesContext;
	toolScope?: ToolScope;
}

/**
 * Toolset for `code_defense` sidecar sessions: read-only workspace inspection,
 * controlled read-only graph queries (when wired), ask, and end-of-session
 * `promote_session_candidates`. Zero disk-write tools by construction.
 */
export function createCodeDefenseTools(
	ctx: SidecarToolContext = {},
	enabled?: EnabledTools,
): Record<string, AgentTool<any>> {
	const narrow = Boolean(
		ctx.toolScope &&
			(ctx.toolScope.materialOnly || ctx.toolScope.status === "restricted"),
	);
	return healToolRecord(
		filterEnabledTools(
			{
				ask_user_question: askUserQuestionTool,
				...(!narrow
					? {
							read: readTool,
							ls: lsTool,
							find: findTool,
							grep: grepTool,
						}
					: {}),
				...(!narrow && ctx.graph ? teacherGraphTools(ctx.graph) : {}),
				promote_session_candidates: promoteSessionCandidatesTool(ctx.promote),
			},
			dtudyWithoutMechanics(enabled),
		),
	);
}

/**
 * Toolset for `free_explore` sidecar sessions: read-only exploration,
 * controlled read-only graph queries (when wired), ask, and end-of-session
 * `promote_session_candidates` for explicit learner confirmation.
 */
export function createFreeExploreTools(
	ctx: SidecarToolContext = {},
	enabled?: EnabledTools,
): Record<string, AgentTool<any>> {
	const narrow = Boolean(
		ctx.toolScope &&
			(ctx.toolScope.materialOnly || ctx.toolScope.status === "restricted"),
	);
	return healToolRecord(
		filterEnabledTools(
			{
				ask_user_question: askUserQuestionTool,
				...(!narrow
					? {
							read: readTool,
							ls: lsTool,
							find: findTool,
							grep: grepTool,
						}
					: {}),
				...(!narrow && ctx.graph ? teacherGraphTools(ctx.graph) : {}),
				promote_session_candidates: promoteSessionCandidatesTool(ctx.promote),
			},
			dtudyWithoutMechanics(enabled),
		),
	);
}
