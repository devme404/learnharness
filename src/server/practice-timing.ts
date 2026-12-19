/**
 * Server-side practice timing: dedicated measurements exposed to the local
 * model-effectiveness dashboard via readPracticeTiming(chatId), and validated
 * mutations used by the practice-timing API. Chat records are read-only here.
 */
import { practiceProblemForCall } from "../core/native-messages.ts";
import { PRACTICE_PROBLEM_TOOL } from "../core/native-messages.ts";
import type { LhMessage } from "../core/native-messages.ts";
import { readPracticeTimingStore, updatePracticeTimingStore } from "../store/practice-timing.ts";
import { stores } from "./stores.ts";

export interface PracticeTiming {
	problemCallId: string;
	activeMs: number;
	submitted: boolean;
}

export interface PracticeTimingUpdate {
	problemCallId: string;
	activeMs: number;
	submitted: boolean;
}

export type RecordPracticeTimingResult =
	| { ok: true; timings: PracticeTiming[]; timing: PracticeTiming }
	| { ok: false; status: 400 | 404; error: string };

/** Persisted measured active time per native practice problem for one chat.
 *  No timer record exists until the learner explicitly starts the stopwatch
 *  (or an explicit report is accepted), so wall time is never inferred. */
export function readPracticeTiming(chatId: string): PracticeTiming[] {
	return readPracticeTimingStore(chatId).map((record) => ({
		problemCallId: record.problemCallId,
		activeMs: record.activeMs,
		submitted: record.submitted,
	}));
}

function parseTimingUpdate(raw: unknown): { ok: true; value: PracticeTimingUpdate } | { ok: false; error: string } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: "Practice timing body must be an object." };
	}
	const body = raw as Record<string, unknown>;
	if (typeof body.problemCallId !== "string" || body.problemCallId.length === 0) {
		return { ok: false, error: "practice timing requires problemCallId." };
	}
	if (typeof body.activeMs !== "number" || !Number.isSafeInteger(body.activeMs) || body.activeMs < 0) {
		return { ok: false, error: "activeMs must be a non-negative integer." };
	}
	if (body.submitted !== undefined && typeof body.submitted !== "boolean") {
		return { ok: false, error: "submitted must be a boolean when present." };
	}
	return {
		ok: true,
		value: {
			problemCallId: body.problemCallId,
			activeMs: body.activeMs,
			submitted: body.submitted === true,
		},
	};
}

/** A native standard practice `problem` call present in the saved chat.
 *  Plugin problems, questions and arbitrary client ids are rejected. */
function hasNativePracticeProblem(messages: readonly LhMessage[], problemCallId: string): boolean {
	let found = false;
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (let contentIndex = 0; contentIndex < message.content.length; contentIndex++) {
			const block = message.content[contentIndex];
			if (block?.type !== "toolCall" || block.id !== problemCallId) continue;
			if (block.name !== PRACTICE_PROBLEM_TOOL) continue;
			const problem = practiceProblemForCall(messages, {
				messageId: message.id,
				contentIndex,
				toolCallId: block.id,
				toolName: block.name,
			});
			if (problem && !problem.pluginProblem) found = true;
		}
		if (found) break;
	}
	if (!found) return false;
	// Plugin poses persist their snapshot on the result details; refuse those
	// even if a plugin happened to reuse the native tool name.
	for (const message of messages) {
		if (message.role !== "toolResult" || message.toolCallId !== problemCallId) continue;
		const details = message.details;
		if (details && typeof details === "object" && Object.hasOwn(details, "pluginProblem")) return false;
	}
	return true;
}

/** Validate and persist a cumulative timing report against the saved chat.
 *  The original chat record is never modified. */
export function recordPracticeTiming(chatId: string, raw: unknown): RecordPracticeTimingResult {
	const chat = stores.chatStore.getChat(chatId);
	if (!chat) return { ok: false, status: 404, error: "Unknown chat" };
	const parsed = parseTimingUpdate(raw);
	if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
	if (!hasNativePracticeProblem(chat.messages, parsed.value.problemCallId)) {
		return { ok: false, status: 400, error: "problemCallId does not identify a native practice problem in this chat." };
	}
	const timings = updatePracticeTimingStore(chatId, parsed.value).map((record) => ({
		problemCallId: record.problemCallId,
		activeMs: record.activeMs,
		submitted: record.submitted,
	}));
	const timing = timings.find((record) => record.problemCallId === parsed.value.problemCallId)!;
	return { ok: true, timings, timing };
}
