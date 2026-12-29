/**
 * Section-end reading summary verification (Cognitive Harness 2.0, §8).
 *
 * Compares a learner's section-end summary against L1 materialized chapter
 * propositions and their `regime` applicability conditions, returning:
 *  - omitted premises (missing propositions or missing `regime` conditions)
 *  - uncertain / weak nodes needing reinforcement
 *  - structured `EpistemicEvent` suggestions (`sourceKind: "section_summary"`)
 *
 * Hexagonal rule: `src/agent/**` never imports `src/server` or `src/store`.
 */

import type {
	AttributionStatus,
	EpistemicEvent,
	EpistemicTier,
	ErrorKind,
} from "../../core/contracts/epistemic.ts";
import type { NodeBearer, SurfaceTerm } from "../../core/contracts/hypergraph.ts";
import { tokenizeMultilingual } from "../../core/search/tokenize.ts";

export interface SectionReadingProposition {
	id?: string;
	nodeId?: string;
	name: string;
	statement: string;
	regime?: ReadonlyArray<string>;
	bearer?: NodeBearer;
	corePolarity?: string;
	courseId?: string;
	courseIds?: ReadonlyArray<string>;
	surfaceTerms?: ReadonlyArray<SurfaceTerm>;
	aliases?: ReadonlyArray<string>;
	isPrerequisite?: boolean;
}

export interface OmittedPremiseFinding {
	nodeId: string;
	name: string;
	statement: string;
	missingRegimes: string[];
	reason: string;
}

export interface UncertainNodeFinding {
	nodeId: string;
	name: string;
	reason: string;
	suggestedAction: string;
}

export interface SectionSummaryEvaluatorOutput {
	coveredNodeIds?: ReadonlyArray<string>;
	omittedPremises?: ReadonlyArray<{
		nodeId: string;
		missingRegimes?: ReadonlyArray<string>;
		reason: string;
	}>;
	uncertainNodes?: ReadonlyArray<{
		nodeId: string;
		reason: string;
		suggestedAction?: string;
	}>;
	regimeViolations?: ReadonlyArray<{
		nodeId: string;
		regimeTag?: string;
		reason: string;
	}>;
	summaryFeedback?: string;
	suggestedEvents?: ReadonlyArray<Partial<EpistemicEvent> & { nodeId: string }>;
}

export type SectionSummaryEvaluateFn = (input: {
	sectionTitle: string;
	learnerSummary: string;
	chapterPropositions: ReadonlyArray<SectionReadingProposition>;
}) => Promise<SectionSummaryEvaluatorOutput> | SectionSummaryEvaluatorOutput;

export interface EvaluateSectionReadingSummaryInput {
	sectionTitle: string;
	learnerSummary: string;
	chapterPropositions: ReadonlyArray<SectionReadingProposition>;
	chapterId?: string;
	courseId?: string;
	nowIso?: string;
	evaluateFn?: SectionSummaryEvaluateFn;
}

export interface SectionReadingEvaluationResult {
	sectionTitle: string;
	coveredNodeIds: string[];
	omittedPremises: OmittedPremiseFinding[];
	uncertainNodes: UncertainNodeFinding[];
	suggestedEvents: EpistemicEvent[];
	summaryFeedback: string;
}

function resolvePropNodeId(prop: SectionReadingProposition): string {
	return (prop.nodeId ?? prop.id ?? "").trim();
}

function resolveCourseId(
	prop: SectionReadingProposition,
	fallbackCourseId?: string,
): string | undefined {
	if (prop.courseId) return prop.courseId;
	if (prop.courseIds && prop.courseIds.length > 0) return prop.courseIds[0];
	return fallbackCourseId;
}

function hasCjk(text: string): boolean {
	return /[\u4e00-\u9fff]/.test(text);
}

function cjkBigrams(text: string): Set<string> {
	const chars = text.replace(/[^\u4e00-\u9fff]+/g, "");
	const out = new Set<string>();
	for (let i = 0; i < chars.length - 1; i++) {
		out.add(chars.slice(i, i + 2));
	}
	return out;
}

function buildDeterministicEvaluation(
	sectionTitle: string,
	learnerSummary: string,
	propositions: ReadonlyArray<SectionReadingProposition>,
): SectionSummaryEvaluatorOutput {
	const summaryTokens = new Set(tokenizeMultilingual(learnerSummary));
	const lowerSummary = learnerSummary.toLowerCase();
	const summaryIsCjk = hasCjk(learnerSummary);
	const summaryBigrams = summaryIsCjk ? cjkBigrams(learnerSummary) : new Set<string>();
	const uncertaintyCue =
		/not sure|unsure|uncertain|confused|maybe|guess|不清楚|不确定|拿不准|忘了|好像/i.test(
			learnerSummary,
		);

	const coveredNodeIds: string[] = [];
	const omittedPremises: Array<{
		nodeId: string;
		missingRegimes?: string[];
		reason: string;
	}> = [];
	const uncertainNodes: Array<{
		nodeId: string;
		reason: string;
		suggestedAction: string;
	}> = [];
	const regimeViolations: Array<{
		nodeId: string;
		regimeTag?: string;
		reason: string;
	}> = [];

	for (const prop of propositions) {
		const nodeId = resolvePropNodeId(prop);
		if (!nodeId) continue;

		const aliasTexts = [
			...(prop.aliases ?? []),
			...(prop.surfaceTerms ?? []).map((s) => s.term),
		];
		const propText = [prop.name, prop.statement, ...aliasTexts].join(" ");
		const propTokens = tokenizeMultilingual(propText).filter((t) => t.length >= 2);
		const overlapCount = propTokens.filter((t) => summaryTokens.has(t)).length;
		const overlapRatio = propTokens.length > 0 ? overlapCount / propTokens.length : 0;

		const surfaceHit = aliasTexts.some((term) => {
			const clean = term.trim().toLowerCase();
			if (clean.length < 2) return false;
			if (lowerSummary.includes(clean)) return true;
			if (summaryIsCjk && hasCjk(clean)) {
				const grams = cjkBigrams(clean);
				if (grams.size === 0) return false;
				let hit = 0;
				for (const g of grams) if (summaryBigrams.has(g)) hit++;
				return hit >= Math.min(2, grams.size);
			}
			return false;
		});

		const mentioned =
			surfaceHit ||
			overlapCount >= 2 ||
			overlapRatio >= 0.25 ||
			lowerSummary.includes(prop.name.toLowerCase());

		if (!mentioned) {
			omittedPremises.push({
				nodeId,
				missingRegimes: [...(prop.regime ?? [])],
				reason: `Summary omitted proposition "${prop.name}".`,
			});
			continue;
		}

		const regimes = prop.regime ?? [];
		const missingRegimes = regimes.filter((reg) => {
			// Deterministic lexical matching cannot fairly grade English-only regime
			// strings against a Chinese summary — leave cross-lingual regime checks to LLM.
			if (summaryIsCjk && !hasCjk(reg)) return false;
			const regTokens = tokenizeMultilingual(reg.replace(/_/g, " ")).filter(
				(t) => t.length >= 2,
			);
			return regTokens.length > 0 && !regTokens.some((t) => summaryTokens.has(t));
		});

		if (missingRegimes.length > 0) {
			regimeViolations.push({
				nodeId,
				regimeTag: missingRegimes[0],
				reason: `Mentioned "${prop.name}" without specifying applicability regime (${missingRegimes.join(", ")}).`,
			});
			omittedPremises.push({
				nodeId,
				missingRegimes,
				reason: `Applicability condition(s) omitted: ${missingRegimes.join(", ")}.`,
			});
			uncertainNodes.push({
				nodeId,
				reason: `Boundary regime (${missingRegimes.join(", ")}) not stated cleanly.`,
				suggestedAction: `Clarify when "${prop.name}" holds vs. fails.`,
			});
			continue;
		}

		if (uncertaintyCue) {
			uncertainNodes.push({
				nodeId,
				reason: "Learner summary indicates uncertainty around this proposition.",
				suggestedAction: `Run quick verification check on "${prop.name}".`,
			});
		}
		coveredNodeIds.push(nodeId);
	}

	return {
		coveredNodeIds,
		omittedPremises,
		uncertainNodes,
		regimeViolations,
		summaryFeedback:
			omittedPremises.length === 0 && uncertainNodes.length === 0
				? `Section "${sectionTitle}" summary covers all extracted propositions and regimes.`
				: `Section "${sectionTitle}" summary has ${omittedPremises.length} omitted premise/regime gap(s) and ${uncertainNodes.length} uncertain node(s).`,
	};
}

/**
 * Evaluates a learner's section-end reading summary against L1 extracted
 * propositions and `regime` constraints, returning omitted premises, uncertain
 * nodes to reinforce, and idempotent `section_summary` `EpistemicEvent` proposals.
 */
export async function evaluateSectionReadingSummary(
	input: EvaluateSectionReadingSummaryInput,
): Promise<SectionReadingEvaluationResult> {
	const trimmedSummary = input.learnerSummary.trim();
	if (!trimmedSummary) {
		throw new Error("learnerSummary must be non-empty");
	}

	const timestamp = input.nowIso ?? new Date().toISOString();
	const scopeTag = input.chapterId ?? "section";
	const propById = new Map<string, SectionReadingProposition>();
	for (const prop of input.chapterPropositions) {
		const id = resolvePropNodeId(prop);
		if (id) propById.set(id, prop);
	}

	const rawEval = input.evaluateFn
		? await input.evaluateFn({
				sectionTitle: input.sectionTitle,
				learnerSummary: trimmedSummary,
				chapterPropositions: input.chapterPropositions,
			})
		: buildDeterministicEvaluation(
				input.sectionTitle,
				trimmedSummary,
				input.chapterPropositions,
			);

	const omittedPremises: OmittedPremiseFinding[] = [];
	const omittedById = new Set<string>();
	for (const item of rawEval.omittedPremises ?? []) {
		const prop = propById.get(item.nodeId);
		if (!prop || omittedById.has(item.nodeId)) continue;
		omittedById.add(item.nodeId);
		omittedPremises.push({
			nodeId: item.nodeId,
			name: prop.name,
			statement: prop.statement,
			missingRegimes: [
				...(item.missingRegimes ?? (prop.regime ? [...prop.regime] : [])),
			],
			reason: item.reason,
		});
	}

	const uncertainNodes: UncertainNodeFinding[] = [];
	const uncertainById = new Set<string>();
	for (const item of rawEval.uncertainNodes ?? []) {
		const prop = propById.get(item.nodeId);
		if (!prop || uncertainById.has(item.nodeId)) continue;
		uncertainById.add(item.nodeId);
		uncertainNodes.push({
			nodeId: item.nodeId,
			name: prop.name,
			reason: item.reason,
			suggestedAction:
				item.suggestedAction ??
				`Reinforce "${prop.name}" with a targeted practice or regime check.`,
		});
	}

	const regimeViolatedById = new Map<string, { regimeTag?: string; reason: string }>();
	for (const rv of rawEval.regimeViolations ?? []) {
		if (propById.has(rv.nodeId) && !regimeViolatedById.has(rv.nodeId)) {
			regimeViolatedById.set(rv.nodeId, {
				regimeTag: rv.regimeTag,
				reason: rv.reason,
			});
		}
	}

	const coveredNodeIds: string[] = [];
	for (const id of rawEval.coveredNodeIds ?? []) {
		if (propById.has(id) && !coveredNodeIds.includes(id) && !regimeViolatedById.has(id)) {
			coveredNodeIds.push(id);
		}
	}

	const suggestedEvents: EpistemicEvent[] = [];
	const seenEventNodeIds = new Set<string>();

	const pushEvent = (
		nodeId: string,
		status: AttributionStatus,
		options: {
			errorKind?: ErrorKind;
			tierEvaluated?: EpistemicTier;
			regimeTag?: string;
			misconceptionTag?: string;
			directAttempt?: boolean;
			hintRung?: 0 | 1 | 2 | 3 | 4 | 5;
			eventId?: string;
		} = {},
	) => {
		if (seenEventNodeIds.has(nodeId)) return;
		const prop = propById.get(nodeId);
		if (!prop) return;
		seenEventNodeIds.add(nodeId);
		const courseId = resolveCourseId(prop, input.courseId);
		suggestedEvents.push({
			eventId:
				options.eventId ?? `section_summary:${scopeTag}:${nodeId}:${timestamp}`,
			timestamp,
			...(courseId ? { courseId } : {}),
			sourceKind: "section_summary",
			nodeId,
			status,
			...(options.errorKind ? { errorKind: options.errorKind } : {}),
			tierEvaluated: options.tierEvaluated ?? 1,
			directAttempt: options.directAttempt ?? true,
			hintRung: options.hintRung ?? 0,
			...(options.regimeTag ? { regimeTag: options.regimeTag } : {}),
			...(options.misconceptionTag
				? { misconceptionTag: options.misconceptionTag }
				: {}),
		});
	};

	if (rawEval.suggestedEvents && rawEval.suggestedEvents.length > 0) {
		for (const ev of rawEval.suggestedEvents) {
			if (!propById.has(ev.nodeId)) continue;
			pushEvent(ev.nodeId, ev.status ?? "demonstrated", {
				errorKind: ev.errorKind,
				tierEvaluated: ev.tierEvaluated,
				regimeTag: ev.regimeTag,
				misconceptionTag: ev.misconceptionTag,
				directAttempt: ev.directAttempt,
				hintRung: ev.hintRung,
				eventId: ev.eventId,
			});
		}
	}

	// Emit explicit regime violations first, then covered nodes so an LLM-verified
	// covered node is never overwritten into `failed: cue_miss` by generic omitted/uncertain notes.
	for (const [nodeId, rv] of regimeViolatedById.entries()) {
		pushEvent(nodeId, "bypassed", {
			errorKind: "regime_bypassed",
			tierEvaluated: 1,
			regimeTag: rv.regimeTag,
			misconceptionTag: "regime_bypassed",
		});
	}

	for (const coveredId of coveredNodeIds) {
		const prop = propById.get(coveredId)!;
		const regimeTag = prop.regime?.[0];
		pushEvent(coveredId, "demonstrated", {
			tierEvaluated: regimeTag ? 2 : 1,
			...(regimeTag ? { regimeTag } : {}),
		});
	}

	for (const omitted of omittedPremises) {
		if (omitted.missingRegimes.length > 0 && !regimeViolatedById.has(omitted.nodeId)) {
			const coveredInRaw = (rawEval.coveredNodeIds ?? []).includes(omitted.nodeId);
			if (coveredInRaw) {
				pushEvent(omitted.nodeId, "bypassed", {
					errorKind: "regime_bypassed",
					tierEvaluated: 1,
					regimeTag: omitted.missingRegimes[0],
					misconceptionTag: "regime_bypassed",
				});
				continue;
			}
		}
		pushEvent(omitted.nodeId, "failed", {
			errorKind: "cue_miss",
			tierEvaluated: 1,
		});
	}

	for (const uncertain of uncertainNodes) {
		pushEvent(uncertain.nodeId, "slipped", {
			errorKind: "structural",
			tierEvaluated: 1,
			hintRung: 1,
		});
	}

	const summaryFeedback =
		rawEval.summaryFeedback?.trim() ||
		`Evaluated "${input.sectionTitle}": ${coveredNodeIds.length} covered, ${omittedPremises.length} omitted/regime gap(s), ${uncertainNodes.length} uncertain node(s).`;

	return {
		sectionTitle: input.sectionTitle,
		coveredNodeIds,
		omittedPremises,
		uncertainNodes,
		suggestedEvents,
		summaryFeedback,
	};
}
