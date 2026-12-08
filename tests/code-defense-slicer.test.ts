import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	assembleBoundedDefenseContext,
	extractBlockBoundaries,
	extractIdentifierCandidates,
	filterDiffEntries,
	parseGitDiffW,
	scoreAndSelectHotspots,
} from "../src/core/code-defense/index.ts";
import type { RecurringErrorEntry } from "../src/core/contracts/epistemic.ts";

describe("code-defense slicer (parseGitDiffW, block boundaries, bounded context)", () => {
	it("parses standard git diff -W hunks and honors maxLinesPerSymbol truncation", () => {
		const bodyLines = Array.from({ length: 28 }, (_, i) => `+  const v${i} = step(${i});`);
		const rawDiff = [
			"diff --git a/src/engine/solver.ts b/src/engine/solver.ts",
			"index 1111111..2222222 100644",
			"--- a/src/engine/solver.ts",
			"+++ b/src/engine/solver.ts",
			"@@ -10,4 +10,32 @@ export function solveLinearSystem(matrix: number[][]) {",
			"   const n = matrix.length;",
			...bodyLines,
			"   return n;",
		].join("\n");

		const slices = parseGitDiffW(rawDiff, 15);
		assert.equal(slices.length, 1);
		const slice = slices[0]!;
		assert.equal(slice.filePath, "src/engine/solver.ts");
		assert.equal(slice.symbolName, "solveLinearSystem");
		assert.equal(slice.truncated, true);
		assert.ok(slice.lineCount <= 15, `expected <= 15 lines, got ${slice.lineCount}`);
		assert.equal(slice.diffText.split("\n").length, slice.lineCount);
		assert.equal(slice.addedLines, 28);
		assert.equal(slice.isWhitespaceOnly, false);
	});

	it("extracts Verilog module..endmodule and SPICE .subckt..ends block boundaries", () => {
		const verilogSrc = [
			"// header",
			"module fifo_sync #(",
			"  parameter DEPTH = 8",
			")(",
			"  input logic clk,",
			"  input logic rst_n",
			");",
			"  always_ff @(posedge clk) begin",
			"    if (!rst_n) wr_ptr <= 0;",
			"  end",
			"endmodule",
		].join("\n");

		const vBlocks = extractBlockBoundaries(verilogSrc, "rtl/fifo_sync.sv");
		assert.equal(vBlocks.length, 1);
		assert.equal(vBlocks[0]?.kind, "verilog_module");
		assert.equal(vBlocks[0]?.name, "fifo_sync");
		assert.equal(vBlocks[0]?.startLine, 2);
		assert.equal(vBlocks[0]?.endLine, 11);

		const spiceSrc = [
			"* opamp netlist",
			".subckt diff_amp vinp vinn vout vdd vss",
			"M1 n1 vinp tail vss nmos w=2u l=180n",
			"M2 n2 vinn tail vss nmos w=2u l=180n",
			".ends diff_amp",
		].join("\n");

		const sBlocks = extractBlockBoundaries(spiceSrc, "analog/diff_amp.sp");
		assert.equal(sBlocks.length, 1);
		assert.equal(sBlocks[0]?.kind, "spice_subckt");
		assert.equal(sBlocks[0]?.name, "diff_amp");
		assert.equal(sBlocks[0]?.startLine, 2);
		assert.equal(sBlocks[0]?.endLine, 5);
	});

	it("falls back to indentation blocks when hunk context header is absent", () => {
		const rawDiff = [
			"diff --git a/sim/integrator.py b/sim/integrator.py",
			"--- a/sim/integrator.py",
			"+++ b/sim/integrator.py",
			"@@ -1,5 +1,8 @@",
			" def rk4_step(state, dt):",
			"+    if dt <= 0:",
			"+        raise ValueError('dt must be positive')",
			"+    k1 = deriv(state)",
			"     return state + dt * k1",
		].join("\n");

		const slices = parseGitDiffW(rawDiff, 40);
		assert.equal(slices.length, 1);
		assert.equal(slices[0]?.symbolName, "rk4_step");
		assert.equal(slices[0]?.language, "python");

		const indentSrc = [
			"def outer_loop(items):",
			"    total = 0",
			"    for x in items:",
			"        total += x",
			"    return total",
			"",
			"x = 1",
		].join("\n");
		const blocks = extractBlockBoundaries(indentSrc, "sim/integrator.py");
		assert.equal(blocks.length, 1);
		assert.equal(blocks[0]?.kind, "indent_block");
		assert.equal(blocks[0]?.name, "outer_loop");
	});

	it("extracts identifier candidates and keeps combined diff + grep context strictly <= 60 lines", () => {
		const diffText = [
			"@@ -1,4 +1,12 @@",
			"+  pthread_mutex_lock(&queue_lock);",
			"+  ring_buffer_push(active_queue, item);",
			"+  pthread_mutex_unlock(&queue_lock);",
		].join("\n");

		const identifiers = extractIdentifierCandidates(diffText, 8);
		assert.ok(identifiers.includes("pthread_mutex_lock"));
		assert.ok(identifiers.includes("ring_buffer_push"));
		assert.ok(!identifiers.includes("const"));

		const longSlices = [
			{
				filePath: "src/queue.c",
				symbolName: "enqueue_item",
				diffText: Array.from({ length: 75 }, (_, i) => `+  line_${i}();`).join("\n"),
			},
			{
				filePath: "src/worker.c",
				symbolName: "worker_loop",
				diffText: Array.from({ length: 30 }, (_, i) => `+  work_${i}();`).join("\n"),
			},
		];
		const grepSigs = Array.from(
			{ length: 20 },
			(_, i) => `src/header.h:${i + 1}:void helper_${i}(int x);`,
		);

		const bounded = assembleBoundedDefenseContext(longSlices, grepSigs, 60);
		assert.ok(bounded.totalLines <= 60, `expected <= 60 lines, got ${bounded.totalLines}`);
		assert.equal(bounded.contextText.split("\n").length, bounded.totalLines);
		assert.ok(bounded.includedSignatures > 0);
	});
});

describe("code-defense four-stage filter (filterDiffEntries)", () => {
	it("rejects whitespace-only, pure rename >= 90%, docs/lockfiles/configs/fixtures, and < 12 non-test lines without primitives", () => {
		const rawDiff = [
			// 1. Whitespace only
			"diff --git a/src/ws.ts b/src/ws.ts",
			"--- a/src/ws.ts",
			"+++ b/src/ws.ts",
			"@@ -1,2 +1,2 @@ export function ws() {",
			"-  return 1;",
			"+    return 1;",
			// 2. Pure rename 95%
			"diff --git a/src/old_name.ts b/src/new_name.ts",
			"similarity index 95%",
			"rename from src/old_name.ts",
			"rename to src/new_name.ts",
			// 3a. Docs
			"diff --git a/docs/design.md b/docs/design.md",
			"--- a/docs/design.md",
			"+++ b/docs/design.md",
			"@@ -1,1 +1,15 @@",
			...Array.from({ length: 15 }, (_, i) => `+Line ${i}`),
			// 3b. Lockfile
			"diff --git a/package-lock.json b/package-lock.json",
			"--- a/package-lock.json",
			"+++ b/package-lock.json",
			"@@ -1,1 +1,15 @@",
			...Array.from({ length: 15 }, (_, i) => `+  "k${i}": "${i}",`),
			// 3c. Config
			"diff --git a/tsconfig.json b/tsconfig.json",
			"--- a/tsconfig.json",
			"+++ b/tsconfig.json",
			"@@ -1,1 +1,15 @@",
			...Array.from({ length: 15 }, (_, i) => `+  "opt${i}": true,`),
			// 3d. Test fixture
			"diff --git a/tests/fixtures/sample.ts b/tests/fixtures/sample.ts",
			"--- a/tests/fixtures/sample.ts",
			"+++ b/tests/fixtures/sample.ts",
			"@@ -1,1 +1,15 @@",
			...Array.from({ length: 15 }, (_, i) => `+export const f${i} = ${i};`),
			// 3e. Test file (lines must NOT count toward 12-line production threshold)
			"diff --git a/tests/tiny.test.ts b/tests/tiny.test.ts",
			"--- a/tests/tiny.test.ts",
			"+++ b/tests/tiny.test.ts",
			"@@ -1,1 +1,20 @@",
			...Array.from({ length: 20 }, (_, i) => `+assert.equal(${i}, ${i});`),
			// 4. Small production file (< 12 non-test lines, no sensitive primitives)
			"diff --git a/src/tiny.ts b/src/tiny.ts",
			"--- a/src/tiny.ts",
			"+++ b/src/tiny.ts",
			"@@ -1,2 +1,5 @@ export function tinyHelper(x: number) {",
			"+  const y = x + 1;",
			"+  const z = y * 2;",
			"   return z;",
		].join("\n");

		const parsed = parseGitDiffW(rawDiff, 40);
		const result = filterDiffEntries(parsed);
		assert.equal(result.accepted.length, 0);
		assert.equal(result.nonTestEffectiveLines, 2);
		const reasons = new Map(result.rejected.map((r) => [r.entry.filePath, r.reason]));
		assert.equal(reasons.get("src/ws.ts"), "whitespace_only");
		assert.equal(reasons.get("src/new_name.ts"), "pure_rename");
		assert.equal(reasons.get("docs/design.md"), "docs_lockfile_config_fixture");
		assert.equal(reasons.get("package-lock.json"), "docs_lockfile_config_fixture");
		assert.equal(reasons.get("tsconfig.json"), "docs_lockfile_config_fixture");
		assert.equal(reasons.get("tests/fixtures/sample.ts"), "docs_lockfile_config_fixture");
		assert.equal(reasons.get("tests/tiny.test.ts"), "test_file");
		assert.equal(reasons.get("src/tiny.ts"), "below_threshold");
	});

	it("keeps small (< 12 lines) commits that touch sensitive concurrency/memory/numerical/RTL primitives", () => {
		const primitives = [
			{ file: "src/lock.cpp", line: "+  std::lock_guard<std::mutex> lk(mu);" },
			{ file: "src/cnt.rs", line: "+  AtomicUsize::fetch_add(&counter, 1, Ordering::Relaxed);" },
			{ file: "src/ffi.rs", line: "+  unsafe { ptr.write(val); }" },
			{ file: "src/mem.c", line: "+  void *buf = malloc(size);" },
			{ file: "src/worker.cpp", line: "+  worker.detach();" },
			{ file: "rtl/reg.sv", line: "+  always_ff @(posedge clk) q <= d;" },
			{ file: "src/bound.ts", line: "+  if (idx <= limit) return idx;" },
		];

		for (const item of primitives) {
			const rawDiff = [
				`diff --git a/${item.file} b/${item.file}`,
				`--- a/${item.file}`,
				`+++ b/${item.file}`,
				"@@ -1,1 +1,2 @@",
				item.line,
			].join("\n");
			const parsed = parseGitDiffW(rawDiff, 20);
			const res = filterDiffEntries(parsed);
			assert.equal(res.accepted.length, 1, `expected ${item.file} to pass filter`);
			assert.ok(res.matchedPrimitives.length >= 1);
		}
	});

	it("skips everything when commit message contains [skip-defense]", () => {
		const rawDiff = [
			"diff --git a/src/critical.rs b/src/critical.rs",
			"--- a/src/critical.rs",
			"+++ b/src/critical.rs",
			"@@ -1,1 +1,20 @@ pub unsafe fn touch() {",
			...Array.from({ length: 18 }, (_, i) => `+  let x_${i} = ${i};`),
		].join("\n");
		const parsed = parseGitDiffW(rawDiff, 40);
		const res = filterDiffEntries(parsed, { commitMessage: "chore: refactor [skip-defense]" });
		assert.equal(res.skippedByCommitMessage, true);
		assert.equal(res.accepted.length, 0);
	});
});

describe("code-defense hotspot scoring & question-mode routing", () => {
	it("scores one-shot >35 lines (+3), bypass after failures (+3), primitives (+2), recurring errors (+2), and caps at Top-1 (max 2 coupled)", () => {
		const bigLogicLines = Array.from({ length: 38 }, (_, i) =>
			i % 3 === 0
				? `+  if (buf[${i}] <= threshold && ready) { state = next_${i}; }`
				: `+  acc += compute_step(state, ${i});`,
		).join("\n");

		const entries = [
			{
				filePath: "src/scheduler.c",
				symbolName: "dispatch_batch",
				diffText: `@@ -1,2 +1,40 @@ void dispatch_batch() {\n${bigLogicLines}`,
				addedLines: 38,
				removedLines: 0,
			},
			{
				filePath: "src/scheduler.c",
				symbolName: "helper_acquire",
				diffText: "@@ -50,2 +50,6 @@ void helper_acquire() {\n+  pthread_mutex_lock(&m);\n+  dispatch_batch();",
				addedLines: 4,
				removedLines: 0,
			},
			{
				filePath: "src/unrelated.c",
				symbolName: "format_banner",
				diffText: "@@ -1,1 +1,4 @@ void format_banner() {\n+  puts(\"ok\");",
				addedLines: 2,
				removedLines: 0,
			},
		];

		const recurringErrors: RecurringErrorEntry[] = [
			{
				id: "err_1",
				errorKind: "structural",
				pattern: "dispatch_batch off-by-one boundary <=",
				count: 3,
				firstSeenAt: "2026-12-01T00:00:00Z",
				lastSeenAt: "2026-12-06T00:00:00Z",
			},
		];

		// Case 1: One-shot (>35 lines complex logic, no prior failures) + primitive (<=) + recurring error => 3 + 2 + 2 = 7
		const oneShotResult = scoreAndSelectHotspots(entries, null, recurringErrors);
		assert.equal(oneShotResult.selected[0]?.symbolName, "dispatch_batch");
		assert.equal(oneShotResult.selected[0]?.score, 7);
		assert.ok(oneShotResult.selected[0]?.factors.includes("one_shot_large_complex_commit"));
		assert.ok(oneShotResult.selected[0]?.factors.includes("sensitive_primitive"));
		assert.ok(oneShotResult.selected[0]?.factors.includes("recurring_error_match"));
		assert.ok(oneShotResult.selected.length <= 2);

		// Case 2: Multiple prior sanitizer failures then bypass pass (+3) targeting helper_acquire
		const bypassResult = scoreAndSelectHotspots(
			entries,
			{
				exitCode: 0,
				passed: true,
				attemptsBeforePass: 3,
				lastFailureExcerpt: "WARNING: ThreadSanitizer: data race in helper_acquire (src/scheduler.c:52)",
				sanitizerDetected: true,
			},
			recurringErrors,
		);
		const helperScored = bypassResult.allScored.find((c) => c.symbolName === "helper_acquire")!;
		assert.ok(helperScored.factors.includes("bypass_after_failures"));
		assert.ok(helperScored.factors.includes("sensitive_primitive"));
		assert.ok(helperScored.factors.includes("recurring_error_match"));
		assert.equal(helperScored.score, 7);
		assert.equal(helperScored.recommendedMode, "interleaving_walkthrough");
	});

	it("returns only 1 hotspot when secondary candidates are not strongly coupled and routes all 4 question modes", () => {
		const uncoupled = [
			{
				filePath: "src/a.ts",
				symbolName: "alphaCompute",
				diffText: Array.from({ length: 38 }, (_, i) => `+  if (x > ${i}) total += ${i};`).join("\n"),
				addedLines: 38,
				removedLines: 0,
			},
			{
				filePath: "src/b.ts",
				symbolName: "betaRender",
				diffText: "+  const label = 'ok';\n+  return label;",
				addedLines: 2,
				removedLines: 0,
			},
		];
		const res = scoreAndSelectHotspots(uncoupled, null, []);
		assert.equal(res.selected.length, 1);
		assert.equal(res.selected[0]?.symbolName, "alphaCompute");
		assert.equal(res.questionMode, "counterfactual_mutation");

		const memRes = scoreAndSelectHotspots(
			[
				{
					filePath: "src/alloc.c",
					symbolName: "alloc_arena",
					diffText: "+  void *p = malloc(n);",
					addedLines: 1,
					removedLines: 0,
				},
			],
			null,
			[],
		);
		assert.equal(memRes.questionMode, "adversarial_input");

		const constraintRes = scoreAndSelectHotspots(
			[
				{
					filePath: "src/proto.ts",
					symbolName: "checkInvariant",
					diffText: "+  // interface protocol constraint\n+  return state.valid;",
					addedLines: 2,
					removedLines: 0,
				},
			],
			{ exitCode: 0, passed: true, attemptsBeforePass: 2 },
			[],
		);
		assert.equal(constraintRes.questionMode, "constraint_justification");
	});
});
