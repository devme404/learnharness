import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AnsweredCard } from "../components/answered-card.tsx";
import { SessionEvidenceLedger, SessionEvidenceProvider } from "../components/session/session-evidence.tsx";
import { Chat } from "../components/chat.tsx";
import type { LhMessage } from "../src/core/index.ts";
import type { QuestionAnswerData } from "../src/core/question-core.ts";
import { buildAnswer, normalizeOptions, resolveCorrect, type QuestionData } from "../src/core/question-core.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const dom = parseHTML("<!doctype html><html><body></body></html>");
let scrolled: Array<{ element: Element; options?: unknown }> = [];
let focused: Element | null = null;
const style = (element: Element) => ({
	overflowY: element.hasAttribute?.("data-scroller") ? "auto" : "visible",
}) as CSSStyleDeclaration;
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	HTMLElement: dom.window.HTMLElement,
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class { observe() {} disconnect() {} },
	IntersectionObserver: class { observe() {} disconnect() {} },
	requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => callback(0), 0),
	cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
	getComputedStyle: style,
});
Object.defineProperty(dom.window, "getComputedStyle", { configurable: true, writable: true, value: style });
Object.defineProperty(dom.document, "activeElement", { configurable: true, get: () => focused ?? dom.document.body });
Object.defineProperty(dom.window.HTMLElement.prototype, "focus", {
	configurable: true, writable: true, value(this: Element) { focused = this; },
});
Object.defineProperty(dom.window.HTMLElement.prototype, "scrollIntoView", {
	configurable: true, writable: true, value(this: Element, options?: unknown) { scrolled.push({ element: this, options }); },
});

const options = normalizeOptions([{ label: "Mercury", value: "mercury" }, { label: "Venus", value: "venus" }]);
const quiz: QuestionData = {
	id: "q", kind: "quiz", question: "Which planet is closest to the Sun?", mode: "single-select",
	options, correctIndices: resolveCorrect("mercury", options).indices, explanation: "Innermost.",
	createdAt: "2026-12-13T00:00:00.000Z",
};
const wrong = buildAnswer(quiz, { values: ["venus"], confidence: 95 }, "quiz");

const box = (top: number, bottom: number, left = 200, right = 1000) => ({
	top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top, toJSON() {},
});

async function settle(ms = 5) {
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
}

describe("evidence jump geometry and docking", () => {
	it("aligns the chosen card at the transcript scroller top below measured header/cue geometry", async () => {
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		scrolled = []; focused = null;
		let jumps = 0;
		const onJump = () => { jumps++; };
		dom.window.addEventListener("lh:evidence-jump", onJump);
		try {
			await act(async () => root.render(
				<div data-page-frame="" data-session-surface="">
					<header />
					<div data-page-main-body="">
						<div data-testid="session-resume-cue" />
						<div data-scroller="">
							<SessionEvidenceProvider>
								<AnsweredCard answer={wrong} toolCallId="miss" />
								<SessionEvidenceLedger />
							</SessionEvidenceProvider>
						</div>
					</div>
				</div>,
			));
			await settle();
			const header = host.querySelector("header")!;
			const scroller = host.querySelector<HTMLElement>("[data-scroller]")!;
			const cue = host.querySelector<HTMLElement>('[data-testid="session-resume-cue"]')!;
			const card = host.querySelector<HTMLElement>('[data-testid="answered-card"]')!;
			header.getBoundingClientRect = () => box(0, 56);
			scroller.getBoundingClientRect = () => box(56, 856);
			cue.getBoundingClientRect = () => box(56, 92);
			card.getBoundingClientRect = () => box(56, 500);
			const link = host.querySelector<HTMLButtonElement>('[data-testid="evidence-miss-link"]')!;
			await act(async () => link.click());
			assert.equal(jumps, 1, "jump announces explicit review for the live dock");
			assert.equal(scrolled.at(-1)?.element, card);
			assert.deepEqual(scrolled.at(-1)?.options, { block: "start" }, "block:start aligns the card top, not the hidden middle");
			assert.equal(card.style.scrollMarginTop, "52px", "header/cue below-scroller geometry + 16px margin");
			assert.equal(focused, card);
		} finally {
			dom.window.removeEventListener("lh:evidence-jump", onJump);
			await act(async () => root.unmount());
			host.remove();
		}
	});

	it("refines scroll-margin after the folded dock mounts the return cue", async () => {
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		scrolled = []; focused = null;
		try {
			await act(async () => root.render(
				<div data-page-frame="" data-session-surface="">
					<header />
					<div data-page-main-body="">
						<div data-scroller="">
							<SessionEvidenceProvider>
								<AnsweredCard answer={wrong} toolCallId="miss" />
								<SessionEvidenceLedger />
							</SessionEvidenceProvider>
						</div>
					</div>
				</div>,
			));
			await settle();
			const header = host.querySelector("header")!;
			const scroller = host.querySelector<HTMLElement>("[data-scroller]")!;
			const card = host.querySelector<HTMLElement>('[data-testid="answered-card"]')!;
			header.getBoundingClientRect = () => box(0, 56);
			scroller.getBoundingClientRect = () => box(56, 856);
			card.getBoundingClientRect = () => box(56, 500);
			const link = host.querySelector<HTMLButtonElement>('[data-testid="evidence-miss-link"]')!;
			await act(async () => link.click());
			assert.equal(card.style.scrollMarginTop, "16px", "scroller starts below the header before the cue overlays it");

			// The folded native dock shows the resume cue at the top of the main body.
			const cue = document.createElement("div");
			cue.setAttribute("data-testid", "session-resume-cue");
			cue.getBoundingClientRect = () => box(56, 100);
			host.querySelector("[data-page-main-body]")!.prepend(cue);
			await settle(40);
			assert.equal(card.style.scrollMarginTop, "60px", "cue height measured after layout, no hard-coded screen sizes");
			assert.equal(scrolled.at(-1)?.element, card);
			assert.deepEqual(scrolled.at(-1)?.options, { block: "start" });
		} finally {
			await act(async () => root.unmount());
			host.remove();
		}
	});
});

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistant = (id: string, content: LhMessage["content"]): LhMessage => ({
	id, role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture", timestamp: 1, usage, stopReason: "toolUse", content,
} as Extract<LhMessage, { role: "assistant" }>);
const missAnswer: QuestionAnswerData = {
	kind: "quiz", tool: "quiz", questionType: "check",
	questionText: quiz.question,
	options: [
		{ index: 1, label: "Mercury" },
		{ index: 2, label: "Venus" },
	],
	dontKnow: false,
	answers: [{ index: 2, label: "Venus", value: "venus" }],
	correct: false, correctIndices: [1], confidence: 95, explanation: "Innermost.",
	thinking: "A synthetic reason.", answeredAt: "2026-12-13T00:00:00.000Z",
};
const missMessages = (): LhMessage[] => [
	assistant("miss-call", [{
		type: "toolCall", id: "call_miss", name: "quiz",
		arguments: { type: "check", nodeId: "node", question: quiz.question, options: [{ label: "Mercury", value: "mercury" }, { label: "Venus", value: "venus" }], correctAnswer: "mercury", explanation: "Innermost." },
	}]),
	{
		id: "miss-result", role: "toolResult", toolCallId: "call_miss", toolName: "quiz",
		content: [{ type: "text", text: "Answered" }], details: missAnswer, isError: false, timestamp: 2,
	} as unknown as LhMessage,
	assistant("pending-call", [{
		type: "toolCall", id: "call_pending", name: "quiz",
		arguments: { type: "check", nodeId: "node", question: "Which number is even?", options: [{ label: "2", value: "two" }, { label: "3", value: "three" }], correctAnswer: "two", explanation: "Two is even." },
	}]),
];

describe("evidence review folds the native pending dock non-destructively", () => {
	it("folds the expanded native answer form, preserves input, and the return cue reopens it", async () => {
		const requests: string[] = [];
		const f = await mountPluginChrome({ activate() {} }, <Chat chatId="one" title="Synthetic lesson" initialMessages={missMessages()} />, {
			pathname: "/chat/one",
			prepareDom(dom) {
				const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
				Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, writable: true, value: class { observe() {} unobserve() {} disconnect() {} } });
				const proto = dom.window.HTMLElement.prototype;
				const values = new Map<string, string>();
				const saved = [
					[dom.window, "location"], [dom.window, "localStorage"], [proto, "getAnimations"], [proto, "offsetWidth"], [proto, "scrollIntoView"],
				].map(([object, key]) => ({ object: object as object, key: key as string, descriptor: Object.getOwnPropertyDescriptor(object, key as string) }));
				Object.defineProperty(dom.window, "location", { configurable: true, value: new URL("http://fixture/chat/one") });
				Object.defineProperty(dom.window, "localStorage", { configurable: true, value: {
					getItem: (key: string) => values.get(key) ?? null,
					setItem: (key: string, value: string) => values.set(key, value),
					removeItem: (key: string) => values.delete(key),
				} });
				Object.defineProperty(proto, "getAnimations", { configurable: true, value: () => [] });
				Object.defineProperty(proto, "animate", { configurable: true, value: () => ({ cancel() {}, finished: Promise.resolve() }) });
				Object.defineProperty(proto, "offsetWidth", { configurable: true, get() { return this.clientWidth; } });
				Object.defineProperty(proto, "scrollIntoView", { configurable: true, value: () => {} });
				return () => {
					for (const { object, key, descriptor } of saved) {
						if (descriptor) Object.defineProperty(object, key, descriptor);
						else Reflect.deleteProperty(object, key);
					}
					if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver);
					else Reflect.deleteProperty(globalThis, "ResizeObserver");
				};
			},
			fetch: async (input, init) => {
				const url = String(input);
				requests.push(`${init?.method ?? "GET"} ${url}`);
				assert.ok(!init?.method || init.method === "GET", `unexpected mutation: ${init?.method} ${url}`);
				switch (url) {
					case "/api/models": return Response.json({ providers: [], models: [], slots: {} });
					case "/api/settings": return Response.json({});
					case "/api/chats/one": return Response.json({ id: "one", messages: missMessages() });
					case "/api/chats/one/side-chats": return Response.json({ threads: [], answering: {} });
					case "/api/jobs?chatId=one": return Response.json({ jobs: [], turnInFlight: false });
					default: throw new Error(`Unexpected fixture request: ${url}`);
				}
			},
		});
		try {
			const doc = f.document;
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
			assert.ok(doc.querySelector('[data-testid="question-dock"]'), "pending native answer form starts expanded");
			assert.equal(doc.querySelector('[data-testid="question-dock-bar"]'), null, "no folded bar before review");
			const option = doc.querySelector<HTMLElement>('[data-testid="question-dock"] [data-question-options] button[role="radio"]')!;
			await f.click(option);
			assert.equal(option.getAttribute("aria-checked"), "true", "selection is live before review");
			const link = doc.querySelector<HTMLButtonElement>('[data-testid="evidence-miss-link"]')!;
			assert.ok(link, "evidence link renders from the graded miss");
			await f.click(link);
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
			const card = doc.querySelector<HTMLElement>('[data-testid="answered-card"][data-evidence-active="true"]')!;
			assert.ok(card, "chosen previous card is highlighted");
			assert.equal(doc.activeElement, card, "focus lands on the chosen card");
			assert.ok(doc.querySelector('[data-testid="question-dock-bar"]'), "expanded native answer dock folds to its existing bar");
			assert.ok(doc.querySelector('[data-testid="session-resume-cue"]'), "folding surfaces the return-to-pending cue");
			assert.equal(option.getAttribute("aria-checked"), "true", "fold keeps the pending selection/draft mounted");
			const jump = doc.querySelector<HTMLButtonElement>('[data-testid="session-resume-jump"]')!;
			assert.ok(jump, "return cue exposes its jump action");
			await f.click(jump);
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
			assert.equal(doc.querySelector('[data-testid="question-dock-bar"]'), null, "return cue reopens the pending check");
			assert.ok(doc.querySelector('[data-testid="question-dock"]'), "native question form is visible again");
			assert.equal(option.getAttribute("aria-checked"), "true", "draft/selection survives the return to pending");
			assert.ok(requests.every((entry) => entry.startsWith("GET ")), "review never submits or mutates pending input");
		} finally {
			await f.close();
		}
	});
});
