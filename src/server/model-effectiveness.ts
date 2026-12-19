/**
 * Server adapter for the local model-effectiveness dashboard.
 *
 * Reads canonical saved chats, the epistemic ledger (including archive shards)
 * and the dedicated measured practice-timing store. The returned DTO contains
 * only aggregate counts, model/provider id, role, explicit course id and raw
 * sample metadata — never transcript, question, answer or chat-title text.
 */

import type { ChatRecord, EpistemicEvent } from "../core/contracts.ts";
import {
	buildModelEffectivenessReport,
	type ModelEffectivenessChatInput,
	type ModelEffectivenessReport,
	type ModelEffectivenessTimingEntry,
} from "../core/model-effectiveness.ts";
import { readPracticeTiming } from "./practice-timing.ts";
import { stores } from "./stores.ts";

export const MODEL_EFFECTIVENESS_MAX_CHATS = 500;
export const MODEL_EFFECTIVENESS_MAX_EVENTS = 50_000;

export interface ReadModelEffectivenessOptions {
	maxChats?: number;
	maxEvents?: number;
}

function positiveLimit(value: number | undefined, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return fallback;
	return Math.floor(value);
}

/** Synchronous local read: all sources are small local files read on demand.
 *  Bounds keep a very large profile responsive; truncation is reported in
 *  coverage rather than hidden. */
export function readModelEffectiveness(
	options: ReadModelEffectivenessOptions = {},
): ModelEffectivenessReport {
	const maxChats = positiveLimit(options.maxChats, MODEL_EFFECTIVENESS_MAX_CHATS);
	const maxEvents = positiveLimit(options.maxEvents, MODEL_EFFECTIVENESS_MAX_EVENTS);
	const summaries = stores.chatStore.listChats();
	let skippedChats = Math.max(0, summaries.length - maxChats);
	const chats: ModelEffectivenessChatInput[] = [];
	let timingErrors = 0;

	for (const summary of summaries.slice(0, maxChats)) {
		let record: ChatRecord | null = null;
		try {
			record = stores.chatStore.getChat(summary.id);
		} catch {
			record = null;
		}
		if (!record) {
			skippedChats++;
			continue;
		}
		let timing: ModelEffectivenessTimingEntry[] | undefined;
		if ((record.kind ?? "teach") === "practice") {
			try {
				timing = readPracticeTiming(record.id);
			} catch {
				timingErrors++;
				timing = [];
			}
		}
		chats.push({ record, ...(timing ? { timing } : {}) });
	}

	let events: EpistemicEvent[] = stores.epistemicStore.readEvents(true);
	let skippedEvents = 0;
	if (events.length > maxEvents) {
		skippedEvents = events.length - maxEvents;
		events = events.slice(events.length - maxEvents);
	}

	return buildModelEffectivenessReport({
		chats,
		events,
		coverage: { skippedChats, skippedEvents, timingErrors },
	});
}
