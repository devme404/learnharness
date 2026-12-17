import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { AnsweredCard } from "../components/answered-card.tsx";
import { SessionEvidenceLedger, SessionEvidenceProvider, SessionEvidenceSummary } from "../components/session/session-evidence.tsx";
import { buildAnswer, normalizeOptions, resolveCorrect, type QuestionData } from "../src/core/question-core.ts";

const dom = parseHTML("<html><body></body></html>");
let scrolled: Element[] = [];
let focused: Element | null = null;
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	HTMLElement: dom.window.HTMLElement,
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class { observe() {} disconnect() {} },
	IntersectionObserver: class { observe() {} disconnect() {} },
	requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	getComputedStyle: () => ({ overflowY: "visible" }),
});
Object.defineProperty(dom.document, "activeElement", { configurable: true, get: () => focused ?? dom.document.body });
Object.defineProperty(dom.window.HTMLElement.prototype, "focus", {
	configurable: true, writable: true, value(this: Element) { focused = this; },
});
Object.defineProperty(dom.window.HTMLElement.prototype, "scrollIntoView", {
	configurable: true, writable: true, value(this: Element) { scrolled.push(this); },
});

const options = normalizeOptions([{ label: "Mercury", value: "mercury" }, { label: "Venus", value: "venus" }]);
const quiz: QuestionData = {
	id: "q", kind: "quiz", question: "Which planet is closest to the Sun?", mode: "single-select",
	options, correctIndices: resolveCorrect("mercury", options).indices, explanation: "Innermost.", createdAt: "2026-12-13T00:00:00.000Z",
};
const ask: QuestionData = {
	id: "a", kind: "ask", question: "How sure?", mode: "single-select",
	options: normalizeOptions([{ label: "Very" }, { label: "Somewhat" }]), createdAt: "2026-12-13T00:00:00.000Z",
};
const right = (confidence: number) => buildAnswer(quiz, { values: ["mercury"], confidence }, "quiz");
const wrong = (confidence: number) => buildAnswer(quiz, { values: ["venus"], confidence }, "quiz");
const unknown = buildAnswer(quiz, { dontKnow: true }, "quiz");
const ungradedAsk = buildAnswer(ask, { values: ["Very"] });
const ungradedExplain = buildAnswer({ ...quiz, kind: "explain", mode: "text", options: [] }, { text: "Answer" });

async function settle() {
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
}

describe("in-session evidence retrospective", () => {
	it("reports only graded local checks, omits the ledger when none exist, and jumps to confident misses", async () => {
		const host = document.createElement("div"); document.body.append(host);
		const root = createRoot(host);
		scrolled = []; focused = null;
		try {
			await act(async () => root.render(
				<SessionEvidenceProvider>
					<AnsweredCard answer={ungradedAsk} />
					<AnsweredCard answer={ungradedExplain} />
					<AnsweredCard answer={right(100)} toolCallId="right-100" />
					<AnsweredCard answer={wrong(90)} toolCallId="miss-90" />
					<AnsweredCard answer={wrong(100)} toolCallId="miss-100" />
					<AnsweredCard answer={right(50)} toolCallId="right-50" />
					<AnsweredCard answer={unknown} toolCallId="idk" />
					<SessionEvidenceLedger />
				</SessionEvidenceProvider>,
			));
			await settle();
			const ledger = host.querySelector('[data-testid="session-evidence-retrospective"]')!;
			assert.ok(ledger, "ledger renders once graded checks exist");
			const text = ledger.textContent ?? "";
			assert.match(text, /Session evidence/);
			assert.match(text, /5 checks/);
			assert.match(text, /2 confident misses/);
			assert.match(text, /1 unsure but right/);
			assert.doesNotMatch(text, /Time not measured|0 confident|0 unsure/, "no constant time disclaimer or zero clutter");
			assert.match(text, /Evidence from this session: 5 checks · 2 confident misses · 1 unsure but right/);
			assert.doesNotMatch(text, /How sure|Answer/, "ungraded ask/explain never counted");
			const links = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="evidence-miss-link"]')];
			assert.equal(links.length, 2);
			assert.match(links[0]!.textContent ?? "", /100%/);
			assert.match(links[1]!.textContent ?? "", /90%/);
			const cards = [...host.querySelectorAll<HTMLElement>('[data-testid="answered-card"]')];
			const miss100 = cards.find((card) =>
				card.querySelector('[data-calibration="confident-miss"]') && card.querySelector('[data-testid="answered-confidence"]')?.textContent?.includes("100%"),
			)!;
			await act(async () => links[0]!.click());
			assert.equal(scrolled.at(-1), miss100, "jump scrolls the confident-miss card into view");
			assert.equal(focused, miss100, "jump moves focus to the card");
			assert.equal(miss100.getAttribute("data-evidence-active"), "true");
			await act(async () => links[0]!.click());
			assert.equal(scrolled.at(-1), miss100);
		} finally {
			await act(async () => root.unmount());
			host.remove();
		}
	});

	it("stays hidden when the session has only ungraded answers", async () => {
		const host = document.createElement("div"); document.body.append(host);
		const root = createRoot(host);
		try {
			await act(async () => root.render(
				<SessionEvidenceProvider>
					<AnsweredCard answer={ungradedAsk} />
					<AnsweredCard answer={ungradedExplain} />
					<SessionEvidenceLedger />
				</SessionEvidenceProvider>,
			));
			await settle();
			assert.equal(host.querySelector('[data-testid="session-evidence-retrospective"]'), null);
			assert.equal(host.querySelector('[data-testid="answered-calibration"]'), null);
		} finally {
			await act(async () => root.unmount());
			host.remove();
		}
	});
});

describe("reusable evidence summary for Finish wiring", () => {
	it("renders the graded evidence line and omits it with no graded answers", () => {
		const html = renderToStaticMarkup(
			<SessionEvidenceSummary answers={[right(100), wrong(90), right(50), unknown, ungradedAsk]} />,
		);
		assert.match(html, /data-testid="session-evidence-summary"/);
		assert.match(html, /Evidence from this session: 4 checks · 1 confident miss · 1 unsure but right/);
		assert.doesNotMatch(html, /time not measured|0 confident|0 unsure/);
		assert.equal(renderToStaticMarkup(<SessionEvidenceSummary answers={[ungradedAsk, ungradedExplain]} />), "");
		assert.equal(renderToStaticMarkup(<SessionEvidenceSummary answers={[]} />), "");
	});
});
