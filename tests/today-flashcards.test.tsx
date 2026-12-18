import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { learningDateIso } from "../src/core/learning-date.ts";
import type { TodayQueueData } from "../components/harness/today/types.ts";

const dom = parseHTML("<!doctype html><html><body></body></html>");
Object.assign(globalThis, {
  window: dom.window,
  self: dom.window,
  document: dom.document,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  CustomEvent: dom.window.CustomEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => callback(0), 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  getComputedStyle: () => ({ paddingLeft: "0px", paddingRight: "0px", overflow: "visible" }),
});
Object.defineProperty(dom.window.HTMLElement.prototype, "focus", { configurable: true, writable: true, value() {} });
Object.defineProperty(dom.window.HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value() {} });
const { createRoot } = await import("react-dom/client");
const { AppRouterContext } = await import(
  "next/dist/shared/lib/app-router-context.shared-runtime.js"
);
const { PathnameContext } = await import(
  "next/dist/shared/lib/hooks-client-context.shared-runtime.js"
);
const { TodayFlashcards, computeTodayFlashcardBudget } = await import(
  "../components/flashcards/today-flashcards.tsx"
);
const router = {
  bfcacheId: "today-flashcards-fixture",
  back() {},
  forward() {},
  refresh() {},
  push() {},
  replace() {},
  prefetch() {},
};
function withRouter(node: React.ReactNode) {
  return (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/">{node}</PathnameContext.Provider>
    </AppRouterContext.Provider>
  );
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  dom.document.body.replaceChildren();
});

function sampleQueue(overrides: Partial<TodayQueueData> = {}): TodayQueueData {
  const today = learningDateIso();
  return {
    items: [
      {
        itemId: "q:micro_repair:n_micro",
        nodeId: "n_micro",
        title: "Micro repair",
        actionKind: "micro_repair",
        phase: "interleave_practice",
        estimatedMinutes: 7,
        expectedReadinessGain: 0.2,
        priorityScore: 0.1,
        retrievability: 0.6,
        milestoneIds: [],
        reasons: ["active_misconception"],
      },
    ],
    totalMinutes: 40,
    budgetMinutes: 100,
    rawBudgetMinutes: 100,
    budgetAssumption: "term_default",
    timeSource: "dtudy-autonomous",
    dayBudgets: [
      {
        date: today,
        budgetMinutes: 100,
        rawBudgetMinutes: 100,
        plannedMinutes: 40,
        assumption: "term_default",
        blockedByConstraints: [],
        hardBlocked: false,
        slotsConfirmed: true,
        slotMinutes: 100,
      },
    ],
    remainingMinutes: 60,
    energyLevel: 0.7,
    blockedByConstraints: [],
    outerFringeCount: 0,
    skippedNodeIds: [],
    triageProposal: null,
    externalSyncPrompt: null,
    codeDefenseSummary: {
      pendingHotspots: 0,
      recentSnapshots: 0,
      projects: [],
      message: null,
    },
    horizonFeasible: true,
    milestoneForecasts: [],
    ...overrides,
  };
}

async function settle(ms = 5) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
  });
}

describe("Today bounded flashcard budget", () => {
  it("uses 20% of available shared minutes with remaining-minute cap minus allocated micro repairs at 1 min/card", () => {
    const normal = computeTodayFlashcardBudget(sampleQueue());
    assert.equal(normal.deadlineRisk, false);
    assert.equal(normal.shareMinutes, 20);
    assert.equal(normal.microRepairMinutes, 7);
    assert.equal(normal.maxCards, 13, "min(60 remaining, 20 share) - 7 micro-repair minutes");

    const remainingCapped = computeTodayFlashcardBudget(
      sampleQueue({ remainingMinutes: 9 }),
    );
    assert.equal(remainingCapped.maxCards, 9, "remaining shared minutes cap the bounded review");

    const sharedMinutesCapped = computeTodayFlashcardBudget(
      sampleQueue({ remainingMinutes: 60, generalMinutesLeft: 12 }),
    );
    assert.equal(sharedMinutesCapped.maxCards, 12, "general shared minutes left cap the bounded review");

    const deadlineRisk = computeTodayFlashcardBudget(
      sampleQueue({
        milestoneForecasts: [
          {
            milestoneId: "m1",
            courseId: "c1",
            title: "Midterm",
            dueDate: learningDateIso(),
            targetRetention: 0.9,
            projectedReadiness: 0.6,
            coveredNodeCount: 1,
            totalActiveNodeCount: 2,
            deferredNodeCount: 0,
            feasible: false,
            status: "at_risk",
            riskStatus: "at_risk",
            scopeStatus: "confirmed",
            evidenceStatus: "sufficient",
            deadlineStatus: "upcoming",
            timeAssumption: "confirmed",
            riskReasons: [],
          },
        ],
      }),
    );
    assert.equal(deadlineRisk.deadlineRisk, true);
    assert.equal(deadlineRisk.shareMinutes, 10);
    assert.equal(deadlineRisk.maxCards, 3, "10% share (10) minus 7 allocated micro-repair minutes");
  });

  it("respects slot/availability/blackout rules and never invents time", () => {
    assert.equal(
      computeTodayFlashcardBudget(sampleQueue({ budgetMinutes: 0 })).maxCards,
      0,
    );
    assert.equal(
      computeTodayFlashcardBudget(sampleQueue({ blockedByConstraints: ["blackout"] })).maxCards,
      0,
    );
    assert.equal(
      computeTodayFlashcardBudget(sampleQueue({ remainingMinutes: 0 })).maxCards,
      0,
    );
    const hardBlocked = sampleQueue();
    hardBlocked.dayBudgets = [
      {
        ...hardBlocked.dayBudgets![0]!,
        budgetMinutes: 0,
        hardBlocked: true,
        blockedByConstraints: ["blackout"],
      },
    ];
    assert.equal(computeTodayFlashcardBudget(hardBlocked).maxCards, 0);
    assert.equal(computeTodayFlashcardBudget(null).maxCards, 0);
  });
});

describe("Today Flashcards entry and bounded review", () => {
  it("shows the plugin ready count, passes scheduled micro-repair node dedup and budget to the plugin, and rates through existing review ops", async () => {
    const calls: Array<{ operation: string; input: Record<string, unknown> }> = [];
    let ticketNumber = 0;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === "/api/plugins") {
        return Response.json({
          plugins: [
            { id: "flashcards", origin: "core", enabled: true, status: "active", revision: "1" },
          ],
        });
      }
      if (url === "/api/plugins/flashcards/call") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          operation: string;
          input?: Record<string, unknown>;
        };
        calls.push({ operation: body.operation, input: body.input ?? {} });
        if (body.operation === "today-review") {
          return Response.json({
            result: {
              ready: 3,
              due: 1,
              new: 2,
              maxCards: body.input?.maxCards,
              boundedCount: 2,
              estimatedMinutes: 2,
              propositionIds: ["p1", "p2"],
              excludedNodeIds: ["n_micro"],
              skippedDuplicateNodeIds: ["n_micro"],
            },
          });
        }
        if (body.operation === "next-review") {
          ticketNumber++;
          return Response.json({
            result: {
              ticket: {
                id: `t${ticketNumber}`,
                propositionId: `p${ticketNumber}`,
                cueId: `c${ticketNumber}`,
                question: `Question ${ticketNumber}`,
                propositionName: `Fact ${ticketNumber}`,
              },
              remaining: 2 - ticketNumber + 1,
            },
          });
        }
        if (body.operation === "reveal-review") {
          return Response.json({
            result: { answer: `Answer ${ticketNumber}`, intervals: { 1: 60000, 2: 300000, 3: 600000, 4: 86400000 } },
          });
        }
        if (body.operation === "rate-review") {
          return Response.json({ result: { ok: true } });
        }
        return Response.json({ result: {} });
      }
      return Response.json({});
    };

    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(withRouter(<TodayFlashcards queue={sampleQueue()} />)));
      await settle();
      const section = host.querySelector<HTMLElement>('[data-testid="today-flashcards"]');
      assert.ok(section);
      assert.equal(section.getAttribute("data-max-cards"), "13");
      assert.equal(section.querySelector('[data-testid="today-flashcards-ready"]')?.textContent, "3 ready");
      const overviewCall = calls.find((call) => call.operation === "today-review");
      assert.ok(overviewCall);
      assert.equal(overviewCall.input.maxCards, 13);
      assert.deepEqual(overviewCall.input.excludeNodeIds, ["n_micro"]);
      assert.equal(
        host.querySelector<HTMLAnchorElement>('[data-testid="today-flashcards-open-plugin"]')?.getAttribute("href"),
        "/plugins/flashcards/library",
        "manual extra review stays available in the plugin view",
      );

      const start = section.querySelector<HTMLButtonElement>('[data-testid="today-flashcards-start"]')!;
      assert.match(start.textContent ?? "", /Review 2 cards/);
      await click(start);
      await settle();
      assert.equal(host.querySelector('[data-testid="today-flashcards-question"]')?.textContent, "Question 1");
      assert.equal(host.querySelector('[data-testid="today-flashcards-answer"]'), null, "answer stays hidden before reveal");
      await click(host.querySelector<HTMLButtonElement>('[data-testid="today-flashcards-reveal"]')!);
      await settle();
      assert.match(host.querySelector('[data-testid="today-flashcards-answer"]')?.textContent ?? "", /Answer 1/);
      await click(host.querySelector<HTMLButtonElement>('[data-testid="today-flashcards-rate-3"]')!);
      await settle();
      assert.equal(host.querySelector('[data-testid="today-flashcards-question"]')?.textContent, "Question 2");
      await click(host.querySelector<HTMLButtonElement>('[data-testid="today-flashcards-reveal"]')!);
      await settle();
      await click(host.querySelector<HTMLButtonElement>('[data-testid="today-flashcards-rate-4"]')!);
      await settle();
      assert.ok(host.querySelector('[data-testid="today-flashcards-complete"]'), "bounded review stops at the planned card count");

      const rateCalls = calls.filter((call) => call.operation === "rate-review");
      assert.equal(rateCalls.length, 2);
      assert.equal(rateCalls[0]!.input.rating, 3);
      assert.equal(rateCalls[1]!.input.rating, 4);
      assert.ok(rateCalls.every((call) => typeof call.input.requestId === "string"));
      const nextCalls = calls.filter((call) => call.operation === "next-review");
      assert.ok(nextCalls.every((call) => Array.isArray(call.input.propositionIds) && (call.input.propositionIds as string[]).length <= 2));
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("does not expose an entry or call the plugin when disabled or when slot rules leave no shared minutes", async () => {
    for (const scenario of ["disabled", "zero-budget"] as const) {
      const calls: string[] = [];
      globalThis.fetch = async (input) => {
        const url = String(input);
        if (url === "/api/plugins") {
          return Response.json({
            plugins: [
              {
                id: "flashcards",
                origin: "core",
                enabled: scenario !== "disabled",
                status: scenario === "disabled" ? "disabled" : "active",
                revision: "1",
              },
            ],
          });
        }
        if (url === "/api/plugins/flashcards/call") {
          calls.push(url);
          return Response.json({ result: {} });
        }
        return Response.json({});
      };
      const host = dom.document.createElement("div");
      dom.document.body.append(host);
      const root = createRoot(host);
      try {
        await act(async () =>
          root.render(
            withRouter(
              <TodayFlashcards
                queue={sampleQueue(scenario === "zero-budget" ? { budgetMinutes: 0 } : {})}
              />,
            ),
          ),
        );
        await settle();
        assert.equal(host.querySelector('[data-testid="today-flashcards"]'), null, scenario);
        assert.equal(calls.length, 0, `${scenario}: no plugin call bypassed disabled/zero-slot rules`);
      } finally {
        await act(async () => root.unmount());
        host.remove();
      }
    }
  });
});
