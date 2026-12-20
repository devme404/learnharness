/**
 * Phase 5 teaching-rule ledger (docs/context-optimization-plan.md §10).
 *
 * Pins the fixed migration order, line-traceable metadata, explicit conflict
 * records, source/conflict conservative fallbacks, Practice capability gates
 * with resident safety/verification/stop protection, verbatim user overrides,
 * reuse of Phase 2 tool guidance, and the real composition manifest.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-context-prompt-rules-"));
process.env.LH_DATA_DIR = TMP_DATA;

const {
	PROMPT_RULES_ENV,
	PROMPT_RULES_FALLBACK_ENV,
	RULE_CONFLICTS,
	RULE_FILE_ORDER,
	RULE_SOURCE_DIGESTS,
	buildRuleLedger,
	composeInstructionsWithRules,
	promptRulesEnabled,
} = await import("../src/agent/prompt-rules.ts");
const { composeInstructions } = await import("../src/agent/teacher-agent.ts");
const { promptOverrides } = await import("../src/store/prompt-overrides.ts");
const { TOOL_GUIDANCE_ENV } = await import("../src/agent/tool-guidance.ts");
const { effectivePromptSegments } = await import("../src/agent/prompt-segments.ts");

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

function sourceFile(file: string): string {
	return path.join(process.cwd(), "src", "agent", "prompts", file);
}

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
	const previous: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(env)) {
		previous[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return fn();
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function withRules<T>(fn: () => T): T {
	return withEnv({ [PROMPT_RULES_ENV]: "1", [PROMPT_RULES_FALLBACK_ENV]: undefined }, fn);
}

function withoutRules<T>(fn: () => T): T {
	return withEnv({ [PROMPT_RULES_ENV]: undefined, [PROMPT_RULES_FALLBACK_ENV]: undefined, [TOOL_GUIDANCE_ENV]: undefined }, fn);
}

const ALL_PRACTICE_TOOLS = [
	"problem", "conclude", "read", "ls", "find", "grep", "research", "pdf",
	"show_image", "run_lab_probe", "list_sessions", "list_propositions",
	"query_sessions", "grep_sessions",
] as const;

const ALL_TEACHER_TOOLS = [
	"quiz", "explain", "ask_user_question", "read", "ls", "find", "grep", "show_image",
	"research", "demo", "visual", "pdf", "plan_init",
	"query_learner_anchors", "query_misconception_history",
	"list_sessions", "list_propositions",
] as const;

describe("rule ledger traceability and fixed order", () => {
	it("indexes every ordered source file line-by-line in the specified non-dictionary order", () => {
		assert.deepEqual(RULE_FILE_ORDER, [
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
		]);
		// Deliberately not lexicographic.
		assert.notDeepEqual([...RULE_FILE_ORDER], [...RULE_FILE_ORDER].sort());

		const ledger = buildRuleLedger();
		assert.equal(ledger.ok, true, `ledger failure: ${ledger.reason}`);
		assert.equal(ledger.reason, null);
		const fileIndex = new Map(RULE_FILE_ORDER.map((file, index) => [file, index]));
		let previousFile = 0;
		let previousLine = 0;
		const seenIds = new Set<string>();
		for (const entry of ledger.entries) {
			const currentFile = fileIndex.get(entry.sourceFile)!;
			assert.ok(currentFile >= previousFile, "entries follow RULE_FILE_ORDER");
			if (currentFile === previousFile) assert.ok(entry.location.lineStart > previousLine);
			previousFile = currentFile;
			previousLine = entry.location.lineStart;

			assert.equal(seenIds.has(entry.ruleId), false, "rule IDs are unique");
			seenIds.add(entry.ruleId);
			assert.ok(entry.ruleId.length > 0);
			assert.ok(entry.stableKey.length > 0);
			assert.ok(entry.trigger && typeof entry.trigger.kind === "string");
			assert.equal(typeof entry.priority, "number");
			assert.ok(entry.conflictPolicy.length > 0);
			assert.ok(entry.category.length > 0);
			assert.equal(typeof entry.resident, "boolean");
			assert.ok(entry.injectionPhase.length > 0);
			assert.ok(Array.isArray(entry.dependentTools));
			assert.ok(entry.testScenarios.length > 0);
			assert.equal(entry.overrideVersion, "phase5-rules-v1");
			assert.equal(entry.fallbackVersion, "source-original");

			const lines = fs.readFileSync(sourceFile(entry.sourceFile), "utf-8").split("\n");
			assert.equal(entry.sourceQuote, lines[entry.location.lineStart - 1], "quote is the exact source line");
			assert.equal(entry.location.lineEnd, entry.location.lineStart);
			assert.ok(entry.sourceQuote.trim().length > 0);
			assert.equal(entry.location.section.startsWith("#") || entry.location.section === "intro", true);
		}
		for (const file of RULE_FILE_ORDER) {
			assert.ok(ledger.entries.some((entry) => entry.sourceFile === file), `${file} is indexed`);
		}
		// Key semantic categories are explicitly represented.
		const categories = new Set(ledger.entries.map((entry) => entry.category));
		for (const required of [
			"method_philosophy", "teaching_motivation", "unconditional_truth_axiom",
			"teaching_pacing", "safety", "verification", "stop_condition", "practice_gate",
		]) {
			assert.equal(categories.has(required as never), true, `category ${required} present`);
		}
	});

	it("matches Principle i and Principle ii by real heading boundaries", () => {
		const ledger = buildRuleLedger();
		assert.equal(ledger.ok, true);
		const methodEntries = ledger.entries.filter((entry) => entry.sourceFile === "teacher/05-method.md");
		const principleI = methodEntries.filter((entry) => /^##\s+principle i\b/i.test(entry.location.section));
		const principleII = methodEntries.filter((entry) => /^##\s+principle ii\b/i.test(entry.location.section));
		assert.ok(principleI.length > 0);
		assert.ok(principleII.length > 0);
		assert.ok(principleI.every((entry) => entry.category === "unconditional_truth_axiom"));
		assert.ok(principleII.every((entry) => entry.category !== "unconditional_truth_axiom"), "Principle ii is not swallowed by Principle i");
		assert.ok(principleII.some((entry) => entry.category === "teaching_motivation"));
		assert.ok(principleII.every((entry) => entry.category === "teaching_motivation" || entry.category === "method_philosophy"));
	});

	it("records each source digest and falls back safely on missing or changed sources", () => {
		for (const file of RULE_FILE_ORDER) {
			const digest = RULE_SOURCE_DIGESTS[file];
			assert.match(digest, /^[a-f0-9]{64}$/);
		}
		const missing = buildRuleLedger((file) => (file === "teacher/05-method.md" ? null : fs.readFileSync(sourceFile(file), "utf-8")));
		assert.equal(missing.ok, false);
		assert.equal(missing.reason, "source_unavailable");

		const changed = buildRuleLedger((file) => {
			const text = fs.readFileSync(sourceFile(file), "utf-8");
			return file === "teacher/05-method.md" ? `${text}\nrewritten` : text;
		});
		assert.equal(changed.ok, false);
		assert.equal(changed.reason, "source_changed");
	});

	it("registers explicit conflicts with both sources, priorities and conclusions", () => {
		const ledger = buildRuleLedger();
		assert.ok(ledger.conflicts.length >= 4);
		assert.deepEqual(ledger.conflicts.map((conflict) => conflict.id), RULE_CONFLICTS.map((conflict) => conflict.id));
		for (const conflict of ledger.conflicts) {
			assert.equal(conflict.resolved, true);
			assert.ok(conflict.leftRuleId);
			assert.ok(conflict.rightRuleId);
			assert.ok(conflict.left.file.length > 0);
			assert.ok(conflict.right.file.length > 0);
			assert.equal(typeof conflict.priority, "number");
			assert.ok(conflict.conclusion.length > 0);
		}
		const unresolved = buildRuleLedger(undefined, [
			...RULE_CONFLICTS,
			{
				id: "test-unresolved",
				left: { file: "teacher/05-method.md", anchor: "The method is one arc" },
				right: { file: "teacher/20-teaching.md", anchor: "**Adaptive repetition.**" },
				priority: 1,
				resolution: "unresolved",
				conclusion: "blocked",
			},
		]);
		assert.equal(unresolved.ok, false);
		assert.equal(unresolved.reason, "conflict_unresolved");

		const missingAnchor = buildRuleLedger(undefined, [
			...RULE_CONFLICTS,
			{
				id: "test-missing-anchor",
				left: { file: "teacher/05-method.md", anchor: "NOT IN SOURCE" },
				right: { file: "teacher/20-teaching.md", anchor: "**Adaptive repetition.**" },
				priority: 1,
				resolution: "left",
				conclusion: "blocked",
			},
		]);
		assert.equal(missingAnchor.ok, false);
		assert.equal(missingAnchor.reason, "conflict_anchor_missing");
	});
});

describe("default-off behavior and real prompt composition", () => {
	it("flag off preserves the original composition byte-for-byte for all agents", () => {
		withoutRules(() => {
			assert.equal(promptRulesEnabled(), false);
			for (const agent of ["teacher", "prober", "practice"] as const) {
				const result = composeInstructionsWithRules({
					agent,
					registeredTools: agent === "teacher" ? ALL_TEACHER_TOOLS : ALL_PRACTICE_TOOLS,
				});
				assert.equal(result.text, composeInstructions(agent));
				assert.equal(result.manifest.enabled, false);
				assert.equal(result.manifest.mode, "fallback_original");
				assert.equal(result.manifest.fallbackReason, "rules_disabled");
			}
		});
	});

	it("flag on with full capabilities and active gates keeps the source text unchanged", () => {
		withRules(() => {
			assert.equal(promptRulesEnabled(), true);
			const teacher = composeInstructionsWithRules({
				agent: "teacher",
				registeredTools: ALL_TEACHER_TOOLS,
			});
			assert.equal(teacher.text, composeInstructions("teacher"));
			assert.equal(teacher.manifest.enabled, true);
			assert.equal(teacher.manifest.mode, "rules");
			assert.equal(teacher.manifest.fallbackReason, null);
			assert.equal(teacher.manifest.processingOrder.length, 10);
			assert.equal(
				teacher.manifest.injectionOrder.join("|"),
				effectivePromptSegments("teacher", {}, { readDisabledOverrides: false })
					.map((s) => s.path)
					.filter((segmentPath) => segmentPath !== "shared/18-saved-session-evidence.md")
					.join("|"),
			);
			assert.ok(teacher.manifest.ruleInjectionOrder.length > 50);
			assert.equal(teacher.manifest.conflicts.unresolved, 0);
			assert.equal(teacher.manifest.practice.applicable, false);

			const practice = composeInstructionsWithRules({
				agent: "practice",
				registeredTools: ALL_PRACTICE_TOOLS,
				practice: { chapterProbe: true, timedBudget: true, groupedBlock: true, labAvailable: true },
			});
			assert.equal(practice.text, composeInstructions("practice"));
			assert.equal(practice.manifest.mode, "rules");
			assert.equal(practice.manifest.practice.applicable, true);
			assert.equal(practice.manifest.practice.safetyProtected, true);
			assert.equal(practice.manifest.practice.gatedRuleCount, 0);
			assert.ok(practice.manifest.practice.protectedResidentCount > 0);
			// Manifest is ids/enums/booleans only: never source prose or override text.
			const serialized = JSON.stringify(practice.manifest);
			assert.doesNotMatch(serialized, /Never pose a problem|TIMED-BUDGET|SECRET_/);
		});
	});

	it("unresolved or changed ledger falls back to original text with an explicit reason", () => {
		withEnv({ [PROMPT_RULES_ENV]: "1", [PROMPT_RULES_FALLBACK_ENV]: undefined }, () => {
			const baseline = composeInstructions("teacher");
			const unresolved = composeInstructionsWithRules({
				agent: "teacher",
				conflictSpecs: [
					...RULE_CONFLICTS,
					{
						id: "test-unresolved",
						left: { file: "teacher/05-method.md", anchor: "The method is one arc" },
						right: { file: "teacher/20-teaching.md", anchor: "**Adaptive repetition.**" },
						priority: 1,
						resolution: "unresolved",
						conclusion: "blocked",
					},
				],
			});
			assert.equal(unresolved.text, baseline);
			assert.equal(unresolved.manifest.mode, "fallback_original");
			assert.equal(unresolved.manifest.enabled, true);
			assert.equal(unresolved.manifest.fallbackReason, "conflict_unresolved");
			assert.equal(unresolved.manifest.conflicts.unresolved, 1);

			const changed = composeInstructionsWithRules({
				agent: "teacher",
				sourceReader: (file) => {
					const text = fs.readFileSync(sourceFile(file), "utf-8");
					return file === "teacher/20-teaching.md" ? `${text}\n` : text;
				},
			});
			assert.equal(changed.text, baseline);
			assert.equal(changed.manifest.mode, "fallback_original");
			assert.equal(changed.manifest.fallbackReason, "source_changed");
			// The real composition still resolves cleanly on the untouched checkout.
			const result = composeInstructionsWithRules({ agent: "teacher" });
			assert.equal(result.manifest.mode, "rules");
			assert.equal(result.text, baseline);
		});
	});
});

describe("Practice capability gates protect resident rules", () => {
	it("drops only chapter/timed/grouped/lab capability sections when gates are inactive", () => {
		withRules(() => {
			const result = composeInstructionsWithRules({
				agent: "practice",
				registeredTools: ALL_PRACTICE_TOOLS,
				practice: { chapterProbe: false, timedBudget: false, groupedBlock: false, labAvailable: false },
			});
			const text = result.text;
			assert.doesNotMatch(text, /When the session goal is a chapter or diagnostic probe/);
			assert.doesNotMatch(text, /## XI\. Chapter and diagnostic probes/);
			assert.doesNotMatch(text, /Focused gaps only\./);
			assert.doesNotMatch(text, /stop after the single probe unless the learner explicitly asks to continue/);
			assert.doesNotMatch(text, /## XIII\. Grouped study blocks/);
			assert.doesNotMatch(text, /A grouped session lists/);
			assert.doesNotMatch(text, /When the session carries a time budget/);
			assert.doesNotMatch(text, /For short automatic probes and retests/);
			assert.doesNotMatch(text, /When `run_lab_probe` is available/);
			// Universal target/attribution guards stay resident even with all gates off.
			assert.match(text, /\*\*Target only what the problem actually exercises\.\*\*/);
			assert.match(text, /\*\*Explicit attribution only\.\*\*/);
			// Resident guard inside the timed section survives, as do all core rules.
			assert.match(text, /Unbudgeted sessions \(normal practice, existing plugins, whole-course diagnostic batches and mixed practice\) keep their ordinary behavior; never invent a time limit when no budget is present\./);
			assert.match(text, /# The practice session/);
			assert.match(text, /## Standing prohibitions/);
			assert.match(text, /Never pose a problem you have not solved and tried to shortcut\./);
			assert.match(text, /Never soften a verdict or inflate one\./);
			assert.match(text, /6\. \*\*Check\*\* — solve the problem, then try to break it\./);
			assert.match(text, /Conclude when the learner has solved the problem correctly or explicitly asks to end it\./);
			assert.match(text, /Stop when evidence is sufficient\./);
			assert.match(text, /## IX\. The arc/);
			assert.match(text, /Once the closing retests are done, summarize the consolidation/);

			const manifest = result.manifest;
			assert.equal(manifest.practice.applicable, true);
			assert.equal(manifest.practice.safetyProtected, true);
			assert.equal(manifest.practice.gates.chapterProbe, "inactive");
			assert.equal(manifest.practice.gates.timedBudget, "inactive");
			assert.equal(manifest.practice.gates.groupedBlock, "inactive");
			assert.equal(manifest.practice.gates.labAvailable, "inactive");
			assert.ok(manifest.practice.gatedRuleCount > 0);
			const practiceSegment = manifest.segments.find((segment) => segment.path === "practice/10-doctrine.md")!;
			assert.ok(practiceSegment.gatedRuleIds.length > 0);
			for (const residentId of manifest.practice.protectedResidentRuleIds) {
				assert.ok(practiceSegment.injectedRuleIds.includes(residentId), `resident ${residentId} injected`);
				assert.equal(practiceSegment.gatedRuleIds.includes(residentId), false);
			}
			assert.ok(manifest.injectionOrder.includes("practice/10-doctrine.md"));
		});
	});

	it("removes only the stale chapter heading when the two universal guards are all that remain", () => {
		const targetGuard = "**Target only what the problem actually exercises.**";
		const attributionGuard = "**Explicit attribution only.**";
		const assertUniversalGuardsOnceInOrder = (text: string) => {
			const targetCount = text.split(targetGuard).length - 1;
			const attributionCount = text.split(attributionGuard).length - 1;
			assert.equal(targetCount, 1, "target guard kept verbatim exactly once");
			assert.equal(attributionCount, 1, "attribution guard kept verbatim exactly once");
			assert.ok(text.indexOf(targetGuard) < text.indexOf(attributionGuard), "guards stay in source order");
		};
		withRules(() => {
			const allClosed = composeInstructionsWithRules({
				agent: "practice",
				registeredTools: ALL_PRACTICE_TOOLS,
				practice: { chapterProbe: false, timedBudget: false, groupedBlock: false, labAvailable: false },
			});
			assert.doesNotMatch(allClosed.text, /## XI\. Chapter and diagnostic probes/);
			assert.doesNotMatch(allClosed.text, /A grouped session lists/);
			assertUniversalGuardsOnceInOrder(allClosed.text);

			const chapterActive = composeInstructionsWithRules({
				agent: "practice",
				registeredTools: ALL_PRACTICE_TOOLS,
				practice: { chapterProbe: true, timedBudget: false, groupedBlock: false, labAvailable: false },
			});
			assert.match(chapterActive.text, /## XI\. Chapter and diagnostic probes/);
			assert.doesNotMatch(chapterActive.text, /A grouped session lists/);
			assertUniversalGuardsOnceInOrder(chapterActive.text);

			const timedActive = composeInstructionsWithRules({
				agent: "practice",
				registeredTools: ALL_PRACTICE_TOOLS,
				practice: { chapterProbe: false, timedBudget: true, groupedBlock: false, labAvailable: false },
			});
			assert.match(timedActive.text, /## XI\. Chapter and diagnostic probes/);
			assert.match(timedActive.text, /For short automatic probes and retests/);
			assert.doesNotMatch(timedActive.text, /A grouped session lists/);
			assertUniversalGuardsOnceInOrder(timedActive.text);

			const unknownGates = composeInstructionsWithRules({ agent: "practice" });
			assert.match(unknownGates.text, /## XI\. Chapter and diagnostic probes/);
			assert.match(unknownGates.text, /When the session goal is a chapter or diagnostic probe/);
			assertUniversalGuardsOnceInOrder(unknownGates.text);

			const groupedActive = composeInstructionsWithRules({
				agent: "practice",
				registeredTools: ALL_PRACTICE_TOOLS,
				practice: { chapterProbe: false, timedBudget: false, groupedBlock: true, labAvailable: false },
			});
			assert.match(groupedActive.text, /## XIII\. Grouped study blocks/);
			assert.match(groupedActive.text, /A grouped session lists/);
			assert.doesNotMatch(groupedActive.text, /## XI\. Chapter and diagnostic probes/);
			assertUniversalGuardsOnceInOrder(groupedActive.text);
		});
	});

	it("keeps universal target and attribution guards resident and gates probe-only stop rules", () => {
		withRules(() => {
			const ledger = buildRuleLedger();
			const doctrineEntries = ledger.entries.filter((entry) => entry.sourceFile === "practice/10-doctrine.md");
			const targetGuard = doctrineEntries.find((entry) => entry.sourceQuote.includes("**Target only what the problem actually exercises.**"));
			const attributionGuard = doctrineEntries.find((entry) => entry.sourceQuote.includes("**Explicit attribution only.**"));
			assert.ok(targetGuard);
			assert.ok(attributionGuard);
			for (const guard of [targetGuard, attributionGuard]) {
				assert.equal(guard.resident, true);
				assert.deepEqual(guard.trigger, { kind: "always" });
				assert.ok(guard.category === "safety" || guard.category === "verification");
			}
			const probeStop = doctrineEntries.find((entry) => entry.sourceQuote.includes("Focused gaps only."));
			assert.ok(probeStop);
			assert.equal(probeStop.resident, false);
			assert.notEqual(probeStop.category, "stop_condition");
			assert.deepEqual(probeStop.trigger, { kind: "practice_gate", gate: "chapter_probe" });

			const chapterOnly = composeInstructionsWithRules({
				agent: "practice",
				registeredTools: ALL_PRACTICE_TOOLS,
				practice: { chapterProbe: true, timedBudget: false, groupedBlock: false, labAvailable: false },
			});
			assert.match(chapterOnly.text, /Focused gaps only\./);
			assert.match(chapterOnly.text, /stop after the single probe unless the learner explicitly asks to continue/);

			const nonProbe = composeInstructionsWithRules({
				agent: "practice",
				registeredTools: ALL_PRACTICE_TOOLS,
				practice: { chapterProbe: false, timedBudget: true, groupedBlock: false, labAvailable: false },
			});
			assert.doesNotMatch(nonProbe.text, /Focused gaps only\./);
			assert.doesNotMatch(nonProbe.text, /stop after the single probe unless the learner explicitly asks to continue/);
			assert.match(nonProbe.text, /\*\*Target only what the problem actually exercises\.\*\*/);
			assert.match(nonProbe.text, /\*\*Explicit attribution only\.\*\*/);
		});
	});

	it("keeps unknown gates conservative and activates only the explicitly applicable special section", () => {
		withRules(() => {
			const unknown = composeInstructionsWithRules({ agent: "practice" });
			assert.equal(unknown.text, composeInstructions("practice"));
			assert.equal(unknown.manifest.practice.gates.chapterProbe, "unknown");
			assert.equal(unknown.manifest.practice.gatedRuleCount, 0);

			const timedOnly = composeInstructionsWithRules({
				agent: "practice",
				registeredTools: ALL_PRACTICE_TOOLS,
				practice: { chapterProbe: false, timedBudget: true, groupedBlock: false, labAvailable: false },
			});
			assert.match(timedOnly.text, /When the session carries a time budget/);
			assert.match(timedOnly.text, /For short automatic probes and retests/);
			assert.match(timedOnly.text, /\*\*Target only what the problem actually exercises\.\*\*/);
			assert.match(timedOnly.text, /\*\*Explicit attribution only\.\*\*/);
			assert.doesNotMatch(timedOnly.text, /A grouped session lists/);
			assert.doesNotMatch(timedOnly.text, /Focused gaps only\./);
			assert.doesNotMatch(timedOnly.text, /stop after the single probe unless the learner explicitly asks to continue/);
			assert.equal(timedOnly.manifest.practice.gates.timedBudget, "active");
			assert.equal(timedOnly.manifest.practice.safetyProtected, true);
		});
	});

	it("gates lab availability from registered tools and supports single-rule fallback", () => {
		withRules(() => {
			const withoutLab = composeInstructionsWithRules({
				agent: "practice",
				registeredTools: ALL_PRACTICE_TOOLS.filter((name) => name !== "run_lab_probe"),
			});
			assert.doesNotMatch(withoutLab.text, /When `run_lab_probe` is available/);
			assert.equal(withoutLab.manifest.practice.gates.labAvailable, "inactive");
			const practiceSegment = withoutLab.manifest.segments.find((s) => s.path === "practice/10-doctrine.md")!;
			const labRuleId = practiceSegment.gatedRuleIds.find((id) => id.includes("lab-execution"))!;
			assert.ok(labRuleId, "lab rule is gated by ledger");

			const rolledBack = composeInstructionsWithRules({
				agent: "practice",
				registeredTools: ALL_PRACTICE_TOOLS.filter((name) => name !== "run_lab_probe"),
				fallbackRuleIds: [labRuleId],
			});
			assert.match(rolledBack.text, /When `run_lab_probe` is available/);
			const rolledSegment = rolledBack.manifest.segments.find((s) => s.path === "practice/10-doctrine.md")!;
			assert.equal(rolledSegment.source, "source_fallback");
			assert.ok(rolledSegment.fallbackRuleIds.includes(labRuleId));
			assert.ok(rolledSegment.injectedRuleIds.includes(labRuleId));
			assert.equal(rolledSegment.gatedRuleIds.includes(labRuleId), false);
		});
	});
});

describe("override migration and tool-guidance reuse", () => {
	it("keeps enabled overrides verbatim, unfiltered and never duplicates source or rewrite rules", () => {
		const segment = "practice/10-doctrine.md";
		const overrideText = "MY PRACTICE OVERRIDE: use `run_lab_probe` and `research` exactly as written.\nNever pose a problem you have not solved.";
		promptOverrides.writeOverride(segment, overrideText);
		try {
			withRules(() => {
				const result = composeInstructionsWithRules({
					agent: "practice",
					switches: { [segment]: true },
					registeredTools: [],
					practice: { chapterProbe: false, timedBudget: false, groupedBlock: false, labAvailable: false },
				});
				assert.ok(result.text.includes(overrideText), "override is not rewritten or filtered");
				assert.equal(result.text.includes("## Standing prohibitions"), false, "source fragment is replaced, not duplicated");
				const manifestSegment = result.manifest.segments.find((s) => s.path === segment)!;
				assert.equal(manifestSegment.source, "override");
				assert.equal(manifestSegment.injectedRuleIds.length, 0);
				assert.equal(manifestSegment.gatedRuleIds.length, 0);
				assert.equal(manifestSegment.fallbackRuleIds.length, 0);

				const off = composeInstructionsWithRules({
					agent: "practice",
					switches: {},
				});
				assert.equal(off.text.includes(overrideText), false, "disabled switch uses source, not override file");
			});
		} finally {
			promptOverrides.deleteOverride(segment);
		}
	});

	it("reuses existing Phase 2 tool guidance without changing registries or overrides", () => {
		const toggles = { research: false, pdf: false, demo: false, visual: false };
		const previous = process.env[TOOL_GUIDANCE_ENV];
		process.env[TOOL_GUIDANCE_ENV] = "1";
		try {
			const baseline = composeInstructions("teacher", {});
			const withGuidance = withRules(() => composeInstructionsWithRules({
				agent: "teacher",
				registeredTools: ["quiz", "ask_user_question", "read", "ls", "find", "grep", "show_image"],
				segments: effectivePromptSegments("teacher", {}, { readDisabledOverrides: false }),
			}));
			assert.equal(withGuidance.manifest.toolGuidance, true);
			assert.notEqual(withGuidance.text, baseline);
			assert.doesNotMatch(withGuidance.text, /## Background research/);
			assert.match(withGuidance.text, /## Learner source files/);
			assert.match(withGuidance.text, /The plan is the landscape/);
			void toggles;
		} finally {
			if (previous === undefined) delete process.env[TOOL_GUIDANCE_ENV];
			else process.env[TOOL_GUIDANCE_ENV] = previous;
		}
	});
});

describe("62-scenario regression guard", () => {
	it("keeps the approved scenario fixture registered and preserves protected semantics across all 62 scenarios", () => {
		const scenarios = JSON.parse(
			fs.readFileSync(path.join(process.cwd(), "tests", "fixtures", "context-quality-scenarios.json"), "utf-8"),
		) as Array<{ id: string; category: string; dimensions: string[] }>;
		assert.equal(scenarios.length, 62);
		const scenarioIds = new Set(scenarios.map((scenario) => scenario.id));
		assert.equal(scenarioIds.size, 62);
		const ledger = buildRuleLedger();
		for (const entry of ledger.entries) {
			for (const scenario of entry.testScenarios) {
				assert.ok(scenarioIds.has(scenario), `${entry.ruleId} references known scenario ${scenario}`);
			}
		}
		withRules(() => {
			const teacher = composeInstructionsWithRules({ agent: "teacher", registeredTools: ALL_TEACHER_TOOLS });
			const practice = composeInstructionsWithRules({
				agent: "practice",
				registeredTools: ALL_PRACTICE_TOOLS,
				practice: { chapterProbe: false, timedBudget: false, groupedBlock: false, labAvailable: false },
			});
			for (const scenario of scenarios) {
				assert.ok(scenario.dimensions.length > 0, scenario.id);
				if (scenario.category === "侧聊") continue;
				assert.equal(teacher.manifest.mode, "rules", scenario.id);
				assert.match(teacher.text, /Never build on a step he hasn't demonstrated/, scenario.id);
				assert.match(teacher.text, /Unconditional truths first|unconditional truth/, scenario.id);
				assert.equal(practice.manifest.practice.safetyProtected, true, scenario.id);
				assert.match(practice.text, /Never pose a problem you have not solved and tried to shortcut\./, scenario.id);
				assert.match(practice.text, /Never soften a verdict or inflate one\./, scenario.id);
				assert.match(practice.text, /Stop when evidence is sufficient\./, scenario.id);
			}
		});
	});
});
