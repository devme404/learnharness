import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { LhMarkerMessage } from "../core/native-messages.ts";

export const MISSED_QUIZ_NUDGE_CUSTOM_TYPE = "missed-quiz-nudge" as const;

export const MISSED_QUIZ_NUDGE_TEXT =
	"[System check] You finished your explanation for an active plan step without posing a `quiz` check. " +
	"Do not repeat the explanation. Immediately call `quiz` now for the step you just taught " +
	"(with the exact plan `nodeId` and `graphNodeId` when multiple targets are in scope). " +
	"Prefer an `apply`/`predict` or regime-boundary check when appropriate.";

export interface UncheckedPlanStatus {
	planNodes: string[];
	checkedNodes: string[];
	uncheckedNodes: string[];
}

function isExplicitWrapUpText(text: string): boolean {
	return /\bFinish\b.*(?:结束|关闭|close|complete)|(?:点击|点).*(?:Finish|结束)/i.test(text);
}

/**
 * Inspects the transcript for the latest valid `plan_init` call and compares its
 * node ids against non-error `quiz` tool results with `details.correct === true`.
 */
export function findUncheckedPlanNodes(messages: readonly AgentMessage[]): UncheckedPlanStatus {
	let planNodes: string[] = [];

	const resultsByCallId = new Map<string, { isError?: boolean; details?: unknown; toolName?: string }>();
	for (const msg of messages) {
		const m = msg as { role?: string; toolCallId?: string; toolName?: string; isError?: boolean; details?: unknown };
		if (m.role === "toolResult" && typeof m.toolCallId === "string" && !resultsByCallId.has(m.toolCallId)) {
			resultsByCallId.set(m.toolCallId, m);
		}
	}

	const passedNodeIds = new Set<string>();
	for (const msg of messages) {
		const m = msg as { role?: string; stopReason?: string; content?: unknown };
		if (m.role !== "assistant" || m.stopReason === "error" || m.stopReason === "aborted") continue;
		if (!Array.isArray(m.content)) continue;
		for (const block of m.content) {
			if (!block || typeof block !== "object") continue;
			const call = block as { type?: string; id?: string; name?: string; arguments?: unknown };
			if (call.type !== "toolCall" || typeof call.id !== "string") continue;
			const result = resultsByCallId.get(call.id);
			if (result?.isError) continue;

			if (call.name === "plan_init" && result) {
				const args = call.arguments as { nodes?: unknown } | undefined;
				if (Array.isArray(args?.nodes)) {
					const ids: string[] = [];
					for (const raw of args.nodes) {
						const id =
							typeof raw === "string"
								? raw.trim()
								: raw && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "string"
									? (raw as { id: string }).id.trim()
									: "";
						if (id && !ids.includes(id)) ids.push(id);
					}
					if (ids.length > 0) planNodes = ids;
				}
			} else if (call.name === "quiz" && result) {
				const details = result.details as { correct?: unknown } | null | undefined;
				if (details?.correct === true) {
					const args = call.arguments as { nodeId?: unknown; graphNodeId?: unknown } | undefined;
					if (typeof args?.nodeId === "string" && args.nodeId.trim()) {
						passedNodeIds.add(args.nodeId.trim());
					}
					if (typeof args?.graphNodeId === "string" && args.graphNodeId.trim()) {
						passedNodeIds.add(args.graphNodeId.trim());
					}
				}
			}
		}
	}

	const checkedNodes = planNodes.filter((id) => passedNodeIds.has(id));
	const uncheckedNodes = planNodes.filter((id) => !passedNodeIds.has(id));
	return { planNodes, checkedNodes, uncheckedNodes };
}

export interface MissedQuizGuardInput {
	kind: string;
	messages: readonly AgentMessage[];
	assistantMessage: AssistantMessage;
	alreadyNudged: boolean;
}

/**
 * Pure decision: should the teacher harness issue a single automatic steering
 * nudge when the model stopped with prose only while plan nodes remain unchecked?
 */
export function shouldNudgeMissedQuiz(input: MissedQuizGuardInput): boolean {
	if (input.kind !== "teach") return false;
	if (input.alreadyNudged) return false;
	if (input.assistantMessage.stopReason !== "stop") return false;
	if (!Array.isArray(input.assistantMessage.content)) return false;

	const hasToolCall = input.assistantMessage.content.some((block) => block.type === "toolCall");
	if (hasToolCall) return false;

	const text = input.assistantMessage.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("")
		.trim();
	if (!text) return false;

	if (isExplicitWrapUpText(text)) return false;

	const status = findUncheckedPlanNodes(input.messages);
	return status.planNodes.length > 0 && status.uncheckedNodes.length > 0;
}

export function createMissedQuizNudgeMessage(uncheckedNodeIds: readonly string[] = []): LhMarkerMessage {
	const hint =
		uncheckedNodeIds.length > 0
			? ` Remaining unchecked plan node(s): ${uncheckedNodeIds.slice(0, 6).join(", ")}.`
			: "";
	return {
		id: `mqn_${randomUUID().slice(0, 12)}`,
		role: "custom",
		customType: MISSED_QUIZ_NUDGE_CUSTOM_TYPE,
		content: `${MISSED_QUIZ_NUDGE_TEXT}${hint}`,
		display: false,
		details: { uncheckedNodeIds: [...uncheckedNodeIds] },
		timestamp: Date.now(),
	};
}

export function createMissedQuizGuard(kind: string) {
	let nudgedThisRun = false;
	return {
		maybeNudge(messages: readonly AgentMessage[], assistantMessage: AssistantMessage): LhMarkerMessage | undefined {
			if (!shouldNudgeMissedQuiz({ kind, messages, assistantMessage, alreadyNudged: nudgedThisRun })) {
				return undefined;
			}
			nudgedThisRun = true;
			const { uncheckedNodes } = findUncheckedPlanNodes(messages);
			return createMissedQuizNudgeMessage(uncheckedNodes);
		},
		reset(): void {
			nudgedThisRun = false;
		},
		get nudged(): boolean {
			return nudgedThisRun;
		},
	};
}
