import test from "node:test";
import assert from "node:assert/strict";
import { replayEpistemicState } from "../src/core/epistemic/replay.ts";
import type { EpistemicEvent } from "../src/core/contracts/epistemic.ts";
import { evaluateSectionReadingSummary } from "../src/agent/consolidation/reading-summary.ts";
import { extractEffectiveChatEpistemicRecords } from "../src/server/epistemic-sync.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

test("replay retires discrimination_error on 1 clean demo and named misconceptions on 2 consecutive clean demos", () => {
	const events: EpistemicEvent[] = [
		{
			eventId: "e1",
			timestamp: "2026-12-20T01:00:00.000Z",
			courseId: "EE2303",
			sourceKind: "teach_check",
			nodeId: "n_a",
			status: "failed",
			errorKind: "discrimination_error",
			tierEvaluated: 1,
			directAttempt: true,
			hintRung: 0,
		},
		{
			eventId: "e2",
			timestamp: "2026-12-21T01:00:00.000Z",
			courseId: "EE2303",
			sourceKind: "teach_check",
			nodeId: "n_a",
			status: "demonstrated",
			tierEvaluated: 1,
			directAttempt: true,
			hintRung: 0,
		},
		{
			eventId: "e3",
			timestamp: "2026-12-20T01:00:00.000Z",
			courseId: "EE2303",
			sourceKind: "practice",
			nodeId: "n_b",
			status: "failed",
			errorKind: "structural",
			misconceptionTag: "dropped_i_squared_term",
			tierEvaluated: 1,
			directAttempt: true,
			hintRung: 0,
		},
		{
			eventId: "e4",
			timestamp: "2026-12-21T01:00:00.000Z",
			courseId: "EE2303",
			sourceKind: "teach_check",
			nodeId: "n_b",
			status: "demonstrated",
			tierEvaluated: 1,
			directAttempt: true,
			hintRung: 0,
		},
	];

	const states1 = replayEpistemicState(events, [], [], Date.parse("2026-12-25T00:00:00.000Z"));
	// Generic discrimination_error cleared on first clean demo.
	assert.deepEqual(states1.get("n_a")?.activeMisconceptions, []);
	// Named misconception still survives after only 1 clean demo.
	assert.deepEqual(states1.get("n_b")?.activeMisconceptions, ["dropped_i_squared_term"]);

	// Second consecutive clean unassisted demo retires named misconception.
	events.push({
		eventId: "e5",
		timestamp: "2026-12-22T01:00:00.000Z",
		courseId: "EE2303",
		sourceKind: "flashcard",
		nodeId: "n_b",
		status: "demonstrated",
		tierEvaluated: 1,
		directAttempt: true,
		hintRung: 0,
	});
	const states2 = replayEpistemicState(events, [], [], Date.parse("2026-12-25T00:00:00.000Z"));
	assert.deepEqual(states2.get("n_b")?.activeMisconceptions, []);
});

test("replay applies latencyMs fluency damping only for very slow solves and allows verified section_summary to verify regime without FSRS credit", () => {
	const baseEvents: EpistemicEvent[] = [
		{
			eventId: "f1",
			timestamp: "2026-12-20T01:00:00.000Z",
			sourceKind: "practice",
			nodeId: "n_fast",
			status: "demonstrated",
			tierEvaluated: 1,
			directAttempt: true,
			hintRung: 0,
			latencyMs: 120_000,
		},
		{
			eventId: "s1",
			timestamp: "2026-12-20T01:00:00.000Z",
			sourceKind: "practice",
			nodeId: "n_slow",
			status: "demonstrated",
			tierEvaluated: 1,
			directAttempt: true,
			hintRung: 0,
			latencyMs: 1_200_000,
		},
		{
			eventId: "sum1",
			timestamp: "2026-12-21T01:00:00.000Z",
			sourceKind: "section_summary",
			nodeId: "n_slow",
			status: "demonstrated",
			tierEvaluated: 2,
			directAttempt: true,
			hintRung: 0,
			regimeTag: "isolated_system",
		},
		{
			eventId: "sum_only",
			timestamp: "2026-12-21T01:00:00.000Z",
			sourceKind: "section_summary",
			nodeId: "n_only_summary",
			status: "demonstrated",
			tierEvaluated: 2,
			directAttempt: true,
			hintRung: 0,
			regimeTag: "vacuum",
		},
	];
	const states = replayEpistemicState(baseEvents, [], [], Date.parse("2026-12-25T00:00:00.000Z"));
	assert.equal(states.get("n_fast")?.fluencyEma, 1);
	assert.equal(states.get("n_slow")?.fluencyEma, 0.75);
	assert.equal(states.get("n_slow")?.regimeVerified, true);
	assert.equal(states.get("n_slow")?.fsrs.reps, 1); // section_summary never increments reps
	assert.equal(states.get("n_only_summary")?.regimeVerified, true);
	assert.equal(states.get("n_only_summary")?.grounding, "unseen");
	assert.equal(states.get("n_only_summary")?.fsrs.reps, 0);
});

test("extractEffectiveChatEpistemicRecords strips contradictory errorKind on demonstrated, attaches practice latencyMs, and emits non-coding recurring errors", () => {
	const messages: LhMessage[] = [
		{
			id: "m1",
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "m",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse",
			timestamp: 1000,
			content: [
				{
					type: "toolCall",
					id: "call_prob_1",
					name: "problem",
					arguments: { target: ["n_1", "n_2"], mode: "recall", prompt: "Solve" },
				},
			],
		},
		{
			id: "m2",
			role: "toolResult",
			toolCallId: "call_prob_1",
			toolName: "problem",
			content: [{ type: "text", text: "ok" }],
			details: { kind: "problem" },
			isError: false,
			timestamp: 1001,
		},
		{
			id: "m3",
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "m",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse",
			timestamp: 2000,
			content: [
				{
					type: "toolCall",
					id: "call_conclude_1",
					name: "conclude",
					arguments: {
						outcome: "solvedWithHints",
						missClass: "structural",
						rung: "R1",
						nodeAttributions: [
							{ nodeId: "n_1", status: "demonstrated", errorKind: "structural" },
							{ nodeId: "n_2", status: "failed", errorKind: "structural", misconceptionTag: "sign_flip_in_potential" },
						],
					},
				},
			],
		},
		{
			id: "m4",
			role: "toolResult",
			toolCallId: "call_conclude_1",
			toolName: "conclude",
			content: [{ type: "text", text: "ok" }],
			details: { ok: true },
			isError: false,
			timestamp: 2001,
		},
	];

	const result = extractEffectiveChatEpistemicRecords(
		{ id: "chat_w2", kind: "practice", messages },
		[],
		[
			{ id: "n_1", name: "Gauss Law" },
			{ id: "n_2", name: "Electric Potential" },
		],
		{
			status: "active",
			courseId: "PHY1262",
			targetNodes: [
				{ id: "n_1", name: "Gauss Law" },
				{ id: "n_2", name: "Electric Potential" },
			],
			allowedNodeIds: new Set(["n_1", "n_2"]),
			graphWritable: true,
		} as never,
		[],
		[{ problemCallId: "call_prob_1", activeMs: 95_400 }],
	);

	const e1 = result.events.find((e) => e.nodeId === "n_1");
	const e2 = result.events.find((e) => e.nodeId === "n_2");
	assert.ok(e1 && e2);
	assert.equal(e1.status, "demonstrated");
	assert.equal(e1.errorKind, undefined);
	assert.equal(e1.latencyMs, 95_400);
	assert.equal(e2.status, "failed");
	assert.equal(e2.latencyMs, 95_400);
	assert.equal(result.recurringErrors.length, 1);
	assert.equal(result.recurringErrors[0]?.pattern, "sign_flip_in_potential");
	assert.equal(result.recurringErrors[0]?.courseId, "PHY1262");
});

test("evaluateSectionReadingSummary supports bilingual CJK deterministic fallback without fabricating English regime_bypassed and preserves coveredNodeIds", async () => {
	const zhResult = await evaluateSectionReadingSummary({
		sectionTitle: "Electrostatics",
		learnerSummary: "高斯定理说明封闭曲面的电通量正比于内部净电荷。",
		chapterPropositions: [
			{
				nodeId: "n_gauss",
				name: "Gauss's Law",
				statement: "The electric flux through a closed surface equals enclosed charge divided by epsilon zero.",
				regime: ["electrostatics in vacuum"],
				surfaceTerms: [{ term: "高斯定理", lang: "zh", courseId: "PHY1262" }],
			},
		],
		nowIso: "2026-12-29T08:00:00.000Z",
	});
	assert.deepEqual(zhResult.coveredNodeIds, ["n_gauss"]);
	assert.equal(zhResult.suggestedEvents[0]?.status, "demonstrated");

	const llmResult = await evaluateSectionReadingSummary({
		sectionTitle: "Electrostatics",
		learnerSummary: "Summary",
		chapterPropositions: [
			{
				nodeId: "n_gauss",
				name: "Gauss's Law",
				statement: "Flux law",
				regime: ["vacuum"],
			},
		],
		evaluateFn: () => ({
			coveredNodeIds: ["n_gauss"],
			omittedPremises: [{ nodeId: "n_gauss", reason: "Minor phrasing note" }],
		}),
		nowIso: "2026-12-29T08:00:00.000Z",
	});
	assert.equal(llmResult.suggestedEvents[0]?.status, "demonstrated");
	assert.equal(llmResult.suggestedEvents[0]?.regimeTag, "vacuum");
});
