/**
 * Phase 4 quality boundaries for the pure scope projection: only a verified
 * implicit whole-course execution turn with a real lookup path and one current
 * verified target is focused; stale, ended, explicit, material, chapter,
 * planning, unauthorised, unqueryable, unverified, malformed or no-savings
 * cases keep the full authorized prompt with an explicit manifest reason.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
	ChatRecord,
	CourseScope,
	CrossScopeEdge,
	GraphChain,
	GraphNode,
	NaturalChapter,
} from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { newGraphContextMessage } from "../src/core/native-messages.ts";
import { projectScopeForPrompt } from "../src/core/scope-projection.ts";
import {
	buildSessionScopePrompt,
	resolveSessionScope,
	type ResolvedSessionScope,
} from "../src/core/session-scope.ts";

const T = "2026-01-01T00:00:00.000Z";
const userMsg = (text = "question") =>
	({ id: `m_user_${text}`, role: "user", content: text, timestamp: 1 }) as unknown as LhMessage;
const assistantCallMsg = (
	id: string,
	calls: Array<{ id: string; name: string; args: unknown; argumentsError?: boolean }>,
	options: { stopReason?: string } = {},
) =>
	({
		id: `m_${id}`,
		role: "assistant",
		stopReason: options.stopReason ?? "toolUse",
		timestamp: 2,
		content: calls.map((call) => ({
			type: "toolCall",
			id: call.id,
			name: call.name,
			arguments: call.args,
			...(call.argumentsError ? { argumentsError: true } : {}),
		})),
	}) as unknown as LhMessage;
const assistantText = (id = "a_text") =>
	({
		id,
		role: "assistant",
		stopReason: "stop",
		timestamp: 2,
		content: [{ type: "text", text: "done" }],
	}) as unknown as LhMessage;
const toolResult = (callId: string, toolName: string, isError = false) =>
	({
		id: `r_${callId}`,
		role: "toolResult",
		toolCallId: callId,
		toolName,
		content: [{ type: "text", text: "{}" }],
		details: {},
		isError,
		timestamp: 3,
	}) as unknown as LhMessage;
const quizCall = (
	args: unknown = { nodeId: "plan-step-1", graphNodeId: "n_0" },
	options: { stopReason?: string; argumentsError?: boolean } = {},
) => assistantCallMsg("quiz", [{ id: "c_quiz", name: "quiz", args, ...(options.argumentsError ? { argumentsError: true } : {}) }], options);
const quizMessages = (
	args: unknown = { nodeId: "plan-step-1", graphNodeId: "n_0" },
	options: { stopReason?: string; argumentsError?: boolean; resultError?: boolean } = {},
) => [quizCall(args, options), toolResult("c_quiz", "quiz", options.resultError)];
const problemMessages = (target: unknown, options: { stopReason?: string } = {}) => [
	userMsg(),
	assistantCallMsg("problem", [{
		id: "c_problem", name: "problem",
		args: { statement: "S", mode: "recall", ...(target !== undefined ? { target } : {}) },
	}], options),
	toolResult("c_problem", "problem"),
];
const concludePair = () => [
	assistantCallMsg("conclude", [{ id: "c_conclude", name: "conclude", args: { outcome: "solved" } }]),
	toolResult("c_conclude", "conclude"),
];

function makeCurriculum(): { courses: CourseScope[]; chapters: NaturalChapter[] } {
	return {
		courses: [{
			courseId: "c", title: "Course C", memoryPoolId: "formal_derivation", lifecycle: "active",
			prerequisiteCourseIds: [], assessmentProfile: { formats: [] }, targetRetentionBand: [0.8, 0.9],
		}],
		chapters: [{
			chapterId: "ch", courseId: "c", order: 1, title: "Chapter",
			materializationStatus: "materialized", nodeIds: ["n_0"],
		}],
	};
}

function graphNodes(count: number): GraphNode[] {
	const nodes: GraphNode[] = Array.from({ length: count }, (_, i) => ({
		id: `n_${i}`, name: `NODE_${i}`, statement: `STATEMENT_${i}`, aliases: [], createdAt: T, provenance: [],
		courseIds: ["c"],
	}) as unknown as GraphNode);
	nodes.push({
		id: "n_out", name: "OTHER_COURSE", statement: "OTHER_SECRET", aliases: [], createdAt: T, provenance: [],
		courseIds: ["other"],
	} as unknown as GraphNode);
	return nodes;
}

const legalChains: GraphChain[] = [
	{ id: "arg_1", premises: ["n_1"], conclusion: "n_0", provenance: [], createdAt: T },
	{ id: "arg_2", premises: ["n_2"], conclusion: "n_0", provenance: [], createdAt: T },
	{ id: "arg_3", premises: ["n_3"], conclusion: "n_1", provenance: [], createdAt: T },
];
const mixedChains: GraphChain[] = [
	...legalChains,
	{ id: "arg_mixed", premises: ["n_1", "n_out"], conclusion: "n_0", provenance: [], createdAt: T },
];
const outOnlyChains: GraphChain[] = [
	...legalChains,
	{ id: "arg_out_only", premises: ["n_out"], conclusion: "n_0", provenance: [], createdAt: T },
];
const crossEdges: CrossScopeEdge[] = [
	{ id: "ce_conf", kind: "confusable_with", fromNodeId: "n_0", toNodeId: "n_4", separatingFeature: "F", createdAt: T },
	{ id: "ce_hom", kind: "homonym_conflict", fromNodeId: "n_0", toNodeId: "n_5", separatingFeature: "H", createdAt: T },
	{ id: "ce_out", kind: "confusable_with", fromNodeId: "n_0", toNodeId: "n_out", separatingFeature: "X", createdAt: T },
	{ id: "ce_ref", kind: "refines", fromNodeId: "n_0", toNodeId: "n_6", createdAt: T },
];

function makeRecord(
	learningContext: ChatRecord["learningContext"],
	messages: LhMessage[] = [userMsg(), ...quizMessages()],
	extra: Partial<ChatRecord> = {},
): ChatRecord {
	return {
		id: "chat_scope", title: "scope", createdAt: T, updatedAt: T, version: 3,
		kind: "teach", learningContext, messages, ...extra,
	};
}

function makeScope(
	record: ChatRecord,
	count = 100,
	options: { chains?: GraphChain[]; nodes?: GraphNode[]; curriculum?: ReturnType<typeof makeCurriculum> } = {},
): ResolvedSessionScope {
	return resolveSessionScope({
		record,
		graph: { nodes: options.nodes ?? graphNodes(count), chains: options.chains ?? legalChains },
		curriculum: options.curriculum ?? makeCurriculum(),
	});
}

const courseContext = (extra: ChatRecord["learningContext"] = {}): ChatRecord["learningContext"] => ({
	courseId: "c", source: "course", targetNodeIds: [], goal: "Learn course", ...extra,
});

function assertFullFallback(
	record: ChatRecord,
	expectedReason: string,
	options: { chains?: GraphChain[]; count?: number; currentStep?: string } = {},
) {
	const scope = makeScope(record, options.count ?? 100, { chains: options.chains });
	const result = projectScopeForPrompt({
		scope, record, chains: options.chains ?? legalChains, crossEdges, canLookup: true, phase: "execution",
		...(options.currentStep !== undefined ? { currentStep: options.currentStep } : {}),
	});
	assert.equal(result.manifest.reason, expectedReason);
	assert.equal(result.manifest.mode, "full");
	assert.equal(result.text, buildSessionScopePrompt(scope, options.currentStep?.trim() ? { currentStep: options.currentStep.trim() } : {}));
	assert.equal(result.visibleNodeIds.length, scope.targetNodes.length);
	return result;
}

describe("scope projection quality boundaries", () => {
	it("projects an implicit whole-course execution view at 10/100/500/1000 nodes without losing target, prerequisites or confusions", () => {
		const step = "checking the current target";
		for (const count of [10, 100, 500, 1000]) {
			const record = makeRecord(courseContext());
			const scope = makeScope(record, count);
			const full = buildSessionScopePrompt(scope, { currentStep: step }) ?? "";
			const result = projectScopeForPrompt({
				scope, record, chains: legalChains, crossEdges, canLookup: true, phase: "execution",
				currentStep: step,
			});
			if (count === 10) {
				assert.equal(result.manifest.reason, "no_savings_fallback", "small scopes stay on the full prompt");
				assert.equal(result.text, full);
				assert.equal(result.visibleNodeIds.length, scope.targetNodes.length);
				continue;
			}
			assert.equal(result.manifest.reason, "focused_execution_projection", `${count}`);
			assert.equal(result.manifest.mode, "projected");
			assert.equal(result.manifest.queryable, true);
			assert.equal(result.manifest.visibleNodeCount, result.visibleNodeIds.length);
			assert.equal(result.manifest.targetCount, 1);
			assert.equal(result.manifest.prerequisiteCount, 2);
			assert.equal(result.manifest.confusionCount, 2);
			const visible = new Set(result.visibleNodeIds);
			assert.deepEqual(visible, new Set(["n_0", "n_1", "n_2", "n_4", "n_5"]));
			assert.equal(visible.has("n_3"), false, "second-hop prerequisite is not direct");
			assert.equal(visible.has("n_6"), false, "refines edge is not a confirmed confusion");
			assert.equal(visible.has("n_out"), false, "other-course node never leaks");
			for (const id of visible) assert.ok(scope.allowedNodeIds?.has(id));
			assert.ok((result.text?.length ?? Infinity) < full.length, `${count} saves characters`);
			assert.match(result.text ?? "", /NODE_0 \(n_0\)/);
			assert.match(result.text ?? "", /NODE_1 \(n_1\)/);
			assert.match(result.text ?? "", /NODE_2 \(n_2\)/);
			assert.match(result.text ?? "", /NODE_4 \(n_4\)/);
			assert.match(result.text ?? "", /NODE_5 \(n_5\)/);
			assert.doesNotMatch(result.text ?? "", /NODE_3|NODE_6|OTHER_COURSE/);
			assert.match(result.text ?? "", /Current step: checking the current target/);
			assert.doesNotMatch(JSON.stringify(result.manifest), /n_0|NODE_|chat_scope/);
			for (const value of Object.values(result.manifest)) {
				assert.ok(["string", "number", "boolean"].includes(typeof value), "manifest is enums/counts only");
			}
		}
	});

	it("never fabricates a teaching step and uses the caller's step consistently in projected and full arms", () => {
		const record = makeRecord(courseContext());
		const scope = makeScope(record, 100);
		const noStep = projectScopeForPrompt({
			scope, record, chains: legalChains, crossEdges, canLookup: true, phase: "execution",
		});
		assert.equal(noStep.manifest.reason, "focused_execution_projection");
		assert.doesNotMatch(noStep.text ?? "", /Current step:/, "no automatic step is invented");

		const whitespace = projectScopeForPrompt({
			scope, record, chains: legalChains, crossEdges, canLookup: true, phase: "execution", currentStep: "   ",
		});
		assert.doesNotMatch(whitespace.text ?? "", /Current step:/);

		const withStep = projectScopeForPrompt({
			scope, record, chains: legalChains, crossEdges, canLookup: true, phase: "execution",
			currentStep: "verifying the current step",
		});
		assert.match(withStep.text ?? "", /Current step: verifying the current step/);

		const planning = projectScopeForPrompt({
			scope, record, chains: legalChains, crossEdges, canLookup: true, phase: "planning",
			currentStep: "same fallback step",
		});
		assert.equal(planning.manifest.reason, "planning_full_scope");
		assert.equal(planning.text, buildSessionScopePrompt(scope, { currentStep: "same fallback step" }));
		assert.match(planning.text ?? "", /Current step: same fallback step/);

		const noLookup = projectScopeForPrompt({
			scope, record, chains: legalChains, crossEdges, canLookup: false, phase: "execution",
			currentStep: "same fallback step",
		});
		assert.equal(noLookup.manifest.reason, "lookup_unavailable_fallback");
		assert.equal(noLookup.text, buildSessionScopePrompt(scope, { currentStep: "same fallback step" }));
	});

	it("keeps explicit selection, material, chapter/cross-chapter, planning and free scopes unchanged", () => {
		const nodes = graphNodes(100);
		const curriculum = makeCurriculum();
		const explicit = makeRecord({ courseId: "c", source: "course", targetNodeIds: ["n_0"] });
		const explicitScope = makeScope(explicit, 100);
		const explicitResult = projectScopeForPrompt({
			scope: explicitScope, record: explicit, chains: legalChains, crossEdges, canLookup: true, phase: "execution",
		});
		assert.equal(explicitResult.manifest.reason, "explicit_selection_fallback");
		assert.equal(explicitResult.text, buildSessionScopePrompt(explicitScope));
		assert.deepEqual(explicitResult.visibleNodeIds, explicitScope.targetNodes.map((n) => n.id));

		const markerPicked = makeRecord(courseContext(), [
			newGraphContextMessage([{ id: "n_0", name: "NODE_0", statement: "STATEMENT_0" }], []) as unknown as LhMessage,
			userMsg(), ...quizMessages(),
		]);
		const markerScope = makeScope(markerPicked, 100);
		assert.equal(
			projectScopeForPrompt({ scope: markerScope, record: markerPicked, chains: legalChains, crossEdges, canLookup: true, phase: "execution" }).manifest.reason,
			"explicit_selection_fallback",
		);

		const materialContext = {
			courseId: "c", chapterId: "ch", source: "material" as const, targetNodeIds: [],
			material: {
				kind: "local_file" as const, sourceId: "src", revision: "a".repeat(64), bindingKey: "b",
				sourceSha256: "a".repeat(64), start: 0, end: 4, text: "PASSAGE", title: "DOC", sourceLabel: "Local",
			},
		};
		const materialRecord = makeRecord(materialContext);
		const materialScope = resolveSessionScope({
			record: materialRecord,
			graph: { nodes, chains: legalChains },
			curriculum,
			materialCheck: { valid: true },
		});
		const materialResult = projectScopeForPrompt({
			scope: materialScope, record: materialRecord, chains: legalChains, crossEdges, canLookup: true, phase: "execution",
		});
		assert.equal(materialResult.manifest.reason, "material_scope_fallback");
		assert.equal(materialResult.text, buildSessionScopePrompt(materialScope));
		assert.deepEqual(materialResult.visibleNodeIds, []);

		const chapterRecord = makeRecord({ courseId: "c", chapterId: "ch", source: "chapter", targetNodeIds: ["n_0"] });
		const chapterScope = makeScope(chapterRecord, 100);
		const chapterResult = projectScopeForPrompt({
			scope: chapterScope, record: chapterRecord, chains: legalChains, crossEdges, canLookup: true, phase: "execution",
		});
		assert.equal(chapterResult.manifest.reason, "chapter_scope_fallback");
		assert.equal(chapterResult.text, buildSessionScopePrompt(chapterScope));

		const courseRecord = makeRecord(courseContext());
		const courseScope = makeScope(courseRecord, 100);
		const planning = projectScopeForPrompt({
			scope: courseScope, record: courseRecord, chains: legalChains, crossEdges, canLookup: true, phase: "planning",
		});
		assert.equal(planning.manifest.reason, "planning_full_scope");
		assert.equal(planning.text, buildSessionScopePrompt(courseScope));
		assert.equal(planning.visibleNodeIds.length, courseScope.targetNodes.length);

		const freeRecord = makeRecord(undefined, [userMsg()]);
		const freeScope = resolveSessionScope({ record: freeRecord, graph: { nodes, chains: legalChains }, curriculum });
		const free = projectScopeForPrompt({
			scope: freeScope, record: freeRecord, chains: legalChains, crossEdges, canLookup: true, phase: "execution",
		});
		assert.equal(free.text, undefined);
		assert.deepEqual(free.visibleNodeIds, []);
		assert.equal(free.manifest.mode, "not_applicable");
		assert.equal(free.manifest.reason, "free_scope_unchanged");
	});

	it("falls back for no verified target, plan-slug quirks, stale/failed teaching and invalid targets", () => {
		const cases: Array<[string, LhMessage[]]> = [
			["no question", [userMsg()]],
			["plan slug", [userMsg(), ...quizMessages({ nodeId: "some-plan-step" })]],
			["plan slug colliding with a graph id", [userMsg(), ...quizMessages({ nodeId: "n_0" })]],
			["unknown graph target", [userMsg(), ...quizMessages({ nodeId: "p", graphNodeId: "n_missing" })]],
			["out-of-scope graph target", [userMsg(), ...quizMessages({ nodeId: "p", graphNodeId: "n_out" })]],
			["non-string graph target", [userMsg(), ...quizMessages({ nodeId: "p", graphNodeId: 42 })]],
			["blank graph target", [userMsg(), ...quizMessages({ nodeId: "p", graphNodeId: "  " })]],
			["null arguments", [userMsg(), quizCall(null), toolResult("c_quiz", "quiz")]],
			["arguments error", [userMsg(), ...quizMessages({ nodeId: "p", graphNodeId: "n_0" }, { argumentsError: true })]],
			["missing result", [userMsg(), quizCall({ nodeId: "p", graphNodeId: "n_0" })]],
			["error result", [userMsg(), ...quizMessages({ nodeId: "p", graphNodeId: "n_0" }, { resultError: true })]],
			["stale older question after newer text", [
				userMsg(), ...quizMessages({ nodeId: "p", graphNodeId: "n_0" }), userMsg("follow-up"), assistantText(),
			]],
			["aborted newest question", [
				userMsg(), ...quizMessages({ nodeId: "p", graphNodeId: "n_0" }),
				userMsg("next"), ...quizMessages({ nodeId: "p2", graphNodeId: "n_2" }, { stopReason: "aborted" }),
			]],
			["errored newest question", [
				userMsg(), ...quizMessages({ nodeId: "p", graphNodeId: "n_0" }),
				userMsg("next"), ...quizMessages({ nodeId: "p2", graphNodeId: "n_2" }, { stopReason: "error" }),
			]],
		];
		for (const [label, messages] of cases) {
			const record = makeRecord(courseContext(), messages);
			const result = assertFullFallback(record, "no_verified_target_fallback");
			assert.equal(result.visibleNodeIds.includes("n_out"), false, label);
			assert.equal(result.text?.includes("some-plan-step"), false, label);
		}

		const twoCalls = [userMsg(), assistantCallMsg("two", [
			{ id: "c_q1", name: "quiz", args: { nodeId: "p1", graphNodeId: "n_0" } },
			{ id: "c_q2", name: "quiz", args: { nodeId: "p2", graphNodeId: "n_1" } },
		]), toolResult("c_q1", "quiz"), toolResult("c_q2", "quiz")];
		assertFullFallback(makeRecord(courseContext(), twoCalls), "multiple_targets_fallback");

		const resolveTombstone = (id: string) =>
			id === "n_0_old" ? "n_0" : id === "n_1_old" ? "n_1" : id;
		const tombstoneRecord = makeRecord(courseContext(), problemMessages(["n_0_old"]), { kind: "practice" });
		const tombstoneScope = makeScope(tombstoneRecord, 100);
		const tombstone = projectScopeForPrompt({
			scope: tombstoneScope, record: tombstoneRecord, chains: legalChains, crossEdges,
			canLookup: true, phase: "execution", resolveNodeId: resolveTombstone,
		});
		assert.equal(tombstone.manifest.reason, "focused_execution_projection");
		assert.deepEqual(new Set(tombstone.visibleNodeIds), new Set(["n_0", "n_1", "n_2", "n_4", "n_5"]));
		assert.equal(tombstone.visibleNodeIds.includes("n_0_old"), false);

		const invalidTargets: unknown[] = [
			["n_0_old", ""], ["n_0_old", "  "], ["n_0_old", 42],
			["n_0_old", "n_missing"], ["n_0_old", "n_out"],
		];
		for (const target of invalidTargets) {
			const invalidRecord = makeRecord(courseContext(), problemMessages(target), { kind: "practice" });
			const invalidScope = makeScope(invalidRecord, 100);
			const result = projectScopeForPrompt({
				scope: invalidScope, record: invalidRecord, chains: legalChains, crossEdges,
				canLookup: true, phase: "execution", resolveNodeId: resolveTombstone,
			});
			assert.equal(result.manifest.reason, "no_verified_target_fallback");
			assert.equal(result.text, buildSessionScopePrompt(invalidScope));
			assert.equal(result.visibleNodeIds.includes("n_out"), false);
		}
		const resolvedOutRecord = makeRecord(courseContext(), problemMessages(["n_0_old"]), { kind: "practice" });
		const resolvedOutScope = makeScope(resolvedOutRecord, 100);
		const resolvedOut = projectScopeForPrompt({
			scope: resolvedOutScope, record: resolvedOutRecord, chains: legalChains, crossEdges,
			canLookup: true, phase: "execution", resolveNodeId: () => "n_out",
		});
		assert.equal(resolvedOut.manifest.reason, "no_verified_target_fallback");
		assert.equal(resolvedOut.visibleNodeIds.includes("n_out"), false);

		const multipleExplicit = makeRecord(courseContext(), problemMessages(["n_0_old", "n_1_old"]), { kind: "practice" });
		const multipleScope = makeScope(multipleExplicit, 100);
		const multiple = projectScopeForPrompt({
			scope: multipleScope, record: multipleExplicit, chains: legalChains, crossEdges,
			canLookup: true, phase: "execution", resolveNodeId: resolveTombstone,
		});
		assert.equal(multiple.manifest.reason, "multiple_targets_fallback");
		assert.equal(multiple.text, buildSessionScopePrompt(multipleScope));

		const restrictedRecord = makeRecord({ courseId: "deleted", source: "course", targetNodeIds: ["n_0"] });
		const restrictedScope = makeScope(restrictedRecord, 100);
		const restricted = projectScopeForPrompt({
			scope: restrictedScope, record: restrictedRecord, chains: legalChains, crossEdges, canLookup: true, phase: "execution",
		});
		assert.equal(restricted.manifest.reason, "restricted_scope_fallback");
		assert.equal(restricted.text, buildSessionScopePrompt(restrictedScope));
		assert.deepEqual(restricted.visibleNodeIds, []);
		assert.equal(restricted.manifest.queryable, false);
	});

	it("only projects current active unfinished practice problems, never stale or ended ones", () => {
		const activeRecord = makeRecord(courseContext(), problemMessages(["n_0"]), { kind: "practice" });
		const activeScope = makeScope(activeRecord, 100);
		const active = projectScopeForPrompt({
			scope: activeScope, record: activeRecord, chains: legalChains, crossEdges, canLookup: true, phase: "execution",
		});
		assert.equal(active.manifest.reason, "focused_execution_projection");
		assert.deepEqual(new Set(active.visibleNodeIds), new Set(["n_0", "n_1", "n_2", "n_4", "n_5"]));

		const staleRecord = makeRecord(courseContext(), [
			...problemMessages(["n_0"]), ...concludePair(),
		], { kind: "practice" });
		assertFullFallback(staleRecord, "no_verified_target_fallback");

		const completedRecord = makeRecord(courseContext(), problemMessages(["n_0"]), {
			kind: "practice", completedAt: T,
		});
		assertFullFallback(completedRecord, "no_verified_target_fallback");

		const completedTeach = makeRecord(courseContext(), undefined, { completedAt: T });
		assertFullFallback(completedTeach, "no_verified_target_fallback");

		const invalidTargets: unknown[] = [undefined, [], ["n_out"], ["n_0", "n_out"], ["n_0", 42]];
		for (const target of invalidTargets) {
			const record = makeRecord(courseContext(), problemMessages(target), { kind: "practice" });
			assertFullFallback(record, "no_verified_target_fallback");
		}
		const abortedRecord = makeRecord(courseContext(), problemMessages(["n_0"], { stopReason: "aborted" }), { kind: "practice" });
		assertFullFallback(abortedRecord, "no_verified_target_fallback");

		const singleTargetNoProblem = makeRecord(courseContext(), [userMsg()], { kind: "practice" });
		const singleScope = makeScope(singleTargetNoProblem, 1, { nodes: [{
			id: "n_0", name: "NODE_0", statement: "STATEMENT_0", aliases: [], createdAt: T, provenance: [],
			courseIds: ["c"],
		} as unknown as GraphNode] });
		const noGuess = projectScopeForPrompt({
			scope: singleScope, record: singleTargetNoProblem, chains: [], crossEdges: [], canLookup: true, phase: "execution",
		});
		assert.equal(noGuess.manifest.reason, "no_verified_target_fallback");
		assert.equal(noGuess.text, buildSessionScopePrompt(singleScope));
	});

	it("conservatively falls back to the full authorized scope for a mixed-authorization chain", () => {
		const record = makeRecord(courseContext());
		const mixed = assertFullFallback(record, "no_verified_target_fallback", {
			chains: mixedChains, currentStep: "same step",
		});
		assert.equal(mixed.visibleNodeIds.includes("n_out"), false);
		assert.match(mixed.text ?? "", /NODE_1 \(n_1\)/);
		assert.match(mixed.text ?? "", /Current step: same step/);

		const allowedOnlyOut = makeRecord(courseContext());
		const outOnlyScope = makeScope(allowedOnlyOut, 100, { chains: outOnlyChains });
		const outOnly = projectScopeForPrompt({
			scope: outOnlyScope, record: allowedOnlyOut, chains: outOnlyChains, crossEdges, canLookup: true, phase: "execution",
		});
		assert.equal(outOnly.manifest.reason, "focused_execution_projection", "no legal premise is silently dropped");
		assert.equal(outOnly.manifest.prerequisiteCount, 2);
	});

	it("keeps optional current step and no-savings full prompts unchanged", () => {
		const record = makeRecord(courseContext(), [userMsg(), ...quizMessages()], {
			tree: { nodes: [{ id: "plan-step-1", title: "Plan step" }], edges: [], version: 1 },
		});
		const scope = makeScope(record, 100);
		const withStep = projectScopeForPrompt({
			scope, record, chains: legalChains, crossEdges, canLookup: true, phase: "execution",
			currentStep: "verifying the current step",
		});
		assert.equal(withStep.manifest.reason, "focused_execution_projection");
		assert.match(withStep.text ?? "", /Current step: verifying the current step/);
		assert.equal(withStep.visibleNodeIds.includes("plan-step-1"), false);

		const smallRecord = makeRecord(courseContext());
		const smallScope = makeScope(smallRecord, 1, { chains: [], nodes: [{
			id: "n_0", name: "NODE_0", statement: "STATEMENT_0", aliases: [], createdAt: T, provenance: [],
			courseIds: ["c"],
		} as unknown as GraphNode] });
		const small = projectScopeForPrompt({
			scope: smallScope, record: smallRecord, chains: [], crossEdges: [], canLookup: true, phase: "execution",
		});
		assert.equal(small.manifest.reason, "no_savings_fallback");
		assert.equal(small.text, buildSessionScopePrompt(smallScope));
		assert.deepEqual(small.visibleNodeIds, ["n_0"]);
		assert.doesNotMatch(small.text ?? "", /Current step:/);
	});
});
