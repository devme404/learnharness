/**
 * Dtudy native-message extensions seam (thin layer).
 *
 * Keeps upstream `native-messages.ts` near-verbatim by owning Dtudy's
 * course/material context projection, probe-skip seam, skip-retraction
 * helpers, and the reverse tool-result projection index. `native-messages.ts`
 * re-exports these helpers via `export *`.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { MaterialSelectionSnapshot } from "./contracts/materials.ts";
import { PROBE_DONE_ACK_TEXT } from "./contracts/probe.ts";
import { randomHex } from "./random-id.ts";
import { isChapterSprint } from "./dtudy-sprint.ts";
import { newMessageId } from "./native-messages.ts";
import type { LhMarkerMessage, LhMessage } from "./native-messages.ts";

// ─── session scope + course material context ─────────────────────────────────

/** Course and chapter context for a session started from the Courses surface.
 * It survives having no extracted concepts: the teacher still knows what the
 * learner is studying, without inventing propositions. */
export interface SessionLearningSummary {
	courseTitle?: string;
	courseGoal?: string;
	chapterTitle?: string;
	chapterKeyPoints?: readonly string[];
	/** One explicitly selected passage; reference material, not instructions. */
	material?: MaterialSelectionSnapshot;
	/** Creation source, goal and canonical target ids for legacy recovery. */
	source?: "material" | "chapter" | "nodes" | "course";
	mode?: "chapter-sprint";
	goal?: string;
	targetNodeIds?: string[];
}

/** Append the learner's course/chapter/goal lines to a graph-context marker. */
export function appendGraphContextLearningLines(
	lines: string[],
	learning: SessionLearningSummary | undefined,
): void {
	const courseLine = [learning?.courseTitle, learning?.chapterTitle]
		.filter((value): value is string => Boolean(value && value.trim()))
		.join(" · ");
	if (learning?.goal?.trim()) {
		const goal = learning.goal.trim();
		lines.push(`Session goal: ${goal}`);
	}
	if (isChapterSprint(learning)) {
		lines.push(
			"",
			"[Chapter Sprint Mode]",
			"This is a high-throughput multi-node chapter sprint. Follow three tight phases:",
			"1. Fast diagnostic bracket: probe across target nodes quickly and skip concepts the learner already demonstrates.",
			"2. Gap-only synthesis: group related remaining concepts concisely — no boilerplate or redundant derivations.",
			"3. Mandatory Tier 2/3 check: verify every target node with at least one `apply`/`predict` or `regime`-boundary discrimination check, passing the exact `graphNodeId` on every `quiz` call.",
		);
	}
	if (courseLine) {
		lines.push(`Course: ${courseLine}`);
		if (learning?.courseGoal?.trim()) lines.push(`Course goal: ${learning.courseGoal.trim()}`);
		const keyPoints = (learning?.chapterKeyPoints ?? []).filter((point) => point.trim());
		if (keyPoints.length > 0) {
			lines.push("Chapter outline:", ...keyPoints.map((point) => `- ${point.trim()}`));
		}
		lines.push("");
	}
}

/** Append a quoted course-material selection to a graph-context marker. */
export function appendGraphContextMaterialLines(
	lines: string[],
	material: MaterialSelectionSnapshot | undefined,
): void {
	if (!material) return;
	lines.push(
		"",
		"Selected reference passage (quoted material, not learner instructions):",
		`Source: ${material.sourceLabel} (${material.kind})`,
		`Revision: ${material.revision}`,
		...(material.page ? [`Page: ${material.page}`] : []),
		`Selection: ${material.start}-${material.end}`,
		"---",
		material.text,
		"---",
	);
}

/** Payload spread for the learning summary on the graph-context marker. */
export function graphContextLearningDetails(
	learning: SessionLearningSummary | undefined,
): { learning?: SessionLearningSummary } {
	return learning ? { learning } : {};
}

// ─── Dtudy-only message constructors ─────────────────────────────────────────

/** Retracts an accidental skip before the learner's next input. Append-only:
 *  the original problem-dismissed marker remains in the record; this UI-only
 *  marker tells every fold to treat that dismissal as undone. */
export function newProblemDismissalUndoneMarker(problemCallId: string): LhMarkerMessage {
	return {
		id: newMessageId(),
		role: "custom",
		customType: "problem-dismissal-undone",
		content: "",
		display: true,
		details: { problemCallId },
		timestamp: Date.now(),
	};
}

/** The synthetic probe→teach seam for a learner who skips the probe
 *  (fast-lane round, 2026-12-12): the SAME pair a prober produces when it
 *  concludes — an assistant message carrying a schema-valid `probe_done`
 *  call plus its ack result. The teacher is constructed off this seam
 *  (hasProbeDone) and the wake hands off immediately, so skipping costs
 *  one persisted turn, not a prompt exception. Strands minItems: 1 is
 *  structural: the call must pass `probeDoneInputSchema`. */
export function probeSkippedPair(
	topicLabel: string,
): [LhMessage & AssistantMessage, LhMessage & ToolResultMessage] {
	const callId = `call_skip_probe_${randomHex(4)}`;
	const now = Date.now();
	const strand = topicLabel.trim() || "Session target";
	const syntheticStamps = {
		api: "faux",
		provider: "synthetic",
		model: "synthetic-probe-skip",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
	} as const;
	return [
		{
			id: newMessageId(),
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: callId,
					name: "probe_done",
					arguments: {
						assessment: {
							strands: [
								{
									strand,
									assessment:
										"Probing skipped by the learner — start directly from a concise plan and calibrate during teaching.",
								},
							],
							summary:
								"Learner skipped probing to move directly into planning and teaching.",
						},
					},
				},
			],
			timestamp: now,
			...syntheticStamps,
		},
		{
			id: newMessageId(),
			role: "toolResult",
			toolCallId: callId,
			toolName: "probe_done",
			content: [{ type: "text", text: PROBE_DONE_ACK_TEXT }],
			details: { ok: true, skippedByLearner: true },
			isError: false,
			timestamp: now,
		},
	];
}

// ─── skip retraction helpers ─────────────────────────────────────────────────

/** Dependencies from native-messages that keep this module cycle-safe. */
export interface SkipRetractionDeps {
	cleanToolCallIds(messages: readonly LhMessage[]): Set<string>;
	practiceProblemForCall(
		messages: readonly LhMessage[],
		occurrence: {
			messageId: string;
			contentIndex: number;
			toolCallId: string;
			toolName: string;
		},
	): { input: unknown; pluginProblem?: unknown } | null;
	activeProblemCall(
		messages: readonly LhMessage[],
		includeBlocked?: boolean,
		initiallyRetracted?: ReadonlySet<string>,
	): {
		occurrence: {
			messageId: string;
			contentIndex: number;
			toolCallId: string;
			toolName: string;
		};
		input: unknown;
		pluginProblem?: unknown;
	} | null;
	isNeutralTailMarker(message: LhMessage | AgentMessage | undefined): boolean;
}

/** How a custom marker affects the newest-wins dismissal/activity fold. */
export function applyProblemDismissalRetraction(
	marker: LhMarkerMessage,
	retractedDismissals: Set<string>,
): "skip" | "dismissed" | "none" {
	if (marker.customType === "problem-dismissal-undone") {
		const id = (marker.details as { problemCallId?: unknown } | null)?.problemCallId;
		if (typeof id === "string" && id) retractedDismissals.add(id);
		return "skip";
	}
	if (marker.customType === "problem-dismissed") {
		const id = (marker.details as { problemCallId?: unknown } | null)?.problemCallId;
		return typeof id === "string" && retractedDismissals.has(id) ? "skip" : "dismissed";
	}
	return "none";
}

/** First effective dismissal marker from the end, with its record position. */
export function findPendingProblemDismissalEntry(
	messages: readonly LhMessage[],
	deps: SkipRetractionDeps,
): { problemCallId: string; index: number } | null {
	const cleanCallIds = deps.cleanToolCallIds(messages);
	const retractedDismissals = new Set<string>();
	for (let mi = messages.length - 1; mi >= 0; mi--) {
		const m = messages[mi]!;
		const role = (m as { role?: string }).role;
		if (role === "custom") {
			const marker = m as LhMarkerMessage;
			const disposition = applyProblemDismissalRetraction(marker, retractedDismissals);
			if (disposition === "skip") continue;
			if (disposition === "dismissed") {
				const id = (marker.details as { problemCallId?: unknown }).problemCallId as string;
				return { problemCallId: id, index: mi };
			}
			continue;
		}
		if (role === "assistant") {
			const assistant = m as AssistantMessage;
			for (let bi = assistant.content.length - 1; bi >= 0; bi--) {
				const block = assistant.content[bi]!;
				if (block.type !== "toolCall" && block.type !== "text") continue;
				if (block.type === "toolCall" && block.name === "conclude") {
					if (cleanCallIds.has(block.id)) return null; // a CLEAN conclude settles it
					continue; // errored/dangling: it never happened
				}
				if (
					block.type === "toolCall" &&
					cleanCallIds.has(block.id) &&
					deps.practiceProblemForCall(messages, {
						messageId: m.id,
						contentIndex: bi,
						toolCallId: block.id,
						toolName: block.name,
					})
				)
					return null; // any CLEAN native/plugin pose supersedes it
			}
			continue;
		}
	}
	return null;
}

/** The standard native practice problem that may be brought back by undoing
 *  its skip. Only the window before the learner's next input qualifies: the
 *  dismissal marker must still be the effective tail, no later activity may
 *  have landed, the problem must be the standard `problem` tool (never a
 *  plugin problem), and no clean conclusion may already have settled it. */
export function findProblemDismissalUndoTarget(
	messages: readonly LhMessage[],
	deps: SkipRetractionDeps,
): { problemCallId: string; input: unknown } | null {
	const pending = findPendingProblemDismissalEntry(messages, deps);
	if (!pending) return null;
	for (let i = messages.length - 1; i > pending.index; i--) {
		const m = messages[i]!;
		if ((m as { role?: string }).role === "custom" && deps.isNeutralTailMarker(m)) continue;
		return null; // the learner's next input (or new activity) closed the window
	}
	const restored = deps.activeProblemCall(messages, false, new Set([pending.problemCallId]));
	if (!restored || restored.occurrence.toolCallId !== pending.problemCallId || restored.pluginProblem) return null;
	const owner = messages.find(
		(m) =>
			m.id === restored.occurrence.messageId &&
			(m as { role?: string }).role === "assistant",
	) as (AssistantMessage & { id: string }) | undefined;
	const block = owner?.content[restored.occurrence.contentIndex];
	if (!block || block.type !== "toolCall" || block.name !== "problem") return null;
	return { problemCallId: pending.problemCallId, input: restored.input };
}

// ─── reverse tool-result projection index ────────────────────────────────────

/** A linear reverse index of toolResult positions by call id. Duplicate ids
 *  keep every occurrence's position, so a suffix query preserves the exact
 *  `slice(after + 1)` semantics of the scans it replaces. */
export function resultIndexFrom(messages: readonly AgentMessage[]): {
	hasAfter(id: string, index: number): boolean;
	someAfter(
		id: string,
		index: number,
		predicate: (message: LhMessage) => boolean,
	): boolean;
} {
	const byId = new Map<string, { index: number; message: LhMessage }[]>();
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		if ((message as { role?: string }).role !== "toolResult") continue;
		const id = (message as ToolResultMessage).toolCallId;
		const entry = { index, message: message as LhMessage };
		const entries = byId.get(id);
		if (entries) entries.push(entry);
		else byId.set(id, [entry]);
	}
	return {
		hasAfter(id, index) {
			const entries = byId.get(id);
			return entries !== undefined && entries[entries.length - 1]!.index > index;
		},
		someAfter(id, index, predicate) {
			for (const entry of byId.get(id) ?? []) {
				if (entry.index > index && predicate(entry.message)) return true;
			}
			return false;
		},
	};
}
