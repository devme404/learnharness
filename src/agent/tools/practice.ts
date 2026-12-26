/**
 * THE PRACTICE TOOLS (practice sessions, owner design 2026-10-04): the
 * practice agent's interaction tools — `problem` (pose: terminates the turn;
 * the commitment rides the call's arguments, hidden from the learner UI)
 * and `conclude` (end the problem: normal result, allowing closing prose).
 * The registry also carries side tools. The gating law (owner
 * ruling): an agent cannot pose while a problem is active and cannot
 * conclude with nothing active — activeProblemOf is the single fold both
 * gates read.
 *
 * Mechanics-only descriptions (the doctrine ruling, 2026-10-04): the tool
 * descriptions carry WHAT to pass and WHAT happens — the theory, the
 * commit-before-pose law, the hint ladder all live in the system prompt
 * (prompts/practice/10-doctrine.md).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { Type, type Static } from "typebox";
import { practiceProblemInputSchema } from "../../core/practice-problems.ts";
import { parsonsAdmissionProblems } from "../../core/assessment/parsons.ts";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { LabExecutionSpec, LabLanguage } from "../../core/contracts/lab.ts";
import type { LabRunnerPort } from "../../core/ports.ts";
import { resolveTargetId } from "../../core/chains.ts";
import { readTool } from "./read.ts";
import { lsTool } from "./ls.ts";
import { findTool } from "./find.ts";
import { grepTool } from "./grep.ts";
import { jobTools, type JobToolContext } from "./jobs.ts";
import { proberGraphTools, type GraphToolContext } from "./graph.ts";
import { createShowImageTool } from "./show-image.ts";
import type { ChatStore } from "../../core/ports.ts";
import { activeProblemOf } from "../../core/native-messages.ts";
import type { LhMessage } from "../../core/native-messages.ts";
import { practiceProblemBudgetProblems } from "../../core/learning-activity.ts";
import { concludeResult, invalidInputResult, problemResult, serverExecute } from "../tool-execute.ts";
import { healEncodedArguments, healToolRecord } from "./heal.ts";
import type { ToolScope } from "../../core/session-scope.ts";


/** The record-reading context the gates need (the plan-tools idiom). */
export interface PracticeToolContext {
	chatId: string;
	chatStore: { getChat(id: string): { messages: LhMessage[]; kind?: string } | null } & Partial<Pick<ChatStore, "saveImageSnapshot">>;
	/** The WHOLE-graph node list, read fresh per pose (owner round 9 — the
	 *  mastery-trace contract): targets validate against every proposition,
	 *  not just the session's picks, so pickless sessions and future
	 *  graph-tools poses stay valid. Absent (tests) = no validation. */
	graphNodes?: () => ReadonlyArray<Pick<import("../../core/contracts/graph.ts").GraphNode, "id" | "name">>;
	/** Scoped chain list; a targetChainId whose endpoints leave the scope is rejected. */
	graphChains?: () => ReadonlyArray<{ id: string; premises: string[]; conclusion: string }>;
	/** Uniform session scope; material/restricted sessions narrow file/job tools. */
	toolScope?: ToolScope;
	/** THE RARELY-NEEDED SET (owner round 10, 2026-10-05): the map readers
	 *  behind the SAME settings gate as the prober's (graphToolsEnabled at
	 *  the composition root); the research + pdf jobs (both keyless).
	 *  Each absent context (tests) = absent from the registry. */
	graph?: GraphToolContext;
	jobs?: JobToolContext;
	/** Optional isolated Track A lab runner (`run_lab_probe` tool). */
	labRunner?: LabRunnerPort;
	/** Optional per-problem time budget (learningContext.budgetMinutes). */
	budgetMinutes?: number;
}

/** TURN-SCOPED GATE STATE (the BKT incident, 2026-10-05): the gates used
 *  to read the STORED record — but the record freezes at the turn's
 *  write-ahead (persistTurn lands only at turn END), so a mid-turn
 *  conclude → pose pair could never see each other: every conclude
 *  succeeded against the stale record and every following pose died on
 *  "a problem is already active" until the model gave up ("the problem
 *  slot is stuck"). The gate seeds ONCE from the record at construction
 *  (one practiceTools per turn — chat-handler builds the agent per
 *  request, so there is no cross-turn leakage), and the executes flip
 *  this closure — the intra-turn truth the record cannot hold yet. */
export interface PracticeGate {
	problemActive: boolean;
}

/** Seed the turn's gate from the record (result-aware activeProblemOf —
 *  only a cleanly-posed problem counts). */
export function createPracticeGate(ctx: PracticeToolContext): PracticeGate {
	const record = ctx.chatStore.getChat(ctx.chatId);
	return { problemActive: record ? activeProblemOf(record.messages) !== null : false };
}

// ─── problem: the pose ───────────────────────────────────────────────────────

export const problemInputObject = Type.Object({
	...practiceProblemInputSchema.properties,
	targetChainId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Optional reasoning chain id locked for FIRe credit propagation upon conclusion.",
		}),
	),
	decisionNodes: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			description: "Optional decision/branching node ids exercised by this problem.",
		}),
	),
	regimeCheckIds: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			description: "Optional node ids whose applicability regime predicates must be explicitly checked.",
		}),
	),
	essentialClaims: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			description: "Optional atomic English causal/boundary claims required for mastery credit.",
		}),
	),
	forbiddenConflations: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			description: "Optional known misconceptions/conflations that must not be credited.",
		}),
	),
	questionKind: Type.Optional(
		Type.Union(
			[
				Type.Literal("Q1"),
				Type.Literal("Q2"),
				Type.Literal("Q3"),
				Type.Literal("Q4"),
				Type.Literal("Q5"),
				Type.Literal("Q6"),
				Type.Literal("Q7"),
				Type.Literal("Q8"),
				Type.Literal("Q9"),
				Type.Literal("Q10"),
			],
			{ description: "Optional KLI x Tier x TAP question primitive (Q1–Q10)." },
		),
	),
	parsonsItems: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.String({ minLength: 1, description: "Unique step id within this problem." }),
				text: Type.String({ minLength: 1, description: "Learner-visible step text (never the hidden modelSolution)." }),
				isDistractor: Type.Optional(Type.Boolean({ description: "True for an irrelevant decoy step; distractors need no orderIndex." })),
				orderIndex: Type.Optional(Type.Number({ description: "REQUIRED on every non-distractor step: explicit unique non-negative integer solution position. Never omit or duplicate it." })),
			}),
			{
				description:
					"Required for Q4 Parsons ordering. Provide at least 2 non-distractor steps with unique ids/texts, an explicit unique non-negative integer orderIndex on every required step, and optional isDistractor decoys. Supply the array in shuffled order (never the solution order): it is the learner's initial order and grading sorts required steps by orderIndex.",
			},
		),
	),
});

export type ProblemInput = Static<typeof problemInputObject>;

export function problemTool(
	gate: PracticeGate,
	graphNodes?: PracticeToolContext["graphNodes"],
	graphChains?: PracticeToolContext["graphChains"],
	budgetMinutes?: number,
): AgentTool<typeof problemInputObject> {
	return {
		name: "problem",
		label: "problem",
		description:
			"Pose one practice problem. Ends the turn — the learner works in the thinking field; their thinking " +
			"traces and answer commits arrive back as labeled messages. The modelSolution rides this call's " +
			"arguments and stays hidden from the learner until you conclude (conclude shows it verbatim — the " +
			"reveal needs no new field). Only one problem may be active — conclude it before posing the next. " +
			"Use recent course-scoped evidence first: diagnose, skip reskinned exercises after an independent solution, " +
			"test assumptions/transfer/method selection rather than merely harder math, and stop when evidence is sufficient. " +
			"For chapter/diagnostic probes, set target only to the propositions this problem actually exercises — never tag every listed target by default. " +
			"In timed sessions, keep the problem and committed solution within the session time budget; the tool rejects overlong or compound output so you can retry tighter.",
		parameters: problemInputObject,
		executionMode: "sequential",
		prepareArguments: (args: unknown) => {
			const healed = healEncodedArguments(args, problemInputObject);
			// TARGET NORMALIZATION (owner round 9): names silently become ids —
			// the RECORD carries canonical ids (the mastery trace groups on
			// them); unresolvable strings pass through for execute to reject.
			// UNTAGGED PROBLEMS (owner round 12): an explicit empty list is
			// the model saying "no targets" — healed AWAY, so the record's
			// canonical form is tagged-or-absent, never [].
			if (!graphNodes) {
				const bare = (healed as { target?: unknown }).target;
				return Array.isArray(bare) && bare.length === 0
					? ({ ...(healed as Record<string, unknown>), target: undefined } as never)
					: (healed as never);
			}
			const target = (healed as { target?: unknown }).target;
			if (!Array.isArray(target) || target.length === 0) {
				return { ...(healed as Record<string, unknown>), target: undefined } as never;
			}
			const list = graphNodes();
			const normalized = target.map((t) =>
				typeof t === "string" ? (resolveTargetId(t, list) ?? t) : t,
			);
			if (normalized.every((t, i) => t === target[i])) return healed as never;
			return { ...(healed as Record<string, unknown>), target: normalized } as never;
		},
		execute: async (_toolCallId, input) => {
			return (
				admitPracticeProblem(gate, input, graphNodes, "problem", graphChains, budgetMinutes) ??
				problemResult()
			);
		},
	};
}

/** One synchronous admission for native AND plugin poses; no await can split the gate. */
export function admitPracticeProblem(
	gate: PracticeGate,
	input: {
		target?: string[];
		targetChainId?: string;
		statement?: unknown;
		modelSolution?: unknown;
		questionKind?: unknown;
		parsonsItems?: unknown;
	},
	graphNodes?: PracticeToolContext["graphNodes"],
	toolName = "problem",
	graphChains?: PracticeToolContext["graphChains"],
	budgetMinutes?: number,
) {
	if (gate.problemActive) return invalidInputResult(toolName, ["a problem is already active — call conclude on it before posing the next one"]);
	if (graphNodes && input.target?.length) {
		const list = graphNodes();
		const unknown = input.target.filter(target => resolveTargetId(target, list) === null);
		if (unknown.length) return invalidInputResult(toolName, [`target ${JSON.stringify(unknown)} is not a known proposition — targets must be proposition ids from the session context; if the material is not in the map, omit target entirely`]);
	}
	if (graphNodes && input.targetChainId) {
		const list = graphNodes();
		const chain = graphChains?.().find((item) => item.id === input.targetChainId);
		const endpoints = chain ? [...chain.premises, chain.conclusion] : [];
		if (!chain || endpoints.some((endpoint) => resolveTargetId(endpoint, list) === null)) {
			return invalidInputResult(toolName, [
				`targetChainId ${JSON.stringify(input.targetChainId)} is not a chain within this session's scope`,
			]);
		}
	}
	const parsonsProblems = parsonsAdmissionProblems(input);
	if (parsonsProblems.length) return invalidInputResult(toolName, parsonsProblems);
	const budgetProblems = practiceProblemBudgetProblems(input, budgetMinutes);
	if (budgetProblems.length) return invalidInputResult(toolName, budgetProblems);
	gate.problemActive = true;
	return undefined;
}

// ─── conclude: the end of a problem ──────────────────────────────────────────

export const concludeInputObject = Type.Object({
	outcome: Type.Union(
		[
			Type.Literal("solved"),
			Type.Literal("solvedWithHints"),
			Type.Literal("movedOn"),
			Type.Literal("surrendered"),
			Type.Literal("dismissed"),
		],
		{ description: "REQUIRED — the outcome: solved, solvedWithHints, movedOn, or surrendered — bare words, no quotes (dismissed is synthesized, never yours)." },
	),
	verdict: Type.String({
		description: "REQUIRED — the plain-language verdict: what was credited, where it broke. On a wrong answer: localize the break, do NOT give the correction.",
	}),
	rung: Type.Union(
		[Type.Literal("R0"), Type.Literal("R1"), Type.Literal("R2"), Type.Literal("R3"), Type.Literal("R4"), Type.Literal("R5"), Type.Null()],
		{ description: "REQUIRED — the hint-ladder rung the problem needed: R0 through R5, or null = no hint was given (bare, no quotes)." },
	),
	missClass: Type.Union(
		[
			Type.Literal("cue"),
			Type.Literal("discrimination"),
			Type.Literal("execution"),
			Type.Literal("careless"),
			Type.Literal("structural"),
			Type.Null(),
		],
		{ description: "REQUIRED — the miss classification: cue, discrimination, execution, careless, or structural — or null = no miss (bare, no quotes)." },
	),
	retest: Type.Boolean({ description: "REQUIRED — true marks the problem for a fresh-surface retest before the session ends." }),
	nodeAttributions: Type.Optional(
		Type.Array(
			Type.Object({
				nodeId: Type.String({ minLength: 1 }),
				status: Type.Union([
					Type.Literal("demonstrated"),
					Type.Literal("bypassed"),
					Type.Literal("slipped"),
					Type.Literal("failed"),
				]),
				errorKind: Type.Optional(
					Type.Union([
						Type.Literal("cue_miss"),
						Type.Literal("discrimination_error"),
						Type.Literal("execution_slip"),
						Type.Literal("careless"),
						Type.Literal("structural"),
						Type.Literal("regime_bypassed"),
					]),
				),
				targetChainId: Type.Optional(Type.String({ minLength: 1 })),
				tierEvaluated: Type.Optional(
					Type.Union([Type.Literal(0), Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
				),
				repUsed: Type.Optional(
					Type.Object({
						input: Type.String(),
						output: Type.String(),
					}),
				),
				regimeTag: Type.Optional(Type.String()),
				misconceptionTag: Type.Optional(Type.String()),
			}),
			{ description: "Per-node attribution outcomes for epistemic ledger synchronization; for chapter/diagnostic probes list only the propositions actually tested (never all listed targets by fallback)." },
		),
	),
	extractedClaims: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			description: "Optional rhetoric-stripped core claims extracted from the learner submission.",
		}),
	),
	auditPerEssentialClaim: Type.Optional(
		Type.Array(
			Type.Object({
				claim: Type.String({ minLength: 1 }),
				status: Type.Union([Type.Literal("met"), Type.Literal("partial"), Type.Literal("missing")]),
				exactQuote: Type.String(),
				evidenceSource: Type.Optional(
					Type.Union([
						Type.Literal("text"),
						Type.Literal("image"),
						Type.Literal("dictation"),
						Type.Literal("code"),
					]),
				),
			}),
			{ description: "Optional per-essential-claim audit with verbatim exactQuote evidence." },
		),
	),
	codeErrorPatterns: Type.Optional(
		Type.Array(
			Type.Object({
				pattern: Type.String({ minLength: 1 }),
				errorKind: Type.Optional(
					Type.Union([
						Type.Literal("cue_miss"),
						Type.Literal("discrimination_error"),
						Type.Literal("execution_slip"),
						Type.Literal("careless"),
						Type.Literal("structural"),
						Type.Literal("regime_bypassed"),
					]),
				),
				nodeId: Type.Optional(Type.String({ minLength: 1 })),
			}),
			{ description: "Optional recurring bug/error patterns observed during this attempt." },
		),
	),
	reviewCard: Type.Optional(
		Type.Object(
			{
				question: Type.String({
					description: "Optional short standalone Chinese conceptual-error question (at most 140 characters) grounded in this learner's specific misconception or missed condition.",
				}),
				answer: Type.String({
					description: "Optional concise Chinese corrective answer (at most 240 characters), using math notation when useful.",
				}),
			},
			{
				description:
					"OPTIONAL — only for a formal eligible missed practice conclusion (solvedWithHints / movedOn / surrendered): distill ONE short standalone Chinese conceptual-error question (<=140 characters) and its concise answer (<=240 characters, with math when useful), grounded only in the learner's specific misconception or missed condition. Never include the learner's verbatim work, never guess, and never emit a generic prompt; omit this field when no specific grounded error exists. Supply it on this existing conclude call — no new model request is made. Invalid suggestions are ignored when recommending cards and never affect grading.",
			},
		),
	),
});

export type ConcludeInput = Static<typeof concludeInputObject>;

export function concludeTool(gate: PracticeGate): AgentTool<typeof concludeInputObject> {
	return {
		name: "conclude",
		label: "conclude",
		description:
			"Conclude the active problem: records the outcome + verdict, reveals the committed solution, and frees " +
			"the learner's composer. After the result, say your closing words about the learner's work if useful, then " +
			"END YOUR TURN — no further tool calls. The next problem is NEVER posed here: it waits for the learner's " +
			"explicit go-ahead (a *Next problem* message, or their own words asking for the next one). Between problems, " +
			"answer their questions about the concluded one. Nothing may conclude unless a problem is active. " +
			"Call only after a correct solution or an explicit request to end the problem. A request for hints or answers, " +
			"a wrong attempt, or frustration alone never authorizes movedOn or surrendered. Give a hint without calling this tool. " +
			"For chapter/diagnostic probes, include nodeAttributions only for propositions actually tested; untested targets receive no fallback credit.",
		parameters: concludeInputObject,
		prepareArguments: (args: unknown) => healEncodedArguments(args, concludeInputObject) as never,
		executionMode: "sequential",
		execute: async (_toolCallId, _input) => {
			if (!gate.problemActive) {
				return invalidInputResult("conclude", ["no active problem to conclude — pose one first"]);
			}
			gate.problemActive = false;
			return concludeResult();
		},
	};
}

const DEFAULT_LAB_PROBE_TIMEOUT_MS = 5_000;
const MAX_LAB_PROBE_TIMEOUT_MS = 10_000;
const MAX_LAB_PROBE_OUTPUT_CHARS = 4_000;

export const runLabProbeInputObject = Type.Object({
	language: Type.Union(
		[
			Type.Literal("python"),
			Type.Literal("c"),
			Type.Literal("cpp"),
			Type.Literal("rust"),
			Type.Literal("node"),
		],
		{ description: "Language runtime/compiler for the isolated probe." },
	),
	code: Type.String({ minLength: 1, description: "Primary source code to execute or compile." }),
	testCode: Type.Optional(Type.String({ description: "Optional test harness/assertions appended to code." })),
	stdin: Type.Optional(Type.String({ description: "Optional stdin input fed to the executed process." })),
	timeoutMs: Type.Optional(
		Type.Number({ minimum: 100, maximum: MAX_LAB_PROBE_TIMEOUT_MS, description: "Timeout in ms (default 5000, max 10000)." }),
	),
});

export type RunLabProbeInput = Static<typeof runLabProbeInputObject>;

function truncateProbeOutput(text: string): { text: string; truncated: boolean } {
	if (text.length <= MAX_LAB_PROBE_OUTPUT_CHARS) return { text, truncated: false };
	return { text: text.slice(0, MAX_LAB_PROBE_OUTPUT_CHARS), truncated: true };
}

function stdinRunnerCommand(targetCommand: string[]): string[] {
	return [
		process.execPath,
		"-e",
		"const{spawnSync}=require('child_process'),fs=require('fs');" +
			`const r=spawnSync(${JSON.stringify(targetCommand[0])},${JSON.stringify(targetCommand.slice(1))},` +
			"{input:fs.readFileSync('stdin.txt'),stdio:['pipe','inherit','inherit']});process.exit(r.status??1);",
	];
}

function buildLabProbeSpec(
	input: RunLabProbeInput,
	workspaceDir: string,
	timeoutMs: number,
): LabExecutionSpec {
	const source = input.testCode?.trim() ? `${input.code}\n\n${input.testCode}\n` : input.code;
	const files: Record<string, string> = {};
	if (input.stdin !== undefined) {
		files["stdin.txt"] = input.stdin;
	}

	let language: LabLanguage;
	let compileCommand: string[] | undefined;
	let testCommand: string[];

	switch (input.language) {
		case "python": {
			language = "python";
			files["probe.py"] = source;
			testCommand =
				input.stdin !== undefined
					? [
							"python3",
							"-c",
							"import sys, runpy; sys.stdin = open('stdin.txt', 'r', encoding='utf-8'); runpy.run_path('probe.py', run_name='__main__')",
						]
					: ["python3", "probe.py"];
			break;
		}
		case "node": {
			language = "other";
			files["probe.js"] = source;
			testCommand =
				input.stdin !== undefined
					? stdinRunnerCommand([process.execPath, "probe.js"])
					: [process.execPath, "probe.js"];
			break;
		}
		case "c": {
			language = "c";
			files["probe.c"] = source;
			compileCommand = ["cc", "-O2", "-std=c11", "probe.c", "-o", "probe_bin", "-lm"];
			testCommand =
				input.stdin !== undefined ? stdinRunnerCommand(["./probe_bin"]) : ["./probe_bin"];
			break;
		}
		case "cpp": {
			language = "cpp";
			files["probe.cpp"] = source;
			compileCommand = ["c++", "-O2", "-std=c++17", "probe.cpp", "-o", "probe_bin"];
			testCommand =
				input.stdin !== undefined ? stdinRunnerCommand(["./probe_bin"]) : ["./probe_bin"];
			break;
		}
		case "rust": {
			language = "rust";
			files["probe.rs"] = source;
			compileCommand = ["rustc", "-O", "probe.rs", "-o", "probe_bin"];
			testCommand =
				input.stdin !== undefined ? stdinRunnerCommand(["./probe_bin"]) : ["./probe_bin"];
			break;
		}
	}

	return {
		labId: `probe_${randomUUID().slice(0, 8)}`,
		depHash: `probe_${input.language}`,
		language,
		workspaceDir,
		editablePaths: Object.keys(files),
		files,
		...(compileCommand ? { compileCommand, compileTimeoutMs: timeoutMs } : {}),
		testCommand,
		testTimeoutMs: timeoutMs,
	};
}

/** Isolated Track A code-probe execution tool for practice verification. */
export function runLabProbeTool(labRunner: LabRunnerPort): AgentTool<typeof runLabProbeInputObject> {
	return {
		name: "run_lab_probe",
		label: "run_lab_probe",
		description:
			"Run an isolated short code/test probe via the Track A lab runner (Python, C, C++, Rust, or Node; timeout capped at 10s, stdout/stderr truncated to 4000 chars).",
		parameters: runLabProbeInputObject,
		execute: serverExecute("run_lab_probe", runLabProbeInputObject, async (input, ctx) => {
			const timeoutMs = Math.min(
				MAX_LAB_PROBE_TIMEOUT_MS,
				Math.max(100, Math.round(input.timeoutMs ?? DEFAULT_LAB_PROBE_TIMEOUT_MS)),
			);
			const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-lab-probe-"));
			try {
				const spec = buildLabProbeSpec(input, workspaceDir, timeoutMs);
				const result = await labRunner.runLab(spec, ctx.signal);
				const out = truncateProbeOutput(result.stdout);
				const err = truncateProbeOutput(result.stderr);
				return {
					ok: result.ok,
					language: input.language,
					phase: result.phase,
					exitCode: result.exitCode,
					timedOut: result.timedOut,
					oomKilled: result.oomKilled,
					durationMs: result.durationMs,
					timeoutMs,
					stdout: out.text,
					stderr: err.text,
					...(out.truncated ? { stdoutTruncated: true } : {}),
					...(err.truncated ? { stderrTruncated: true } : {}),
					...(result.report ? { report: result.report } : {}),
				};
			} catch (error) {
				if (ctx.signal?.aborted) throw error;
				const msg = error instanceof Error ? error.message : String(error);
				const err = truncateProbeOutput(msg);
				return {
					ok: false,
					language: input.language,
					phase: "test" as const,
					exitCode: null,
					timedOut: false,
					oomKilled: false,
					durationMs: 0,
					timeoutMs,
					stdout: "",
					stderr: err.text,
					...(err.truncated ? { stderrTruncated: true } : {}),
				};
			} finally {
				fs.rmSync(workspaceDir, { recursive: true, force: true });
			}
		}),
	};
}

/** The practice toolset (the practice agent's whole registry). */
export function practiceTools(ctx: PracticeToolContext, gate: PracticeGate = createPracticeGate(ctx)): Record<string, AgentTool<any>> {
	// ONE gate per turn, shared by native/plugin poses and conclude.
	// THE RARELY-NEEDED SET (owner round 10): read/ls/find/grep over the
	// learner's files (always — the same read-only set the teacher and
	// prober carry), show_image when the snapshot port is present, the
	// research + pdf jobs (available without search keys; demo/visual stay
	// teach-only), and the prober's map readers when the settings gate opened. None are
	// toggle-filtered: problem/conclude are the session; these are
	// exceptions the doctrine says to reach for rarely.
	const narrow = Boolean(
		ctx.toolScope &&
			(ctx.toolScope.materialOnly || ctx.toolScope.status === "restricted"),
	);
	const jobs = !narrow && ctx.jobs ? jobTools(ctx.jobs) : null;
	// healToolRecord (owner, 2026-10-09 — the whitehead generalization):
	// the standard argument heal over the WHOLE registry. problem/conclude
	// keep their own (target-normalizing) prepareArguments as the composed
	// inner pass; the double heal is idempotent by construction.
	return healToolRecord({
		problem: problemTool(gate, ctx.graphNodes, ctx.graphChains, ctx.budgetMinutes),
		conclude: concludeTool(gate),
		...(!narrow
			? {
					read: readTool,
					ls: lsTool,
					find: findTool,
					grep: grepTool,
					...(ctx.chatStore?.saveImageSnapshot
						? { show_image: createShowImageTool({ chatId: ctx.chatId, chatStore: { saveImageSnapshot: ctx.chatStore.saveImageSnapshot.bind(ctx.chatStore) }, canAnnotate: false }) }
						: {}),
					...(jobs?.research ? { research: jobs.research } : {}),
					...(jobs ? { pdf: jobs.pdf! } : {}),
				}
			: {}),
		...(!narrow && ctx.graph ? proberGraphTools(ctx.graph) : {}),
		...(!narrow && ctx.labRunner ? { run_lab_probe: runLabProbeTool(ctx.labRunner) } : {}),
	});
}
