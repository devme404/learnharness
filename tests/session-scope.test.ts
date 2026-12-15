import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  prepareSessionCreation,
  resolveSessionScope,
  buildSessionScopePrompt,
  toolScopeFromResolved,
  toolScopeAllowsNode,
  MAX_SESSION_SCOPE_PICKS,
} from "../src/core/session-scope.ts";
import type { GraphNode, ScopedGraphNode, ChatRecord, MaterialSelectionSnapshot } from "../src/core/contracts.ts";
import { newGraphContextMessage, type LhMessage } from "../src/core/native-messages.ts";

function scoped(id: string, name: string, courseIds: string[], nodeRole: "concept" | "supporting" = "concept"): ScopedGraphNode {
  return {
    id,
    canonicalKey: id,
    name,
    statement: `statement of ${name}`,
    courseIds,
    nodeRole,
    bearer: { kind: "abstract_formal", entity: "entity" },
    regime: [],
    corePolarity: "positive",
    kliType: "principle",
    repTags: [],
    surfaceTerms: [],
    aliases: [],
    provenance: [],
    createdAt: "2026-12-01T00:00:00.000Z",
  };
}
function legacy(node: ScopedGraphNode): GraphNode {
  return {
    id: node.id,
    name: node.name,
    statement: node.statement,
    aliases: [],
    createdAt: node.createdAt,
    provenance: [],
  };
}
const nodes = [
  scoped("n_a", "A_ONLY", ["course_a"]),
  scoped("n_b", "B_ONLY", ["course_b"]),
  scoped("n_shared", "SHARED_X", ["course_a", "course_b"]),
  scoped("n_a2", "A_SECOND", ["course_a"]),
];
const curriculum = {
  courses: [
    { courseId: "course_a", title: "Course A", memoryPoolId: "formal_derivation" as const, lifecycle: "active" as const, prerequisiteCourseIds: [], assessmentProfile: { formats: [] }, targetRetentionBand: [0.8, 0.9] as [number, number], currentChapterId: "ch_a1" },
    { courseId: "course_b", title: "Course B", memoryPoolId: "formal_derivation" as const, lifecycle: "active" as const, prerequisiteCourseIds: [], assessmentProfile: { formats: [] }, targetRetentionBand: [0.8, 0.9] as [number, number], currentChapterId: "ch_b1" },
  ],
  chapters: [
    { chapterId: "ch_a1", courseId: "course_a", order: 1, title: "Chapter A", materializationStatus: "materialized" as const, nodeIds: ["n_a", "n_shared"] },
    { chapterId: "ch_a2", courseId: "course_a", order: 2, title: "Chapter A2", materializationStatus: "materialized" as const, nodeIds: ["n_a2"] },
    { chapterId: "ch_b1", courseId: "course_b", order: 1, title: "Chapter B", materializationStatus: "materialized" as const, nodeIds: ["n_b", "n_shared"] },
  ],
};
const material: MaterialSelectionSnapshot = {
  kind: "local_file",
  sourceId: "local_file:notes.md",
  revision: "a".repeat(64),
  bindingKey: "local:course_a:/tmp/m",
  sourceSha256: "a".repeat(64),
  start: 0,
  end: 5,
  text: "A_ONLY",
  title: "notes.pdf",
  sourceLabel: "Local",
  page: 2,
};

function chat(learningContext?: ChatRecord["learningContext"], messages: LhMessage[] = []): Pick<ChatRecord, "id" | "messages" | "kind" | "learningContext"> {
  return { id: "chat_test", messages, kind: "teach", learningContext };
}

describe("page/session scope creation validation", () => {
  it("rejects material + picks, unknown picks, out-of-scope picks, too many picks and invalid chains", () => {
    const base = { title: "t", graph: { nodes }, curriculum };
    const withMaterial = prepareSessionCreation({
      ...base,
      learningContext: { courseId: "course_a", chapterId: "ch_a1", material },
      graphContext: { propositions: [{ id: "n_a", name: "x", statement: "y" }] },
    });
    assert.equal(withMaterial.ok, false);
    if (!withMaterial.ok) assert.equal(withMaterial.code, "material_with_nodes");

    const unknown = prepareSessionCreation({
      ...base,
      graphContext: { propositions: [{ id: "n_missing", name: "x", statement: "y" }] },
    });
    assert.equal(unknown.ok, false);
    if (!unknown.ok) assert.equal(unknown.code, "unknown_node");

    const outOfScope = prepareSessionCreation({
      ...base,
      learningContext: { courseId: "course_a", chapterId: "ch_a1" },
      graphContext: { propositions: [{ id: "n_b", name: "B_ONLY", statement: "x" }] },
    });
    assert.equal(outOfScope.ok, false);
    if (!outOfScope.ok) assert.equal(outOfScope.code, "out_of_scope_pick");

    const tooMany = prepareSessionCreation({
      ...base,
      graphContext: { propositions: Array.from({ length: MAX_SESSION_SCOPE_PICKS + 1 }, () => ({ id: "n_a", name: "A", statement: "S" })) },
    });
    assert.equal(tooMany.ok, false);
    if (!tooMany.ok) assert.equal(tooMany.code, "too_many_picks");

    const badChain = prepareSessionCreation({
      ...base,
      learningContext: { courseId: "course_a", chapterId: "ch_a1" },
      graphContext: { propositions: [{ id: "n_a", name: "A", statement: "S" }], chains: [{ premises: ["n_shared"], conclusion: "n_a" }] },
    });
    assert.equal(badChain.ok, false);
    if (!badChain.ok) assert.equal(badChain.code, "invalid_chain");
  });

  it("persists source, canonical targets and goal; chapter seeds chapter nodes; free chat stays free", () => {
    const chapter = prepareSessionCreation({
      title: "Study A",
      learningContext: { courseId: "course_a", chapterId: "ch_a1" },
      graph: { nodes },
      curriculum,
    });
    assert.equal(chapter.ok, true);
    if (!chapter.ok) return;
    assert.equal(chapter.learningContext?.source, "chapter");
    assert.deepEqual(chapter.learningContext?.targetNodeIds, ["n_a", "n_shared"]);
    assert.ok(chapter.learningContext?.goal);
    assert.deepEqual(chapter.picks.map((p) => p.id), ["n_a", "n_shared"]);
    assert.equal(chapter.learningSummary?.source, "chapter");

    const free = prepareSessionCreation({ title: "Free", graph: { nodes }, curriculum });
    assert.equal(free.ok, true);
    if (!free.ok) return;
    assert.equal(free.learningContext, undefined);
    assert.equal(free.source, "free");

    const nodeOnly = prepareSessionCreation({
      title: "Focus B",
      graphContext: { propositions: [{ id: "n_b", name: "B_ONLY", statement: "x" }] },
      graph: { nodes },
      curriculum,
    });
    assert.equal(nodeOnly.ok, true);
    if (!nodeOnly.ok) return;
    assert.equal(nodeOnly.learningContext?.source, "nodes");
    assert.equal(nodeOnly.learningContext?.courseId, undefined);
    assert.deepEqual(nodeOnly.learningContext?.targetNodeIds, ["n_b"]);
    assert.deepEqual(nodeOnly.picks, [{ id: "n_b", name: "B_ONLY", statement: "statement of B_ONLY" }]);
  });
});

describe("runtime scope derivation", () => {
  it("keeps chapter/material/node scopes narrow and never leaks the other course", () => {
    const chapter = resolveSessionScope({
      record: chat({ courseId: "course_a", chapterId: "ch_a1", source: "chapter", targetNodeIds: ["n_a", "n_shared"], goal: "A goal" }),
      graph: { nodes, chains: [] },
      curriculum,
      tombstones: [],
    });
    assert.equal(chapter.status, "active");
    assert.deepEqual(chapter.targetNodes.map((n) => n.id), ["n_a", "n_shared"]);
    assert.equal(chapter.allowedNodeIds?.has("n_b"), false);
    const prompt = buildSessionScopePrompt(chapter, { currentStep: "step" });
    assert.match(prompt ?? "", /A_ONLY/);
    assert.doesNotMatch(prompt ?? "", /B_ONLY/);
    const toolScope = toolScopeFromResolved(chapter);
    assert.equal(toolScopeAllowsNode(toolScope, "n_a"), true);
    assert.equal(toolScopeAllowsNode(toolScope, "n_b"), false);

    const materialScope = resolveSessionScope({
      record: chat(
        { courseId: "course_a", chapterId: "ch_a1", source: "material", material, targetNodeIds: [], goal: "Read passage" },
        [newGraphContextMessage([{ id: "n_a", name: "A_ONLY", statement: "statement of A_ONLY" }], [], { material, goal: "Read passage" })] as LhMessage[],
      ),
      graph: { nodes, chains: [] },
      curriculum,
      tombstones: [],
      materialCheck: { valid: true },
    });
    assert.equal(materialScope.source, "material");
    assert.equal(materialScope.targetNodes.length, 0);
    assert.equal(materialScope.allowedNodeIds?.size, 0);
    assert.match(materialScope.label ?? "", /第 2 页/);
    const materialPrompt = buildSessionScopePrompt(materialScope);
    assert.match(materialPrompt ?? "", /Allowed material/);
    assert.doesNotMatch(materialPrompt ?? "", /B_ONLY/);

    const staleMaterial = resolveSessionScope({
      record: chat({ courseId: "course_a", chapterId: "ch_a1", source: "material", material }),
      graph: { nodes, chains: [] },
      curriculum,
      tombstones: [],
      materialCheck: { valid: false, reason: "changed" },
    });
    assert.equal(staleMaterial.status, "restricted");
    assert.equal(staleMaterial.graphWritable, false);
    assert.equal(staleMaterial.material?.text, "A_ONLY", "old snapshot remains readable");
  });

  it("recovers legacy records only from explicit markers; uncertain legacy records are restricted", () => {
    const legacyChapter = resolveSessionScope({
      record: chat(
        { courseId: "course_a", chapterId: "ch_a1" },
        [newGraphContextMessage([{ id: "n_a", name: "A_ONLY", statement: "s" }], [])] as LhMessage[],
      ),
      graph: { nodes, chains: [] },
      curriculum,
      tombstones: [],
    });
    assert.equal(legacyChapter.status, "active");
    assert.deepEqual(legacyChapter.targetNodes.map((n) => n.id), ["n_a"]);
    assert.equal(legacyChapter.legacyRecovered, true);
    assert.equal(legacyChapter.courseId, "course_a");

    const courseOnlyLegacy = resolveSessionScope({
      record: chat({ courseId: "course_a" }),
      graph: { nodes, chains: [] },
      curriculum,
      tombstones: [],
    });
    assert.equal(courseOnlyLegacy.status, "restricted");
    assert.equal(courseOnlyLegacy.legacyUncertain, true);
    assert.equal(courseOnlyLegacy.graphWritable, false);

    const deletedCourse = resolveSessionScope({
      record: chat({ courseId: "gone", chapterId: "ch_gone", source: "chapter", targetNodeIds: ["n_a"] }),
      graph: { nodes, chains: [] },
      curriculum,
      tombstones: [],
    });
    assert.equal(deletedCourse.status, "restricted");
    assert.equal(deletedCourse.graphReadable, false);
  });

  it("course-less explicit node sessions only allow the picked set", () => {
    const scope = resolveSessionScope({
      record: chat(undefined, [newGraphContextMessage([{ id: "n_a", name: "A_ONLY", statement: "s" }], [])] as LhMessage[]),
      graph: { nodes, chains: [] },
      curriculum,
      tombstones: [],
    });
    assert.equal(scope.status, "active");
    assert.equal(scope.source, "nodes");
    assert.equal(scope.courseBound, false);
    assert.deepEqual(scope.targetNodes.map((n) => n.id), ["n_a"]);
    assert.equal(scope.allowedNodeIds?.has("n_b"), false);
  });
});
