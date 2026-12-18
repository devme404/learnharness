/**
 * Tests for offline Q6 micro-drill compiler (`src/agent/drill-compiler/index.ts`).
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import type { CompiledDrillItem } from "../src/core/contracts/lab.ts";
import {
	buildDeterministicDrillCandidates,
	compileMicroDrillsBatch,
} from "../src/agent/drill-compiler/index.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-drill-compiler-test-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_DATA, "auth.json");

const { createDrillBankStore } = await import("../src/store/drill-bank.ts");
const { buildPythonProbeHarness, createLabRunner } = await import("../src/store/lab-runner.ts");

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("compileMicroDrillsBatch", () => {
	it("verifies programmatic Q6 drills with LabRunner and rejects failed or unverified candidates", async () => {
		const drillsFile = path.join(TMP_DATA, "drills", "compiled.jsonl");
		const store = createDrillBankStore(drillsFile);
		const runner = createLabRunner({
			cacheRootDir: path.join(TMP_DATA, "lab-cache"),
			allowBwrap: false,
		});

		const wsValid = path.join(TMP_DATA, "ws-valid");
		const wsBroken = path.join(TMP_DATA, "ws-broken");
		fs.mkdirSync(wsValid, { recursive: true });
		fs.mkdirSync(wsBroken, { recursive: true });

		const existing: CompiledDrillItem[] = [
			{
				drillId: "q6_existing_1",
				nodeId: "n_grad",
				courseId: "ml101",
				questionType: "Q6",
				prompt: "Already compiled prompt",
				correctAnswer: "2x",
				expectedTimeLimitMs: 12_000,
				verifiedBy: "unit_test",
				createdAt: "2026-10-01T00:00:00.000Z",
			},
		];
		store.appendDrills(existing);

		const passingScript = buildPythonProbeHarness({
			probes: ["gradcheck_float64"],
			setupCode: "def f(x): return sum(v * v for v in x), [2.0 * v for v in x]",
			extraChecks: [{ name: "grad_ok", body: "probe_gradcheck_float64(f)" }],
		});

		const failingScript = buildPythonProbeHarness({
			probes: ["gradcheck_float64"],
			setupCode: "def f(x): return sum(v * v for v in x), [99.0 * v for v in x]",
			extraChecks: [{ name: "grad_bad", body: "probe_gradcheck_float64(f)" }],
		});

		const result = await compileMicroDrillsBatch({
			targets: [
				{
					nodeId: "n_grad",
					courseId: "ml101",
					name: "Quadratic gradient",
					statement: "d/dx (x^2) = 2x",
					tier: 2,
					seed: 11,
				},
			],
			existingDrills: existing,
			runner,
			store,
			nowIso: () => "2026-12-07T00:00:00.000Z",
			generateFn: async ({ target, existingDrills }) => {
				assert.equal(existingDrills.length, 1);
				return [
					// 1. Valid programmatically verified drill -> must be stored
					{
						drill: {
							drillId: "q6_verified_ok",
							nodeId: target.nodeId,
							courseId: target.courseId,
							questionType: "Q6",
							prompt: "Compute grad of ||x||^2 at x",
							correctAnswer: "2x",
							expectedTimeLimitMs: 15_000,
							verifiedBy: "unit_test",
							seed: 11,
						},
						verificationSpec: {
							labId: "drill-verify-ok",
							depHash: "v1",
							language: "python",
							workspaceDir: wsValid,
							editablePaths: ["verify.py"],
							files: { "verify.py": passingScript },
							seed: 11,
							testCommand: ["python3", "verify.py"],
						},
					},
					// 2. Failing verifier -> must be rejected and NOT stored
					{
						drill: {
							drillId: "q6_bad_math",
							nodeId: target.nodeId,
							courseId: target.courseId,
							questionType: "Q6",
							prompt: "Compute grad of ||x||^2 (broken answer 99x)",
							correctAnswer: "99x",
							verifiedBy: "sympy",
						},
						verificationSpec: {
							labId: "drill-verify-fail",
							depHash: "v1",
							language: "python",
							workspaceDir: wsBroken,
							editablePaths: ["verify.py"],
							files: { "verify.py": failingScript },
							seed: 11,
							testCommand: ["python3", "verify.py"],
						},
					},
					// 3. Claims sympy without verificationSpec -> must be rejected
					{
						drill: {
							drillId: "q6_unverified_sympy",
							nodeId: target.nodeId,
							questionType: "Q6",
							prompt: "Unverified sympy claim",
							verifiedBy: "sympy",
						},
					},
					// 4. Duplicate of existing drill prompt -> must be rejected
					{
						drill: {
							drillId: "q6_dup_prompt",
							nodeId: target.nodeId,
							questionType: "Q6",
							prompt: "  already   compiled prompt ",
							verifiedBy: "manual",
						},
					},
					// 5. Rubric adversarial without rubric -> must be rejected
					{
						drill: {
							drillId: "q6_missing_rubric",
							nodeId: target.nodeId,
							questionType: "Q6",
							prompt: "No rubric provided",
							verifiedBy: "rubric_adversarial",
						},
					},
					// 6. Rubric adversarial with rubric -> accepted
					{
						drill: {
							drillId: "q6_rubric_ok",
							nodeId: target.nodeId,
							courseId: target.courseId,
							questionType: "Q6",
							prompt: "Identify why 2x scales linearly with x",
							rubric: "Mentions derivative of x_i^2 wrt x_i is 2x_i independently.",
							verifiedBy: "rubric_adversarial",
						},
					},
				];
			},
		});

		assert.equal(result.attempted, 6);
		assert.equal(result.accepted.length, 2);
		assert.equal(result.appendedCount, 2);
		assert.deepEqual(
			result.accepted.map((d) => d.drillId),
			["q6_verified_ok", "q6_rubric_ok"],
		);
		assert.deepEqual(
			result.rejected.map((r) => [r.drillId, r.reason]),
			[
				["q6_bad_math", "programmatic_verification_failed"],
				["q6_unverified_sympy", "missing_programmatic_verifier"],
				["q6_dup_prompt", "duplicate_drill"],
				["q6_missing_rubric", "missing_rubric"],
			],
		);
		assert.equal(result.rejected[0]?.labResult?.report?.passed, false);

		const stored = store.readDrills();
		assert.deepEqual(
			stored.map((d) => d.drillId),
			["q6_existing_1", "q6_verified_ok", "q6_rubric_ok"],
		);
	});

	it("generates recall/discrimination/application/transfer candidates and dedups repeated precompiles", async () => {
		const drillsFile = path.join(TMP_DATA, "drills", "compiled-modes.jsonl");
		const store = createDrillBankStore(drillsFile);
		const runner = createLabRunner({
			cacheRootDir: path.join(TMP_DATA, "lab-cache"),
			allowBwrap: false,
		});
		const target = {
			nodeId: "n_modes",
			courseId: "cs_modes",
			name: "Deadlock prevention",
			statement: "Break circular wait via a global lock order.",
			regime: ["multi_threaded", "blocking_locks"],
			tier: 2 as const,
		};
		const generateFn = ({ target: t }: { target: typeof target }) =>
			buildDeterministicDrillCandidates(t);

		const first = await compileMicroDrillsBatch({
			targets: [target],
			runner,
			store,
			nowIso: () => "2027-02-02T00:00:00.000Z",
			generateFn: generateFn as never,
		});
		assert.equal(first.accepted.length, 4);
		assert.deepEqual(
			first.accepted.map((d) => d.drillKind),
			["recall", "discrimination", "application", "transfer"],
		);
		assert.equal(new Set(first.accepted.map((d) => d.drillId)).size, 4);
		assert.equal(new Set(first.accepted.map((d) => d.prompt)).size, 4);
		assert.ok(first.accepted.every((d) => d.concepts?.includes("Deadlock prevention")));
		assert.ok(first.accepted.every((d) => d.conditions?.includes("multi_threaded")));
		assert.equal(first.appendedCount, 4);

		const second = await compileMicroDrillsBatch({
			targets: [target],
			runner,
			store,
			nowIso: () => "2027-02-02T00:00:01.000Z",
			generateFn: generateFn as never,
		});
		assert.equal(second.accepted.length, 0);
		assert.equal(second.appendedCount, 0);
		assert.equal(second.rejected.length, 4);
		assert.ok(second.rejected.every((r) => r.reason === "duplicate_drill"));
	});
});
