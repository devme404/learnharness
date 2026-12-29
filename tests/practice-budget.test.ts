/**
 * Practice problem time budgets end to end:
 * queue item estimatedMinutes -> LearningContext.budgetMinutes -> persisted
 * chat -> timed goal/opening prompt -> per-turn agent note -> hard problem
 * tool guard; voluntary diagnostic chapter probe timing; unbudgeted whole
 * course/mixed/normal practice stay unchanged.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-practice-budget-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");
process.env.OPENROUTER_API_KEY ??= "isolated-presence-only";

const { stores } = await import("../src/server/stores.ts");
const chatsRoute = await import("../app/api/chats/route.ts");
const diagnosticsRoute = await import("../app/api/diagnostics/route.ts");
const {
  CHAPTER_PROBE_GOAL,
  CHAPTER_PROBE_OPENING_PROMPT,
  chapterProbeGoal,
  chapterProbeOpeningPrompt,
  isValidBudgetMinutes,
  practiceBudgetLimits,
  practiceBudgetPromptNote,
  practiceProblemBudgetProblems,
  queueItemLaunchPayload,
  queueItemOpeningPrompt,
  DIAGNOSTIC_CHAPTER_PROBE_BUDGET_OPTIONS,
} = await import("../src/core/index.ts");
const {
  admitPracticeProblem,
  createPracticeGate,
  problemTool,
} = await import("../src/agent/tools/practice.ts");
const { createPracticeAgent } = await import("../src/agent/teacher-agent.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { chatStore } = await import("../src/store/chats.ts");

after(async () => {
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function seedCourse(input: {
  courseId: string;
  chapterId: string;
  nodeIds: string[];
}) {
  const state = stores.curriculumStore.readState();
  state.courses.push({
    courseId: input.courseId,
    title: `Course ${input.courseId}`,
    memoryPoolId: "formal_derivation",
    lifecycle: "active",
    prerequisiteCourseIds: [],
    assessmentProfile: { formats: [] },
    targetRetentionBand: [0.8, 0.9],
  });
  state.chapters.push({
    chapterId: input.chapterId,
    courseId: input.courseId,
    order: 1,
    title: "Budget Chapter",
    materializationStatus: "materialized",
    nodeIds: input.nodeIds,
  });
  stores.curriculumStore.writeState(state);
  for (const id of input.nodeIds) {
    stores.graphStore.appendScopedNode({
      id,
      canonicalKey: id,
      name: `Node ${id}`,
      statement: `Statement ${id}`,
      courseIds: [input.courseId],
      nodeRole: "concept",
      bearer: { kind: "abstract_formal", entity: "test" },
      regime: ["standard"],
      corePolarity: "positive",
      kliType: "principle",
      repTags: ["symbolic"],
      surfaceTerms: [{ term: `Node ${id}`, lang: "en" }],
      aliases: [],
      provenance: [],
      createdAt: "2030-01-01T00:00:00.000Z",
    });
  }
}

function postChat(body: Record<string, unknown>) {
  return chatsRoute.POST(
    new Request("http://localhost/api/chats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function postDiagnostic(body: Record<string, unknown>) {
  return diagnosticsRoute.POST(
    new Request("http://localhost/api/diagnostics", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

const gateCtx = () => ({ chatId: "c1", chatStore: { getChat: () => null } });

describe("budget propagation and prompt policy", () => {
  it("validates budget minutes and propagates queue estimatedMinutes into learningContext", () => {
    assert.equal(isValidBudgetMinutes(6), true);
    assert.equal(isValidBudgetMinutes(1440), true);
    assert.equal(isValidBudgetMinutes(0), false);
    assert.equal(isValidBudgetMinutes(-1), false);
    assert.equal(isValidBudgetMinutes(1.5), false);
    assert.equal(isValidBudgetMinutes("6"), false);
    assert.equal(isValidBudgetMinutes(1441), false);

    const probe = queueItemLaunchPayload({
      title: "Limits",
      actionKind: "l2_probe",
      nodeId: "n_gap",
      courseId: "course_budget",
      chapterId: "ch_budget",
      estimatedMinutes: 6,
      probeTargets: [
        { id: "n_gap", name: "Gap", statement: "Statement gap" },
        { id: "n_gap2", name: "Gap Two", statement: "Statement gap two" },
      ],
    });
    assert.equal(probe.kind, "practice");
    assert.equal(probe.learningContext?.budgetMinutes, 6);
    assert.equal(probe.learningContext?.goal, chapterProbeGoal(6));
    assert.match(probe.learningContext?.goal ?? "", /限时聚焦短题诊断：6 分钟/);
    assert.match(probe.learningContext?.goal ?? "", /不拆多问/);
    assert.match(probe.learningContext?.goal ?? "", /允许只覆盖其中一部分/);
    assert.match(probe.learningContext?.goal ?? "", /只澄清具体缺口/);
    assert.match(queueItemOpeningPrompt({ actionKind: "l2_probe", estimatedMinutes: 6 }) ?? "", /Time budget: 6 minutes/);
    assert.match(queueItemOpeningPrompt({ actionKind: "l2_probe", estimatedMinutes: 6 }) ?? "", /No multipart sub-questions/);

    const repair = queueItemLaunchPayload({
      title: "Retest",
      actionKind: "micro_repair",
      nodeId: "n_gap",
      courseId: "course_budget",
      estimatedMinutes: 7,
    });
    assert.equal(repair.learningContext?.budgetMinutes, 7);
    assert.match(repair.learningContext?.goal ?? "", /限时 7 分钟/);
    assert.match(repair.learningContext?.goal ?? "", /新情境题/);

    const interleave = queueItemLaunchPayload({
      title: "Practice",
      actionKind: "practice_interleave",
      nodeId: "n_gap",
      courseId: "course_budget",
      estimatedMinutes: 8,
    });
    assert.equal(interleave.learningContext?.budgetMinutes, 8);
    assert.match(interleave.learningContext?.goal ?? "", /限时 8 分钟/);

    // Unbudgeted payloads and prompt notes preserve legacy behavior.
    const legacy = queueItemLaunchPayload({
      title: "Limits",
      actionKind: "l2_probe",
      nodeId: "n_gap",
      courseId: "course_budget",
    });
    assert.equal(legacy.learningContext?.budgetMinutes, undefined);
    assert.equal(legacy.learningContext?.goal, CHAPTER_PROBE_GOAL);
    assert.equal(queueItemOpeningPrompt({ actionKind: "l2_probe" }), CHAPTER_PROBE_OPENING_PROMPT);
    assert.equal(practiceBudgetPromptNote(undefined), undefined);
  });

  it("scales deterministic limits and prompt notes across 6, 7/8, 15 and 30 minutes", () => {
    assert.equal(practiceBudgetLimits(6)?.tier, "short");
    assert.equal(practiceBudgetLimits(7)?.tier, "retest");
    assert.equal(practiceBudgetLimits(8)?.tier, "retest");
    assert.equal(practiceBudgetLimits(15)?.tier, "extended");
    assert.equal(practiceBudgetLimits(30)?.tier, "comprehensive");
    assert.ok((practiceBudgetLimits(8)?.maxStatementChars ?? 0) > (practiceBudgetLimits(6)?.maxStatementChars ?? 0));
    assert.ok((practiceBudgetLimits(15)?.maxSubQuestions ?? 0) > (practiceBudgetLimits(6)?.maxSubQuestions ?? 0));

    const note6 = practiceBudgetPromptNote(6) ?? "";
    assert.match(note6, /Timed Practice Budget — 6 minutes/);
    assert.match(note6, /learningContext\.budgetMinutes=6/);
    assert.match(note6, /No multipart sub-questions, no long proofs, and no long computations/);
    assert.match(note6, /partial attribution/);

    const note15 = practiceBudgetPromptNote(15) ?? "";
    assert.match(note15, /Timed Practice Budget — 15 minutes/);
    assert.match(note15, /up to 2 linked part/);

    assert.match(chapterProbeGoal(15), /限时综合诊断：15 分钟综合评估/);
    assert.match(chapterProbeOpeningPrompt(15), /Time budget: 15 minutes for a comprehensive timed assessment/);
    assert.match(chapterProbeOpeningPrompt(30), /Time budget: 30 minutes/);
  });
});

describe("hard deterministic problem guard", () => {
  it("rejects overlong and compound 6-minute problems without arming the gate, then accepts a tight retry", async () => {
    const gate = createPracticeGate(gateCtx());
    const tool = problemTool(gate, undefined, undefined, 6);
    const longStatement = "Consider the function and compute its value in detail. ".repeat(20);
    const rejectedLong = await tool.execute("call_long", {
      statement: longStatement,
      mode: "recall",
      target: ["n1"],
      modelSolution: "Short solution.",
    } as never);
    assert.equal(rejectedLong.isError, true);
    assert.match((rejectedLong.details as { problems: string[] }).problems[0] ?? "", /too long for the 6-minute budget/);
    assert.equal(gate.problemActive, false, "a rejected guard does not arm the problem slot");

    const rejectedSolution = await tool.execute("call_sol", {
      statement: "A short focused question?",
      mode: "recall",
      target: ["n1"],
      modelSolution: "Reasoning step. ".repeat(100),
    } as never);
    assert.equal(rejectedSolution.isError, true);
    assert.match((rejectedSolution.details as { problems: string[] }).problems[0] ?? "", /Model solution is too long/);

    const rejectedCompound = await tool.execute("call_parts", {
      statement: "(a) Compute the first integral. (b) Then prove the second claim.",
      mode: "composition",
      target: ["n1", "n2"],
      modelSolution: "Short.",
    } as never);
    assert.equal(rejectedCompound.isError, true);
    const problems = (rejectedCompound.details as { problems: string[] }).problems.join(" ");
    assert.match(problems, /compound for the 6-minute budget/);
    assert.match(problems, /no multipart proof or long computation/i);
    assert.equal(gate.problemActive, false);

    // Multi-node integrated partial attribution remains allowed when the
    // problem fits the short budget.
    const retry = await tool.execute("call_ok", {
      statement: "Which test decides convergence of both series, and why?",
      mode: "discrimination",
      target: ["n1", "n2"],
      modelSolution: "Compare the ratio limits; each series converges because its limit is below one.",
    } as never);
    assert.equal(retry.isError, undefined);
    assert.equal(retry.terminate, true);
    assert.equal(gate.problemActive, true);
  });

  it("leaves unbudgeted normal practice and plugins unaffected, and scales 7/8/15/30 minute shapes", async () => {
    assert.deepEqual(practiceProblemBudgetProblems({ statement: "x".repeat(5000), modelSolution: "y".repeat(9000) }, undefined), []);

    const unbudgeted = await problemTool(createPracticeGate(gateCtx())).execute("call_unbudgeted", {
      statement: "(a) Prove one claim. (b) Prove another claim.",
      mode: "composition",
      target: ["n1", "n2"],
      modelSolution: "Long solution ".repeat(200),
    } as never);
    assert.equal(unbudgeted.isError, undefined, "normal practice is unchanged without budgetMinutes");

    // Plugin path with budget absent stays safe; budgeted plugin gets the same guard.
    assert.deepEqual(admitPracticeProblem(createPracticeGate(gateCtx()), { statement: "(a) one (b) two", target: [] }, undefined, "coding_problem"), { graphTarget: undefined });
    const pluginBudgetRejected = admitPracticeProblem(
      createPracticeGate(gateCtx()),
      { statement: "(a) one (b) two" },
      undefined,
      "coding_problem",
      undefined,
      6,
    );
    assert.ok("error" in pluginBudgetRejected);
    assert.equal(pluginBudgetRejected.error.isError, true);

    const mid = "x".repeat(700); // too long for 6, allowed for 7/8
    assert.ok(practiceProblemBudgetProblems({ statement: mid }, 6).length > 0);
    assert.deepEqual(practiceProblemBudgetProblems({ statement: mid }, 7), []);
    assert.deepEqual(practiceProblemBudgetProblems({ statement: mid }, 8), []);

    assert.ok(practiceProblemBudgetProblems({ statement: "(a) one. (b) two. (c) three." }, 15).length > 0);
    assert.deepEqual(practiceProblemBudgetProblems({ statement: "(a) one. (b) two." }, 15), []);
    assert.deepEqual(practiceProblemBudgetProblems({ statement: "(a) one. (b) two. (c) three." }, 30), []);
    assert.ok(
      practiceProblemBudgetProblems({ statement: "Prove the claim and then compute the limit." }, 6).length > 0,
      "6-minute probes reject compound proof/computation demands",
    );
  });
});

describe("creation, persistence and agent prompt", () => {
  it("persists budgetMinutes at chat creation, projects it in summaries, and rejects invalid values", async () => {
    seedCourse({ courseId: "course_budget_create", chapterId: "ch_budget_create", nodeIds: ["n_budget"] });
    const before = stores.chatStore.listChats().length;
    const ok = await postChat({
      title: "Timed practice",
      kind: "practice",
      learningContext: {
        courseId: "course_budget_create",
        chapterId: "ch_budget_create",
        goal: "Timed focused practice",
        budgetMinutes: 6,
      },
    });
    assert.equal(ok.status, 200);
    const { id } = (await ok.json()) as { id: string };
    const record = stores.chatStore.getChat(id)!;
    assert.equal(record.learningContext?.budgetMinutes, 6);
    assert.equal(record.learningContext?.goal, "Timed focused practice");
    const summary = stores.chatStore.listChats().find((chat) => chat.id === id)!;
    assert.equal(summary.learningContext?.budgetMinutes, 6);

    const count = stores.chatStore.listChats().length;
    for (const budgetMinutes of [0, -3, 1.5, "6", 1441, null]) {
      const res = await postChat({
        title: "Invalid budget",
        kind: "practice",
        learningContext: { courseId: "course_budget_create", budgetMinutes },
      });
      assert.equal(res.status, 400, `rejects budgetMinutes=${String(budgetMinutes)}`);
    }
    assert.equal(stores.chatStore.listChats().length, count, "invalid budgets create no chats");
    assert.ok(stores.chatStore.listChats().length >= before + 1);
  });

  it("injects the timed budget note into the actual practice agent prompt", async () => {
    const chat = chatStore.createChat("Budgeted agent prompt", "practice", {
      source: "nodes",
      targetNodeIds: [],
      goal: "Timed practice",
      budgetMinutes: 6,
    });
    chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
    let capturedNote: string | undefined;
    const faux = createFauxCore({});
    faux.setResponses([fauxAssistantMessage("Ready.")]);
    const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
    const factory: NonNullable<Parameters<typeof handleChatRequest>[1]> = (opts) => {
      capturedNote = opts.dynamicContextNote;
      return createPracticeAgent(
        { chatId: chat.id, chatStore, budgetMinutes: 6 },
        { engine, messages: opts.messages },
      );
    };
    const response = await handleChatRequest(
      new Request("http://test/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: chat.id, input: { type: "text", text: "go" } }),
      }),
      factory,
    );
    assert.equal(response.status, 200, await response.clone().text());
    const turn = runningTurn(chat.id);
    if (turn) await new Response(turn.subscribe()).text();
    assert.match(capturedNote ?? "", /Timed Practice Budget — 6 minutes/);
    assert.match(capturedNote ?? "", /No multipart sub-questions/);
  });
});

describe("diagnostic chapter probe timing", () => {
  it("creates timed voluntary chapter probes while whole-course and mixed stay unbudgeted", async () => {
    seedCourse({
      courseId: "course_diag_budget",
      chapterId: "ch_diag_budget",
      nodeIds: ["n_diag_a", "n_diag_b"],
    });
    assert.deepEqual(
      DIAGNOSTIC_CHAPTER_PROBE_BUDGET_OPTIONS.map((option) => option.minutes),
      [6, 15, 30],
    );

    const invalid = await postDiagnostic({
      action: "start_chapter_probe",
      courseId: "course_diag_budget",
      chapterId: "ch_diag_budget",
      budgetMinutes: 0,
    });
    assert.equal(invalid.status, 400);

    const timed = await postDiagnostic({
      action: "start_chapter_probe",
      courseId: "course_diag_budget",
      chapterId: "ch_diag_budget",
      budgetMinutes: 15,
    });
    assert.equal(timed.status, 200);
    const timedBody = (await timed.json()) as {
      session: { chatId: string; openingPrompt?: string };
    };
    assert.equal(timedBody.session.openingPrompt, chapterProbeOpeningPrompt(15));
    const probeChat = stores.chatStore.getChat(timedBody.session.chatId)!;
    assert.equal(probeChat.learningContext?.budgetMinutes, 15);
    assert.equal(probeChat.learningContext?.goal, chapterProbeGoal(15));
    assert.deepEqual(probeChat.learningContext?.targetNodeIds, ["n_diag_a", "n_diag_b"]);

    const long = await postDiagnostic({
      action: "start_chapter_probe",
      courseId: "course_diag_budget",
      chapterId: "ch_diag_budget",
      budgetMinutes: 30,
    });
    assert.equal(long.status, 200);
    const longBody = (await long.json()) as { session: { chatId: string } };
    const longChat = stores.chatStore.getChat(longBody.session.chatId)!;
    assert.equal(longChat.learningContext?.budgetMinutes, 30);
    assert.match(longChat.learningContext?.goal ?? "", /综合评估/);

    // Whole-course diagnostic run and mixed practice remain unbudgeted.
    const started = await postDiagnostic({ action: "start", courseId: "course_diag_budget" });
    assert.equal(started.status, 200);
    const startedBody = (await started.json()) as { session?: { chatId?: string } };
    const batchChat = stores.chatStore.getChat(startedBody.session!.chatId!)!;
    assert.equal(batchChat.learningContext?.budgetMinutes, undefined);

    const mixed = await postDiagnostic({ action: "start_mixed", courseId: "course_diag_budget" });
    assert.equal(mixed.status, 200);
    const mixedBody = (await mixed.json()) as { session?: { chatId?: string } };
    const mixedChat = stores.chatStore.getChat(mixedBody.session!.chatId!)!;
    assert.equal(mixedChat.learningContext?.budgetMinutes, undefined);
  });
});
