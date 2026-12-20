/**
 * Phase 4 server integration boundaries: LH_CONTEXT_SCOPE=1 is independent
 * from Phase 3, only a built-in practice active problem with a real lookup
 * path projects, and every conservative fallback keeps the full authorized
 * prompt/helper/current step with an enum-and-number-only manifest.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  ChatRecord,
  CourseScope,
  CrossScopeEdge,
  GraphChain,
  NaturalChapter,
  ScopedGraphNode,
  TombstoneEntry,
} from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { resolveSessionScope, type ResolvedSessionScope } from "../src/core/session-scope.ts";
import { buildSessionScopePrompt } from "../src/core/session-scope.ts";
import { currentTeachingStep, resolveChatScope, type ChatScopeDeps } from "../src/server/session-scope.ts";
import {
  buildTurnScopeContext,
  scopeProjectionEnabled,
  type TurnScopeManifest,
} from "../src/server/turn-context.ts";

const T = "2026-01-01T00:00:00.000Z";
const COURSE: CourseScope = {
  courseId: "c", title: "Course C", memoryPoolId: "formal_derivation", lifecycle: "active",
  prerequisiteCourseIds: [], assessmentProfile: { formats: [] }, targetRetentionBand: [0.8, 0.9],
};
const CHAPTER: NaturalChapter = {
  chapterId: "ch", courseId: "c", order: 1, title: "Chapter C",
  materializationStatus: "materialized", nodeIds: ["n_0"],
};
const CURRICULUM = { courses: [COURSE], chapters: [CHAPTER] };

function node(id: string, courseIds: string[] = ["c"]): ScopedGraphNode {
  return {
    id, canonicalKey: id, name: `NODE_${id}`, statement: `STATEMENT_${id}`,
    courseIds, nodeRole: "concept", aliases: [], createdAt: T, provenance: [],
  } as unknown as ScopedGraphNode;
}

const userMsg = (text = "SECRET_USER_TEXT") =>
  ({ id: "m_user", role: "user", content: text, timestamp: 1 }) as unknown as LhMessage;

function problemCall(target?: unknown[]): LhMessage[] {
  return [
    {
      id: "m_assistant", role: "assistant", timestamp: 2,
      content: [{
        type: "toolCall", id: "call_problem", name: "problem",
        arguments: { statement: "SECRET_STATEMENT", mode: "recall", ...(target ? { target } : {}) },
      }],
    },
    {
      id: "m_result", role: "toolResult", toolCallId: "call_problem", toolName: "problem",
      content: [{ type: "text", text: "Problem posed" }], details: null, isError: false, timestamp: 3,
    },
  ] as unknown as LhMessage[];
}

function probeDoneCall(): LhMessage[] {
  return [
    {
      id: "m_probe", role: "assistant", timestamp: 2,
      content: [{ type: "toolCall", id: "call_probe_done", name: "probe_done", arguments: {} }],
    },
    {
      id: "m_probe_result", role: "toolResult", toolCallId: "call_probe_done", toolName: "probe_done",
      content: [{ type: "text", text: "ok" }], details: { ok: true }, isError: false, timestamp: 3,
    },
  ] as unknown as LhMessage[];
}

interface GraphFixture {
  nodes: ScopedGraphNode[];
  chains: GraphChain[];
  crossEdges: CrossScopeEdge[];
  tombstones: TombstoneEntry[];
}

function makeGraph(options: { targetFirst?: boolean; tombstones?: TombstoneEntry[]; tombstoneChains?: boolean; mixedChains?: boolean } = {}): GraphFixture {
  const targetFirst = options.targetFirst === true;
  const core = [
    node("n_0"), node("n_anchor"), node("n_1"), node("n_2"), node("n_3"),
    node("n_4"), node("n_5"), node("n_6"),
    ...Array.from({ length: 24 }, (_, i) => node(`n_f${i}`)),
    node("n_out", ["other"]),
  ];
  const nodes = targetFirst
    ? core
    : [core[1]!, core[0]!, ...core.slice(2)];
  const chains: GraphChain[] = [
    { id: "arg_1", premises: [options.tombstoneChains ? "n_1_old" : "n_1"], conclusion: "n_0", provenance: [], createdAt: T },
    { id: "arg_2", premises: ["n_2"], conclusion: "n_0", provenance: [], createdAt: T },
    { id: "arg_3", premises: ["n_3"], conclusion: "n_1", provenance: [], createdAt: T },
    ...(options.mixedChains
      ? [{ id: "arg_mixed", premises: ["n_1", "n_out"], conclusion: "n_0", provenance: [], createdAt: T }]
      : []),
  ];
  const crossEdges: CrossScopeEdge[] = [
    { id: "ce_conf", kind: "confusable_with", fromNodeId: "n_0", toNodeId: options.tombstoneChains ? "n_4_old" : "n_4", separatingFeature: "SECRET_FEATURE", createdAt: T },
    { id: "ce_hom", kind: "homonym_conflict", fromNodeId: "n_0", toNodeId: "n_5", separatingFeature: "H", createdAt: T },
    { id: "ce_out", kind: "confusable_with", fromNodeId: "n_0", toNodeId: "n_out", separatingFeature: "X", createdAt: T },
    { id: "ce_ref", kind: "refines", fromNodeId: "n_0", toNodeId: "n_6", createdAt: T },
  ];
  const tombstones = options.tombstones ?? [];
  return { nodes, chains, crossEdges, tombstones };
}

function practiceRecord(
  learningContext: ChatRecord["learningContext"],
  messages: LhMessage[],
  extra: Partial<ChatRecord> = {},
): ChatRecord {
  return {
    id: "chat_scope_turn", title: "Scope turn", createdAt: T, updatedAt: T, version: 3,
    kind: "practice", learningContext, messages, ...extra,
  };
}

const courseContext = (extra: NonNullable<ChatRecord["learningContext"]> = {}): ChatRecord["learningContext"] => ({
  courseId: "c", source: "course", targetNodeIds: [], goal: "SECRET_GOAL", ...extra,
});

function makeScope(record: ChatRecord, graph: GraphFixture, curriculum = CURRICULUM): ResolvedSessionScope {
  return resolveSessionScope({
    record, graph: { nodes: graph.nodes, chains: graph.chains },
    curriculum, tombstones: graph.tombstones,
  });
}

function makeDeps(graph: GraphFixture, failOn?: "tombstones" | "nodes" | "chains" | "crossEdges") {
  const reads = { tombstones: 0, nodes: 0, chains: 0, crossEdges: 0 };
  const graphStore = {
    readTombstones: () => {
      reads.tombstones++;
      if (failOn === "tombstones") throw new Error("SECRET_READ_ERROR");
      return graph.tombstones;
    },
    readScopedNodes: () => {
      reads.nodes++;
      if (failOn === "nodes") throw new Error("SECRET_READ_ERROR");
      return graph.nodes;
    },
    readNodes: () => graph.nodes,
    readChains: () => {
      reads.chains++;
      if (failOn === "chains") throw new Error("SECRET_READ_ERROR");
      return graph.chains;
    },
    readCrossEdges: () => {
      reads.crossEdges++;
      if (failOn === "crossEdges") throw new Error("SECRET_READ_ERROR");
      return graph.crossEdges;
    },
  } as unknown as NonNullable<ChatScopeDeps["graphStore"]>;
  const curriculumStore = {
    readCourses: () => ({ ...CURRICULUM, milestones: [] }),
  } as unknown as NonNullable<ChatScopeDeps["curriculumStore"]>;
  const epistemicStore = {
    readEvents: () => [],
  } as unknown as NonNullable<ChatScopeDeps["epistemicStore"]>;
  return { deps: { graphStore, curriculumStore, epistemicStore }, reads };
}

async function withEnv(update: Partial<Record<"LH_CONTEXT_SCOPE" | "LH_CONTEXT_EVIDENCE", string | undefined>>, fn: () => void | Promise<void>) {
  const previous = {
    LH_CONTEXT_SCOPE: process.env.LH_CONTEXT_SCOPE,
    LH_CONTEXT_EVIDENCE: process.env.LH_CONTEXT_EVIDENCE,
  };
  for (const [key, value] of Object.entries(update)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { await fn(); } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function assertPrivacySafeManifest(manifest: TurnScopeManifest) {
  for (const value of Object.values(manifest)) {
    assert.ok(["string", "number", "boolean"].includes(typeof value), "manifest values are enums/numbers/booleans");
  }
  const serialized = JSON.stringify(manifest);
  assert.doesNotMatch(serialized, /NODE_|STATEMENT_|SECRET_|n_0|n_1|n_out|chat_scope_turn/);
}

describe("Phase 4 turn scope projection integration", () => {
  it("is default-off and independent from the Phase 3 evidence switch", async () => {
    const graph = makeGraph();
    const record = practiceRecord(courseContext(), [userMsg(), ...problemCall(["n_0"])]);
    const scope = makeScope(record, graph);
    const full = buildSessionScopePrompt(scope, { currentStep: currentTeachingStep(record) });

    await withEnv({ LH_CONTEXT_SCOPE: undefined, LH_CONTEXT_EVIDENCE: undefined }, () => {
      assert.equal(scopeProjectionEnabled(), false);
      const result = buildTurnScopeContext(record, scope, { includeHelper: false, canLookup: true, provider: "openrouter" });
      assert.equal(result.manifest, undefined);
      assert.equal(result.note, full);
    });
    await withEnv({ LH_CONTEXT_SCOPE: undefined, LH_CONTEXT_EVIDENCE: "1" }, () => {
      const result = buildTurnScopeContext(record, scope, { optimized: true, includeHelper: false, canLookup: true, provider: "openrouter" });
      assert.equal(result.manifest, undefined);
      assert.equal(result.note, full);
    });
    await withEnv({ LH_CONTEXT_SCOPE: "1", LH_CONTEXT_EVIDENCE: undefined }, () => {
      const { deps } = makeDeps(graph);
      const result = buildTurnScopeContext(record, scope, { messages: record.messages, canLookup: true, provider: "openrouter", deps });
      assert.equal(result.manifest?.reason, "focused_execution_projection");
    });
    await withEnv({ LH_CONTEXT_SCOPE: "1", LH_CONTEXT_EVIDENCE: "1" }, () => {
      const { deps } = makeDeps(graph);
      const result = buildTurnScopeContext(record, scope, { optimized: true, messages: record.messages, canLookup: true, provider: "openrouter", deps });
      assert.equal(result.manifest?.reason, "focused_execution_projection");
    });
  });

  it("projects a verified practice execution target, reuses reads and keeps permissions unchanged", async () => {
    const graph = makeGraph();
    const record = practiceRecord(courseContext(), [userMsg(), ...problemCall(["n_0"])]);
    const scope = makeScope(record, graph);
    const allowedBefore = new Set(scope.allowedNodeIds);
    const { deps, reads } = makeDeps(graph);

    await withEnv({ LH_CONTEXT_SCOPE: "1", LH_CONTEXT_EVIDENCE: undefined }, () => {
      const result = buildTurnScopeContext(record, scope, {
        messages: record.messages, canLookup: true, provider: "openrouter", deps,
      });
      const manifest = result.manifest!;
      assert.equal(manifest.reason, "focused_execution_projection");
      assert.equal(manifest.mode, "projected");
      assert.equal(manifest.queryable, true);
      assert.equal(manifest.targetCount, 1);
      assert.equal(manifest.prerequisiteCount, 2);
      assert.equal(manifest.confusionCount, 2);
      assert.equal(manifest.permissionFallback, false);
      assert.equal(typeof manifest.extraReads, "number");
      assert.equal(manifest.extraReads, 1, "only the cross-edge read was extra beyond the helper read");
      assert.equal(manifest.visibleNodeCount, 5);
      assertPrivacySafeManifest(manifest);

      const note = result.note ?? "";
      assert.match(note, /Verified current target: NODE_n_0 \(n_0\)/);
      assert.match(note, /NODE_n_1 \(n_1\)/);
      assert.match(note, /NODE_n_2 \(n_2\)/);
      assert.match(note, /NODE_n_4 \(n_4\)/);
      assert.match(note, /NODE_n_5 \(n_5\)/);
      assert.match(note, /Current step:/, "current teaching step survives");
      assert.doesNotMatch(note, /NODE_n_3|NODE_n_6|NODE_n_out|OTHER/);
      assert.doesNotMatch(note, /STATEMENT_n_3|SECRET_USER_TEXT/);
      assert.equal(result.directPrerequisite, undefined);
      assert.deepEqual(reads, { tombstones: 1, nodes: 1, chains: 1, crossEdges: 1 }, "each ledger read once");
      assert.deepEqual(scope.allowedNodeIds, allowedBefore, "permission set is untouched");
      assert.equal(scope.allowedNodeIds?.has("n_out"), false);
      for (const id of ["n_0", "n_1", "n_2", "n_4", "n_5"]) assert.equal(scope.allowedNodeIds?.has(id), true);
    });
  });

  it("keeps the helper and full prompt unchanged when a helper exists", async () => {
    const graph = makeGraph();
    const record = practiceRecord(courseContext(), [userMsg(), ...problemCall(["n_0"])]);
    const baseScope = makeScope(record, graph);
    const targetOnly = baseScope.targetNodes.filter((target) => target.id === "n_0");
    const scope: ResolvedSessionScope = { ...baseScope, targetNodes: targetOnly };
    const { deps, reads } = makeDeps(graph);

    await withEnv({ LH_CONTEXT_SCOPE: "1" }, () => {
      const result = buildTurnScopeContext(record, scope, {
        messages: record.messages, canLookup: true, provider: "openrouter", deps,
      });
      assert.equal(result.manifest?.reason, "helper_present_fallback");
      assert.equal(result.manifest?.mode, "full");
      assert.equal(result.manifest?.permissionFallback, false);
      assert.equal(result.manifest?.extraReads, 0);
      assert.equal(result.directPrerequisite?.id, "n_1");
      const note = result.note ?? "";
      assert.match(note, /Optional direct prerequisite/);
      assert.match(note, /NODE_n_1 \(n_1\)/);
      assert.equal(note, buildSessionScopePrompt(scope, {
        helper: result.directPrerequisite,
        currentStep: currentTeachingStep(record),
      }));
      assert.doesNotMatch(note, /Verified current target/);
      assertPrivacySafeManifest(result.manifest!);
      assert.deepEqual(reads, { tombstones: 1, nodes: 1, chains: 1, crossEdges: 1 });
    });
  });

  it("falls back on explicit selection, restricted and chapter scopes without widening permissions", async () => {
    const graph = makeGraph();
    await withEnv({ LH_CONTEXT_SCOPE: "1" }, () => {
      const explicit = practiceRecord(
        courseContext({ targetNodeIds: ["n_0"] }),
        [userMsg(), ...problemCall(["n_0"])],
      );
      const explicitScope = makeScope(explicit, graph);
      const explicitDeps = makeDeps(graph);
      const explicitResult = buildTurnScopeContext(explicit, explicitScope, {
        messages: explicit.messages, canLookup: true, provider: "openrouter", deps: explicitDeps.deps,
      });
      assert.equal(explicitResult.manifest?.reason, "explicit_selection_fallback");
      assert.equal(explicitResult.manifest?.mode, "full");
      assert.equal(explicitResult.manifest?.permissionFallback, true);
      assert.doesNotMatch(explicitResult.note ?? "", /Verified current target|NODE_n_out/);
      assert.match(explicitResult.note ?? "", /NODE_n_0 \(n_0\)/);
      assert.equal(explicitResult.directPrerequisite?.id, "n_1");
      assert.match(explicitResult.note ?? "", /Optional direct prerequisite/);
      assertPrivacySafeManifest(explicitResult.manifest!);

      const restricted = practiceRecord(
        { courseId: "deleted", source: "course", targetNodeIds: [], goal: "SECRET_GOAL" },
        [userMsg(), ...problemCall(["n_0"])],
      );
      const restrictedScope = makeScope(restricted, graph);
      const restrictedDeps = makeDeps(graph);
      const restrictedResult = buildTurnScopeContext(restricted, restrictedScope, {
        messages: restricted.messages, canLookup: true, provider: "openrouter", deps: restrictedDeps.deps,
      });
      assert.equal(restrictedScope.status, "restricted");
      assert.equal(restrictedResult.manifest?.reason, "restricted_scope_fallback");
      assert.equal(restrictedResult.manifest?.queryable, false);
      assert.equal(restrictedResult.manifest?.visibleNodeCount, 0);
      assert.equal(restrictedResult.manifest?.permissionFallback, true);
      assert.doesNotMatch(restrictedResult.note ?? "", /Verified current target|NODE_n_0/);
      assert.deepEqual(restrictedDeps.reads, { tombstones: 0, nodes: 0, chains: 0, crossEdges: 0 });

      const chapter = practiceRecord(
        { courseId: "c", chapterId: "ch", source: "chapter", targetNodeIds: ["n_0"], goal: "SECRET_GOAL" },
        [userMsg(), ...problemCall(["n_0"])],
      );
      const chapterScope = makeScope(chapter, graph);
      const chapterDeps = makeDeps(graph);
      const chapterResult = buildTurnScopeContext(chapter, chapterScope, {
        messages: chapter.messages, canLookup: true, provider: "openrouter", deps: chapterDeps.deps,
      });
      assert.equal(chapterResult.manifest?.reason, "chapter_scope_fallback");
      assert.equal(chapterResult.manifest?.mode, "full");
      assert.equal(chapterResult.manifest?.permissionFallback, true);
      assert.doesNotMatch(chapterResult.note ?? "", /Verified current target/);
      assert.match(chapterResult.note ?? "", /Chapter: Chapter C/);
    });
  });

  it("keeps planning, probing, teacher, sidecar, CLI and lookup-disabled turns full", async () => {
    const graph = makeGraph();
    await withEnv({ LH_CONTEXT_SCOPE: "1" }, () => {
      const practicePlanning = practiceRecord(courseContext(), [userMsg()]);
      const practicePlanningScope = makeScope(practicePlanning, graph);
      const planning = buildTurnScopeContext(practicePlanning, practicePlanningScope, {
        messages: practicePlanning.messages, canLookup: true, provider: "openrouter", deps: makeDeps(graph).deps,
      });
      assert.equal(planning.manifest?.reason, "planning_full_scope");
      assert.equal(planning.manifest?.mode, "full");
      assert.doesNotMatch(planning.note ?? "", /Verified current target/);

      const probing = practiceRecord(courseContext(), [userMsg(), ...problemCall(["n_0"])], { kind: "teach" });
      const probingScope = makeScope(probing, graph);
      const probingResult = buildTurnScopeContext(probing, probingScope, {
        messages: probing.messages, canLookup: true, provider: "openrouter", deps: makeDeps(graph).deps,
      });
      assert.equal(probingResult.manifest?.reason, "planning_full_scope");
      assert.equal(probingResult.manifest?.mode, "full");

      const teacher = practiceRecord(courseContext(), [userMsg(), ...probeDoneCall(), ...problemCall(["n_0"])], { kind: "teach" });
      const teacherScope = makeScope(teacher, graph);
      const teacherResult = buildTurnScopeContext(teacher, teacherScope, {
        messages: teacher.messages, canLookup: true, provider: "openrouter", deps: makeDeps(graph).deps,
      });
      assert.equal(teacherResult.manifest?.reason, "lookup_unavailable_fallback");
      assert.equal(teacherResult.manifest?.mode, "full");
      assert.doesNotMatch(teacherResult.note ?? "", /Verified current target/);

      const sidecar = practiceRecord(courseContext(), [userMsg(), ...problemCall(["n_0"])], { kind: "code_defense" });
      const sidecarScope = makeScope(sidecar, graph);
      const sidecarResult = buildTurnScopeContext(sidecar, sidecarScope, {
        messages: sidecar.messages, canLookup: true, provider: "openrouter", deps: makeDeps(graph).deps,
      });
      assert.equal(sidecarResult.manifest?.mode, "full");

      const record = practiceRecord(courseContext(), [userMsg(), ...problemCall(["n_0"])]);
      const scope = makeScope(record, graph);
      const unconfirmedLookup = buildTurnScopeContext(record, scope, {
        messages: record.messages, provider: "openrouter", deps: makeDeps(graph).deps,
      });
      assert.equal(unconfirmedLookup.manifest?.reason, "lookup_unavailable_fallback");
      assert.equal(unconfirmedLookup.manifest?.queryable, false);
      assert.equal(unconfirmedLookup.manifest?.permissionFallback, true);
      assert.doesNotMatch(unconfirmedLookup.note ?? "", /Verified current target/);
      const noLookup = buildTurnScopeContext(record, scope, {
        messages: record.messages, canLookup: false, provider: "openrouter", deps: makeDeps(graph).deps,
      });
      assert.equal(noLookup.manifest?.reason, "lookup_unavailable_fallback");
      assert.equal(noLookup.manifest?.queryable, false);
      assert.equal(noLookup.manifest?.permissionFallback, true);
      assert.doesNotMatch(noLookup.note ?? "", /Verified current target/);

      for (const provider of ["claude-code", "antigravity", "chatgpt"]) {
        const cli = buildTurnScopeContext(record, scope, {
          messages: record.messages, canLookup: true, provider, deps: makeDeps(graph).deps,
        });
        assert.equal(cli.manifest?.reason, "lookup_unavailable_fallback", provider);
        assert.equal(cli.manifest?.mode, "full", provider);
        assert.doesNotMatch(cli.note ?? "", /Verified current target/, provider);
      }
    });
  });

  it("resolves tombstones for target, prerequisite chains and confusions", async () => {
    const tombstones: TombstoneEntry[] = [
      { id: "t_0", kind: "merge_into", fromIds: ["n_0_old"], toId: "n_0", reason: "merge", createdAt: T },
      { id: "t_1", kind: "merge_into", fromIds: ["n_1_old"], toId: "n_1", reason: "merge", createdAt: T },
      { id: "t_4", kind: "merge_into", fromIds: ["n_4_old"], toId: "n_4", reason: "merge", createdAt: T },
    ];
    const graph = makeGraph({ tombstones, tombstoneChains: true });
    const record = practiceRecord(courseContext(), [userMsg(), ...problemCall(["n_0_old"])]);
    const scope = makeScope(record, graph);
    const { deps } = makeDeps(graph);
    await withEnv({ LH_CONTEXT_SCOPE: "1" }, () => {
      const result = buildTurnScopeContext(record, scope, {
        messages: record.messages, canLookup: true, provider: "openrouter", deps,
      });
      assert.equal(result.manifest?.reason, "focused_execution_projection");
      assert.equal(result.manifest?.targetCount, 1);
      assert.equal(result.manifest?.prerequisiteCount, 2);
      assert.equal(result.manifest?.confusionCount, 2);
      const note = result.note ?? "";
      assert.match(note, /Verified current target: NODE_n_0 \(n_0\)/);
      assert.match(note, /NODE_n_1 \(n_1\)/);
      assert.match(note, /NODE_n_4 \(n_4\)/);
      assert.doesNotMatch(note, /n_0_old|n_1_old|n_4_old|NODE_n_out/);
      assertPrivacySafeManifest(result.manifest!);
    });
  });

  it("conservatively falls back to full scope for a mixed-authorization prerequisite chain", async () => {
    const graph = makeGraph({ mixedChains: true });
    const record = practiceRecord(courseContext(), [userMsg(), ...problemCall(["n_0"])]);
    const scope = makeScope(record, graph);
    const full = buildSessionScopePrompt(scope, { currentStep: currentTeachingStep(record) });
    const { deps } = makeDeps(graph);
    await withEnv({ LH_CONTEXT_SCOPE: "1" }, () => {
      const result = buildTurnScopeContext(record, scope, {
        messages: record.messages, canLookup: true, provider: "openrouter", deps,
      });
      assert.equal(result.manifest?.reason, "no_verified_target_fallback");
      assert.equal(result.manifest?.mode, "full");
      assert.equal(result.manifest?.queryable, true);
      assert.equal(result.manifest?.permissionFallback, false);
      assert.equal(result.note, full);
      assert.match(result.note ?? "", /NODE_n_1 \(n_1\)/);
      assert.doesNotMatch(result.note ?? "", /Verified current target|NODE_n_out/);
      assertPrivacySafeManifest(result.manifest!);
    });
  });

  it("rejects failed or malformed active practice targets without skipping invalid values", async () => {
    const graph = makeGraph();
    await withEnv({ LH_CONTEXT_SCOPE: "1" }, () => {
      const cases: Array<[string, LhMessage[]]> = [
        ["non-string target item", [userMsg(), ...problemCall(["n_0", 42 as unknown as string]),]],
        ["blank target item", [userMsg(), ...problemCall(["n_0", "  "])]],
        ["out-of-scope target item", [userMsg(), ...problemCall(["n_0", "n_out"])]],
        ["arguments error", [
          userMsg(),
          {
            id: "m_bad_assistant", role: "assistant", timestamp: 2,
            content: [{
              type: "toolCall", id: "call_bad", name: "problem", argumentsError: true,
              arguments: { statement: "S", mode: "recall", target: ["n_0"] },
            }],
          } as unknown as LhMessage,
          {
            id: "m_bad_result", role: "toolResult", toolCallId: "call_bad", toolName: "problem",
            content: [{ type: "text", text: "ok" }], details: null, isError: false, timestamp: 3,
          } as unknown as LhMessage,
        ]],
      ];
      for (const [label, messages] of cases) {
        const record = practiceRecord(courseContext(), messages);
        const scope = makeScope(record, graph);
        const result = buildTurnScopeContext(record, scope, {
          messages: record.messages, canLookup: true, provider: "openrouter", deps: makeDeps(graph).deps,
        });
        assert.equal(result.manifest?.reason, "no_verified_target_fallback", label);
        assert.equal(result.manifest?.mode, "full", label);
        assert.equal(result.note, buildSessionScopePrompt(scope, { currentStep: currentTeachingStep(record) }), label);
        assert.doesNotMatch(result.note ?? "", /Verified current target|NODE_n_out/, label);
        assertPrivacySafeManifest(result.manifest!);
      }
    });
  });

  it("falls back for an injected buildAgent factory whose tools cannot be confirmed", async () => {
    process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";
    const { stores } = await import("../src/server/stores.ts");
    const { handleChatInput } = await import("../src/server/chat-handler.ts");
    const { createPracticeAgent } = await import("../src/agent/teacher-agent.ts");
    const { runningTurn } = await import("../src/server/turn-runs.ts");
    const { createFauxCore, fauxAssistantMessage, fauxText } = await import("@earendil-works/pi-ai");
    const courseId = "c_build_agent_fallback";
    const storeNode = (id: string) => ({
      ...node(id, [courseId]),
      canonicalKey: id,
      bearer: { kind: "other" as const, entity: "memory_model" },
      regime: ["single_thread"],
      corePolarity: `POLARITY_${id}`,
      kliType: "principle" as const,
      repTags: [],
      surfaceTerms: [],
      enrichmentStatus: "complete" as const,
    });
    const graphNodes = [
      storeNode("n_0"), storeNode("n_1"), storeNode("n_2"),
      ...Array.from({ length: 24 }, (_, i) => storeNode(`n_f${i}`)),
    ];
    stores.curriculumStore.writeCourses({
      courses: [{ ...COURSE, courseId, title: "Build agent course" }],
      chapters: [{ ...CHAPTER, chapterId: "ch_build", courseId, nodeIds: ["n_0"] }],
      milestones: [],
    });
    for (const raw of graphNodes) stores.graphStore.appendScopedNode(raw);
    stores.graphStore.appendChain({ id: "arg_build_1", premises: ["n_1"], conclusion: "n_0", provenance: [], createdAt: T });
    stores.graphStore.appendChain({ id: "arg_build_2", premises: ["n_2"], conclusion: "n_0", provenance: [], createdAt: T });

    const chat = stores.chatStore.createChat("Build agent scope", "practice", {
      courseId, source: "course", targetNodeIds: [], goal: "SECRET_GOAL",
    });
    stores.chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
    stores.chatStore.saveMessages(chat.id, [userMsg(), ...problemCall(["n_0"])]);
    const record = stores.chatStore.getChat(chat.id)!;
    const scope = resolveChatScope(record);
    const full = buildSessionScopePrompt(scope, { currentStep: currentTeachingStep(record) });

    let capturedNote: string | undefined;
    const faux = createFauxCore({});
    faux.setResponses([() => fauxAssistantMessage([fauxText("ok")])]);
    const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
    await withEnv({ LH_CONTEXT_SCOPE: "1", LH_CONTEXT_EVIDENCE: undefined }, async () => {
      const direct = buildTurnScopeContext(record, scope, {
        messages: record.messages, canLookup: true, provider: "openrouter",
      });
      assert.equal(direct.manifest?.reason, "focused_execution_projection", "the same fixture projects without an injected factory");
      try {
        const response = await handleChatInput(
          chat.id,
          { type: "text", text: "continue" },
          (opts) => {
            capturedNote = opts.dynamicContextNote;
            return createPracticeAgent(
              { chatId: chat.id, chatStore: stores.chatStore },
              { ...opts, engine },
            );
          },
        );
        assert.equal(response.status, 200);
        const handle = runningTurn(chat.id);
        if (handle) await new Response(handle.subscribe()).text();
      } finally {
        stores.chatStore.deleteChat(chat.id);
      }
    });
    assert.ok(full !== undefined);
    assert.ok(capturedNote !== undefined);
    assert.ok(capturedNote.startsWith(full), "injected buildAgent keeps the full authorized scope prompt");
    assert.doesNotMatch(capturedNote, /Verified current target/);
  });

  it("falls back conservatively on graph read exceptions without leaking error text or content", async () => {
    const graph = makeGraph();
    const record = practiceRecord(courseContext(), [userMsg(), ...problemCall(["n_0"])]);
    const scope = makeScope(record, graph);
    const full = buildSessionScopePrompt(scope, { currentStep: currentTeachingStep(record) });
    await withEnv({ LH_CONTEXT_SCOPE: "1" }, () => {
      for (const failOn of ["nodes", "chains", "crossEdges"] as const) {
        const { deps, reads } = makeDeps(graph, failOn);
        const result = buildTurnScopeContext(record, scope, {
          messages: record.messages, canLookup: true, provider: "openrouter", deps,
        });
        assert.equal(result.manifest?.reason, "graph_unavailable_fallback", failOn);
        assert.equal(result.manifest?.mode, "full", failOn);
        assert.equal(result.manifest?.queryable, false, failOn);
        assert.equal(result.manifest?.permissionFallback, true, failOn);
        assert.equal(typeof result.manifest?.extraReads, "number", failOn);
        assert.equal(result.note, full, failOn);
        assert.doesNotMatch(result.note ?? "", /Verified current target/, failOn);
        assertPrivacySafeManifest(result.manifest!);
        assert.doesNotMatch(JSON.stringify(result.manifest), /SECRET_READ_ERROR/, failOn);
        assert.ok(reads.nodes <= 1 && reads.chains <= 1 && reads.crossEdges <= 1, "no duplicate ledger reads on fallback");
      }
    });
  });
});
