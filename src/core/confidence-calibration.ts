/**
 * Confidence calibration and honest session evidence.
 *
 * Pure, local, and derived only from submitted GRADED quiz records. Ask and
 * explain answers are never recorded or ranked here; "I don't know" is kept
 * as a recorded check without inventing a confidence value. No model calls,
 * no persistence, no wall-clock duration inference.
 */
import type { QuestionAnswerData } from "./question-core.ts";
import { QUESTION_TOOLS, toolQuestionKind } from "./pending.ts";

/** The confidence threshold that separates "confident" from "unsure". */
export const CONFIDENT_THRESHOLD = 70;

export type CalibrationKind = "confident-right" | "unsure-right" | "confident-miss" | "caught-gap";
export type CalibrationTone = "aligned" | "underconfident" | "overconfident" | "aware";

export interface CalibrationReading {
	kind: CalibrationKind;
	/** Concise, non-shaming reading for one recorded answer. */
	label: string;
	correct: boolean;
	confidence: number;
	confident: boolean;
	tone: CalibrationTone;
}

/** One graded submitted quiz outcome from the local session. */
export interface GradedQuizOutcome {
	key: string;
	questionText: string;
	correct: boolean;
	dontKnow: boolean;
	confidence: number | null;
	answeredAt?: string;
}

export interface ConfidenceCalibration {
	/** All graded submitted checks (including "I don't know" as a miss). */
	checks: number;
	correct: number;
	misses: number;
	/** Checks answered "I don't know" (a subset of misses, no confidence). */
	notKnown: number;
	withConfidence: number;
	confidentRight: number;
	confidentMisses: number;
	unsureButRight: number;
	caughtGaps: number;
	/** Confident misses in the session, highest confidence first. */
	highConfidenceMisses: ReadonlyArray<GradedQuizOutcome & { confidence: number }>;
}

function validConfidence(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	if (value < 0 || value > 100) return null;
	return Math.round(value);
}

/** Read one graded quiz answer into evidence, or null when it is ungraded
 *  (ask/explain, dismissed) or carries no recorded verdict. */
export function readGradedOutcome(answer: QuestionAnswerData, key: string): GradedQuizOutcome | null {
	if (!answer || answer.kind !== "quiz" || answer.dismissed === true) return null;
	if (typeof answer.correct !== "boolean") return null;
	const dontKnow = answer.dontKnow === true;
	const correct = !dontKnow && answer.correct === true;
	const confidence = dontKnow ? null : validConfidence(answer.confidence);
	const questionText = typeof answer.questionText === "string" ? answer.questionText : "";
	return {
		key,
		questionText,
		correct,
		dontKnow,
		confidence,
		...(typeof answer.answeredAt === "string" && answer.answeredAt ? { answeredAt: answer.answeredAt } : {}),
	};
}

/** Collect only graded quiz outcomes from a list of local answer records. */
export function gradedOutcomesFromAnswers(answers: ReadonlyArray<QuestionAnswerData>): GradedQuizOutcome[] {
	const outcomes: GradedQuizOutcome[] = [];
	for (const [index, answer] of answers.entries()) {
		const outcome = readGradedOutcome(answer, `answer:${index}`);
		if (outcome) outcomes.push(outcome);
	}
	return outcomes;
}

/** Minimal structural view-message slice used to gather submitted answers. */
export interface GradedQuizViewPart {
	type: string;
	state?: string;
	pluginQuestion?: unknown;
	output?: unknown;
	sourceMessageId?: string;
	sourceContentIndex?: number;
	toolCallId?: string;
}
export interface GradedQuizViewMessage {
	id: string;
	parts: ReadonlyArray<GradedQuizViewPart>;
}

/** Gather submitted native graded quiz answers from the projected transcript.
 *  One record per occurrence; plugin question annotations, ungraded kinds,
 *  dismissal, pending calls, and compaction summaries never count. */
export function gradedQuizAnswersFromView(
	messages: ReadonlyArray<GradedQuizViewMessage>,
): QuestionAnswerData[] {
	const answers: QuestionAnswerData[] = [];
	const seen = new Set<string>();
	for (const message of messages) {
		for (const [partIndex, part] of message.parts.entries()) {
			if (part.pluginQuestion || part.state !== "output-available") continue;
			if (!part.type.startsWith("tool-")) continue;
			const tool = part.type.slice("tool-".length);
			if (!(QUESTION_TOOLS as readonly string[]).includes(tool)) continue;
			if (toolQuestionKind(tool) !== "quiz") continue;
			const occurrence = `${part.sourceMessageId ?? message.id}:${part.sourceContentIndex ?? partIndex}:${part.toolCallId ?? ""}`;
			if (seen.has(occurrence)) continue;
			const output = part.output;
			if (!output || typeof output !== "object") continue;
			const answer = output as QuestionAnswerData;
			if (!readGradedOutcome(answer, occurrence)) continue;
			seen.add(occurrence);
			answers.push(answer);
		}
	}
	return answers;
}

/** Plain calibration reading for one recorded verdict + confidence. */
export function calibrationFor(
	correct: boolean,
	confidence: number | null | undefined,
): CalibrationReading | null {
	const value = validConfidence(confidence);
	if (value === null) return null;
	const confident = value >= CONFIDENT_THRESHOLD;
	if (correct) {
		return confident
			? { kind: "confident-right", label: "Confident, correct", correct, confidence: value, confident, tone: "aligned" }
			: { kind: "unsure-right", label: "Unsure, correct", correct, confidence: value, confident, tone: "underconfident" };
	}
	return confident
		? { kind: "confident-miss", label: "Confident, incorrect", correct, confidence: value, confident, tone: "overconfident" }
		: { kind: "caught-gap", label: "Unsure, incorrect", correct, confidence: value, confident, tone: "aware" };
}

/** Summarize graded outcomes without ranking ungraded work or inventing time. */
export function summarizeConfidenceCalibration(
	outcomes: ReadonlyArray<GradedQuizOutcome>,
): ConfidenceCalibration {
	let correct = 0;
	let misses = 0;
	let notKnown = 0;
	let withConfidence = 0;
	let confidentRight = 0;
	let confidentMisses = 0;
	let unsureButRight = 0;
	let caughtGaps = 0;
	const highConfidenceMisses: Array<{ outcome: GradedQuizOutcome & { confidence: number }; index: number }> = [];
	for (const [index, outcome] of outcomes.entries()) {
		if (outcome.correct) correct++;
		else misses++;
		if (outcome.dontKnow) notKnown++;
		if (outcome.confidence === null) continue;
		withConfidence++;
		const confident = outcome.confidence >= CONFIDENT_THRESHOLD;
		if (outcome.correct) {
			if (confident) confidentRight++;
			else unsureButRight++;
			continue;
		}
		if (outcome.dontKnow) continue;
		if (confident) {
			confidentMisses++;
			highConfidenceMisses.push({
				outcome: { ...outcome, confidence: outcome.confidence },
				index,
			});
		} else {
			caughtGaps++;
		}
	}
	highConfidenceMisses.sort((a, b) =>
		b.outcome.confidence - a.outcome.confidence || a.index - b.index,
	);
	return {
		checks: outcomes.length,
		correct,
		misses,
		notKnown,
		withConfidence,
		confidentRight,
		confidentMisses,
		unsureButRight,
		caughtGaps,
		highConfidenceMisses: highConfidenceMisses.map((entry) => entry.outcome),
	};
}

/** Summarize raw local answer records. */
export function summarizeAnswerRecords(answers: ReadonlyArray<QuestionAnswerData>): ConfidenceCalibration {
	return summarizeConfidenceCalibration(gradedOutcomesFromAnswers(answers));
}

function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`;
}

/** One-line session evidence copy; null when no graded answers exist. */
export function formatSessionEvidenceSummary(summary: ConfidenceCalibration): string | null {
	if (summary.checks === 0) return null;
	const parts = [plural(summary.checks, "check", "checks")];
	if (summary.confidentMisses > 0) {
		parts.push(plural(summary.confidentMisses, "confident miss", "confident misses"));
	}
	if (summary.unsureButRight > 0) parts.push(`${summary.unsureButRight} unsure but right`);
	if (summary.caughtGaps > 0) {
		parts.push(plural(summary.caughtGaps, "unsure miss", "unsure misses"));
	}
	return `Evidence from this session: ${parts.join(" · ")}`;
}
