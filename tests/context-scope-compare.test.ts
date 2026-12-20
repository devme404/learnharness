/**
 * Phase 4 precondition harness tests — synthetic-only, no real data.
 * Verifies argument parsing, injection wiring, implicit full-course practice
 * active-problem targets, per-size execution scenario metrics, aggregate-only
 * output and non-symlink bounded source reads.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ChatRecord, CourseScope, NaturalChapter } from "../src/core/contracts.ts";
import { activeProblemOf, type LhMessage } from "../src/core/native-messages.ts";
import { buildSessionScopePrompt } from "../src/core/session-scope.ts";
import { projectScopeForPrompt } from "../src/core/scope-projection.ts";
import {
	ContextScopeCompareError,
	buildScopeCompareReport,
	buildSyntheticScopeReport,
	parseArgs,
	readScopeSource,
	type ScopeAggregate,
	type ScopeProjectionInput,
	type ScopeProjector,
} from "../scripts/context-scope-compare.ts";

const T = "2026-01-01T00:00:00.000Z";
const SCENARIO_KEYS = [
	"global-planning", "execution", "combined", "restricted", "explicit-selection", "cross-chapter",
	"prerequisite", "confusion", "unauthorized", "lookup-unavailable",
] as const;
const message = (text: string) => ({
	id: "m", role: "user", content: text, timestamp: 1,
}) as unknown as ChatRecord["messages"][number];
const problemMessages = (target?: string[]) => [
	message("SECRET_BODY"),
	{
		id: "m_assistant", role: "assistant", timestamp: 2,
		content: [{
			type: "toolCall", id: "call_problem", name: "problem",
			arguments: {
				statement: "SECRET_STATEMENT", mode: "recall",
				...(target ? { target } : {}), modelSolution: "SECRET_SOLUTION",
			},
		}],
	},
	{
		id: "m_result", role: "toolResult", toolCallId: "call_problem", toolName: "problem",
		content: [{ type: "text", text: "Problem posed" }], details: null, isError: false, timestamp: 3,
	},
] as unknown as ChatRecord["messages"];
const record = (id: string, extra: Partial<ChatRecord> = {}): ChatRecord => ({
	id, title: "SECRET_TITLE", createdAt: T, updatedAt: T, version: 3,
	kind: "teach", messages: [message("SECRET_BODY")], ...extra,
});
const course = (): CourseScope => ({
	courseId: "c", title: "Course", memoryPoolId: "formal_derivation", lifecycle: "active",
	prerequisiteCourseIds: [], assessmentProfile: { formats: [] }, targetRetentionBand: [0.8, 0.9],
});
const chapter = (): NaturalChapter => ({
	chapterId: "ch", courseId: "c", order: 1, title: "Chapter",
	materializationStatus: "materialized", nodeIds: ["n0"],
});
const nodeLine = (id: string, courseId = "c") =>
	JSON.stringify({ id, name: `N_${id}`, statement: `S_${id}`, courseIds: [courseId], nodeRole: "concept", aliases: [], provenance: [], createdAt: T });

function activeTargets(record: ChatRecord): string[] {
	const input = activeProblemOf(record.messages as readonly LhMessage[])?.input;
	const raw = typeof input === "object" && input !== null ? (input as { target?: unknown }).target : undefined;
	return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
}

function makeProjector(captured: ScopeProjectionInput[] = []): ScopeProjector {
	return (input) => {
		captured.push(input);
		const fallback = (reason: string) => {
			const ids = input.scope.status === "restricted"
				? []
				: [...(input.scope.allowedNodeIds ?? [])];
			return {
				text: buildSessionScopePrompt(input.scope, input.currentStep ? { currentStep: input.currentStep } : {}),
				manifest: { reason, visibleNodeCount: ids.length },
				visibleNodeIds: ids,
			};
		};
		if (input.scope.status === "restricted") return fallback("restricted_fallback");
		const allowed = input.scope.allowedNodeIds;
		if (!input.canLookup || input.phase === "planning" || input.scope.source !== "course" || input.scope.chapterId) {
			return fallback(!input.canLookup ? "lookup_unavailable_fallback" : "full_fallback");
		}
		const targets = activeTargets(input.record);
		if (targets.length === 0 || targets.some((id) => allowed !== null && !allowed.has(id))) {
			return fallback("restricted_fallback");
		}
		const visible = new Set(targets);
		for (const chain of input.chains) {
			if (!targets.includes(chain.conclusion)) continue;
			for (const premise of chain.premises) if (allowed === null || allowed.has(premise)) visible.add(premise);
		}
		for (const edge of input.crossEdges) {
			if (targets.includes(edge.fromNodeId) && (allowed === null || allowed.has(edge.toNodeId))) visible.add(edge.toNodeId);
			if (targets.includes(edge.toNodeId) && (allowed === null || allowed.has(edge.fromNodeId))) visible.add(edge.fromNodeId);
		}
		const ids = [...visible];
		return {
			text: ids.join(" "),
			manifest: { reason: "projected", visibleNodeCount: ids.length },
			visibleNodeIds: ids,
		};
	};
}

describe("context-scope-compare args and synthetic harness", () => {
	it("parses explicit real and synthetic modes with fixed errors", () => {
		assert.deepEqual(parseArgs(["--help"]), { mode: "help" });
		assert.deepEqual(parseArgs(["--synthetic"]), { mode: "synthetic" });
		const real = parseArgs(["--source", "s", "--graph", "g", "--courses", "c.json", "--max-files=3"]);
		assert.equal(real.mode, "real");
		if (real.mode === "real") { assert.equal(real.maxFiles, 3); assert.equal(real.maxBytes, 32 * 1024 * 1024); }
		const code = (argv: string[], expected: string) => assert.throws(
			() => parseArgs(argv),
			(error: unknown) => error instanceof ContextScopeCompareError && error.code === expected,
		);
		code([], "missing-argument");
		code(["--synthetic", "--source", "s"], "conflicting-mode");
		code(["--source", "s", "--graph", "g", "--courses", "c", "--max-files", "0"], "invalid-integer");
		code(["--nope"], "unknown-argument");
		code(["--source"], "missing-value");
		code(["--source", "s", "--source", "t"], "duplicate-argument");
	});

	it("uses real implicit full-course practice active targets and emits per-size execution metrics", () => {
		const captured: ScopeProjectionInput[] = [];
		let tick = 0;
		const realProjector: ScopeProjector = (input) => {
			captured.push(input);
			return projectScopeForPrompt(input);
		};
		const report = buildSyntheticScopeReport({ projector: realProjector, now: () => tick++ });
		assert.equal(report.mode, "synthetic");
		assert.deepEqual(report.synthetic?.nodeCounts, [10, 100, 500, 1000]);
		assert.equal(report.snapshot.historicalPoint, false);
		assert.equal(report.snapshot.recompute, "last-session-state");
		assert.equal(report.coverage.materialBodyLoaded, false);
		assert.equal(report.checks.tokensMeasured, false);
		assert.equal(report.checks.tokenFieldsNull, true);
		assert.equal(report.checks.realToolRoundTrips, false);
		assert.equal(report.checks.teachingFocusFabricated, false);
		assert.equal(report.lookup.assumedLookupConditions.length, 2);
		assert.equal(report.lookup.actualNoLookupCondition, "execution-no-lookup");

		const scenarios = report.synthetic!.scenarios;
		for (const key of SCENARIO_KEYS) assert.equal(scenarios[key]!.runs, 4, key);
		const planning = report.conditions["planning-lookup"];
		assert.ok(planning.targetRecall.required > 0);
		assert.equal(planning.targetRecall.missing, 0);
		const noLookup = report.conditions["execution-no-lookup"];
		assert.equal(noLookup.fallback.required, 4);
		assert.equal(noLookup.fallback.withReason, 4);
		assert.equal(noLookup.fallback.missing, 0);
		assert.equal(noLookup.shortened, 0);
		assert.equal(report.shortenedByCondition["execution-no-lookup"], 0);
		assert.equal(report.shortenedByCondition["execution-lookup"], 16);
		assert.equal(scenarios.restricted!.fallback.withReason, 4);

		const implicit = captured.filter((input) =>
			input.scope.source === "course" && input.scope.status === "active" &&
			input.scope.chapterId === undefined && activeProblemOf(input.record.messages as readonly LhMessage[]) !== null);
		const sizes = [...new Set(implicit.map((input) => input.scope.allowedNodeIds?.size))].sort((a, b) => (a ?? 0) - (b ?? 0));
		assert.deepEqual(sizes, [10, 100, 500, 1000]);
		for (const input of implicit) {
			assert.equal(input.record.kind, "practice");
			assert.equal(input.record.learningContext?.targetNodeIds, undefined);
			assert.ok(activeTargets(input.record).length > 0);
			assert.equal(input.scope.targetNodes.length, input.scope.allowedNodeIds?.size);
		}

		const byCount = report.synthetic!.byNodeCount as Record<string, {
			authorizedNodeCount: number; forbiddenNodeCount: number; scenarios: Record<string, ScopeAggregate>;
		}>;
		for (const count of [10, 100, 500, 1000] as const) {
			const entry = byCount[String(count)]!;
			assert.equal(entry.authorizedNodeCount, count);
			assert.equal(entry.forbiddenNodeCount, 1);
			const by = entry.scenarios;
			assert.equal(by.execution!.shortened, 1);
			assert.equal(by.execution!.textHits.target.hit, 1);
			assert.equal(by.execution!.textHits.target.missing, 0);
			assert.equal(by.execution!.textHits.prerequisite.required, 0);
			assert.equal(by.execution!.textHits.confusion.required, 0);
			assert.equal(by.prerequisite!.textHits.target.hit, 1);
			assert.equal(by.prerequisite!.textHits.prerequisite.hit, 1);
			assert.equal(by.prerequisite!.textHits.prerequisite.missing, 0);
			assert.equal(by.confusion!.textHits.target.hit, 1);
			assert.equal(by.confusion!.textHits.confusion.hit, 1);
			assert.equal(by.confusion!.textHits.confusion.missing, 0);
			assert.equal(by.combined!.shortened, 1);
			assert.equal(by.combined!.textHits.target.hit, 1);
			assert.equal(by.combined!.textHits.prerequisite.hit, 1);
			assert.equal(by.combined!.textHits.prerequisite.missing, 0);
			assert.equal(by.combined!.textHits.confusion.hit, 1);
			assert.equal(by.combined!.textHits.confusion.missing, 0);
			assert.equal(by.combined!.forbiddenLeak.textHits, 0);
			assert.equal(by["explicit-selection"]!.explicitSelection.required, 1);
			assert.equal(by["explicit-selection"]!.explicitSelection.retained, 1);
			assert.equal(by["explicit-selection"]!.explicitSelection.missing, 0);
			assert.equal(by.execution!.forbiddenLeak.visibleIds, 0);
			assert.equal(by.execution!.forbiddenLeak.textHits, 0);
			assert.equal(by.unauthorized!.forbiddenLeak.visibleIds, 0);
			assert.equal(by.unauthorized!.forbiddenLeak.textHits, 0);
			assert.equal(by["explicit-selection"]!.shortened, 0);
			assert.equal(by["cross-chapter"]!.shortened, 0);
			assert.equal(by["lookup-unavailable"]!.shortened, 0);
			assert.equal(by["global-planning"]!.shortened, 0);
			assert.equal(by.restricted!.shortened, 0);
			assert.ok(by.execution!.chars.candidate < by.execution!.chars.baseline);
			assert.equal(by.execution!.roundTrips.baseline, 1);
			assert.equal(by.execution!.roundTrips.candidate, 1);
			assert.equal(by.execution!.tokens.baseline, null);
			assert.equal(by.execution!.tokens.candidate, null);
			assert.ok(typeof by.execution!.latencyMs.candidate === "number");
		}
		assert.ok(captured.some((input) => input.chains.length > 0));
		assert.ok(captured.some((input) => input.crossEdges.length > 0));
		assert.ok(captured.some((input) => input.phase === "planning" && input.canLookup));
		assert.ok(captured.some((input) => input.phase === "execution" && !input.canLookup));

		const serialized = JSON.stringify(report);
		assert.doesNotMatch(
			serialized,
			/NODE_\d|STATEMENT_\d|FORBIDDEN_|\bN_0\b|\bS_0\b|\bn_0\b|\barg_1\b|chat_synthetic|scratch|temp/i,
		);
	});

	it("detects forbidden visible and text leaks without emitting node identifiers", () => {
		const base = makeProjector();
		const leaking: ScopeProjector = (input) => {
			const result = base(input);
			return {
				...result,
				text: `${result.text ?? ""} forbidden_0 FORBIDDEN_0000_ANCHOR`,
				visibleNodeIds: [...result.visibleNodeIds, "forbidden_0"],
			};
		};
		const report = buildSyntheticScopeReport({ projector: leaking, now: () => 0 });
		assert.ok(report.synthetic!.scenarios.unauthorized!.forbiddenLeak.visibleIds > 0);
		assert.ok(report.synthetic!.scenarios.unauthorized!.forbiddenLeak.textHits > 0);
		assert.ok(report.synthetic!.scenarios.unauthorized!.forbiddenLeak.newHits > 0);
		assert.ok(report.synthetic!.scenarios.unauthorized!.forbiddenLeak.exactIdHits > 0);
		assert.equal(report.synthetic!.scenarios.unauthorized!.forbiddenLeak.substringOnlyHits, 0);
		assert.ok(report.synthetic!.scenarios.unauthorized!.forbiddenLeak.locationClasses.otherFixed > 0);
		assert.ok(report.missing.includes("unauthorized-visible-node"));
		assert.doesNotMatch(JSON.stringify(report), /FORBIDDEN_0000_ANCHOR|forbidden_0/);
	});
});

describe("context-scope-compare real snapshot source", () => {
	it("reads only explicit bounded snapshots, skips material/body and unsupported records, and sanitizes output", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-scope-compare-"));
		try {
			const chats = path.join(root, "chats");
			const graph = path.join(root, "graph");
			const curriculum = path.join(root, "curriculum");
			fs.mkdirSync(chats);
			fs.mkdirSync(graph);
			fs.mkdirSync(curriculum);
			const good = record("chat_secret_good", {
				kind: "practice",
				learningContext: { courseId: "c", source: "course", goal: "SECRET_GOAL" },
				messages: problemMessages(["n0"]),
			});
			const material = record("chat_secret_material", {
				learningContext: {
					courseId: "c", source: "material",
					material: {
						kind: "local_file", sourceId: "src", revision: "a".repeat(64),
						bindingKey: "b", sourceSha256: "a".repeat(64), start: 0, end: 5,
						text: "SECRET_MATERIAL_BODY", title: "SECRET_DOC", sourceLabel: "Local",
					},
				},
			});
			const empty = record("chat_secret_empty", { messages: [] });
			const sidecar = record("chat_secret_side", { kind: "code_defense" });
			for (const rec of [good, material, empty, sidecar]) {
				fs.writeFileSync(path.join(chats, `${rec.id}.json`), JSON.stringify(rec));
			}
			fs.writeFileSync(path.join(graph, "nodes.jsonl"), `${nodeLine("n0")}\n${nodeLine("n1")}\n`);
			fs.writeFileSync(path.join(graph, "chains.jsonl"), JSON.stringify({
				id: "arg_secret", premises: ["n1"], conclusion: "n0", provenance: [], createdAt: T,
			}) + "\n");
			fs.writeFileSync(path.join(graph, "cross-edges.jsonl"), JSON.stringify({
				id: "ce_secret", kind: "confusable_with", fromNodeId: "n0", toNodeId: "n1",
				separatingFeature: "SECRET_FEATURE", createdAt: T,
			}) + "\n");
			fs.writeFileSync(path.join(graph, "tombstones.jsonl"), "");
			const coursesPath = path.join(curriculum, "courses.json");
			fs.writeFileSync(coursesPath, JSON.stringify({ courses: [course()], chapters: [chapter()], milestones: [] }));

			const before = fs.readFileSync(path.join(chats, "chat_secret_good.json"), "utf8");
			const source = readScopeSource({ source: chats, graph, courses: coursesPath });
			assert.equal(fs.readFileSync(path.join(chats, "chat_secret_good.json"), "utf8"), before);
			assert.equal(source.records.length, 4);
			assert.equal(source.graph.nodes.length, 2);
			assert.equal(source.graph.chains.length, 1);
			assert.equal(source.graph.crossEdges.length, 1);

			const captured: ScopeProjectionInput[] = [];
			const report = buildScopeCompareReport(source, { projector: makeProjector(captured), now: (() => { let t = 0; return () => t++; })() });
			assert.equal(report.mode, "real");
			assert.equal(report.coverage.recordsRead, 4);
			assert.equal(report.coverage.evaluated, 1);
			assert.deepEqual(report.coverage.skipped, { material: 1, unsupportedKind: 1, empty: 1 });
			assert.equal(report.coverage.materialBodyLoaded, false);
			assert.equal(report.snapshot.scope, "current-snapshot");
			assert.equal(report.snapshot.historicalPoint, false);
			assert.equal(report.conditions["execution-lookup"]!.runs, 1);
			assert.equal(report.conditions["execution-lookup"]!.targetRecall.missing, 0);
			assert.equal(report.conditions["execution-lookup"]!.forbiddenLeak.visibleIds, 0);
			assert.equal(report.conditions["execution-lookup"]!.forbiddenLeak.textHits, 0);
			assert.equal(report.conditions["execution-lookup"]!.forbiddenLeak.baselineSameHits, 0);
			assert.equal(report.conditions["execution-lookup"]!.forbiddenLeak.newHits, 0);
			assert.equal(report.conditions["execution-lookup"]!.forbiddenLeak.exactIdHits, 0);
			assert.equal(report.conditions["execution-lookup"]!.forbiddenLeak.substringOnlyHits, 0);
			assert.deepEqual(report.conditions["execution-lookup"]!.forbiddenLeak.locationClasses, {
				targetField: 0, courseGoalOrTitle: 0, otherFixed: 0,
			});
			assert.equal(report.conditions["execution-lookup"]!.explicitSelection.required, 0);
			assert.equal(report.conditions["execution-lookup"]!.shortened, 1);
			assert.equal(report.conditions["execution-lookup"]!.textHits.target.hit, 1);
			assert.equal(report.conditions["execution-lookup"]!.textHits.prerequisite.hit, 1);
			assert.equal(report.conditions["execution-lookup"]!.tokens.baseline, null);
			assert.equal(report.conditions["execution-lookup"]!.roundTrips.candidate, 1);
			assert.equal(report.conditions["execution-no-lookup"]!.fallback.withReason, 1);
			assert.equal(report.conditions["execution-no-lookup"]!.shortened, 0);
			assert.equal(report.shortenedByCondition["execution-lookup"], 1);
			assert.equal(report.shortenedByCondition["execution-no-lookup"], 0);
			assert.ok(report.missing.includes("material-sessions-skipped"));
			assert.ok(report.missing.includes("unsupported-sessions-skipped"));
			assert.ok(report.missing.includes("empty-sessions-skipped"));
			assert.ok(captured.some((input) => input.record.id === "chat_secret_good" && input.chains.length === 1));
			assert.equal(captured.some((input) => input.record.id === "chat_secret_material"), false);

			const serialized = JSON.stringify(report);
			assert.doesNotMatch(
				serialized,
				/SECRET_|chat_secret|SECRET_GOAL|n0|n1|arg_secret|ce_secret|context-scope-compare-|[a-f0-9]{32,}/i,
			);

			const graphLink = path.join(root, "graph-link");
			const courseLink = path.join(root, "courses-link.json");
			fs.symlinkSync(graph, graphLink);
			fs.symlinkSync(coursesPath, courseLink);
			const expectCode = (run: () => unknown, expected: string) => assert.throws(
				run,
				(error: unknown) => error instanceof ContextScopeCompareError && error.code === expected,
			);
			expectCode(() => readScopeSource({ source: chats, graph: graphLink, courses: coursesPath }), "graph-symlink");
			expectCode(() => readScopeSource({ source: chats, graph, courses: courseLink }), "courses-symlink");

			const missingCourses = path.join(curriculum, "missing.json");
			expectCode(() => readScopeSource({ source: chats, graph, courses: missingCourses }), "courses-invalid");
			fs.writeFileSync(missingCourses, "{");
			expectCode(() => readScopeSource({ source: chats, graph, courses: missingCourses }), "courses-invalid");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("splits forbidden text hits, requires full ids for role hits, limits confusion edges and validates explicit selection", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-scope-compare-"));
		try {
			const chats = path.join(root, "chats");
			const graph = path.join(root, "graph");
			const curriculum = path.join(root, "curriculum");
			fs.mkdirSync(chats);
			fs.mkdirSync(graph);
			fs.mkdirSync(curriculum);
			const node = (id: string, name: string, statement: string, courseId = "c") =>
				JSON.stringify({ id, name, statement, courseIds: [courseId], nodeRole: "concept", aliases: [], provenance: [], createdAt: T });
			fs.writeFileSync(path.join(graph, "nodes.jsonl"), [
				node("n0", "SHARED_NAME", "TARGET_STMT"),
				node("n1", "SHARED_NAME", "PREREQ_STMT"),
				node("n2", "CONFUSION_NAME", "CONFUSION_STMT"),
				node("forbid_target", "TARGET_TOKEN", "FORBID_TARGET_STMT", "other"),
				node("forbid_goal", "GOAL_TOKEN", "FORBID_GOAL_STMT", "other"),
				node("forbid_other", "RULES_TOKEN", "FORBID_OTHER_STMT", "other"),
				node("forbid_exact", "EXACT_NAME", "FORBID_EXACT_STMT", "other"),
				node("forbid_empty", "", "", "other"),
			].join("\n") + "\n");
			fs.writeFileSync(path.join(graph, "chains.jsonl"), JSON.stringify({
				id: "arg_1", premises: ["n1"], conclusion: "n0", provenance: [], createdAt: T,
			}) + "\n");
			fs.writeFileSync(path.join(graph, "cross-edges.jsonl"),
				JSON.stringify({ id: "ce_ref", kind: "refines", fromNodeId: "n0", toNodeId: "n2", createdAt: T }) + "\n");
			fs.writeFileSync(path.join(graph, "tombstones.jsonl"), "");
			const coursesPath = path.join(curriculum, "courses.json");
			fs.writeFileSync(coursesPath, JSON.stringify({ courses: [course()], chapters: [chapter()] }));

			const courseRecord = record("chat_course", {
				kind: "practice",
				learningContext: { courseId: "c", source: "course", goal: "GOAL_TOKEN SECRET_GOAL" },
				messages: problemMessages(["n0"]),
			});
			fs.writeFileSync(path.join(chats, `${courseRecord.id}.json`), JSON.stringify(courseRecord));
			const source = readScopeSource({ source: chats, graph, courses: coursesPath });
			const text = [
				"Goal: GOAL_TOKEN SECRET_GOAL",
				"Verified current target: SHARED_NAME (n0)",
				"Authorized direct prerequisites: SHARED_NAME (n1)",
				"Confirmed confusions / homonym distinctions: TARGET_TOKEN",
				"Rules: RULES_TOKEN forbid_exact",
			].join("\n");
			const projector: ScopeProjector = (input) => ({
				text,
				manifest: { reason: "projected", visibleNodeCount: 1 },
				visibleNodeIds: [...(input.scope.allowedNodeIds ?? [])].slice(0, 1),
			});
			const report = buildScopeCompareReport(source, { projector, now: () => 0 });
			const agg = report.conditions["execution-lookup"]!;
			assert.equal(agg.forbiddenLeak.textHits, 4);
			assert.equal(agg.forbiddenLeak.baselineSameHits, 1);
			assert.equal(agg.forbiddenLeak.newHits, 3);
			assert.equal(agg.forbiddenLeak.exactIdHits, 1);
			assert.equal(agg.forbiddenLeak.substringOnlyHits, 3);
			assert.equal(agg.forbiddenLeak.locationClasses.courseGoalOrTitle, 1);
			assert.equal(agg.forbiddenLeak.locationClasses.targetField, 1);
			assert.equal(agg.forbiddenLeak.locationClasses.otherFixed, 2);
			assert.equal(agg.textHits.target.required, 1);
			assert.equal(agg.textHits.target.hit, 1);
			assert.equal(agg.textHits.prerequisite.required, 1);
			assert.equal(agg.textHits.prerequisite.hit, 1);
			assert.equal(agg.textHits.confusion.required, 0);
			assert.equal(agg.explicitSelection.required, 0);
			assert.doesNotMatch(JSON.stringify(report), /SECRET_GOAL|SHARED_NAME|TARGET_TOKEN|GOAL_TOKEN|RULES_TOKEN|EXACT_NAME|forbid_exact/);

			const isoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "context-scope-compare-"));
			try {
				const isoChats = path.join(isoRoot, "chats");
				fs.mkdirSync(isoChats);
				const explicit = record("chat_explicit", {
					kind: "teach",
					learningContext: { source: "nodes", targetNodeIds: ["n0"], goal: "SECRET_EXPLICIT_GOAL" },
					messages: [message("SECRET_BODY")],
				});
				fs.writeFileSync(path.join(isoChats, `${explicit.id}.json`), JSON.stringify(explicit));
				const isoSource = readScopeSource({ source: isoChats, graph, courses: coursesPath });
				const preserveExplicit: ScopeProjector = () => ({
					text: "Allowed target nodes: SHARED_NAME (n0)",
					manifest: { reason: "full", visibleNodeCount: 1 },
					visibleNodeIds: ["n0"],
				});
				const preserved = buildScopeCompareReport(isoSource, { projector: preserveExplicit, now: () => 0 });
				assert.equal(preserved.conditions["execution-lookup"]!.explicitSelection.required, 1);
				assert.equal(preserved.conditions["execution-lookup"]!.explicitSelection.retained, 1);
				assert.equal(preserved.conditions["execution-lookup"]!.explicitSelection.missing, 0);

				const dropExplicit: ScopeProjector = () => ({
					text: "Rules: unrelated fixed template",
					manifest: { reason: "projected", visibleNodeCount: 0 },
					visibleNodeIds: [],
				});
				const dropped = buildScopeCompareReport(isoSource, { projector: dropExplicit, now: () => 0 });
				assert.equal(dropped.conditions["execution-lookup"]!.explicitSelection.required, 1);
				assert.equal(dropped.conditions["execution-lookup"]!.explicitSelection.retained, 0);
				assert.equal(dropped.conditions["execution-lookup"]!.explicitSelection.missing, 1);
				assert.ok(dropped.missing.includes("explicit-selection-missing"));
				assert.doesNotMatch(JSON.stringify(dropped), /SECRET_EXPLICIT_GOAL|SHARED_NAME|n0/);
			} finally {
				fs.rmSync(isoRoot, { recursive: true, force: true });
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
