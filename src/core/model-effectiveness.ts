/**
 * Local model-effectiveness aggregation — pure, browser-safe types and folds.
 *
 * The dashboard compares ACTUAL assistant model/provider per turn (never the
 * configured slot), split by teacher/examiner role and explicit course. It
 * reports raw, attributable observations and sample sizes only:
 *   - no composite score,
 *   - no causal claims,
 *   - "missing" (the observation could not be measured),
 *   - "no-denominator" (nothing eligible was observed), and
 *   - a real 0/n result remain distinct.
 *
 * Evidence is anchored to original learner-facing transcript occurrences and
 * deduplicated against the epistemic ledger by occurrence identity. Summaries,
 * legacy mechanical drills (`drill:`), external coverage syncs, sidecar
 * sessions, synthetic assistant actions and side-chat replies are excluded.
 * Transcripts are never part of the output DTO.
 */

import type { AttributionStatus, ChatRecord, EpistemicEvent } from "./contracts.ts";
import {
	HIGH_CONFIDENCE_ERROR_THRESHOLD,
} from "./epistemic/micro-repair.ts";
import { isMasteryEvidenceEvent } from "./epistemic/evidence.ts";
import {
	nativeInputCause,
	probeDoneResultIds,
	type LhMessage,
} from "./native-messages.ts";
import {
	projectSessionEvidence,
	type SessionEvidenceEvent,
} from "./session-evidence.ts";

export const MODEL_EFFECTIVENESS_MIN_SAMPLE = 5;
export const MODEL_EFFECTIVENESS_MAX_GROUPS = 100;
export const MODEL_EFFECTIVENESS_FOLLOW_UP_24H_MS = 86_400_000;
export const MODEL_EFFECTIVENESS_FOLLOW_UP_7D_MS = 7 * MODEL_EFFECTIVENESS_FOLLOW_UP_24H_MS;
export const MODEL_EFFECTIVENESS_HIGH_CONFIDENCE = HIGH_CONFIDENCE_ERROR_THRESHOLD;

export const MODEL_EFFECTIVENESS_LIMITATIONS: readonly string[] = [
	"Observed local aggregates only — no composite score and no causal ranking.",
	"“Missing”, “no denominator” and a 0/n result are different states.",
	"Small samples stay visible with a low-sample flag; they are not stable estimates.",
	"Teacher = teaching sessions; examiner = practice sessions. Course is explicit chat binding only.",
	"Latency is the learner-answer timestamp to the end of the responding assistant turn; missing assistant duration uses only an exact matching turn completion record, otherwise it stays missing.",
	"Problem time comes only from explicitly measured, submitted timer records.",
	"Follow-up 24h/7d counts only the first chronological eligible independent, no-hint, cross-session ledger-recorded retry at or after the window for the same explicit course and node; its denominator counts each unique retry occurrence (session + tool call) once per model/provider, role and course group, never once per node or repeated baseline, and mixed multi-node verdicts count as success only when every matched verdict passes.",
	"Follow-up baselines require ledger-recorded evidence: teacher graded quiz answers, or examiner ledger-recorded practice outcomes; null-course and synthetic sources are excluded.",
	"High-confidence error recurrence uses the first eligible independent no-hint delayed (>=24h) cross-session retry under the same ledger, explicit-course and node criteria; its denominator counts each unique retry occurrence (session + tool call) once per model/provider, role and course group, any matched multi-node failure counts as recurrence, and bypassed attempts are excluded so a later success never replaces a failed first retest.",
];

export type ModelEffectivenessRole = "teacher" | "examiner";
export type MetricState = "observed" | "no-denominator" | "missing";

export interface RatioMetric {
	state: MetricState;
	numerator: number;
	denominator: number;
	/** numerator / denominator when observed; null otherwise (never fabricated). */
	value: number | null;
	/** Observations that existed but could not be measured/attributed. */
	missing: number;
	lowSample: boolean;
}

export interface DurationSummary {
	state: MetricState;
	sampleSize: number;
	missing: number;
	meanMs: number | null;
	medianMs: number | null;
	minMs: number | null;
	maxMs: number | null;
	lowSample: boolean;
}

export interface ModelEffectivenessTimingEntry {
	problemCallId: string;
	activeMs: number;
	submitted: boolean;
}

export interface ModelEffectivenessOptions {
	minSampleSize?: number;
	maxGroups?: number;
}

export interface ModelEffectivenessChatInput {
	record: ChatRecord;
	timing?: ReadonlyArray<ModelEffectivenessTimingEntry>;
}

export interface ModelEffectivenessInput {
	chats: ReadonlyArray<ModelEffectivenessChatInput>;
	events: ReadonlyArray<EpistemicEvent>;
	options?: ModelEffectivenessOptions;
	coverage?: {
		skippedChats?: number;
		skippedEvents?: number;
		timingErrors?: number;
	};
}

export interface ModelEffectivenessSamples {
	/** Distinct attributed evidence occurrences (all sources, ledger-deduped). */
	evidence: number;
	gradedTeachingQuiz: number;
	latency: number;
	followUp24h: number;
	followUp7d: number;
	highConfidenceErrorRecurrence: number;
	timedProblems: number;
}

export interface ModelEffectivenessGroup {
	provider: string;
	model: string;
	role: ModelEffectivenessRole;
	/** Explicit chat course binding; null is its own group, never mixed across courses. */
	courseId: string | null;
	samples: ModelEffectivenessSamples;
	gradedTeachingQuiz: {
		correct: number;
		incorrect: number;
		dontKnow: number;
		total: number;
		ratio: RatioMetric;
		ledgerRecorded: number;
		ledgerMissing: number;
		ledgerCoverage: RatioMetric;
	};
	latencyAnswerToTurnEndMs: DurationSummary;
	followUp24h: RatioMetric & { windowMs: number };
	followUp7d: RatioMetric & { windowMs: number };
	highConfidenceErrorRecurrence: RatioMetric & {
		initialHighConfidenceMisses: number;
	};
	timedProblems: {
		submitted: number;
		measuredTime: DurationSummary;
		independentSolved: RatioMetric;
		independentSolvedCount: number;
		assistedSolvedCount: number;
		unsolvedCount: number;
		unresolvedOutcomeCount: number;
		timePerIndependentSolvedMs: DurationSummary;
	};
}

export interface ModelEffectivenessReport {
	minSampleSize: number;
	maxGroups: number;
	groups: ModelEffectivenessGroup[];
	totals: {
		chatsRead: number;
		chatsFiltered: number;
		chatsMalformed: number;
		evidenceOccurrences: number;
		transcriptGradedQuizzes: number;
		ledgerRecordedQuizzes: number;
		ledgerOnlyEvidence: number;
		unattributedEvidence: number;
		ledgerEventsUsed: number;
		ledgerEventsIgnored: number;
		groupsBeforeLimit: number;
		truncatedGroups: number;
		timingRows: number;
		timingRowsSubmitted: number;
		timingRowsMatched: number;
		timingRowsUnmatched: number;
	};
	coverage: {
		skippedChats: number;
		skippedEvents: number;
		timingErrors: number;
		complete: boolean;
	};
	limitations: string[];
}

/** Normalize teacher confidence from either storage convention.
 *  Ledger events store fractions (0..1); legacy/raw records sometimes carry
 *  percentages (0..100). Transcript quiz details are always percentages. */
export function normalizeTeacherConfidence(
	value: unknown,
	scale: "auto" | "fraction" | "percent" = "auto",
): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	if (scale === "percent") {
		if (value < 0 || value > 100) return null;
		return value / 100;
	}
	if (value < 0) return null;
	if (scale === "fraction") return value <= 1 ? value : null;
	if (value <= 1) return value;
	if (value <= 100) return value / 100;
	return null;
}

function asCount(value: number): number {
	return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function ratioMetric(
	numerator: number,
	denominator: number,
	missing = 0,
	minSample = MODEL_EFFECTIVENESS_MIN_SAMPLE,
): RatioMetric {
	const d = asCount(denominator);
	const n = Math.min(d, asCount(numerator));
	const m = asCount(missing);
	const state: MetricState = d > 0 ? "observed" : m > 0 ? "missing" : "no-denominator";
	return {
		state,
		numerator: n,
		denominator: d,
		value: d > 0 ? n / d : null,
		missing: m,
		lowSample: d > 0 && d < Math.max(1, Math.floor(minSample)),
	};
}

function durationSummary(
	values: ReadonlyArray<number>,
	missing: number,
	minSample: number,
): DurationSummary {
	const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
	const m = asCount(missing);
	const sampleSize = clean.length;
	const state: MetricState = sampleSize > 0 ? "observed" : m > 0 ? "missing" : "no-denominator";
	if (sampleSize === 0) {
		return {
			state,
			sampleSize: 0,
			missing: m,
			meanMs: null,
			medianMs: null,
			minMs: null,
			maxMs: null,
			lowSample: false,
		};
	}
	const sorted = [...clean].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	const medianMs =
		sorted.length % 2 === 1
			? sorted[mid]!
			: (sorted[mid - 1]! + sorted[mid]!) / 2;
	const sum = sorted.reduce((a, b) => a + b, 0);
	return {
		state,
		sampleSize,
		missing: m,
		meanMs: sum / sampleSize,
		medianMs,
		minMs: sorted[0]!,
		maxMs: sorted[sorted.length - 1]!,
		lowSample: sampleSize < Math.max(1, Math.floor(minSample)),
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonemptyString(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseTimestampMs(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function poseKey(position: { messageId: string; partIndex: number }): string {
	return `${position.messageId}:${position.partIndex}`;
}

function courseNodeKey(courseId: string | null, nodeId: string): string {
	return `${courseId ?? ""}\u0000${nodeId}`;
}

function courseOccurrenceKey(courseId: string | null, occurrenceId: string): string {
	return `${courseId ?? ""}\u0000${occurrenceId}`;
}

function normalizeLookupText(value: string): string {
	return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Synthetic injected actions are replay/UI machinery, never a model turn. */
export function isSyntheticAssistantMessage(message: Pick<LhMessage, "role"> & Record<string, unknown>): boolean {
	if (message.role !== "assistant") return false;
	const provider = typeof message.provider === "string" ? message.provider : "";
	const model = typeof message.model === "string" ? message.model : "";
	const api = typeof message.api === "string" ? message.api : "";
	return (
		provider === "synthetic" ||
		model === "synthetic-conclude" ||
		model.startsWith("synthetic-") ||
		(api === "faux" && provider === "synthetic")
	);
}

interface AssistantOwner {
	provider: string;
	model: string;
	role: ModelEffectivenessRole;
	messageId: string;
	messageIndex: number;
}

interface CallOwner extends AssistantOwner {
	block: Extract<LhMessage & { role: "assistant" }, { role: "assistant" }>["content"][number] & {
		type: "toolCall";
	};
}

interface ChatIndex {
	record: ChatRecord;
	supported: boolean;
	kind: "teach" | "practice" | "other";
	courseId: string | null;
	targetIds: string[];
	targetNames: Map<string, string>;
	treeTitleByNodeId: Map<string, string>;
	roleByMessageId: Map<string, ModelEffectivenessRole>;
	ownerByMessageId: Map<string, AssistantOwner | null>;
	callById: Map<string, CallOwner | null>;
	callByPosition: Map<string, CallOwner | null>;
	rawArgsByCallId: Map<string, unknown | null>;
}

function providerModelFor(
	message: LhMessage,
	record: ChatRecord,
): { provider: string; model: string } | null {
	if (isSyntheticAssistantMessage(message as LhMessage & Record<string, unknown>)) return null;
	const raw = message as unknown as Record<string, unknown>;
	let provider = nonemptyString(raw.provider);
	let model = nonemptyString(raw.model) ?? nonemptyString(raw.responseModel);
	if ((!provider || !model) && Array.isArray(record.turns)) {
		const turn = record.turns.find(
			(entry) => entry.messageId === message.id && nonemptyString(entry.model),
		);
		const qualified = nonemptyString(turn?.model);
		if (qualified) {
			const colon = qualified.indexOf(":");
			if (colon > 0) {
				provider = provider ?? qualified.slice(0, colon);
				model = model ?? qualified.slice(colon + 1);
			} else if (!model) {
				model = qualified;
				provider = provider ?? "unknown";
			}
		}
	}
	if (!provider && !model) return null;
	return { provider: provider ?? "unknown", model: model ?? "unknown" };
}

function buildChatIndex(record: ChatRecord): ChatIndex {
	const kindRaw = record.kind ?? "teach";
	const kind: ChatIndex["kind"] =
		kindRaw === "teach" ? "teach" : kindRaw === "practice" ? "practice" : "other";
	const supported = kind !== "other";
	const courseId = nonemptyString(record.learningContext?.courseId);
	const targetIds = Array.isArray(record.learningContext?.targetNodeIds)
		? [...new Set(record.learningContext!.targetNodeIds!.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))]
		: [];
	const targetNames = new Map<string, string>();
	const messages = Array.isArray(record.messages) ? record.messages : [];

	for (const message of messages) {
		if (message.role !== "custom" || message.customType !== "graph-context") continue;
		const details = message.details;
		if (!isRecord(details) || !Array.isArray(details.propositions)) continue;
		for (const item of details.propositions) {
			if (!isRecord(item)) continue;
			const id = nonemptyString(item.id);
			const name = nonemptyString(item.name);
			if (id && name) targetNames.set(id, name);
		}
	}
	const treeTitleByNodeId = new Map<string, string>();
	const tree = record.tree as unknown;
	if (isRecord(tree) && Array.isArray(tree.nodes)) {
		for (const node of tree.nodes) {
			if (!isRecord(node)) continue;
			const id = nonemptyString(node.id);
			const title = nonemptyString(node.title);
			if (id && title) treeTitleByNodeId.set(id, title);
		}
	}

	const roleByMessageId = new Map<string, ModelEffectivenessRole>();
	const ownerByMessageId = new Map<string, AssistantOwner | null>();
	const callById = new Map<string, CallOwner | null>();
	const callByPosition = new Map<string, CallOwner | null>();
	const rawArgsByCallId = new Map<string, unknown | null>();

	const probeDoneIds = probeDoneResultIds(messages);
	let probeDoneSeen = false;
	let teacherSignal = false;

	for (const [messageIndex, message] of messages.entries()) {
		if (message.role === "toolResult" && probeDoneIds.has(message.id)) {
			probeDoneSeen = true;
		}
		if (message.role !== "assistant") continue;
		const blocks = Array.isArray(message.content) ? message.content : [];
		for (const block of blocks) {
			if (block?.type !== "toolCall") continue;
			const args = isRecord(block.arguments) ? block.arguments : {};
			if (
				block.name === "plan_init" ||
				((block.name === "quiz" || block.name === "explain") && nonemptyString(args.nodeId))
			) {
				teacherSignal = true;
			}
		}
		const role: ModelEffectivenessRole =
			kind === "practice"
				? "examiner"
				: probeDoneSeen || teacherSignal
					? "teacher"
					: "examiner";
		roleByMessageId.set(message.id, role);
		const providerModel = providerModelFor(message, record);
		const owner: AssistantOwner | null = providerModel
			? {
					...providerModel,
					role,
					messageId: message.id,
					messageIndex,
				}
			: null;
		ownerByMessageId.set(message.id, owner);
		for (const [contentIndex, block] of blocks.entries()) {
			if (block?.type !== "toolCall") continue;
			const callOwner: CallOwner | null = owner
				? {
						...owner,
						block: block as CallOwner["block"],
					}
				: null;
			callByPosition.set(`${message.id}:${contentIndex}`, callOwner);
			if (callById.has(block.id)) {
				callById.set(block.id, null);
				rawArgsByCallId.set(block.id, null);
			} else {
				callById.set(block.id, callOwner);
				rawArgsByCallId.set(block.id, block.arguments);
			}
		}
	}

	return {
		record,
		supported,
		kind,
		courseId,
		targetIds,
		targetNames,
		treeTitleByNodeId,
		roleByMessageId,
		ownerByMessageId,
		callById,
		callByPosition,
		rawArgsByCallId,
	};
}

function resolveLegacyTeachingNodeId(index: ChatIndex, rawNodeId: string): string | null {
	const raw = nonemptyString(rawNodeId);
	if (!raw) return null;
	if (index.targetIds.length === 0) return raw;
	if (index.targetIds.includes(raw)) return raw;
	if (index.targetIds.length === 1) return index.targetIds[0]!;
	const candidates = [index.treeTitleByNodeId.get(raw), raw]
		.filter((value): value is string => Boolean(value))
		.map(normalizeLookupText);
	const matches = index.targetIds.filter((targetId) => {
		const name = index.targetNames.get(targetId);
		return Boolean(name) && candidates.includes(normalizeLookupText(name!));
	});
	return matches.length === 1 ? matches[0]! : null;
}

function resolveExplicitTeachingNode(
	index: ChatIndex,
	args: Record<string, unknown>,
	fallbackRawNodeId: string | undefined,
): string | null {
	const explicitGraphNodeId = nonemptyString(args.graphNodeId);
	if (explicitGraphNodeId) return explicitGraphNodeId;
	const rawNodeId = nonemptyString(args.nodeId) ?? nonemptyString(fallbackRawNodeId);
	if (!rawNodeId) return null;
	return resolveLegacyTeachingNodeId(index, rawNodeId);
}

interface EvidenceItem {
	key: string;
	baseEventId: string;
	occurrenceId: string;
	courseId: string | null;
	nodeId: string;
	timestampMs: number | null;
	status: AttributionStatus;
	errorKind?: string;
	directAttempt: boolean;
	hintRung: number;
	confidence: number | null;
	sourceKind: string;
	ledgerRecorded: boolean;
	origin: "transcript" | "ledger" | "both";
	modelOwner: AssistantOwner | null;
	gradedQuiz?: { correct: boolean; dontKnow: boolean };
}

function splitLedgerEventId(
	eventId: string,
	nodeId: string,
): { chatId: string; callId: string } | null {
	const separator = eventId.indexOf(":");
	if (separator <= 0) return null;
	const chatId = eventId.slice(0, separator);
	if (!/^chat_[A-Za-z0-9_-]+$/.test(chatId)) return null;
	const suffix = `:${nodeId}`;
	if (!eventId.endsWith(suffix)) return null;
	const callId = eventId.slice(separator + 1, eventId.length - suffix.length);
	if (!callId) return null;
	return { chatId, callId };
}

function ledgerOccurrenceId(
	eventId: string,
	nodeId: string,
	parsed: { chatId: string; callId: string } | null,
): string {
	if (parsed) return `${parsed.chatId}:${parsed.callId}`;
	const suffix = `:${nodeId}`;
	if (eventId.endsWith(suffix) && eventId.length > suffix.length) {
		return eventId.slice(0, -suffix.length);
	}
	return eventId;
}

function isSyntheticEvidenceItem(item: EvidenceItem): boolean {
	const owner = item.modelOwner;
	if (owner) {
		if (
			owner.provider === "synthetic" ||
			owner.model === "synthetic-conclude" ||
			owner.model.startsWith("synthetic-")
		) {
			return true;
		}
	}
	if (item.sourceKind === "synthetic" || item.sourceKind.startsWith("synthetic-")) {
		return true;
	}
	if (item.baseEventId.includes("call_conc_")) return true;
	return false;
}

function evidenceSessionId(item: EvidenceItem): string {
	const separator = item.baseEventId.indexOf(":");
	return separator > 0 ? item.baseEventId.slice(0, separator) : item.baseEventId;
}

function isEligibleOccurrenceVerdict(item: EvidenceItem): boolean {
	return (
		item.ledgerRecorded &&
		item.directAttempt &&
		item.hintRung === 0 &&
		item.timestampMs !== null &&
		item.status !== "bypassed" &&
		item.errorKind !== "regime_bypassed" &&
		!isSyntheticEvidenceItem(item)
	);
}

function occurrenceVerdicts(
	occurrenceItems: ReadonlyArray<EvidenceItem> | undefined,
	fallback: EvidenceItem,
): EvidenceItem[] {
	const eligible = (occurrenceItems ?? []).filter(isEligibleOccurrenceVerdict);
	return eligible.length > 0 ? eligible : [fallback];
}

function ledgerEventAllowed(event: EpistemicEvent): boolean {
	if (!isMasteryEvidenceEvent(event)) return false;
	if (event.nodeId.startsWith("drill:") || event.eventId.startsWith("drill:")) return false;
	if (
		event.sourceKind === "section_summary" ||
		event.sourceKind === "external_sync" ||
		event.sourceKind === "session_complete" ||
		event.sourceKind === "code_defense"
	) {
		return false;
	}
	return true;
}

function ledgerEventOwner(
	event: EpistemicEvent,
	index: ChatIndex | undefined,
	parsed: { chatId: string; callId: string } | null,
): AssistantOwner | null {
	const raw = event as unknown as Record<string, unknown>;
	const provider = nonemptyString(raw.provider);
	const model = nonemptyString(raw.model) ?? nonemptyString(raw.modelId);
	const rawRole = raw.role ?? raw.agentRole;
	if (provider && model) {
		const role: ModelEffectivenessRole =
			rawRole === "teacher" || rawRole === "examiner"
				? rawRole
				: event.sourceKind === "teach_check"
					? "teacher"
					: "examiner";
		return {
			provider,
			model,
			role,
			messageId: parsed?.callId ?? "",
			messageIndex: -1,
		};
	}
	if (!parsed || !index) return null;
	const call = index.callById.get(parsed.callId);
	if (!call) return null;
	return {
		provider: call.provider,
		model: call.model,
		role: call.role,
		messageId: call.messageId,
		messageIndex: call.messageIndex,
	};
}

interface LatencyObservation {
	courseId: string | null;
	owner: AssistantOwner | null;
	valueMs: number | null;
}

type TimedOutcome = "independent-solved" | "assisted-solved" | "unsolved" | "unresolved";

interface TimedObservation {
	courseId: string | null;
	owner: AssistantOwner | null;
	activeMs: number | null;
	outcome: TimedOutcome;
}

interface GroupAccumulator {
	provider: string;
	model: string;
	role: ModelEffectivenessRole;
	courseId: string | null;
	evidenceKeys: Set<string>;
	evidenceItems: EvidenceItem[];
	quizItems: EvidenceItem[];
	latencyValues: number[];
	latencyMissing: number;
	timed: TimedObservation[];
}

function ensureGroup(
	groups: Map<string, GroupAccumulator>,
	owner: Pick<AssistantOwner, "provider" | "model" | "role">,
	courseId: string | null,
): GroupAccumulator {
	const key = `${owner.provider}\u0000${owner.model}\u0000${owner.role}\u0000${courseId ?? ""}`;
	let group = groups.get(key);
	if (!group) {
		group = {
			provider: owner.provider,
			model: owner.model,
			role: owner.role,
			courseId,
			evidenceKeys: new Set(),
			evidenceItems: [],
			quizItems: [],
			latencyValues: [],
			latencyMissing: 0,
			timed: [],
		};
		groups.set(key, group);
	}
	return group;
}

function followUpMetric(
	initialItems: ReadonlyArray<EvidenceItem>,
	windowMs: number,
	evidenceByCourseNode: ReadonlyMap<string, EvidenceItem[]>,
	evidenceByCourseOccurrence: ReadonlyMap<string, EvidenceItem[]>,
	minSample: number,
): RatioMetric {
	let missing = 0;
	const matchedOccurrences = new Map<string, boolean>();

	const isEligibleBaseline = (item: EvidenceItem): boolean => {
		if (!item.ledgerRecorded) return false;
		if (!item.courseId) return false;
		if (item.status === "bypassed" || item.errorKind === "regime_bypassed") return false;
		if (isSyntheticEvidenceItem(item)) return false;
		return true;
	};

	const isEligibleAttempt = (
		item: EvidenceItem,
		baseTimestampMs: number,
		candidate: EvidenceItem,
	): boolean => {
		if (candidate.key === item.key) return false;
		if (!candidate.ledgerRecorded) return false;
		if (!candidate.courseId || candidate.courseId !== item.courseId) return false;
		if (candidate.timestampMs === null) return false;
		if (candidate.timestampMs - baseTimestampMs < windowMs) return false;
		if (!candidate.directAttempt || candidate.hintRung !== 0) return false;
		if (candidate.status === "bypassed" || candidate.errorKind === "regime_bypassed") {
			return false;
		}
		if (isSyntheticEvidenceItem(candidate)) return false;
		if (evidenceSessionId(candidate) === evidenceSessionId(item)) return false;
		return true;
	};

	for (const item of initialItems) {
		if (!isEligibleBaseline(item)) continue;
		if (item.timestampMs === null) {
			missing++;
			continue;
		}
		const list = evidenceByCourseNode.get(courseNodeKey(item.courseId, item.nodeId)) ?? [];
		let firstAttempt: EvidenceItem | null = null;
		for (const candidate of list) {
			if (!isEligibleAttempt(item, item.timestampMs, candidate)) continue;
			const candidateTs = candidate.timestampMs;
			if (candidateTs === null) continue;
			if (firstAttempt === null) {
				firstAttempt = candidate;
				continue;
			}
			const firstTs = firstAttempt.timestampMs;
			if (
				firstTs === null ||
				candidateTs < firstTs ||
				(candidateTs === firstTs && candidate.baseEventId < firstAttempt.baseEventId)
			) {
				firstAttempt = candidate;
			}
		}
		if (firstAttempt === null) {
			missing++;
			continue;
		}
		const occurrenceKey = courseOccurrenceKey(item.courseId, firstAttempt.occurrenceId);
		if (matchedOccurrences.has(occurrenceKey)) continue;
		const verdicts = occurrenceVerdicts(
			evidenceByCourseOccurrence.get(occurrenceKey),
			firstAttempt,
		);
		const allPass = verdicts.every(
			(verdict) =>
				verdict.status === "demonstrated" &&
				verdict.errorKind !== "regime_bypassed",
		);
		matchedOccurrences.set(occurrenceKey, allPass);
	}
	let numerator = 0;
	let denominator = 0;
	for (const allPass of matchedOccurrences.values()) {
		denominator++;
		if (allPass) numerator++;
	}
	return ratioMetric(numerator, denominator, missing, minSample);
}

function finalizeGroup(
	acc: GroupAccumulator,
	evidenceByCourseNode: ReadonlyMap<string, EvidenceItem[]>,
	evidenceByCourseOccurrence: ReadonlyMap<string, EvidenceItem[]>,
	minSample: number,
): ModelEffectivenessGroup {
	let correct = 0;
	let incorrect = 0;
	let dontKnow = 0;
	let ledgerRecorded = 0;
	for (const item of acc.quizItems) {
		const quiz = item.gradedQuiz;
		if (!quiz) continue;
		if (quiz.correct) correct++;
		else incorrect++;
		if (quiz.dontKnow) dontKnow++;
		if (item.ledgerRecorded) ledgerRecorded++;
	}
	const quizTotal = acc.quizItems.length;
	const quizRatio = ratioMetric(correct, quizTotal, 0, minSample);
	const ledgerCoverage = ratioMetric(ledgerRecorded, quizTotal, 0, minSample);

	const latency = durationSummary(acc.latencyValues, acc.latencyMissing, minSample);
	const followUpBaselineItems =
		acc.role === "teacher"
			? acc.quizItems
			: acc.evidenceItems.filter(
					(item) => item.sourceKind === "practice" && item.ledgerRecorded,
				);
	const follow24 = followUpMetric(
		followUpBaselineItems,
		MODEL_EFFECTIVENESS_FOLLOW_UP_24H_MS,
		evidenceByCourseNode,
		evidenceByCourseOccurrence,
		minSample,
	);
	const follow7d = followUpMetric(
		followUpBaselineItems,
		MODEL_EFFECTIVENESS_FOLLOW_UP_7D_MS,
		evidenceByCourseNode,
		evidenceByCourseOccurrence,
		minSample,
	);

	const firstEligibleDelayedRetry = (
		item: EvidenceItem,
		baseTimestampMs: number,
	): EvidenceItem | null => {
		const list = evidenceByCourseNode.get(courseNodeKey(item.courseId, item.nodeId)) ?? [];
		let firstAttempt: EvidenceItem | null = null;
		for (const candidate of list) {
			if (candidate.key === item.key) continue;
			if (!candidate.ledgerRecorded) continue;
			if (!candidate.courseId || candidate.courseId !== item.courseId) continue;
			if (candidate.timestampMs === null) continue;
			if (
				candidate.timestampMs - baseTimestampMs <
				MODEL_EFFECTIVENESS_FOLLOW_UP_24H_MS
			) {
				continue;
			}
			if (!candidate.directAttempt || candidate.hintRung !== 0) continue;
			if (
				candidate.status === "bypassed" ||
				candidate.errorKind === "regime_bypassed"
			) {
				continue;
			}
			if (isSyntheticEvidenceItem(candidate)) continue;
			if (evidenceSessionId(candidate) === evidenceSessionId(item)) continue;
			if (firstAttempt === null) {
				firstAttempt = candidate;
				continue;
			}
			const firstTs = firstAttempt.timestampMs;
			if (
				firstTs === null ||
				candidate.timestampMs < firstTs ||
				(candidate.timestampMs === firstTs && candidate.baseEventId < firstAttempt.baseEventId)
			) {
				firstAttempt = candidate;
			}
		}
		return firstAttempt;
	};

	let initialHighConfidenceMisses = 0;
	let recurrenceMissing = 0;
	const recurrenceOccurrences = new Map<string, boolean>();
	for (const item of acc.evidenceItems) {
		if (item.status === "demonstrated") continue;
		if (item.status === "bypassed" || item.errorKind === "regime_bypassed") continue;
		if (item.confidence === null || item.confidence < MODEL_EFFECTIVENESS_HIGH_CONFIDENCE) continue;
		if (!item.ledgerRecorded || !item.courseId) continue;
		if (isSyntheticEvidenceItem(item)) continue;
		initialHighConfidenceMisses++;
		if (item.timestampMs === null) {
			recurrenceMissing++;
			continue;
		}
		const retry = firstEligibleDelayedRetry(item, item.timestampMs);
		if (!retry) {
			recurrenceMissing++;
			continue;
		}
		const occurrenceKey = courseOccurrenceKey(item.courseId, retry.occurrenceId);
		if (recurrenceOccurrences.has(occurrenceKey)) continue;
		const verdicts = occurrenceVerdicts(
			evidenceByCourseOccurrence.get(occurrenceKey),
			retry,
		);
		const anyFailure = verdicts.some((verdict) => verdict.status !== "demonstrated");
		recurrenceOccurrences.set(occurrenceKey, anyFailure);
	}
	let recurrenceNumerator = 0;
	let recurrenceDenominator = 0;
	for (const anyFailure of recurrenceOccurrences.values()) {
		recurrenceDenominator++;
		if (anyFailure) recurrenceNumerator++;
	}
	const recurrence = ratioMetric(
		recurrenceNumerator,
		recurrenceDenominator,
		recurrenceMissing,
		minSample,
	);

	const submitted = acc.timed.length;
	const validTimes: number[] = [];
	let missingTime = 0;
	let independentSolved = 0;
	let assistedSolved = 0;
	let unsolved = 0;
	let unresolvedOutcome = 0;
	const independentTimes: number[] = [];
	let independentMissingTime = 0;
	for (const row of acc.timed) {
		if (row.activeMs === null) missingTime++;
		else validTimes.push(row.activeMs);
		if (row.outcome === "unresolved") {
			unresolvedOutcome++;
			continue;
		}
		if (row.outcome === "independent-solved") {
			independentSolved++;
			if (row.activeMs === null) independentMissingTime++;
			else independentTimes.push(row.activeMs);
			continue;
		}
		if (row.outcome === "assisted-solved") assistedSolved++;
		else unsolved++;
	}
	const resolved = independentSolved + assistedSolved + unsolved;
	const measuredTime = durationSummary(validTimes, missingTime, minSample);
	const independentSolvedRatio = ratioMetric(
		independentSolved,
		resolved,
		unresolvedOutcome,
		minSample,
	);
	const timePerIndependentSolved = durationSummary(
		independentTimes,
		independentMissingTime,
		minSample,
	);

	return {
		provider: acc.provider,
		model: acc.model,
		role: acc.role,
		courseId: acc.courseId,
		samples: {
			evidence: acc.evidenceKeys.size,
			gradedTeachingQuiz: quizTotal,
			latency: latency.sampleSize,
			followUp24h: follow24.denominator,
			followUp7d: follow7d.denominator,
			highConfidenceErrorRecurrence: initialHighConfidenceMisses,
			timedProblems: submitted,
		},
		gradedTeachingQuiz: {
			correct,
			incorrect,
			dontKnow,
			total: quizTotal,
			ratio: quizRatio,
			ledgerRecorded,
			ledgerMissing: Math.max(0, quizTotal - ledgerRecorded),
			ledgerCoverage,
		},
		latencyAnswerToTurnEndMs: latency,
		followUp24h: { ...follow24, windowMs: MODEL_EFFECTIVENESS_FOLLOW_UP_24H_MS },
		followUp7d: { ...follow7d, windowMs: MODEL_EFFECTIVENESS_FOLLOW_UP_7D_MS },
		highConfidenceErrorRecurrence: {
			...recurrence,
			initialHighConfidenceMisses,
		},
		timedProblems: {
			submitted,
			measuredTime,
			independentSolved: independentSolvedRatio,
			independentSolvedCount: independentSolved,
			assistedSolvedCount: assistedSolved,
			unsolvedCount: unsolved,
			unresolvedOutcomeCount: unresolvedOutcome,
			timePerIndependentSolvedMs: timePerIndependentSolved,
		},
	};
}

function responseTurnEnd(
	index: ChatIndex,
	answerMessageIndex: number,
	answerAtMs: number,
): { owner: AssistantOwner; endMs: number | null } | null {
	const messages = Array.isArray(index.record.messages) ? index.record.messages : [];
	let firstAssistantId: string | null = null;
	let firstAssistantAtMs: number | null = null;
	let lastOwner: AssistantOwner | null = null;
	let lastMessage: LhMessage | null = null;
	let nextLearnerSeen = false;
	let nextLearnerAtMs: number | null = null;
	for (let i = answerMessageIndex + 1; i < messages.length; i++) {
		const message = messages[i]!;
		if (message.role === "assistant") {
			if (isSyntheticAssistantMessage(message as LhMessage & Record<string, unknown>)) continue;
			if (firstAssistantId === null) {
				firstAssistantId = message.id;
				firstAssistantAtMs = parseTimestampMs((message as { timestamp?: unknown }).timestamp);
			}
			const owner = index.ownerByMessageId.get(message.id);
			if (owner) {
				lastOwner = owner;
				lastMessage = message;
			}
			continue;
		}
		if (message.role === "user") {
			nextLearnerSeen = true;
			nextLearnerAtMs = parseTimestampMs((message as { timestamp?: unknown }).timestamp);
			break;
		}
		if (message.role === "toolResult" || message.role === "custom") {
			let cause: ReturnType<typeof nativeInputCause>;
			try {
				cause = nativeInputCause(
					message as Parameters<typeof nativeInputCause>[0],
					messages.slice(0, i) as Parameters<typeof nativeInputCause>[1],
				);
			} catch {
				cause = "neutral";
			}
			if (cause === "learner") {
				nextLearnerSeen = true;
				nextLearnerAtMs = parseTimestampMs((message as { timestamp?: unknown }).timestamp);
				break;
			}
		}
	}
	if (firstAssistantId === null || !lastOwner || !lastMessage) return null;
	const assistant = lastMessage as LhMessage & { durationMs?: unknown; timestamp?: unknown };
	const started = parseTimestampMs(assistant.timestamp);
	const duration =
		typeof assistant.durationMs === "number" &&
		Number.isFinite(assistant.durationMs) &&
		assistant.durationMs >= 0
			? assistant.durationMs
			: null;
	let endMs = started !== null && duration !== null ? started + duration : null;
	if (endMs === null && Array.isArray(index.record.turns)) {
		// TurnUsage.messageId is the FIRST assistant message of the responding
		// turn and TurnUsage.at is stamped when the handler finishes the turn
		// (chat-handler onFinish). Match that exact id; never borrow a
		// side-chat row or another turn's timing.
		const matching = index.record.turns.filter(
			(turn) => turn && typeof turn === "object" && turn.messageId === firstAssistantId,
		);
		let matchedAtMs: number | null = null;
		let validMatch = matching.length > 0;
		for (const turn of matching) {
			const parsed = typeof turn.at === "string" ? parseTimestampMs(turn.at) : null;
			if (parsed === null) {
				validMatch = false;
				break;
			}
			if (matchedAtMs === null) matchedAtMs = parsed;
			else if (matchedAtMs !== parsed) {
				validMatch = false;
				break;
			}
		}
		const invalidStart =
			matchedAtMs !== null &&
			((firstAssistantAtMs !== null && matchedAtMs < firstAssistantAtMs) ||
				(started !== null && matchedAtMs < started));
		const crossingNextLearner =
			nextLearnerSeen && (nextLearnerAtMs === null || (matchedAtMs !== null && matchedAtMs >= nextLearnerAtMs));
		if (validMatch && matchedAtMs !== null && !invalidStart && !crossingNextLearner) {
			endMs = matchedAtMs;
		}
	}
	if (endMs !== null) {
		const crossesNextLearner =
			nextLearnerSeen && nextLearnerAtMs !== null && endMs >= nextLearnerAtMs;
		if (endMs < answerAtMs || crossesNextLearner) endMs = null;
	}
	return { owner: lastOwner, endMs };
}

function classifyTimedOutcome(outcome: SessionEvidenceEvent | undefined): TimedOutcome {
	if (
		!outcome ||
		outcome.dismissed === true ||
		typeof outcome.outcome !== "string" ||
		outcome.outcome.length === 0 ||
		outcome.outcome === "dismissed"
	) {
		return "unresolved";
	}
	if (outcome.outcome === "solved" && (!outcome.rung || outcome.rung === "R0")) {
		return "independent-solved";
	}
	if (outcome.outcome === "solved" || outcome.outcome === "solvedWithHints") {
		return "assisted-solved";
	}
	return "unsolved";
}

function parseHintRung(raw: unknown): number {
	if (typeof raw !== "string") return 0;
	const match = /^R([0-5])$/.exec(raw.trim());
	if (!match) return 0;
	return Number(match[1]);
}

/** Build the local model-effectiveness report from saved chats, ledger events
 *  and measured practice-timing rows. Pure: same input, same output. */
export function buildModelEffectivenessReport(
	input: ModelEffectivenessInput,
): ModelEffectivenessReport {
	const minSample = Math.max(
		1,
		Math.floor(input.options?.minSampleSize ?? MODEL_EFFECTIVENESS_MIN_SAMPLE),
	);
	const maxGroups = Math.max(
		1,
		Math.floor(input.options?.maxGroups ?? MODEL_EFFECTIVENESS_MAX_GROUPS),
	);

	const indexesById = new Map<string, ChatIndex>();
	const evidenceByKey = new Map<string, EvidenceItem>();
	const transcriptQuizSources = new Map<
		string,
		{
			item: EvidenceItem;
			recordId: string;
			callId: string;
			courseId: string | null;
			explicitGraphNodeId: string | null;
		}
	>();
	const latencyObservations: LatencyObservation[] = [];
	const timedObservations: TimedObservation[] = [];

	const totals = {
		chatsRead: input.chats.length,
		chatsFiltered: 0,
		chatsMalformed: 0,
		evidenceOccurrences: 0,
		transcriptGradedQuizzes: 0,
		ledgerRecordedQuizzes: 0,
		ledgerOnlyEvidence: 0,
		unattributedEvidence: 0,
		ledgerEventsUsed: 0,
		ledgerEventsIgnored: 0,
		groupsBeforeLimit: 0,
		truncatedGroups: 0,
		timingRows: 0,
		timingRowsSubmitted: 0,
		timingRowsMatched: 0,
		timingRowsUnmatched: 0,
	};

	for (const chatInput of input.chats) {
		const record = chatInput.record;
		if (!record || typeof record.id !== "string" || !Array.isArray(record.messages)) {
			totals.chatsMalformed++;
			continue;
		}
		const index = buildChatIndex(record);
		indexesById.set(record.id, index);
		if (!index.supported) {
			totals.chatsFiltered++;
			continue;
		}
		const session = projectSessionEvidence(record);
		if (!session) {
			totals.chatsMalformed++;
			continue;
		}

		const questionByPose = new Map<string, SessionEvidenceEvent>();
		const problemByPose = new Map<string, SessionEvidenceEvent>();
		const problemByCallId = new Map<string, SessionEvidenceEvent | null>();
		const outcomeByPose = new Map<string, SessionEvidenceEvent>();
		for (const event of session.events) {
			if (event.kind === "question") {
				questionByPose.set(poseKey(event), event);
			} else if (event.kind === "problem") {
				problemByPose.set(poseKey(event), event);
				if (event.callId) {
					if (problemByCallId.has(event.callId)) problemByCallId.set(event.callId, null);
					else problemByCallId.set(event.callId, event);
				}
			} else if (
				event.kind === "outcome" &&
				event.pose &&
				event.dismissed !== true &&
				typeof event.outcome === "string" &&
				event.outcome !== "dismissed"
			) {
				outcomeByPose.set(poseKey(event.pose), event);
			}
		}

		// 1. Transcript-backed graded teaching quiz answers (all scoped teach
		// sessions, including legacy records whose ledger event is missing).
		for (const event of session.events) {
			const isSubmittedAnswer = event.kind === "answer" && event.dismissed !== true;
			const pose = isSubmittedAnswer
				? event.pose
					? questionByPose.get(poseKey(event.pose))
					: undefined
				: event.kind === "work"
					? event.pose
						? problemByPose.get(poseKey(event.pose))
						: undefined
					: undefined;
			if (!pose) continue;
			const tool = event.tool ?? pose.tool;
			const posePositionKey = poseKey(pose);
			const poseCall = index.callByPosition.get(posePositionKey) ?? null;
			const poseOwner = poseCall ?? (pose.callId ? index.callById.get(pose.callId) ?? null : null);

			if (isSubmittedAnswer && index.kind === "teach" && tool === "quiz") {
				const poseRawCall =
					posePositionKey ? index.callByPosition.get(posePositionKey) ?? null : null;
				const args = isRecord(poseRawCall?.block.arguments)
					? poseRawCall!.block.arguments
					: isRecord(pose.callId ? index.rawArgsByCallId.get(pose.callId) : undefined)
						? (index.rawArgsByCallId.get(pose.callId!) as Record<string, unknown>)
						: {};
				const rawNodeId = nonemptyString(args.nodeId) ?? nonemptyString(pose.nodeId);
				const explicitGraphNodeId = nonemptyString(args.graphNodeId);
				const resolvedNodeId = resolveExplicitTeachingNode(index, args, rawNodeId ?? undefined);
				const hasVerdict =
					typeof event.correct === "boolean" || event.dontKnow === true;
				if (hasVerdict && pose.callId) {
					const sourceKey = `${record.id}\u0000${pose.callId}`;
					if (!transcriptQuizSources.has(sourceKey)) {
						const answeredAtMs = event.atMs ?? pose.atMs ?? null;
						const dontKnow = event.dontKnow === true;
						const correct = !dontKnow && event.correct === true;
						const confidence = dontKnow
							? null
							: normalizeTeacherConfidence(event.confidence, "percent");
						// Every graded quiz call stays in the denominator. Unmapped calls
						// get a unique placeholder node so they never join follow-up or
						// recurrence evidence at another call's node.
						const nodeId =
							resolvedNodeId ??
							`__model_effectiveness_unmapped__:${record.id}:${pose.callId}`;
						const baseEventId = `${record.id}:${pose.callId}:${nodeId}`;
						const key = `${index.courseId ?? ""}\u0000${baseEventId}`;
						if (!evidenceByKey.has(key)) {
							const item: EvidenceItem = {
								key,
								baseEventId,
								occurrenceId: `${record.id}:${pose.callId}`,
								courseId: index.courseId,
								nodeId,
								timestampMs: answeredAtMs,
								status: correct ? "demonstrated" : "failed",
								directAttempt: !dontKnow,
								hintRung: 0,
								confidence,
								sourceKind: "teach_check",
								ledgerRecorded: false,
								origin: "transcript",
								modelOwner: poseOwner
									? {
											provider: poseOwner.provider,
											model: poseOwner.model,
											role: poseOwner.role,
											messageId: poseOwner.messageId,
											messageIndex: poseOwner.messageIndex,
										}
									: null,
								gradedQuiz: { correct, dontKnow },
							};
							evidenceByKey.set(key, item);
							transcriptQuizSources.set(sourceKey, {
								item,
								recordId: record.id,
								callId: pose.callId,
								courseId: index.courseId,
								explicitGraphNodeId,
							});
							totals.transcriptGradedQuizzes++;
						}
					}
				}
			}

			// 2. Latency from a learner's submitted answer (including formal
			// practice-thinking work) to its response turn end.
			if (event.kind !== "answer" && event.kind !== "work") continue;
			const answerAtMs = parseTimestampMs(event.atMs ?? pose.atMs);
			if (answerAtMs === null) continue;
			const response = responseTurnEnd(index, event.messageIndex, answerAtMs);
			if (response) {
				const latency =
					response.endMs !== null && response.endMs >= answerAtMs
						? response.endMs - answerAtMs
						: null;
				latencyObservations.push({
					courseId: index.courseId,
					owner: response.owner,
					valueMs: latency,
				});
			} else if (poseOwner) {
				latencyObservations.push({
					courseId: index.courseId,
					owner: {
						provider: poseOwner.provider,
						model: poseOwner.model,
						role: poseOwner.role,
						messageId: poseOwner.messageId,
						messageIndex: poseOwner.messageIndex,
					},
					valueMs: null,
				});
			}
		}

		// 3. Practice transcript outcomes with explicit nodeAttributions —
			//    ledger-missing practice evidence still participates in follow-ups.
		if (index.kind === "practice") {
			for (const event of session.events) {
				if (event.kind !== "outcome" || event.dismissed === true) continue;
				if (typeof event.outcome !== "string" || event.outcome.length === 0 || event.outcome === "dismissed") continue;
				if (!event.pose || !event.callId) continue;
				const problem = problemByPose.get(poseKey(event.pose));
				if (!problem) continue;
				const call = index.callById.get(event.callId);
				if (!call) continue;
				const args = isRecord(call.block.arguments) ? call.block.arguments : {};
				const rawAttributions = Array.isArray(args.nodeAttributions)
					? args.nodeAttributions
					: [];
				if (rawAttributions.length === 0) continue;
				const problemTargets = Array.isArray(problem.targets) ? problem.targets : [];
				const hintRung = parseHintRung(args.rung);
				for (const rawAttr of rawAttributions) {
					if (!isRecord(rawAttr)) continue;
					const attrNodeId = nonemptyString(rawAttr.nodeId);
					if (!attrNodeId) continue;
					if (
						rawAttr.status !== "demonstrated" &&
						rawAttr.status !== "bypassed" &&
						rawAttr.status !== "slipped" &&
						rawAttr.status !== "failed"
					) {
						continue;
					}
					if (problemTargets.length > 0 && !problemTargets.includes(attrNodeId)) continue;
					const baseEventId = `${record.id}:${event.callId}:${attrNodeId}`;
					const key = `${index.courseId ?? ""}\u0000${baseEventId}`;
					if (evidenceByKey.has(key)) continue;
					const item: EvidenceItem = {
						key,
						baseEventId,
						occurrenceId: `${record.id}:${event.callId}`,
						courseId: index.courseId,
						nodeId: attrNodeId,
						timestampMs: event.atMs ?? problem.atMs ?? null,
						status: rawAttr.status,
						...(nonemptyString(rawAttr.errorKind)
							? { errorKind: nonemptyString(rawAttr.errorKind)! }
							: {}),
						directAttempt: hintRung === 0 && event.outcome !== "surrendered",
						hintRung,
						confidence: null,
						sourceKind: "practice",
						ledgerRecorded: false,
						origin: "transcript",
						modelOwner: {
							provider: call.provider,
							model: call.model,
							role: call.role,
							messageId: call.messageId,
							messageIndex: call.messageIndex,
						},
					};
					evidenceByKey.set(key, item);
				}
			}
		}

		// 4. Measured, submitted practice timing rows.
		const timingRows = chatInput.timing ?? [];
		for (const row of timingRows) {
			totals.timingRows++;
			if (row.submitted !== true) continue;
			totals.timingRowsSubmitted++;
			const problem = problemByCallId.get(row.problemCallId);
			if (!problem) {
				totals.timingRowsUnmatched++;
				continue;
			}
			const poseOwner =
				index.callByPosition.get(poseKey(problem)) ??
				(problem.callId ? index.callById.get(problem.callId) ?? null : null);
			if (!poseOwner) {
				totals.timingRowsUnmatched++;
				continue;
			}
			const active =
				typeof row.activeMs === "number" && Number.isFinite(row.activeMs) && row.activeMs >= 0
					? row.activeMs
					: null;
			const outcome = outcomeByPose.get(poseKey(problem));
			totals.timingRowsMatched++;
			timedObservations.push({
				courseId: index.courseId,
				owner: {
					provider: poseOwner.provider,
					model: poseOwner.model,
					role: poseOwner.role,
					messageId: poseOwner.messageId,
					messageIndex: poseOwner.messageIndex,
				},
				activeMs: active,
				outcome: classifyTimedOutcome(outcome),
			});
		}
	}

	// 5. Merge ledger evidence by occurrence identity. Transcript rows win on
	//    identity; ledger-only rows still contribute follow-up/recurrence
	//    evidence. Duplicate ledger eventIds are ignored.
	const ledgerEntries: Array<{
		event: EpistemicEvent;
		courseId: string | null;
		nodeId: string;
		parsed: { chatId: string; callId: string } | null;
		owner: AssistantOwner | null;
	}> = [];
	const seenLedgerIds = new Set<string>();
	for (const event of input.events) {
		if (!ledgerEventAllowed(event)) {
			totals.ledgerEventsIgnored++;
			continue;
		}
		if (seenLedgerIds.has(event.eventId)) {
			totals.ledgerEventsIgnored++;
			continue;
		}
		seenLedgerIds.add(event.eventId);
		const courseId = nonemptyString(event.courseId);
		const nodeId = nonemptyString(event.nodeId);
		if (!nodeId) {
			totals.ledgerEventsIgnored++;
			continue;
		}
		const parsed = splitLedgerEventId(event.eventId, nodeId);
		const chatIndex = parsed ? indexesById.get(parsed.chatId) : undefined;
		const owner = ledgerEventOwner(event, chatIndex, parsed);
		ledgerEntries.push({ event, courseId, nodeId, parsed, owner });
	}

	// Exact chatId + toolCallId + compatible course + sourceKind teach_check
	// joins a transcript quiz to its canonical ledger node. Missing course on
	// either side is compatible; two explicit differing courses are rejected.
	const courseCompatible = (a: string | null, b: string | null): boolean =>
		a === null || b === null || a === b;
	const ledgerEntryStatus = new Map<number, "linked" | "ignored">();
	const teachCheckGroups = new Map<string, number[]>();
	for (const [entryIndex, entry] of ledgerEntries.entries()) {
		if (entry.event.sourceKind !== "teach_check" || !entry.parsed) continue;
		const sourceKey = `${entry.parsed.chatId}\u0000${entry.parsed.callId}`;
		const source = transcriptQuizSources.get(sourceKey);
		if (!source) continue;
		if (!courseCompatible(source.courseId, entry.courseId)) continue;
		if (source.explicitGraphNodeId && source.explicitGraphNodeId !== entry.nodeId) continue;
		const list = teachCheckGroups.get(sourceKey);
		if (list) list.push(entryIndex);
		else teachCheckGroups.set(sourceKey, [entryIndex]);
	}
	for (const [sourceKey, indexes] of teachCheckGroups.entries()) {
		const source = transcriptQuizSources.get(sourceKey)!;
		const distinctNodes = new Set(indexes.map((index) => ledgerEntries[index]!.nodeId));
		if (distinctNodes.size !== 1) {
			// Conflicting duplicate ledger rows for one quiz source: reject all
			// instead of choosing a target or double-counting the occurrence.
			for (const index of indexes) ledgerEntryStatus.set(index, "ignored");
			continue;
		}
		const [chosenIndex, ...duplicates] = indexes;
		const chosen = ledgerEntries[chosenIndex!]!;
		const item = source.item;
		const nextBaseEventId = `${source.recordId}:${source.callId}:${chosen.nodeId}`;
		const nextKey = `${source.courseId ?? ""}\u0000${nextBaseEventId}`;
		if (item.key !== nextKey || item.nodeId !== chosen.nodeId) {
			const collision = evidenceByKey.get(nextKey);
			if (collision && collision !== item) {
				ledgerEntryStatus.set(chosenIndex!, "ignored");
				for (const index of duplicates) ledgerEntryStatus.set(index, "ignored");
				continue;
			}
			evidenceByKey.delete(item.key);
			item.nodeId = chosen.nodeId;
			item.baseEventId = nextBaseEventId;
			item.key = nextKey;
			evidenceByKey.set(nextKey, item);
		}
		item.ledgerRecorded = true;
		item.origin = "both";
		const confidence = normalizeTeacherConfidence(chosen.event.confidence, "auto");
		if (item.confidence === null && confidence !== null) item.confidence = confidence;
		ledgerEntryStatus.set(chosenIndex!, "linked");
		for (const index of duplicates) ledgerEntryStatus.set(index, "ignored");
	}

	for (const [entryIndex, entry] of ledgerEntries.entries()) {
		const status = ledgerEntryStatus.get(entryIndex);
		if (status === "linked") {
			totals.ledgerEventsUsed++;
			continue;
		}
		if (status === "ignored") {
			totals.ledgerEventsIgnored++;
			continue;
		}
		const { event, courseId, nodeId, owner } = entry;
		const key = `${courseId ?? ""}\u0000${event.eventId}`;
		const existing = evidenceByKey.get(key);
		const confidence = normalizeTeacherConfidence(event.confidence, "auto");
		if (existing && !existing.gradedQuiz) {
			existing.ledgerRecorded = true;
			existing.origin = "both";
			if (existing.confidence === null && confidence !== null) existing.confidence = confidence;
			totals.ledgerEventsUsed++;
			continue;
		}
		let itemKey = key;
		let suffix = 0;
		while (evidenceByKey.has(itemKey)) {
			suffix++;
			itemKey = `${key}\u0000${event.sourceKind}\u0000${suffix}`;
		}
		const item: EvidenceItem = {
			key: itemKey,
			baseEventId: event.eventId,
			occurrenceId: ledgerOccurrenceId(event.eventId, nodeId, entry.parsed),
			courseId,
			nodeId,
			timestampMs: parseTimestampMs(event.timestamp),
			status: event.status,
			...(nonemptyString(event.errorKind) ? { errorKind: nonemptyString(event.errorKind)! } : {}),
			directAttempt: event.directAttempt === true,
			hintRung:
				typeof event.hintRung === "number" && Number.isFinite(event.hintRung)
					? event.hintRung
					: 0,
			confidence,
			sourceKind: event.sourceKind,
			ledgerRecorded: true,
			origin: "ledger",
			modelOwner: owner,
		};
		evidenceByKey.set(itemKey, item);
		totals.ledgerEventsUsed++;
		totals.ledgerOnlyEvidence++;
	}

	const allEvidence = [...evidenceByKey.values()].sort((a, b) => {
		const at = a.timestampMs ?? Number.POSITIVE_INFINITY;
		const bt = b.timestampMs ?? Number.POSITIVE_INFINITY;
		if (at !== bt) return at - bt;
		return a.baseEventId < b.baseEventId ? -1 : a.baseEventId > b.baseEventId ? 1 : 0;
	});
	totals.evidenceOccurrences = allEvidence.length;
	for (const item of allEvidence) {
		if (!item.modelOwner) totals.unattributedEvidence++;
		if (item.gradedQuiz && item.ledgerRecorded) totals.ledgerRecordedQuizzes++;
	}
	const evidenceByCourseNode = new Map<string, EvidenceItem[]>();
	const evidenceByCourseOccurrence = new Map<string, EvidenceItem[]>();
	for (const item of allEvidence) {
		const key = courseNodeKey(item.courseId, item.nodeId);
		const list = evidenceByCourseNode.get(key);
		if (list) list.push(item);
		else evidenceByCourseNode.set(key, [item]);
		const occurrenceKey = courseOccurrenceKey(item.courseId, item.occurrenceId);
		const occurrenceList = evidenceByCourseOccurrence.get(occurrenceKey);
		if (occurrenceList) occurrenceList.push(item);
		else evidenceByCourseOccurrence.set(occurrenceKey, [item]);
	}

	// 6. Group by actual assistant model/provider, role, and explicit course.
	const groups = new Map<string, GroupAccumulator>();
	for (const item of allEvidence) {
		if (!item.modelOwner) continue;
		const acc = ensureGroup(groups, item.modelOwner, item.courseId);
		if (acc.evidenceKeys.has(item.key)) continue;
		acc.evidenceKeys.add(item.key);
		acc.evidenceItems.push(item);
		if (item.gradedQuiz) acc.quizItems.push(item);
	}
	for (const observation of latencyObservations) {
		if (!observation.owner) continue;
		const acc = ensureGroup(groups, observation.owner, observation.courseId);
		if (observation.valueMs === null) acc.latencyMissing++;
		else acc.latencyValues.push(observation.valueMs);
	}
	for (const observation of timedObservations) {
		if (!observation.owner) continue;
		const acc = ensureGroup(groups, observation.owner, observation.courseId);
		acc.timed.push(observation);
	}

	const finalized = [...groups.values()].map((acc) =>
		finalizeGroup(acc, evidenceByCourseNode, evidenceByCourseOccurrence, minSample),
	);
	const priority = (group: ModelEffectivenessGroup): number =>
		group.samples.evidence +
		group.samples.gradedTeachingQuiz +
		group.samples.latency +
		group.samples.timedProblems +
		group.samples.followUp24h +
		group.samples.followUp7d +
		group.samples.highConfidenceErrorRecurrence;
	finalized.sort((a, b) => {
		const diff = priority(b) - priority(a);
		if (diff !== 0) return diff;
		for (const field of ["provider", "model", "role", "courseId"] as const) {
			const av = a[field] ?? "";
			const bv = b[field] ?? "";
			if (av !== bv) return av < bv ? -1 : 1;
		}
		return 0;
	});
	totals.groupsBeforeLimit = finalized.length;
	totals.truncatedGroups = Math.max(0, finalized.length - maxGroups);
	const returned = finalized.slice(0, maxGroups);

	const skippedChats = Math.max(0, Math.floor(input.coverage?.skippedChats ?? 0));
	const skippedEvents = Math.max(0, Math.floor(input.coverage?.skippedEvents ?? 0));
	const timingErrors = Math.max(0, Math.floor(input.coverage?.timingErrors ?? 0));
	return {
		minSampleSize: minSample,
		maxGroups,
		groups: returned,
		totals,
		coverage: {
			skippedChats,
			skippedEvents,
			timingErrors,
			complete: skippedChats === 0 && skippedEvents === 0 && timingErrors === 0,
		},
		limitations: [...MODEL_EFFECTIVENESS_LIMITATIONS],
	};
}
