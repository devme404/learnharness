/**
 * Lab execution, compiled drill bank, and local IDE snapshot contracts
 * (Cognitive Harness 2.0, §2.1, §3.1, §6.1, §6.2).
 *
 * Pure browser-safe types — zero Node.js or IO imports.
 */

import type { EpistemicTier } from "./epistemic.ts";

export type LabLanguage =
	| "c"
	| "cpp"
	| "rust"
	| "go"
	| "python"
	| "verilog"
	| "typescript"
	| "other";

export interface LabExecutionSpec {
	labId: string;
	/** Dependency fingerprint used to key `<LH_DATA_DIR>/lab-cache/<labId>-<depHash>/`. */
	depHash: string;
	courseId?: string;
	nodeIds?: string[];
	language: LabLanguage;
	workspaceDir: string;
	/** Relative paths inside `workspaceDir` that learner edits may touch. */
	editablePaths: string[];
	compileCommand?: string[];
	testCommand: string[];
	compileTimeoutMs?: number;
	testTimeoutMs?: number;
	maxRssBytes?: number;
	seed?: number;
	env?: Record<string, string>;
	/** Optional inline file contents mapped by relative editable path. */
	files?: Record<string, string>;
}

export interface StructuredTestCaseResult {
	name: string;
	passed: boolean;
	durationMs?: number;
	message?: string;
	expected?: string;
	actual?: string;
	metrics?: Record<string, number>;
}

export interface StructuredTestReport {
	schemaVersion: 1;
	passed: boolean;
	total: number;
	passedCount: number;
	failedCount: number;
	seed?: number;
	cases: StructuredTestCaseResult[];
	metrics?: Record<string, number>;
	summary?: string;
}

export interface LabExecutionResult {
	labId: string;
	phase: "compile" | "test";
	ok: boolean;
	exitCode: number | null;
	timedOut: boolean;
	oomKilled: boolean;
	durationMs: number;
	peakRssBytes?: number;
	stdout: string;
	stderr: string;
	report?: StructuredTestReport;
	cacheDir?: string;
}

export type DrillVerificationKind =
	| "sympy"
	| "unit_test"
	| "rubric_adversarial"
	| "manual";

export type DrillGenerationKind =
	| "recall"
	| "discrimination"
	| "application"
	| "transfer";

export interface CompiledDrillItem {
	drillId: string;
	nodeId: string;
	courseId?: string;
	questionType: string;
	prompt: string;
	options?: Array<{ id: string; label: string }>;
	/** Correct option id for fixed-option drills; reference answer for semantic drills. */
	correctAnswer?: string;
	/** Concepts the answer must demonstrate (semantic grading). */
	concepts?: string[];
	/** Applicability conditions / regime predicates the answer must respect. */
	conditions?: string[];
	/** Generation mode; legacy drills without this field are treated as recall. */
	drillKind?: DrillGenerationKind;
	rubric?: string;
	expectedTimeLimitMs?: number;
	repTag?: string;
	tier?: EpistemicTier;
	verifiedBy: DrillVerificationKind;
	seed?: number;
	createdAt: string;
	retiredAt?: string;
}

export interface LocalProjectRegistration {
	projectId: string;
	name: string;
	repoPath: string;
	courseId?: string;
	nodeIds?: string[];
	registeredAt: string;
	lastSnapshotAt?: string;
}

export interface LocalProjectDiffSlice {
	filePath: string;
	hunkHeader?: string;
	diffText: string;
	addedLines: number;
	removedLines: number;
	suspicionScore?: number;
}

export interface LocalProjectSnapshot {
	snapshotId: string;
	projectId: string;
	courseId?: string;
	capturedAt: string;
	source: "capture_cmd" | "post_commit" | "manual";
	command?: string;
	exitCode?: number;
	commitSha?: string;
	branch?: string;
	diffSlices: LocalProjectDiffSlice[];
	testReport?: StructuredTestReport;
	stderrExcerpt?: string;
	relatedNodeIds?: string[];
}
