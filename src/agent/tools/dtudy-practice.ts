import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { Type, type Static } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { parsonsAdmissionProblems } from "../../core/assessment/parsons.ts";
import { practiceProblemBudgetProblems } from "../../core/learning-activity.ts";
import { resolveTargetId } from "../../core/chains.ts";
import type { LabExecutionSpec, LabLanguage } from "../../core/contracts/lab.ts";
import type { LabRunnerPort } from "../../core/ports.ts";
import type { ToolScope } from "../../core/session-scope.ts";
import { invalidInputResult, serverExecute } from "../tool-execute.ts";

/** Dtudy additions to the practice tool context. */
export interface DtudyPracticeContext {
	/** Scoped chain list; a targetChainId whose endpoints leave the scope is rejected. */
	graphChains?: () => ReadonlyArray<{ id: string; premises: string[]; conclusion: string }>;
	/** Uniform session scope; material/restricted sessions narrow file/job tools. */
	toolScope?: ToolScope;
	/** Optional isolated Track A lab runner (`run_lab_probe` tool). */
	labRunner?: LabRunnerPort;
	/** Optional per-problem time budget (learningContext.budgetMinutes). */
	budgetMinutes?: number;
}

export interface DtudyPracticeProblemInput {
	target?: string[];
	targetChainId?: string;
	statement?: unknown;
	modelSolution?: unknown;
	questionKind?: unknown;
	parsonsItems?: unknown;
}

export const dtudyProblemExtraProps = {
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
};

export const dtudyConcludeExtraProps = {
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
};

export function dtudyProblemDescriptionAddendum(): string {
	return " Use recent course-scoped evidence first: diagnose, skip reskinned exercises after an independent solution, " +
		"test assumptions/transfer/method selection rather than merely harder math, and stop when evidence is sufficient. " +
		"For chapter/diagnostic probes, set target only to the propositions this problem actually exercises — never tag every listed target by default. " +
		"In timed sessions, keep the problem and committed solution within the session time budget; the tool rejects overlong or compound output so you can retry tighter.";
}

export function dtudyConcludeDescriptionAddendum(): string {
	return " Call only after a correct solution or an explicit request to end the problem. A request for hints or answers, " +
		"a wrong attempt, or frustration alone never authorizes movedOn or surrendered. Give a hint without calling this tool. " +
		"For chapter/diagnostic probes, include nodeAttributions only for propositions actually tested; untested targets receive no fallback credit.";
}

export function dtudyAdmitPracticeProblem(
	input: DtudyPracticeProblemInput,
	toolName: string,
	graphNodes?: () => ReadonlyArray<Pick<import("../../core/contracts/graph.ts").GraphNode, "id" | "name">>,
	graphChains?: () => ReadonlyArray<{ id: string; premises: string[]; conclusion: string }>,
	budgetMinutes?: number,
) {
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
	return undefined;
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

/** Apply Dtudy narrow-scope filtering to a built practice tool registry. */
export function dtudyPracticeTools(
	ctx: DtudyPracticeContext,
	tools: Record<string, AgentTool<any>>,
): Record<string, AgentTool<any>> {
	const narrow = Boolean(
		ctx.toolScope &&
			(ctx.toolScope.materialOnly || ctx.toolScope.status === "restricted"),
	);
	const sandboxUnavailable = ctx.labRunner?.getSandboxStatus?.().available === false;
	if (!narrow && !sandboxUnavailable) return tools;
	const out = { ...tools };
	if (sandboxUnavailable) {
		delete out.run_lab_probe;
	}
	if (narrow) {
		for (const name of [
			"read",
			"ls",
			"find",
			"grep",
			"show_image",
			"research",
			"pdf",
			"list_sessions",
			"list_propositions",
			"run_lab_probe",
		]) {
			delete out[name];
		}
	}
	return out;
}
