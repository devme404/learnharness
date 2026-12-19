/**
 * Timed short-probe goal/prompt + Chinese compound-question guard.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

const {
	CHAPTER_PROBE_GOAL,
	CHAPTER_PROBE_OPENING_PROMPT,
	practiceBudgetLimits,
	practiceProblemBudgetProblems,
	chapterProbeGoal,
	chapterProbeOpeningPrompt,
	isChapterProbeGoal,
	queueItemLaunchPayload,
} = await import("../src/core/learning-activity.ts");

function budgetProblems(statement: string, budgetMinutes = 6): string[] {
	return practiceProblemBudgetProblems({ statement }, budgetMinutes);
}

describe("timed short chapter-probe goal and opening prompt", () => {
	it("uses a distinct short goal that allows a target subset instead of requiring every target", () => {
		for (const minutes of [1, 6, 8]) {
			const goal = chapterProbeGoal(minutes);
			assert.notEqual(goal, CHAPTER_PROBE_GOAL);
			assert.equal(goal.startsWith(CHAPTER_PROBE_GOAL), false);
			assert.match(goal, /目标池/);
			assert.match(goal, /子集/);
			assert.match(goal, /不要求逐个覆盖/);
			assert.match(goal, /ONE focused/i);
			assert.match(goal, /short reasoning/i);
			assert.match(goal, /no multipart sub-questions/i);
			assert.match(goal, /no long proofs or long computations/i);
			assert.doesNotMatch(goal, /整合所列全部目标/);
			assert.doesNotMatch(goal, /全部目标/);
			assert.equal(isChapterProbeGoal(goal), true);
		}
	});

	it("recognizes legacy, historical timed, and new timed chapter-probe goals", () => {
		assert.equal(isChapterProbeGoal(CHAPTER_PROBE_GOAL), true);
		assert.equal(
			isChapterProbeGoal(`${CHAPTER_PROBE_GOAL} 限时 6 分钟：只出一道聚焦的无提示整合短题。`),
			true,
		);
		assert.equal(isChapterProbeGoal(chapterProbeGoal(6)), true);
		assert.equal(isChapterProbeGoal(chapterProbeGoal(8)), true);
		assert.equal(isChapterProbeGoal(chapterProbeGoal(12)), true);
		assert.equal(isChapterProbeGoal(chapterProbeGoal(25)), true);
		assert.equal(isChapterProbeGoal("限时 6 分钟练习：一道聚焦短题。"), false);
		assert.equal(isChapterProbeGoal(undefined), false);
	});

	it("short/retest opening prompt explicitly allows a target subset and forbids multipart/long work", () => {
		for (const minutes of [1, 6, 8]) {
			const prompt = chapterProbeOpeningPrompt(minutes);
			assert.notEqual(prompt, CHAPTER_PROBE_OPENING_PROMPT);
			assert.equal(prompt.startsWith(CHAPTER_PROBE_OPENING_PROMPT), false);
			assert.match(prompt, /target pool/i);
			assert.match(prompt, /subset/i);
			assert.match(prompt, /not required/i);
			assert.match(prompt, /ONE focused/i);
			assert.match(prompt, /focused judgement/i);
			assert.match(prompt, /short reasoning/i);
			assert.match(prompt, /No multipart sub-questions/i);
			assert.match(prompt, /no long proofs/i);
			assert.match(prompt, /no long computations/i);
			assert.doesNotMatch(prompt, /exercises every proposition listed in context together/i);
			assert.doesNotMatch(prompt, /every listed target/i);
		}
	});

	it("extended/comprehensive timed probes also avoid the every-target requirement", () => {
		for (const minutes of [12, 25]) {
			const goal = chapterProbeGoal(minutes);
			const prompt = chapterProbeOpeningPrompt(minutes);
			assert.equal(isChapterProbeGoal(goal), true);
			assert.doesNotMatch(goal, /整合所列全部目标/);
			assert.doesNotMatch(goal, /全部目标/);
			assert.match(goal, /目标池/);
			assert.match(goal, /子集/);
			assert.doesNotMatch(prompt, /exercises every proposition listed in context together/i);
			assert.doesNotMatch(prompt, /every listed target/i);
			assert.match(prompt, /target pool/i);
			assert.match(prompt, /subset/i);
			assert.match(prompt, /not required/i);
		}
	});

	it("unbudgeted chapter probes keep the legacy goal and opening prompt", () => {
		assert.equal(chapterProbeGoal(), CHAPTER_PROBE_GOAL);
		assert.equal(chapterProbeGoal(0), CHAPTER_PROBE_GOAL);
		assert.equal(chapterProbeOpeningPrompt(), CHAPTER_PROBE_OPENING_PROMPT);
	});

	it("queue launch carries the distinct short timed probe goal and budget", () => {
		const payload = queueItemLaunchPayload({
			title: "Limits",
			actionKind: "l2_probe",
			nodeId: "n1",
			courseId: "c1",
			chapterId: "ch1",
			estimatedMinutes: 6,
			probeTargets: [
				{ id: "n1", name: "Limit", statement: "The limit definition." },
				{ id: "n2", name: "Continuity", statement: "The continuity definition." },
			],
		});
		assert.equal(payload.learningContext?.budgetMinutes, 6);
		assert.equal(payload.learningContext?.goal, chapterProbeGoal(6));
		assert.notEqual(payload.learningContext?.goal, CHAPTER_PROBE_GOAL);
	});
});

describe("short timed guard rejects Chinese compound shapes", () => {
	const rejected: Array<[string, string]> = [
		["multiple full-width question marks", "函数 f(x) 在 x=0 处连续吗？可导吗？"],
		["full-width enumerated parts", "已知函数 f(x)=x^2。（1）求 f'(x)；（2）求 f'(1)。"],
		["inline ASCII enumerated parts", "已知 f(x)=x^2，求 (1) f'(x) (2) f'(1)。"],
		["circled enumerators", "已知 f(x)=x^2，①求 f'(x)，②求 f'(1)。"],
		["第一问/第二问", "已知 f(x)=x^2，第一问求 f'(x)，第二问求 f'(1)。"],
		["分别求", "分别求函数 f(x)=x^2 与 g(x)=x^3 的导数。"],
		["repeated Chinese commands", "求 f(1) 的值；求 f'(1) 的值。"],
		["Chinese line numbering", "1、求 f'(x)。\n2、求 f'(1)。"],
	];

	for (const [label, statement] of rejected) {
		it(`rejects: ${label}`, () => {
			const problems = budgetProblems(statement, 6);
			assert.ok(problems.length > 0, `expected guard rejection for: ${statement}`);
			assert.ok(problems.some((problem) => /compound/i.test(problem)));
		});
	}

	it("keeps rejecting English multipart shapes on short budgets", () => {
		assert.ok(
			budgetProblems(
				"(a) Find the derivative. (b) Evaluate it at x = 1.",
				6,
			).length > 0,
		);
		assert.ok(
			budgetProblems("Prove the first claim and prove the second claim.", 6).length > 0,
		);
	});
});

describe("short timed guard preserves ordinary math and single Chinese questions", () => {
	const allowed = [
		"已知 f(1)=2，求 f'(1)。",
		"设 f(1)=2，f(2)=3，求 f(1)+f(2)。",
		"设函数 f(x)=x^3，求 f'(1)。",
		"设函数 f(x)=x^2+1，判断 f(x) 在 x=1 处的单调性。",
		"Compute the derivative of f(x)=x^3 at x=1.",
		"已知 f'(1)=2，f'(2)=3，求 f'(1)+f'(2)。",
	];

	for (const statement of allowed) {
		it(`allows: ${statement}`, () => {
			assert.deepEqual(budgetProblems(statement, 6), []);
		});
	}
});

describe("extended and comprehensive opt-in assessments keep allowed parts", () => {
	it("allows two-part extended assessments up to the tier limit", () => {
		assert.equal(practiceBudgetLimits(12)?.tier, "extended");
		assert.equal(practiceBudgetLimits(12)?.maxSubQuestions, 2);
		assert.deepEqual(
			budgetProblems("已知 f(x)=x^2。（1）求 f'(x)；（2）求 f'(1)。", 12),
			[],
		);
		assert.deepEqual(
			budgetProblems("分别求函数 f(x)=x^2 与 g(x)=x^3 的导数。", 12),
			[],
		);
		// Statement longer than the short limit but within the extended limit.
		assert.deepEqual(budgetProblems(`求 f(1)。${"x".repeat(700)}`, 12), []);
	});

	it("rejects a third part on extended and a fifth part on comprehensive", () => {
		assert.ok(
			budgetProblems("已知 f(x)=x^2。（1）求 f'；（2）求 f''；（3）求 f'''。", 12).length > 0,
		);
		assert.equal(practiceBudgetLimits(25)?.tier, "comprehensive");
		assert.deepEqual(
			budgetProblems("（1）a；（2）b；（3）c；（4）d。", 25),
			[],
		);
		assert.ok(budgetProblems("（1）a；（2）b；（3）c；（4）d；（5）e。", 25).length > 0);
	});

	it("leaves unbudgeted statements unguarded", () => {
		assert.deepEqual(
			practiceProblemBudgetProblems(
				{ statement: "（1）求导；（2）求积分；（3）证明结论。" },
				undefined,
			),
			[],
		);
	});
});
