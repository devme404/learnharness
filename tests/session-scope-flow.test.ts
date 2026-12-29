/**
 * S1/S2 flow matrix — real chat route, stores, epistemic settlement, graph
 * tools and practice validation under one shared session scope.
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

const { stores } = await import("../src/server/stores.ts");
const chatRoute = await import("../app/api/chats/route.ts");
const { syncChatEpistemicEvents } = await import("../src/server/epistemic-sync.ts");
const { resolveChatScope, selectDirectPrerequisite } = await import("../src/server/session-scope.ts");
const { toolScopeFromResolved } = await import("../src/core/session-scope.ts");
const { replayEpistemicState } = await import("../src/core/epistemic/replay.ts");
const { teacherGraphTools, proberGraphTools } = await import("../src/agent/tools/graph.ts");
const { createTeacherTools } = await import("../src/agent/tools.ts");
const { admitPracticeProblem } = await import("../src/agent/tools/practice.ts");
const { resolveSessionExtractionScope } = await import("../src/agent/subagents/extraction.ts");
const { mergeFindings } = await import("../src/core/graph.ts");
const { completeChatSession } = await import("../src/server/session-lifecycle.ts");
const { newGraphContextMessage } = await import("../src/core/native-messages.ts");
type LhMessage = import("../src/core/native-messages.ts").LhMessage;

after(async () => {
  await stores.derivedIndex.close();
});

function scopedNode(id: string, name: string, courseIds: string[], nodeRole: "concept" | "supporting" = "concept") {
  return {
    id,
    canonicalKey: id,
    name,
    statement: `SENTINEL statement of ${name}`,
    courseIds,
    nodeRole,
    bearer: { kind: "abstract_formal" as const, entity: "entity" },
    regime: [] as string[],
    corePolarity: "positive",
    kliType: "principle" as const,
    repTags: [] as string[],
    surfaceTerms: [],
    aliases: [] as string[],
    provenance: [] as Array<{ chatId: string; messageId: string }>,
    createdAt: "2026-12-01T00:00:00.000Z",
    enrichmentStatus: "complete" as const,
  };
}

function seed(): void {
  stores.curriculumStore.writeState({
    terms: [{ termId: "t1", name: "T", startDate: "2026-01-01", endDate: "2026-12-31", active: true }],
    courses: [
      { courseId: "course_a", termId: "t1", title: "PHYSICS_A", memoryPoolId: "formal_derivation", lifecycle: "active", prerequisiteCourseIds: [], assessmentProfile: { formats: [] }, targetRetentionBand: [0.8, 0.9], currentChapterId: "ch_a" },
      { courseId: "course_b", termId: "t1", title: "PROBABILITY_B", memoryPoolId: "formal_derivation", lifecycle: "active", prerequisiteCourseIds: [], assessmentProfile: { formats: [] }, targetRetentionBand: [0.8, 0.9], currentChapterId: "ch_b" },
    ],
    chapters: [
      { chapterId: "ch_a", courseId: "course_a", order: 1, title: "Chapter A", materializationStatus: "materialized", nodeIds: ["n_a_only", "n_shared"] },
      { chapterId: "ch_b", courseId: "course_b", order: 1, title: "Chapter B", materializationStatus: "materialized", nodeIds: ["n_b_only", "n_shared"] },
    ],
    milestones: [],
    constraints: [],
  });
  stores.graphStore.appendScopedNode(scopedNode("n_a_only", "A_ONLY", ["course_a"]));
  stores.graphStore.appendScopedNode(scopedNode("n_b_only", "B_ONLY", ["course_b"]));
  stores.graphStore.appendScopedNode(scopedNode("n_shared", "SHARED_X", ["course_a", "course_b"]));
  stores.graphStore.appendChain({
    id: "arg_a_shared",
    premises: ["n_a_only"],
    conclusion: "n_shared",
    provenance: [{ chatId: "chat_seed", messageId: "" }],
    createdAt: "2026-12-01T00:00:00.000Z",
  });
}

async function postChat(body: Record<string, unknown>): Promise<Response> {
  return chatRoute.POST(
    new Request("http://test/api/chats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function quizPair(callId: string, nodeId: string, correct: boolean, text: string) {
  return [
    {
      id: `m_call_${callId}`,
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: callId,
          name: "quiz",
          arguments: {
            question: "Q",
            options: [{ label: "A" }, { label: "B" }],
            correctAnswer: "A",
            explanation: "E",
            type: "check",
            nodeId,
          },
        },
      ],
      api: "faux",
      provider: "faux",
      model: "faux",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 1000,
    },
    {
      id: `m_result_${callId}`,
      role: "toolResult",
      toolCallId: callId,
      toolName: "quiz",
      content: [{ type: "text", text }],
      details: { kind: "quiz", correct },
      isError: false,
      timestamp: 1001,
    },
  ] as LhMessage[];
}

describe("S1/S2 session isolation flow", () => {
  it("shared node evidence is course-scoped, idempotent, replay-stable and rejects out-of-scope writes", async () => {
    seed();
    const resA = await postChat({ title: "A session", learningContext: { courseId: "course_a", chapterId: "ch_a" } });
    assert.equal(resA.status, 200);
    const idA = ((await resA.json()) as { id: string }).id;
    const resB = await postChat({ title: "B session", learningContext: { courseId: "course_b", chapterId: "ch_b" } });
    assert.equal(resB.status, 200);
    const idB = ((await resB.json()) as { id: string }).id;

    const recordA = stores.chatStore.getChat(idA)!;
    const recordB = stores.chatStore.getChat(idB)!;
    stores.chatStore.saveMessages(idA, [
      ...recordA.messages,
      ...quizPair("qa_shared", "n_shared", false, "A_ONLY wrong answer"),
      ...quizPair("qa_outside", "n_b_only", true, "B_ONLY should never be written"),
    ]);
    stores.chatStore.saveMessages(idB, [
      ...recordB.messages,
      ...quizPair("qb_shared", "n_shared", true, "B_ONLY right answer"),
    ]);

    const deps = {
      chatStore: stores.chatStore,
      graphStore: stores.graphStore,
      epistemicStore: stores.epistemicStore,
      derivedIndex: stores.derivedIndex,
    };
    const firstA = await syncChatEpistemicEvents(deps, idA);
    assert.equal(firstA.appendedEvents, 1, "only the in-scope shared target writes");
    assert.equal(firstA.appendedEvents, 1, "out-of-scope B_ONLY attribution was skipped");
    const firstB = await syncChatEpistemicEvents(deps, idB);
    assert.equal(firstB.appendedEvents, 1);
    // Idempotent sync writes nothing twice.
    assert.equal((await syncChatEpistemicEvents(deps, idA)).appendedEvents, 0);
    assert.equal((await syncChatEpistemicEvents(deps, idB)).appendedEvents, 0);

    const events = stores.epistemicStore.readEvents();
    const evA = events.find((ev) => ev.eventId.startsWith(`${idA}:`) && ev.nodeId === "n_shared");
    const evB = events.find((ev) => ev.eventId.startsWith(`${idB}:`) && ev.nodeId === "n_shared");
    assert.ok(evA && evB);
    assert.equal(evA!.courseId, "course_a");
    assert.equal(evB!.courseId, "course_b");
    assert.equal(events.some((ev) => ev.nodeId === "n_b_only" && ev.eventId.startsWith(`${idA}:`)), false);

    const tombstones = stores.graphStore.readTombstones();
    const crossEdges = stores.graphStore.readCrossEdges();
    const courseA = replayEpistemicState(events, tombstones, crossEdges, Date.now(), { courseId: "course_a" });
    const courseB = replayEpistemicState(events, tombstones, crossEdges, Date.now(), { courseId: "course_b" });
    assert.equal(courseA.get("n_shared")?.activeMisconceptions.length! > 0, true, "A retained its wrong answer");
    assert.equal(courseB.get("n_shared")?.grounding, "derived_once", "B kept its own demonstrated state");
    assert.equal(courseB.get("n_shared")?.activeMisconceptions.includes("structural") ?? false, false);
    // Restart-style replay yields the same per-course map.
    const replayAgainA = replayEpistemicState(events, tombstones, crossEdges, Date.now(), { courseId: "course_a" });
    assert.deepEqual(replayAgainA.get("n_shared"), courseA.get("n_shared"));

    const scopeA = resolveChatScope(stores.chatStore.getChat(idA)!);
    const toolScopeA = toolScopeFromResolved(scopeA);
    const graphTools = teacherGraphTools({
      graphStore: stores.graphStore,
      epistemicStore: stores.epistemicStore,
      scope: toolScopeA,
    });
    const out = (await graphTools.query_misconception_history!.execute!("t", { nodeId: "n_b_only" })) as { details?: string; content?: Array<{ text?: string }> };
    const text = typeof out.details === "string" ? out.details : JSON.stringify(out);
    assert.match(text, /outside this session's scope/);
    assert.doesNotMatch(text, /B_ONLY/);
    const anchors = (await graphTools.query_learner_anchors!.execute!("t", {})) as { details?: string };
    assert.match(String(anchors.details), /No consolidated cross-course anchors/);

    const prober = proberGraphTools({ chatStore: stores.chatStore, graphStore: stores.graphStore, scope: toolScopeA });
    const sessions = (await prober.list_propositions!.execute!("t", { session: idB })) as { details?: string };
    assert.doesNotMatch(String(sessions.details), /B_ONLY/);

    // Practice validation: scoped nodes/chains reject out-of-scope targets/chains.
    const gate = { problemActive: false };
    const scopedNodes = scopeA.targetNodes.map((n) => ({ id: n.id, name: n.name }));
    const badTarget = admitPracticeProblem(gate, { target: ["n_b_only"] }, () => scopedNodes);
    assert.ok("error" in badTarget && badTarget.error.isError === true);
    assert.equal(gate.problemActive, false);
    const badChain = admitPracticeProblem(gate, { target: ["n_shared"], targetChainId: "arg_a_shared" }, () => [{ id: "n_shared", name: "SHARED_X" }], "problem", () => [{ id: "arg_a_shared", premises: ["n_a_only"], conclusion: "n_shared" }]);
    assert.ok("error" in badChain && badChain.error.isError === true);
    assert.equal(gate.problemActive, false);
    const okTarget = admitPracticeProblem(gate, { target: ["n_shared"] }, () => scopedNodes);
    assert.ok(!("error" in okTarget));
    assert.equal(gate.problemActive, true);

    // Material session has no generic file/job/graph tools in its registry.
    const materialScope = { ...toolScopeA, materialOnly: true, source: "material" as const, allowedNodeIds: new Set<string>() };
    const materialTools = createTeacherTools(
      {
        chatId: idA,
        chatStore: stores.chatStore,
        jobStore: stores.jobStore as never,
        spawn: () => {},
        toolScope: materialScope,
      } as never,
    );
    for (const forbidden of ["read", "ls", "find", "grep", "show_image", "research", "pdf"]) {
      assert.equal(forbidden in materialTools, false, `material session must not expose ${forbidden}`);
    }

    // Extraction scope uses the persisted binding and never infers courses from picks.
    const extractionA = resolveSessionExtractionScope(stores.chatStore.getChat(idA)!, stores.graphStore, stores.curriculumStore);
    assert.equal(extractionA.isCourseBound, true);
    assert.deepEqual(extractionA.courseIds, ["course_a"]);
    assert.equal(extractionA.blocked, false);
    assert.equal(extractionA.allowedNodeIds?.has("n_b_only"), false);

    // Merge scope: linking to a node in another course is rejected and creates a new node instead.
    const findings = {
      propositions: [{ id: "p1", name: "SHARED_X", statement: "SENTINEL new", aliases: [], messageId: "m1" }],
      chains: [],
    };
    const before = stores.graphStore.readNodes().length;
    const stats = mergeFindings(
      idA,
      findings,
      { links: [{ id: "p1", linkTo: "n_b_only" }] },
      { chatStore: stores.chatStore, graphStore: stores.graphStore, coverage: stores.coverage },
      { foldedAt: new Date().toISOString(), scope: { allowedNodeIds: new Set(["n_a_only", "n_shared"]), courseIds: ["course_a"] } },
    );
    assert.equal(stats.nodes, 1);
    assert.equal(stores.graphStore.readNodes().length, before + 1);

    // Finish without summary writes no synthetic demonstration.
    const finished = await completeChatSession(idA, { nowIso: "2026-12-15T00:00:00.000Z" });
    assert.equal(finished.ok, true);
    if (finished.ok) {
      assert.deepEqual(finished.settledNodeIds, []);
      assert.equal(stores.epistemicStore.readEvents().some((ev) => ev.sourceKind === "session_complete"), false);
    }
  });

  it("rejects an invalid creation without creating an empty chat", async () => {
    seed();
    const before = stores.chatStore.listChats().length;
    const bad = await postChat({
      title: "Out of scope",
      learningContext: { courseId: "course_a", chapterId: "ch_a" },
      graphContext: { propositions: [{ id: "n_b_only", name: "B_ONLY", statement: "x" }] },
    });
    assert.equal(bad.status, 400);
    assert.equal(stores.chatStore.listChats().length, before);
    const unknown = await postChat({
      title: "Unknown",
      graphContext: { propositions: [{ id: "n_nope", name: "N", statement: "x" }] },
    });
    assert.equal(unknown.status, 400);
    assert.equal(stores.chatStore.listChats().length, before);
  });
});
