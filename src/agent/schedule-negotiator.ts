/**
 * Stateless Schedule Negotiator (Cognitive Harness 2.0, §5.1).
 *
 * Converts a learner's natural-language schedule adjustment request into a
 * strictly validated `SchedulePatch` via a single stateless `runSubagent` call
 * (following the `subagentSummarizer` pattern in `src/server/compaction.ts`).
 * Never registers a persistent `AgentKind` or pollutes `ChatRecord`.
 */

import type {
	CourseLifecycle,
	Milestone,
	ScheduleConstraint,
	SchedulePatch,
	SchedulePatchOp,
} from "../core/contracts/curriculum.ts";
import type { CurriculumState } from "../core/curriculum/model.ts";
import type { PiEngine } from "./models.ts";
import {
	runSubagent,
	type SubagentRunOptions,
	type SubagentRunResult,
} from "./subagents/pi-run.ts";

export type RunSubagentFn = (
	tools: Parameters<typeof runSubagent>[0],
	opts: SubagentRunOptions,
) => Promise<SubagentRunResult>;

export interface NegotiateSchedulePatchInput {
	userRequest: string;
	curriculum: Pick<CurriculumState, "terms" | "courses" | "chapters">;
	milestones: ReadonlyArray<Milestone>;
	currentConstraints: ReadonlyArray<ScheduleConstraint>;
	engine?: PiEngine;
	runSubagentFn?: RunSubagentFn;
	nowIso?: string;
}

export class ScheduleNegotiationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ScheduleNegotiationError";
	}
}

const VALID_LIFECYCLES = new Set<CourseLifecycle>([
	"planned",
	"active",
	"paused",
	"archived",
]);

const VALID_CONSTRAINT_KINDS = new Set<ScheduleConstraint["kind"]>([
	"daily_budget",
	"blackout_dates",
	"course_cap",
	"priority_boost",
	"freeze_new",
	"custom",
]);

const NEGOTIATOR_SYSTEM_PROMPT =
	"You are a stateless curriculum schedule patch generator. " +
	"Convert the learner's natural-language scheduling request into a single valid JSON object matching the SchedulePatch schema. " +
	"Respond with raw JSON only — no markdown prose outside JSON, no commentary. " +
	"Only reference courseIds, chapterIds, and constraintIds present in the supplied curriculum state unless creating a new constraint id.";

function buildNegotiationPrompt(input: NegotiateSchedulePatchInput, nowIso: string): string {
	const context = {
		nowIso,
		terms: input.curriculum.terms,
		courses: input.curriculum.courses.map((c) => ({
			courseId: c.courseId,
			title: c.title,
			lifecycle: c.lifecycle,
			dailyWeight: c.dailyWeight,
			targetRetentionBand: c.targetRetentionBand,
		})),
		chapters: input.curriculum.chapters.map((ch) => ({
			chapterId: ch.chapterId,
			courseId: ch.courseId,
			order: ch.order,
			title: ch.title,
			targetDate: ch.targetDate,
			pinned: Boolean(ch.pinned),
			materializationStatus: ch.materializationStatus,
			nodeCount: ch.nodeIds.length,
			nodeIds: ch.nodeIds.slice(0, 32),
		})),
		milestones: input.milestones,
		currentConstraints: input.currentConstraints,
	};

	return [
		"## Current Curriculum & Constraints",
		JSON.stringify(context, null, 2),
		"",
		"## Allowed SchedulePatch JSON Schema",
		`{
  "patchId": "string (optional)",
  "summary": "string (concise non-empty summary of changes)",
  "reason": "string (optional)",
  "operations": [
    // Allowed operation objects:
    // { "op": "set_course_lifecycle", "courseId": "...", "lifecycle": "planned"|"active"|"paused"|"archived" }
    // { "op": "pin_chapter", "chapterId": "...", "pinned": true|false }
    // { "op": "reschedule_chapter", "chapterId": "...", "targetDate": "YYYY-MM-DD" }
    // { "op": "add_constraint", "constraint": { "id": "...", "kind": "daily_budget"|"blackout_dates"|"course_cap"|"priority_boost"|"freeze_new"|"custom", "courseId?": "...", "startDate?": "YYYY-MM-DD", "endDate?": "YYYY-MM-DD", "maxMinutesPerDay?": number, "minMinutesPerDay?": number, "weightMultiplier?": number, "note?": "...", "active": true, "createdAt": ISO } }
    // { "op": "remove_constraint", "constraintId": "..." }
    // { "op": "triage_defer_nodes", "courseId": "...", "nodeIds": ["..."], "reason": "..." }
  ]
}`,
		"",
		"## Learner Request",
		input.userRequest.trim(),
	].join("\n");
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stripJsonCodeFences(raw: string): string {
	const trimmed = raw.trim();
	const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
	if (fenceMatch && fenceMatch[1] !== undefined) {
		return fenceMatch[1].trim();
	}
	return trimmed;
}

function canonicalizeValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalizeValue);
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(record).sort()) {
			if (record[key] !== undefined) out[key] = canonicalizeValue(record[key]);
		}
		return out;
	}
	return value;
}

function isTriageOnlyOperations(operations: SchedulePatchOp[]): boolean {
	return (
		operations.length > 0 &&
		operations.every((operation) => operation.op === "triage_defer_nodes")
	);
}

function stableTriagePatchId(summary: string, operations: SchedulePatchOp[]): string {
	const text = JSON.stringify(canonicalizeValue({ summary, operations }));
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i += 1) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `patch_${hash.toString(16).padStart(8, "0")}`;
}

function validateConstraint(raw: unknown, nowIso: string, index: number): ScheduleConstraint {
	if (!isRecord(raw)) {
		throw new ScheduleNegotiationError(`Operation[${index}].constraint must be an object`);
	}
	if (typeof raw.kind !== "string" || !VALID_CONSTRAINT_KINDS.has(raw.kind as ScheduleConstraint["kind"])) {
		throw new ScheduleNegotiationError(`Operation[${index}].constraint.kind is invalid`);
	}
	const id =
		typeof raw.id === "string" && raw.id.trim().length > 0
			? raw.id.trim()
			: `con_${Date.now()}_${index}`;
	const out: ScheduleConstraint = {
		id,
		kind: raw.kind as ScheduleConstraint["kind"],
		active: typeof raw.active === "boolean" ? raw.active : true,
		createdAt:
			typeof raw.createdAt === "string" && raw.createdAt.trim().length > 0
				? raw.createdAt
				: nowIso,
	};
	if (typeof raw.courseId === "string" && raw.courseId.trim().length > 0) {
		out.courseId = raw.courseId.trim();
	}
	if (typeof raw.startDate === "string" && raw.startDate.trim().length > 0) {
		out.startDate = raw.startDate.trim();
	}
	if (typeof raw.endDate === "string" && raw.endDate.trim().length > 0) {
		out.endDate = raw.endDate.trim();
	}
	if (typeof raw.maxMinutesPerDay === "number" && Number.isFinite(raw.maxMinutesPerDay)) {
		out.maxMinutesPerDay = Math.max(0, Math.round(raw.maxMinutesPerDay));
	}
	if (typeof raw.minMinutesPerDay === "number" && Number.isFinite(raw.minMinutesPerDay)) {
		out.minMinutesPerDay = Math.max(0, Math.round(raw.minMinutesPerDay));
	}
	if (typeof raw.weightMultiplier === "number" && Number.isFinite(raw.weightMultiplier)) {
		out.weightMultiplier = raw.weightMultiplier;
	}
	if (typeof raw.note === "string" && raw.note.trim().length > 0) {
		out.note = raw.note.trim();
	}
	return out;
}

function validateOperation(raw: unknown, nowIso: string, index: number): SchedulePatchOp {
	if (!isRecord(raw) || typeof raw.op !== "string") {
		throw new ScheduleNegotiationError(`Operation[${index}] must be an object with op`);
	}

	switch (raw.op) {
		case "set_course_lifecycle": {
			if (typeof raw.courseId !== "string" || !raw.courseId.trim()) {
				throw new ScheduleNegotiationError(`Operation[${index}] missing courseId`);
			}
			if (typeof raw.lifecycle !== "string" || !VALID_LIFECYCLES.has(raw.lifecycle as CourseLifecycle)) {
				throw new ScheduleNegotiationError(`Operation[${index}] invalid lifecycle`);
			}
			return {
				op: "set_course_lifecycle",
				courseId: raw.courseId.trim(),
				lifecycle: raw.lifecycle as CourseLifecycle,
			};
		}
		case "pin_chapter": {
			if (typeof raw.chapterId !== "string" || !raw.chapterId.trim()) {
				throw new ScheduleNegotiationError(`Operation[${index}] missing chapterId`);
			}
			if (typeof raw.pinned !== "boolean") {
				throw new ScheduleNegotiationError(`Operation[${index}] pinned must be boolean`);
			}
			return {
				op: "pin_chapter",
				chapterId: raw.chapterId.trim(),
				pinned: raw.pinned,
			};
		}
		case "reschedule_chapter": {
			if (typeof raw.chapterId !== "string" || !raw.chapterId.trim()) {
				throw new ScheduleNegotiationError(`Operation[${index}] missing chapterId`);
			}
			if (typeof raw.targetDate !== "string" || !Number.isFinite(Date.parse(raw.targetDate))) {
				throw new ScheduleNegotiationError(`Operation[${index}] targetDate must be valid date`);
			}
			return {
				op: "reschedule_chapter",
				chapterId: raw.chapterId.trim(),
				targetDate: raw.targetDate.trim(),
			};
		}
		case "add_constraint": {
			return {
				op: "add_constraint",
				constraint: validateConstraint(raw.constraint, nowIso, index),
			};
		}
		case "remove_constraint": {
			if (typeof raw.constraintId !== "string" || !raw.constraintId.trim()) {
				throw new ScheduleNegotiationError(`Operation[${index}] missing constraintId`);
			}
			return {
				op: "remove_constraint",
				constraintId: raw.constraintId.trim(),
			};
		}
		case "triage_defer_nodes": {
			if (typeof raw.courseId !== "string" || !raw.courseId.trim()) {
				throw new ScheduleNegotiationError(`Operation[${index}] missing courseId`);
			}
			if (
				!Array.isArray(raw.nodeIds) ||
				raw.nodeIds.length === 0 ||
				!raw.nodeIds.every((id) => typeof id === "string" && id.trim().length > 0)
			) {
				throw new ScheduleNegotiationError(
					`Operation[${index}] nodeIds must be a non-empty array of non-empty strings`,
				);
			}
			const reason =
				typeof raw.reason === "string" && raw.reason.trim().length > 0
					? raw.reason.trim()
					: "Schedule negotiation deferral";
			return {
				op: "triage_defer_nodes",
				courseId: raw.courseId.trim(),
				nodeIds: [...new Set(raw.nodeIds.map((id) => id.trim()))],
				reason,
			};
		}
		default:
			throw new ScheduleNegotiationError(`Unsupported SchedulePatch operation: ${String(raw.op)}`);
	}
}

export function parseAndValidateSchedulePatch(rawText: string, nowIso: string): SchedulePatch {
	const cleaned = stripJsonCodeFences(rawText);
	let parsed: unknown;
	try {
		parsed = JSON.parse(cleaned);
	} catch (err) {
		throw new ScheduleNegotiationError(
			`Schedule negotiator returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	if (!isRecord(parsed)) {
		throw new ScheduleNegotiationError("Schedule negotiator response must be a JSON object");
	}
	if (typeof parsed.summary !== "string" || parsed.summary.trim().length === 0) {
		throw new ScheduleNegotiationError("SchedulePatch.summary must be a non-empty string");
	}
	if (!Array.isArray(parsed.operations)) {
		throw new ScheduleNegotiationError("SchedulePatch.operations must be an array");
	}

	const operations = parsed.operations.map((op, index) => validateOperation(op, nowIso, index));
	const summary = parsed.summary.trim();
	const patchId =
		typeof parsed.patchId === "string" && parsed.patchId.trim().length > 0
			? parsed.patchId.trim()
			: isTriageOnlyOperations(operations)
				? stableTriagePatchId(summary, operations)
				: `patch_${Date.now()}`;

	const patch: SchedulePatch = {
		patchId,
		summary,
		operations,
		createdAt:
			typeof parsed.createdAt === "string" && parsed.createdAt.trim().length > 0
				? parsed.createdAt.trim()
				: nowIso,
	};
	if (typeof parsed.reason === "string" && parsed.reason.trim().length > 0) {
		patch.reason = parsed.reason.trim();
	}
	if (typeof parsed.estimatedDeltaMinutes === "number" && Number.isFinite(parsed.estimatedDeltaMinutes)) {
		patch.estimatedDeltaMinutes = parsed.estimatedDeltaMinutes;
	}
	if (typeof parsed.estimatedReadinessDelta === "number" && Number.isFinite(parsed.estimatedReadinessDelta)) {
		patch.estimatedReadinessDelta = parsed.estimatedReadinessDelta;
	}
	return patch;
}

/**
 * Translates a natural-language scheduling request into a validated `SchedulePatch`
 * using a single stateless `runSubagent` invocation.
 */
export async function negotiateSchedulePatch(
	input: NegotiateSchedulePatchInput,
): Promise<SchedulePatch> {
	if (!input.userRequest || input.userRequest.trim().length === 0) {
		throw new ScheduleNegotiationError("userRequest must be non-empty");
	}

	const nowIso = input.nowIso ?? new Date().toISOString();
	const runner = input.runSubagentFn ?? runSubagent;
	const prompt = buildNegotiationPrompt(input, nowIso);

	const { text, newMessages } = await runner([], {
		role: input.engine ? ("researcher" as never) : "teacher",
		engine: input.engine,
		prompt,
		systemPrompt: NEGOTIATOR_SYSTEM_PROMPT,
		maxTurns: 1,
		bypassWorkerRequestAdmission: true,
	});

	if (
		newMessages.some(
			(m) => (m as { role?: string; stopReason?: string }).role === "assistant" && (m as { stopReason?: string }).stopReason === "length",
		)
	) {
		throw new ScheduleNegotiationError("Schedule negotiator response was truncated by token limit");
	}

	return parseAndValidateSchedulePatch(text, nowIso);
}
