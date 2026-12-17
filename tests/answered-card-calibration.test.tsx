import React from "react";
(globalThis as { React?: typeof React }).React = React;
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { AnsweredCard } from "../components/answered-card.tsx";
import { QuestionDock } from "../components/question-dock.tsx";
import { buildAnswer, normalizeOptions, resolveCorrect, type QuestionData } from "../src/core/question-core.ts";

const options = normalizeOptions([{ label: "Mercury", value: "mercury" }, { label: "Venus", value: "venus" }]);
const quiz: QuestionData = {
	id: "q", kind: "quiz", question: "Which planet is closest to the Sun?", mode: "single-select",
	options, correctIndices: resolveCorrect("mercury", options).indices, explanation: "Innermost.",
	createdAt: "2026-12-13T00:00:00.000Z",
};
const ask: QuestionData = {
	id: "a", kind: "ask", question: "How confident are you?", mode: "single-select",
	options: normalizeOptions([{ label: "Very" }, { label: "Somewhat" }]), createdAt: "2026-12-13T00:00:00.000Z",
};
const input = {
	question: quiz.question,
	options: [{ label: "Mercury", value: "mercury" }, { label: "Venus", value: "venus" }],
	correctAnswer: "mercury",
	explanation: "Innermost.",
};

describe("answered-card calibration reading", () => {
	const cases = [
		{ values: ["mercury"], confidence: 100, kind: "confident-right", label: "Confident, correct" },
		{ values: ["mercury"], confidence: 50, kind: "unsure-right", label: "Unsure, correct" },
		{ values: ["venus"], confidence: 90, kind: "confident-miss", label: "Confident, incorrect" },
		{ values: ["venus"], confidence: 30, kind: "caught-gap", label: "Unsure, incorrect" },
	] as const;
	for (const item of cases) {
		it(`labels ${item.kind} beside the confidence rail and keeps the rail a static record`, () => {
			const answer = buildAnswer(quiz, { values: [...item.values], confidence: item.confidence });
			const html = renderToStaticMarkup(<AnsweredCard answer={answer} input={input} />);
			const { document } = parseHTML(html);
			const card = document.querySelector('[data-testid="answered-card"]')!;
			const label = card.querySelector('[data-testid="answered-calibration"]')!;
			assert.equal(label.textContent, item.label);
			assert.equal(label.getAttribute("data-calibration"), item.kind);
			assert.ok(card.querySelector('[data-testid="answered-confidence"] [data-testid="confidence-rail"]'));
			assert.equal(card.querySelector('input[type="range"]'), null, "the answered card is a record");
			assert.ok(card.querySelector('[data-testid="answered-ledger-mark"]'), "ledger state tick");
			assert.match(card.querySelector('[data-testid="answered-ledger-mark"]')!.className, item.values[0] === "mercury" ? /bg-success-fg/ : /bg-danger-fg/);
			assert.equal(card.querySelector('[data-slot="status-badge"]')?.textContent, item.values[0] === "mercury" ? "correct" : "incorrect");
		});
	}

	it("omits calibration when confidence or verdict is absent or the answer is ungraded", () => {
		const noConfidence = renderToStaticMarkup(<AnsweredCard answer={buildAnswer(quiz, { values: ["mercury"] })} />);
		assert.doesNotMatch(noConfidence, /answered-calibration/);
		const idk = renderToStaticMarkup(<AnsweredCard answer={buildAnswer(quiz, { dontKnow: true })} />);
		assert.doesNotMatch(idk, /answered-calibration|answered-confidence/);
		const ungraded = renderToStaticMarkup(<AnsweredCard answer={buildAnswer(ask, { values: ["Very"] })} />);
		assert.doesNotMatch(ungraded, /answered-calibration|data-mark=/);
	});

	it("marks the verdict row with semantic tokens while keeping the native badge contract", () => {
		const html = renderToStaticMarkup(<AnsweredCard answer={buildAnswer(quiz, { values: ["venus"], confidence: 90 })} input={input} />);
		const { document } = parseHTML(html);
		const badge = document.querySelector('[data-testid="answered-card"] [data-slot="status-badge"]')!;
		assert.equal(badge.getAttribute("data-variant"), "dot");
		assert.equal(badge.querySelector('span[aria-hidden="true"]')?.getAttribute("style"), "background-color:var(--lh-error)");
		const selected = [...document.querySelectorAll("[data-answered-option-label]")].find((el) => el.textContent === "Venus")!.parentElement!;
		assert.match(selected.className, /border-danger-border bg-danger-subtle/);
		assert.ok(!html.includes("border-error/"), "no unthemed status alpha classes");
	});
});

describe("pending question dock calibration scale", () => {
	it("names the confidence scale, anchors 50% as a guess, and keeps the six stops and testids", () => {
		const html = renderToStaticMarkup(
			<QuestionDock toolName="quiz" toolCallId="scale" input={input} expanded onExpand={() => {}} onSubmit={() => {}} />,
		);
		const { document } = parseHTML(html);
		const row = document.querySelector("[data-question-confidence]")!;
		assert.match(row.textContent ?? "", /Confidence — chance you’re right/);
		assert.match(row.textContent ?? "", /50% = guess/);
		assert.match(row.textContent ?? "", /0%/);
		assert.match(row.textContent ?? "", /100%/);
		assert.ok(row.querySelector('[data-testid="confidence-track"]'));
		assert.ok(row.querySelector('[data-testid="confidence-rail"]'));
		const slider = row.querySelector<HTMLInputElement>('[data-testid="confidence-slider"]')!;
		assert.equal(slider.getAttribute("aria-label"), "Confidence — chance you’re right");
		assert.equal(slider.getAttribute("aria-valuetext"), "50 percent");
		assert.equal(row.querySelector('[data-testid="confidence-value"]')?.textContent, "50%");
	});

	it("keeps the pending question's state cues and editable fields intact", () => {
		const html = renderToStaticMarkup(
			<QuestionDock toolName="quiz" toolCallId="cue" input={input} expanded onExpand={() => {}} onSubmit={() => {}} />,
		);
		const { document } = parseHTML(html);
		assert.ok(document.querySelector("[data-question-part] .bg-accent-solid"), "pending question ledger tick");
		assert.ok(document.querySelector('[data-testid="thinking-field"]'));
		assert.match(document.querySelector('[data-testid="thinking-field"]')!.textContent ?? "", /YOUR THINKING/);
		assert.ok(document.querySelector('[data-testid="confidence-slider"]'));
		assert.ok([...document.querySelectorAll("button[data-kbdrow]")].every((row) => row.className.includes("relative")));
	});
});
