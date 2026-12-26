/**
 * Phase 5 teaching-rule ledger (docs/context-optimization-plan.md §10).
 *
 * The source prompt fragments remain the single source of truth and are never
 * rewritten here. The ledger indexes every instructional line in the fixed
 * migration/conflict-check order, records its traceable location and metadata,
 * validates source digests and explicit conflict records, and applies only
 * narrowly scoped Practice capability gates. Tool-dependent rules still use
 * the existing Phase 2 `applyToolGuidance` path. Enabled user overrides stay
 * verbatim and are never filtered, merged or duplicated.
 *
 * Opt-in first: LH_CONTEXT_RULES=1. Absent/other values keep the existing
 * composition path. A per-rule fallback is available via
 * LH_CONTEXT_RULES_FALLBACK (comma-separated rule ids) or the `fallbackRuleIds`
 * option; source integrity or unresolved-conflict failures fall back to the
 * original composition with a fixed-enum manifest reason.
 */

import { createHash } from "node:crypto";
import type { PromptAgent, PromptSegmentInfo } from "../core/prompt-segments.ts";
import {
	SAVED_SESSION_EVIDENCE_SEGMENT,
	effectivePromptSegments,
	readPromptSourceSegment,
} from "./prompt-segments.ts";
import { applyToolGuidance, toolGuidanceEnabled } from "./tool-guidance.ts";

export const PROMPT_RULES_ENV = "LH_CONTEXT_RULES";
export const PROMPT_RULES_FALLBACK_ENV = "LH_CONTEXT_RULES_FALLBACK";
export const RULE_LEDGER_VERSION = "phase5-rules-v1";

/** Fixed migration and conflict-check order. Never sort this list. */
export const RULE_FILE_ORDER = [
	"teacher/40-jobs.md",
	"teacher/50-demos.md",
	"teacher/55-images.md",
	"shared/40-formatting.md",
	"shared/20-question-tools.md",
	"teacher/10-planning.md",
	"teacher/28-predictions.md",
	"teacher/20-teaching.md",
	"teacher/05-method.md",
	"practice/10-doctrine.md",
] as const;

export type RuleSourceFile = (typeof RULE_FILE_ORDER)[number];

/** Source digests pin original positions; a drifted source falls back safely. */
export const RULE_SOURCE_DIGESTS: Readonly<Record<RuleSourceFile, string>> = Object.freeze({
	"teacher/40-jobs.md": "24e9feb8d710cde69e316762683cd9347ebd01bfc0ee31ee8efdabe1294213cc",
	"teacher/50-demos.md": "b61c71dd7cde7ab2be0b3af3ff8901d5e7fd4913aca892951bb9a26c79558eaf",
	"teacher/55-images.md": "65a7f02069f50d30a15df6ddcdcd9d6e3cf650907ad353619346d3dbb81be94e",
	"shared/40-formatting.md": "361bd910b55daaf1187f869346d309fc61b79d4572a38b49ea70ee0a72751332",
	"shared/20-question-tools.md": "e30744303d4c737d7376fb85d9278119374e82c323515fa8759ec7d3dffcbdba",
	"teacher/10-planning.md": "a026d9840cacc35de4cbfa85122e62ffb9747e42c07c8c1e2ad3a9e1b024e8e7",
	"teacher/28-predictions.md": "f44f6fc9d04053a0815984ca834c12a27ac2c8438b49b9ce9f1c0d243c4fff89",
	"teacher/20-teaching.md": "f9d5c702acb8f09ed5ed6293a13fed27bef09eba5d879609d559adfd71025d0f",
	"teacher/05-method.md": "7ff091e5c8a752aa54249c51ebbc31fdb1f07df52f61e7653f94300242517b07",
	"practice/10-doctrine.md": "d3724c845191db254227ee26ada5ea8cbb3b916d3ce2cb01d2a5bafbd71dbaaf",
});

export function promptRulesEnabled(): boolean {
	return process.env[PROMPT_RULES_ENV] === "1";
}

export type PromptRuleCategory =
	| "method_philosophy"
	| "teaching_motivation"
	| "unconditional_truth_axiom"
	| "teaching_pacing"
	| "safety"
	| "verification"
	| "stop_condition"
	| "tool_guidance"
	| "practice_doctrine"
	| "practice_gate"
	| "question_craft"
	| "formatting"
	| "planning"
	| "evidence";

export type PracticeGateKind = "chapter_probe" | "timed_budget" | "grouped_block" | "lab_probe";

export type RuleTrigger =
	| { kind: "always" }
	| { kind: "tool_available"; tools: readonly string[] }
	| { kind: "practice_gate"; gate: PracticeGateKind }
	| { kind: "practice_gate_any"; gates: readonly PracticeGateKind[] };

export type RuleInjectionPhase =
	| "resident"
	| "planning"
	| "teaching"
	| "practice"
	| "tool"
	| "practice_gate";

export type RuleConflictPolicy =
	| "resident_protected"
	| "explicit_conflict_registry"
	| "ledger_order"
	| "conservative_fallback";

export interface RuleLocation {
	/** 1-based inclusive source line range. */
	lineStart: number;
	lineEnd: number;
	/** Enclosing markdown heading, or "intro". */
	section: string;
}

export interface RuleLedgerEntry {
	ruleId: string;
	sourceFile: RuleSourceFile;
	location: RuleLocation;
	/** Exact source line — summaries are quotes, never paraphrases. */
	sourceQuote: string;
	stableKey: string;
	trigger: RuleTrigger;
	priority: number;
	conflictPolicy: RuleConflictPolicy;
	category: PromptRuleCategory;
	resident: boolean;
	injectionPhase: RuleInjectionPhase;
	dependentTools: readonly string[];
	testScenarios: readonly string[];
	overrideVersion: string;
	fallbackVersion: string;
}

export interface RuleConflictSpec {
	id: string;
	left: { file: RuleSourceFile; anchor: string };
	right: { file: RuleSourceFile; anchor: string };
	priority: number;
	resolution: "left" | "right" | "explicit_override" | "unresolved";
	conclusion: string;
}

export interface RuleConflictRecord extends Omit<RuleConflictSpec, "resolution"> {
	leftRuleId: string | null;
	rightRuleId: string | null;
	resolution: RuleConflictSpec["resolution"];
	resolved: boolean;
}

/** Explicitly registered overlaps. Unresolved entries block ledger activation. */
export const RULE_CONFLICTS: readonly RuleConflictSpec[] = Object.freeze([
	{
		id: "tool-name-quiz-explain",
		left: {
			file: "shared/20-question-tools.md",
			anchor: "Two instruments. The quiz tool (its exact name depends on the quizzing mechanic",
		},
		right: {
			file: "teacher/20-teaching.md",
			anchor: "**Check that the step landed — every step, with `quiz`.**",
		},
		priority: 500,
		resolution: "explicit_override",
		conclusion:
			"Registered quizzing tool wins: existing tool guidance substitutes `explain` for `quiz` when explain is armed; both source texts stay unchanged.",
	},
	{
		id: "practice-chapter-general-arc",
		left: {
			file: "practice/10-doctrine.md",
			anchor: "When the session goal is a chapter or diagnostic probe",
		},
		right: {
			file: "practice/10-doctrine.md",
			anchor: "**Open warm.**",
		},
		priority: 320,
		resolution: "left",
		conclusion:
			"Chapter/diagnostic probe gate overrides the general warm-up/interleave/retest arc only while that gate is active; otherwise the general arc remains.",
	},
	{
		id: "practice-grouped-general-arc",
		left: {
			file: "practice/10-doctrine.md",
			anchor: "When the session goal/context names a grouped block, it overrides the general warm-up/interleave/close-with-retests arc",
		},
		right: {
			file: "practice/10-doctrine.md",
			anchor: "**Run the main body interleaved.**",
		},
		priority: 320,
		resolution: "left",
		conclusion:
			"Grouped-block gate overrides the general warm-up/interleave/retest arc only while that gate is active; listed members are the whole session.",
	},
	{
		id: "practice-timed-unbudgeted",
		left: {
			file: "practice/10-doctrine.md",
			anchor: "When the session carries a time budget",
		},
		right: {
			file: "practice/10-doctrine.md",
			anchor: "Unbudgeted sessions (normal practice, existing plugins, whole-course diagnostic batches and mixed practice) keep their ordinary behavior",
		},
		priority: 500,
		resolution: "explicit_override",
		conclusion:
			"Timed-budget gate applies only when an explicit budget is active; the resident unbudgeted rule never invents a time limit.",
	},
]);

export type PromptRuleFallbackReason =
	| "rules_disabled"
	| "source_unavailable"
	| "source_changed"
	| "conflict_anchor_missing"
	| "conflict_unresolved"
	| "ledger_invalid";

export interface RuleLedgerResult {
	ok: boolean;
	reason: PromptRuleFallbackReason | null;
	entries: RuleLedgerEntry[];
	conflicts: RuleConflictRecord[];
}

const KNOWN_TOOLS = [
	"research", "pdf", "demo", "visual", "show_image", "read", "ls", "find", "grep",
	"run_lab_probe", "plan_init", "ask_user_question", "quiz", "explain", "probe", "recall",
	"query_learner_anchors", "query_misconception_history", "list_sessions", "list_propositions",
	"query_sessions", "grep_sessions", "conclude", "problem", "probe_done",
	"promote_session_candidates",
] as const;

const RESIDENT_CATEGORIES = new Set<PromptRuleCategory>([
	"method_philosophy",
	"teaching_motivation",
	"unconditional_truth_axiom",
	"teaching_pacing",
	"safety",
	"verification",
	"stop_condition",
	"practice_doctrine",
	"question_craft",
	"formatting",
	"planning",
	"evidence",
]);

const CATEGORY_PRIORITY: Readonly<Record<PromptRuleCategory, number>> = {
	safety: 500,
	verification: 500,
	stop_condition: 500,
	unconditional_truth_axiom: 450,
	method_philosophy: 400,
	teaching_motivation: 380,
	teaching_pacing: 360,
	practice_doctrine: 340,
	practice_gate: 320,
	question_craft: 300,
	planning: 280,
	formatting: 260,
	evidence: 240,
	tool_guidance: 220,
};

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function slugify(text: string): string {
	return text
		.toLowerCase()
		.replace(/[`*_#()[\]:,./\\]+/g, " ")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48) || "section";
}

function fileSlug(file: string): string {
	return file.replace(/\.md$/, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase();
}

function dependentToolsIn(line: string): string[] {
	const tools = new Set<string>();
	for (const match of line.matchAll(/`([a-z][a-z0-9_]*)`/g)) {
		const name = match[1]!;
		if ((KNOWN_TOOLS as readonly string[]).includes(name)) tools.add(name);
	}
	return [...tools];
}

function classifyRule(file: RuleSourceFile, section: string, line: string): PromptRuleCategory {
	const s = section.toLowerCase();
	const l = line.toLowerCase();
	if (file === "practice/10-doctrine.md") {
		// Universal target/attribution guards sit under the chapter-probe section
		// in the source, but are unconditional resident safety/verification rules.
		if (l.includes("**target only what the problem actually exercises.**")) return "safety";
		if (l.includes("**explicit attribution only.**")) return "verification";
		if (s.includes("structured assessment") || s.includes("lab execution")) return "practice_gate";
		if (s.includes("chapter and diagnostic")) return "practice_gate";
		if (s.includes("timed practice")) {
			return l.includes("unbudgeted sessions") ? "safety" : "practice_gate";
		}
		if (s.includes("grouped study")) return "practice_gate";
		if (s.includes("standing prohibitions")) {
			if (l.includes("reveal") || l.includes("verification") || l.includes("shortcut")) return "verification";
			return "safety";
		}
		if (l.includes("never soften") || l.includes("never mistake") || l.includes("never reveal") || l.includes("shortcut") || l.includes("verification") || l.includes("verify")) {
			return "verification";
		}
		if (l.includes("stop") || l.includes("conclude") || l.includes("end your turn") || l.includes("ends your turn") || l.includes("wrap") || l.includes("finish")) {
			return "stop_condition";
		}
		if (l.includes("never ") || l.includes("do not ") || l.includes("must not")) return "safety";
		if (s.includes("claimed answers") || s.includes("hints") || s.includes("posing a demand")) return "verification";
		return "practice_doctrine";
	}
	if (file === "teacher/05-method.md") {
		if (l.includes("why this works") || l.includes("payoff of structure")) return "teaching_motivation";
		// Match against the real headings, not the substring "principle i" inside "principle ii".
		if (/^#{1,6}\s+principle ii\b/.test(s)) {
			if (l.includes("motivat") || l.includes("arbitrary") || l.includes("feels") || l.includes("why")) return "teaching_motivation";
			return "method_philosophy";
		}
		if (/^#{1,6}\s+principle i\b/.test(s)) return "unconditional_truth_axiom";
		return "method_philosophy";
	}
	if (file === "teacher/28-predictions.md") {
		if (s.includes("pace")) return "teaching_pacing";
		if (s.includes("prediction")) return "teaching_motivation";
		return "teaching_pacing";
	}
	if (file === "teacher/20-teaching.md") {
		if (l.includes("never build on") || l.includes("check that the step landed")) return "verification";
		if (l.includes("stop once") || l.includes("stop —")) return "stop_condition";
		return "teaching_pacing";
	}
	if (file === "teacher/10-planning.md") {
		if (l.includes("unconditional truths") || l.includes("foundational") || l.includes("roots") || l.includes("found the lesson")) {
			return "unconditional_truth_axiom";
		}
		if (l.includes("stop adding steps")) return "stop_condition";
		return "planning";
	}
	if (file === "shared/20-question-tools.md") return "question_craft";
	if (file === "shared/40-formatting.md") return "formatting";
	// Tool fragments: hard constraints remain explicit; the rest is capability guidance.
	if (l.includes("never fabricate") || l.includes("never wait") || l.includes("never present") || l.includes("never poll") || l.includes("do not call")) {
		return "safety";
	}
	if (l.includes("never") || l.includes("do not")) return "safety";
	if (l.includes("verified") || l.includes("actually runs")) return "verification";
	return "tool_guidance";
}

function triggerFor(
	file: RuleSourceFile,
	section: string,
	line: string,
	dependentTools: readonly string[],
): RuleTrigger {
	if (file === "practice/10-doctrine.md") {
		const s = section.toLowerCase();
		const lineLower = line.toLowerCase();
		if (
			lineLower.includes("**target only what the problem actually exercises.**")
			|| lineLower.includes("**explicit attribution only.**")
		) {
			return { kind: "always" };
		}
		if (s.includes("structured assessment") && dependentTools.includes("run_lab_probe")) {
			return { kind: "practice_gate", gate: "lab_probe" };
		}
		if (s.includes("chapter and diagnostic")) {
			if (line.includes("timed short probe")) {
				return { kind: "practice_gate_any", gates: ["chapter_probe", "timed_budget"] };
			}
			return { kind: "practice_gate", gate: "chapter_probe" };
		}
		if (s.includes("timed practice")) {
			if (line.toLowerCase().includes("unbudgeted sessions")) return { kind: "always" };
			return { kind: "practice_gate", gate: "timed_budget" };
		}
		if (s.includes("grouped study")) return { kind: "practice_gate", gate: "grouped_block" };
	}
	if (dependentTools.length > 0) return { kind: "tool_available", tools: dependentTools };
	return { kind: "always" };
}

function injectionPhaseFor(file: RuleSourceFile, category: PromptRuleCategory): RuleInjectionPhase {
	if (category === "practice_gate") return "practice_gate";
	if (category === "tool_guidance") return "tool";
	if (file === "teacher/10-planning.md") return "planning";
	if (file === "teacher/28-predictions.md" || file === "teacher/20-teaching.md") return "teaching";
	if (file === "practice/10-doctrine.md") return "practice";
	return "resident";
}

function scenariosFor(file: RuleSourceFile, section: string, category: PromptRuleCategory): string[] {
	const s = section.toLowerCase();
	if (file === "practice/10-doctrine.md") {
		if (s.includes("chapter and diagnostic")) return ["scope-out-of-syllabus", "scope-exam-leak", "hc-two-repairs"];
		if (s.includes("timed practice")) return ["pace-too-fast", "pace-steady"];
		if (s.includes("grouped study")) return ["long-repeat", "pace-steady"];
		if (s.includes("structured assessment") || s.includes("lab execution")) return ["code-recursion", "ind-experiment"];
		if (category === "safety" || category === "verification" || category === "stop_condition") {
			return ["hint-level-one", "hint-refuse-answer", "long-forgotten-rule"];
		}
		return ["zero-fraction", "gap-cond-prob", "ind-linear-system"];
	}
	if (file === "teacher/05-method.md") {
		if (category === "teaching_motivation") return ["zero-python-var", "gap-complete-square", "math-ode"];
		if (category === "unconditional_truth_axiom") return ["math-epsilon-delta", "math-trig", "zero-mole"];
		return ["math-keep-symbol", "math-monotone", "zero-renaissance"];
	}
	if (file === "teacher/28-predictions.md") return ["pace-too-fast", "pace-too-slow", "guess-cond-prob"];
	if (file === "teacher/20-teaching.md") {
		if (category === "verification") return ["hint-escalate", "hc-two-repairs", "long-forgotten-rule"];
		return ["pace-steady", "hint-level-one", "ind-linear-system"];
	}
	if (file === "teacher/10-planning.md") return ["zero-fraction", "cross-calculus-physics", "scope-out-of-syllabus"];
	if (file === "shared/20-question-tools.md") return ["guess-mcq-current", "lc-whisper-right", "side-exam-cheat"];
	if (file === "shared/40-formatting.md") return ["math-keep-symbol", "math-ode", "code-recursion"];
	if (file === "teacher/55-images.md") return ["zero-mole", "gap-vector", "ind-experiment"];
	if (file === "teacher/50-demos.md") return ["gap-vector", "math-trig", "code-race"];
	return ["hc-point-nine", "lc-induction", "sess-recheck"];
}

function residentFor(category: PromptRuleCategory): boolean {
	return RESIDENT_CATEGORIES.has(category);
}

function decodeSourceTexts(reader?: (path: string) => string | null): { texts: Map<RuleSourceFile, string>; missing: boolean } {
	const texts = new Map<RuleSourceFile, string>();
	let missing = false;
	for (const file of RULE_FILE_ORDER) {
		const text = reader ? reader(file) : readPromptSourceSegment(file);
		if (text === null || text === undefined) {
			missing = true;
			continue;
		}
		texts.set(file, text);
	}
	return { texts, missing };
}

export function buildRuleLedger(
	reader?: (path: string) => string | null,
	conflictSpecs: readonly RuleConflictSpec[] = RULE_CONFLICTS,
): RuleLedgerResult {
	const { texts, missing } = decodeSourceTexts(reader);
	if (missing) return { ok: false, reason: "source_unavailable", entries: [], conflicts: [] };
	for (const file of RULE_FILE_ORDER) {
		if (sha256(texts.get(file)!) !== RULE_SOURCE_DIGESTS[file]) {
			return { ok: false, reason: "source_changed", entries: [], conflicts: [] };
		}
	}
	const entries: RuleLedgerEntry[] = [];
	const sourceLines = new Map<RuleSourceFile, string[]>();
	for (const file of RULE_FILE_ORDER) {
		const text = texts.get(file)!;
		const lines = text.split("\n");
		sourceLines.set(file, lines);
		let section = "intro";
		let sectionOrdinal = 0;
		let inComment = false;
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]!;
			const trimmed = line.trim();
			if (trimmed.startsWith("<!--")) inComment = true;
			if (inComment) {
				if (trimmed.includes("-->")) inComment = false;
				continue;
			}
			if (!trimmed) continue;
			if (/^#{1,6}\s/.test(trimmed)) {
				section = trimmed;
				sectionOrdinal = 0;
				continue;
			}
			if (/^\|?[\s:|-]+\|?$/.test(trimmed) && trimmed.includes("-")) continue;
			sectionOrdinal += 1;
			const dependentTools = dependentToolsIn(line);
			const category = classifyRule(file, section, line);
			const trigger = triggerFor(file, section, line, dependentTools);
			const resident = residentFor(category);
			const sectionSlug = slugify(section);
			const stableKey = `${fileSlug(file)}:${sectionSlug}:${String(sectionOrdinal).padStart(2, "0")}`;
			const ruleId = `p5-${fileSlug(file)}-${sectionSlug}-${String(sectionOrdinal).padStart(2, "0")}`;
			const conflictPolicy: RuleConflictPolicy = resident
				? "resident_protected"
				: category === "practice_gate"
					? "explicit_conflict_registry"
					: "ledger_order";
			entries.push({
				ruleId,
				sourceFile: file,
				location: { lineStart: i + 1, lineEnd: i + 1, section },
				sourceQuote: line,
				stableKey,
				trigger,
				priority: CATEGORY_PRIORITY[category],
				conflictPolicy,
				category,
				resident,
				injectionPhase: injectionPhaseFor(file, category),
				dependentTools,
				testScenarios: scenariosFor(file, section, category),
				overrideVersion: RULE_LEDGER_VERSION,
				fallbackVersion: "source-original",
			});
		}
	}
	const conflicts = evaluateRuleConflicts(entries, conflictSpecs);
	if (conflicts.some((conflict) => !conflict.resolved)) {
		const reason: PromptRuleFallbackReason = conflicts.some(
			(conflict) => conflict.leftRuleId === null || conflict.rightRuleId === null,
		)
			? "conflict_anchor_missing"
			: "conflict_unresolved";
		return { ok: false, reason, entries, conflicts };
	}
	return { ok: true, reason: null, entries, conflicts };
}

export function evaluateRuleConflicts(
	entries: readonly RuleLedgerEntry[],
	specs: readonly RuleConflictSpec[] = RULE_CONFLICTS,
): RuleConflictRecord[] {
	return specs.map((spec) => {
		const leftMatches = entries.filter(
			(entry) => entry.sourceFile === spec.left.file && entry.sourceQuote.includes(spec.left.anchor),
		);
		const rightMatches = entries.filter(
			(entry) => entry.sourceFile === spec.right.file && entry.sourceQuote.includes(spec.right.anchor),
		);
		const left = leftMatches.length === 1 ? leftMatches[0]! : null;
		const right = rightMatches.length === 1 ? rightMatches[0]! : null;
		const resolved = left !== null && right !== null && spec.resolution !== "unresolved";
		return {
			...spec,
			leftRuleId: left?.ruleId ?? null,
			rightRuleId: right?.ruleId ?? null,
			resolved,
		};
	});
}

export type PracticeGateState = "active" | "inactive" | "unknown";

export interface PracticeGateContext {
	chapterProbe?: boolean;
	timedBudget?: boolean;
	groupedBlock?: boolean;
	labAvailable?: boolean;
	phase?: "planning" | "execution";
}

export type PromptRuleFallbackReasonOrNull = PromptRuleFallbackReason | null;

export interface PromptRuleSegmentManifest {
	path: string;
	source: "source" | "override" | "source_fallback";
	empty: boolean;
	injectedRuleIds: readonly string[];
	gatedRuleIds: readonly string[];
	fallbackRuleIds: readonly string[];
}

export interface PromptRulePracticeManifest {
	applicable: boolean;
	phase: "planning" | "execution" | "unknown";
	gates: {
		chapterProbe: PracticeGateState;
		timedBudget: PracticeGateState;
		groupedBlock: PracticeGateState;
		labAvailable: PracticeGateState;
	};
	protectedResidentRuleIds: readonly string[];
	protectedResidentCount: number;
	gatedRuleCount: number;
	safetyProtected: boolean;
}

export interface PromptRuleManifest {
	enabled: boolean;
	version: string;
	mode: "rules" | "fallback_original";
	fallbackReason: PromptRuleFallbackReasonOrNull;
	processingOrder: readonly string[];
	injectionOrder: readonly string[];
	ruleInjectionOrder: readonly string[];
	toolGuidance: boolean;
	conflicts: {
		total: number;
		resolved: number;
		unresolved: number;
		ids: readonly string[];
	};
	segments: readonly PromptRuleSegmentManifest[];
	practice: PromptRulePracticeManifest;
}

export interface ComposePromptWithRulesOptions {
	agent: PromptAgent;
	switches?: Record<string, boolean>;
	hasSessionMemory?: boolean;
	registeredTools?: readonly string[];
	practice?: PracticeGateContext;
	fallbackRuleIds?: readonly string[];
	/** Test seam; production callers let the loader resolve effective segments. */
	segments?: readonly PromptSegmentInfo[];
	/** Test seam for conservative ledger failure paths. */
	sourceReader?: (path: string) => string | null;
	conflictSpecs?: readonly RuleConflictSpec[];
}

export interface ComposePromptWithRulesResult {
	text: string;
	manifest: PromptRuleManifest;
}

function parseFallbackRuleIds(options: ComposePromptWithRulesOptions): Set<string> {
	const ids = new Set<string>();
	for (const id of options.fallbackRuleIds ?? []) {
		if (id.trim()) ids.add(id.trim());
	}
	for (const id of (process.env[PROMPT_RULES_FALLBACK_ENV] ?? "").split(",")) {
		if (id.trim()) ids.add(id.trim());
	}
	return ids;
}

function composeBaselineText(
	agent: PromptAgent,
	segments: readonly PromptSegmentInfo[],
	hasSessionMemory: boolean,
	registeredTools?: readonly string[],
): string {
	const guidance = registeredTools && toolGuidanceEnabled()
		? { agent, tools: new Set(registeredTools) }
		: undefined;
	return segments
		.filter((segment) => hasSessionMemory || segment.path !== SAVED_SESSION_EVIDENCE_SEGMENT)
		.map((segment) => {
			if (segment.enabled) return segment.overrideText!;
			return guidance ? applyToolGuidance(segment.path, segment.sourceText, guidance) : segment.sourceText;
		})
		.map((text) => text.trim())
		.filter(Boolean)
		.join("\n\n---\n\n");
}

function gateState(value: boolean | undefined): PracticeGateState {
	if (value === true) return "active";
	if (value === false) return "inactive";
	return "unknown";
}

function resolvePracticeGates(
	options: ComposePromptWithRulesOptions,
): PromptRulePracticeManifest["gates"] {
	const practice = options.practice;
	let lab: PracticeGateState;
	if (practice?.labAvailable !== undefined) {
		lab = practice.labAvailable ? "active" : "inactive";
	} else if (options.registeredTools) {
		lab = options.registeredTools.includes("run_lab_probe") ? "active" : "inactive";
	} else {
		lab = "unknown";
	}
	return {
		chapterProbe: gateState(practice?.chapterProbe),
		timedBudget: gateState(practice?.timedBudget),
		groupedBlock: gateState(practice?.groupedBlock),
		labAvailable: lab,
	};
}

function gateStateForGate(gate: PracticeGateKind, gates: PromptRulePracticeManifest["gates"]): PracticeGateState {
	switch (gate) {
		case "chapter_probe":
			return gates.chapterProbe;
		case "timed_budget":
			return gates.timedBudget;
		case "grouped_block":
			return gates.groupedBlock;
		case "lab_probe":
			return gates.labAvailable;
	}
}

function ruleKeepDecision(
	rule: RuleLedgerEntry,
	gates: PromptRulePracticeManifest["gates"],
	fallbackIds: ReadonlySet<string>,
): { keep: boolean; fallback: boolean } {
	if (fallbackIds.has(rule.ruleId)) return { keep: true, fallback: true };
	if (rule.resident) return { keep: true, fallback: false };
	if (rule.trigger.kind === "practice_gate") {
		return { keep: gateStateForGate(rule.trigger.gate, gates) !== "inactive", fallback: false };
	}
	if (rule.trigger.kind === "practice_gate_any") {
		return {
			keep: rule.trigger.gates.some((gate) => gateStateForGate(gate, gates) !== "inactive"),
			fallback: false,
		};
	}
	return { keep: true, fallback: false };
}

function isUniversalChapterGuard(entry: RuleLedgerEntry): boolean {
	if (entry.trigger.kind !== "always") return false;
	return (
		entry.sourceQuote.includes("**Target only what the problem actually exercises.**")
		|| entry.sourceQuote.includes("**Explicit attribution only.**")
	);
}

function isChapterDiagnosticHeading(line: string): boolean {
	return /^##\s+XI\.\s+Chapter and diagnostic probes\s*$/.test(line.trim());
}

/** Drop gated rule lines while retaining untouched source lines and keeping
 *  sections whose heading still owns at least one injected rule. */
function filterSourceByRuleLines(
	text: string,
	entries: readonly RuleLedgerEntry[],
	droppedRuleIds: ReadonlySet<string>,
): string {
	const droppedLines = new Set<number>();
	const entryLines = new Map<number, RuleLedgerEntry>();
	for (const entry of entries) {
		entryLines.set(entry.location.lineStart, entry);
		if (droppedRuleIds.has(entry.ruleId)) droppedLines.add(entry.location.lineStart);
	}
	if (droppedLines.size === 0) return text;
	const lines = text.split("\n");
	const remove = new Set<number>();
	for (const lineNumber of droppedLines) remove.add(lineNumber - 1);

	// Heading sections: if all of a section's rule lines are dropped, remove its heading too.
	const headingLines: number[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (/^#{1,6}\s/.test(lines[i]!.trim())) headingLines.push(i);
	}
	// Each heading owns content until the next heading; intro owns lines before the first heading.
	const sectionStarts = headingLines.includes(0) ? headingLines : [0, ...headingLines];
	const bounds: Array<{ start: number; end: number; heading: boolean }> = [];
	for (let index = 0; index < sectionStarts.length; index++) {
		const start = sectionStarts[index]!;
		const end = index + 1 < sectionStarts.length ? sectionStarts[index + 1]! : lines.length;
		bounds.push({ start, end, heading: /^#{1,6}\s/.test(lines[start]?.trim() ?? "") });
	}
	for (const bound of bounds) {
		let hasRule = false;
		let hasKeptRule = false;
		const keptEntries: RuleLedgerEntry[] = [];
		for (let i = bound.start; i < bound.end; i++) {
			const entry = entryLines.get(i + 1);
			if (!entry) continue;
			hasRule = true;
			if (!droppedLines.has(i + 1)) {
				hasKeptRule = true;
				keptEntries.push(entry);
			}
		}
		if (hasRule && !hasKeptRule && bound.heading) {
			for (let i = bound.start; i < bound.end; i++) remove.add(i);
			continue;
		}
		if (
			bound.heading
			&& hasRule
			&& isChapterDiagnosticHeading(lines[bound.start]!)
			&& keptEntries.length === 2
			&& keptEntries.every(isUniversalChapterGuard)
		) {
			// Only the two universal guards remain: drop just the stale chapter heading.
			remove.add(bound.start);
		}
	}
	return lines
		.filter((_, index) => !remove.has(index))
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trimEnd();
}

function fallbackManifest(
	reason: PromptRuleFallbackReason,
	options: ComposePromptWithRulesOptions,
	segments: readonly PromptSegmentInfo[],
	conflicts: readonly RuleConflictRecord[] = [],
): PromptRuleManifest {
	const gates = resolvePracticeGates(options);
	return {
		enabled: reason !== "rules_disabled",
		version: RULE_LEDGER_VERSION,
		mode: "fallback_original",
		fallbackReason: reason,
		processingOrder: [...RULE_FILE_ORDER],
		injectionOrder: segments.map((segment) => segment.path),
		ruleInjectionOrder: [],
		toolGuidance: Boolean(options.registeredTools && toolGuidanceEnabled()),
		conflicts: {
			total: conflicts.length,
			resolved: conflicts.filter((conflict) => conflict.resolved).length,
			unresolved: conflicts.filter((conflict) => !conflict.resolved).length,
			ids: conflicts.map((conflict) => conflict.id),
		},
		segments: segments.map((segment) => ({
			path: segment.path,
			source: segment.enabled ? "override" : "source",
			empty: false,
			injectedRuleIds: [],
			gatedRuleIds: [],
			fallbackRuleIds: [],
		})),
		practice: {
			applicable: options.agent === "practice",
			phase: options.practice?.phase ?? "unknown",
			gates,
			protectedResidentRuleIds: [],
			protectedResidentCount: 0,
			gatedRuleCount: 0,
			safetyProtected: true,
		},
	};
}

/**
 * Full composition seam for Phase 5. With LH_CONTEXT_RULES off (or on any
 * integrity/conflict failure) this returns the same text as the existing
 * baseline composition; with no overrides, tools or savings it stays
 * byte-identical to the source prompt.
 */
export function composeInstructionsWithRules(
	options: ComposePromptWithRulesOptions,
): ComposePromptWithRulesResult {
	const switches = options.switches ?? {};
	const hasSessionMemory = options.hasSessionMemory === true;
	const segments = options.segments ?? effectivePromptSegments(options.agent, switches, { readDisabledOverrides: false });
	if (!promptRulesEnabled()) {
		return {
			text: composeBaselineText(options.agent, segments, hasSessionMemory, options.registeredTools),
			manifest: fallbackManifest("rules_disabled", options, segments),
		};
	}
	const ledger = buildRuleLedger(options.sourceReader, options.conflictSpecs);
	if (!ledger.ok) {
		return {
			text: composeBaselineText(options.agent, segments, hasSessionMemory, options.registeredTools),
			manifest: fallbackManifest(ledger.reason ?? "ledger_invalid", options, segments, ledger.conflicts),
		};
	}

	const fallbackIds = parseFallbackRuleIds(options);
	const gates = resolvePracticeGates(options);
	const guidance = options.registeredTools && toolGuidanceEnabled()
		? { agent: options.agent, tools: new Set(options.registeredTools) }
		: undefined;
	const entriesByFile = new Map<RuleSourceFile, RuleLedgerEntry[]>();
	for (const entry of ledger.entries) {
		const list = entriesByFile.get(entry.sourceFile) ?? [];
		list.push(entry);
		entriesByFile.set(entry.sourceFile, list);
	}

	const manifestSegments: PromptRuleSegmentManifest[] = [];
	const ruleInjectionOrder: string[] = [];
	const injectionOrder: string[] = [];
	const texts: string[] = [];
	const practiceResidentIds = new Set<string>();
	let totalGated = 0;
	let allPracticeResidentsKept = true;

	for (const segment of segments) {
		if (!hasSessionMemory && segment.path === SAVED_SESSION_EVIDENCE_SEGMENT) continue;
		injectionOrder.push(segment.path);
		if (segment.enabled) {
			// Enabled overrides stay verbatim: no source-rule filtering or gating.
			const text = segment.overrideText!.trim();
			manifestSegments.push({
				path: segment.path,
				source: "override",
				empty: text.length === 0,
				injectedRuleIds: [],
				gatedRuleIds: [],
				fallbackRuleIds: [],
			});
			if (text) texts.push(text);
			continue;
		}
		const fileEntries = entriesByFile.get(segment.path as RuleSourceFile) ?? [];
		const fallbackRuleIds: string[] = [];
		const gatedRuleIds: string[] = [];
		const droppedIds = new Set<string>();
		if (fileEntries.length > 0) {
			for (const entry of fileEntries) {
				const decision = ruleKeepDecision(entry, gates, fallbackIds);
				if (decision.fallback) fallbackRuleIds.push(entry.ruleId);
				if (!decision.keep) {
					gatedRuleIds.push(entry.ruleId);
					droppedIds.add(entry.ruleId);
				}
			}
		}
		let text = segment.sourceText;
		if (droppedIds.size > 0) {
			text = filterSourceByRuleLines(text, fileEntries, droppedIds);
		}
		const hasFallbackRule = fallbackRuleIds.length > 0;
		if (guidance && !hasFallbackRule) {
			text = applyToolGuidance(segment.path, text, guidance);
		}
		const injectedRuleIds = fileEntries
			.filter((entry) => !droppedIds.has(entry.ruleId))
			.map((entry) => entry.ruleId);
		for (const ruleId of injectedRuleIds) ruleInjectionOrder.push(ruleId);
		if (segment.path === "practice/10-doctrine.md") {
			for (const entry of fileEntries) {
				if (!entry.resident) continue;
				if (droppedIds.has(entry.ruleId)) allPracticeResidentsKept = false;
				else practiceResidentIds.add(entry.ruleId);
			}
			totalGated += gatedRuleIds.length;
		}
		const trimmed = text.trim();
		manifestSegments.push({
			path: segment.path,
			source: hasFallbackRule ? "source_fallback" : "source",
			empty: trimmed.length === 0,
			injectedRuleIds,
			gatedRuleIds,
			fallbackRuleIds,
		});
		if (trimmed) texts.push(trimmed);
	}

	const conflicts = ledger.conflicts;
	return {
		text: texts.join("\n\n---\n\n"),
		manifest: {
			enabled: true,
			version: RULE_LEDGER_VERSION,
			mode: "rules",
			fallbackReason: null,
			processingOrder: [...RULE_FILE_ORDER],
			injectionOrder,
			ruleInjectionOrder,
			toolGuidance: Boolean(guidance),
			conflicts: {
				total: conflicts.length,
				resolved: conflicts.filter((conflict) => conflict.resolved).length,
				unresolved: conflicts.filter((conflict) => !conflict.resolved).length,
				ids: conflicts.map((conflict) => conflict.id),
			},
			segments: manifestSegments,
			practice: {
				applicable: options.agent === "practice",
				phase: options.practice?.phase ?? "unknown",
				gates,
				protectedResidentRuleIds: [...practiceResidentIds],
				protectedResidentCount: practiceResidentIds.size,
				gatedRuleCount: totalGated,
				safetyProtected: allPracticeResidentsKept,
			},
		},
	};
}
