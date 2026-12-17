import React, { act, useRef } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import type { StickToBottomContext } from "use-stick-to-bottom";
import {
	SessionResumeCue,
	findResumeFocusTarget,
	sessionResumeNeedsCue,
	type SessionResumeTarget,
} from "../components/session/session-resume-cue.tsx";
import { Chat } from "../components/chat.tsx";
import { AppearanceProvider } from "../components/settings/appearance.tsx";
import { DEFAULT_THEME } from "../src/core/themes.ts";
import type { LhMessage } from "../src/core/index.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistant = (id: string, content: LhMessage["content"], stopReason: Extract<LhMessage, { role: "assistant" }>["stopReason"] = "toolUse"): LhMessage => ({
	id, role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture", timestamp: 1, usage, stopReason, content,
} as Extract<LhMessage, { role: "assistant" }>);
const probeDone = (): LhMessage[] => [
	assistant("done", [{ type: "toolCall", id: "done-call", name: "probe_done", arguments: {} }]),
	{ id: "done-result", role: "toolResult", toolCallId: "done-call", toolName: "probe_done", content: [{ type: "text", text: "Done" }], details: { ok: true }, isError: false, timestamp: 2 },
];
const teachCheck = (): LhMessage[] => [
	...probeDone(),
	assistant("question", [{ type: "toolCall", id: "pending", name: "explain", arguments: { type: "check", nodeId: "node", question: "Explain the result", correctAnswer: "Fixture" } }]),
];
const probeQuiz = (): LhMessage[] => [
	assistant("question", [{
		type: "toolCall", id: "pending", name: "quiz",
		arguments: { question: "Which number is even?", options: [{ label: "2", value: "two" }, { label: "3", value: "three" }], correctAnswer: "two", explanation: "Two is even." },
	}]),
];

const questionTarget: SessionResumeTarget = {
	kind: "question",
	key: "question:pending",
	label: "Unanswered check · waiting for you",
	actionLabel: "Jump to question",
};

test("resume cue is pure about collapsed, obscured and reading-above states", () => {
	const dom = parseHTML("<!doctype html><html><body></body></html>");
	const scope = dom.document.createElement("div");
	const dock = dom.document.createElement("div");
	dock.setAttribute("data-dock-viewport", "");
	scope.append(dock);
	const atBottom = { scrollHeight: 1000, clientHeight: 500, scrollTop: 500 } as unknown as HTMLElement;
	const readingAbove = { scrollHeight: 1000, clientHeight: 500, scrollTop: 100 } as unknown as HTMLElement;
	assert.equal(sessionResumeNeedsCue(null, null), true, "unknown layout keeps access visible");
	assert.equal(sessionResumeNeedsCue(scope, atBottom), false, "visible expanded dock at the bottom needs no duplicate");
	assert.equal(sessionResumeNeedsCue(scope, readingAbove), true, "reading above surfaces the compact return cue");

	const reveal = dom.document.createElement("button");
	reveal.setAttribute("data-testid", "teach-check-reveal");
	dock.append(reveal);
	assert.equal(sessionResumeNeedsCue(scope, atBottom), true, "collapsed reveal/bar returns the cue");
	reveal.remove();

	const previousHeight = Object.getOwnPropertyDescriptor(dom.window, "innerHeight");
	Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: 700 });
	const rect = dock.getBoundingClientRect;
	dock.getBoundingClientRect = () => ({ top: -220, bottom: -100, left: 0, right: 500, width: 500, height: 120, x: 0, y: -220, toJSON() {} });
	assert.equal(sessionResumeNeedsCue(scope, atBottom), true, "an obscured/off-viewport dock returns the cue");
	dock.getBoundingClientRect = rect;
	if (previousHeight) Object.defineProperty(dom.window, "innerHeight", previousHeight);
	else Reflect.deleteProperty(dom.window, "innerHeight");
	assert.equal(sessionResumeNeedsCue(scope, atBottom), false);
});

test("resume cue renders concise copy and only focuses host fields, never submit controls", () => {
	const scrollContextRef = { current: null } as React.RefObject<StickToBottomContext | null>;
	const html = renderToStaticMarkup(
		<SessionResumeCue target={questionTarget} scopeRef={{ current: null }} scrollElement={null} scrollContextRef={scrollContextRef} />,
	);
	assert.match(html, /data-testid="session-resume-cue"/);
	assert.match(html, /data-resume-kind="question"/);
	assert.match(html, /data-session-find-exclude=""/);
	assert.match(html, /lh-ledger-tick/);
	assert.match(html, /Unanswered check · waiting for you/);
	assert.match(html, /Jump to question/);
	assert.doesNotMatch(html, /font-mono|uppercase/);
	assert.equal(
		renderToStaticMarkup(<SessionResumeCue target={null} scopeRef={{ current: null }} scrollElement={null} scrollContextRef={scrollContextRef} />),
		"",
	);

	const dom = parseHTML("<!doctype html><html><body></body></html>");
	const root = dom.document.createElement("div");
	root.innerHTML = '<form><button type="submit">Submit answer</button><div data-testid="thinking-field"><input data-file-path-input="" /></div></form>';
	const field = root.querySelector<HTMLElement>('[data-testid="thinking-field"] [data-file-path-input]');
	assert.equal(findResumeFocusTarget(root), field, "host field wins over the submit button");
	root.innerHTML = '<form><button type="submit">Submit answer</button></form>';
	assert.equal(findResumeFocusTarget(root), null, "never focuses a submit/skip button");
});

test("explicit jump scrolls and focuses the expanded dock without submitting or refetching", async () => {
	const scroll = { scrollHeight: 1000, clientHeight: 500, scrollTop: 100, addEventListener() {}, removeEventListener() {} } as unknown as HTMLElement;
	const calls = { scrolled: 0, submitted: 0 };
	function Harness() {
		const scopeRef = useRef<HTMLDivElement | null>(null);
		const scrollContextRef = useRef<StickToBottomContext | null>(null);
		scrollContextRef.current = {
			scrollRef: { current: scroll },
			scrollToBottom: () => { calls.scrolled++; return Promise.resolve(); },
			stopScroll() {},
		} as unknown as StickToBottomContext;
		return (
			<div ref={scopeRef}>
				<SessionResumeCue target={questionTarget} scopeRef={scopeRef} scrollElement={scroll} scrollContextRef={scrollContextRef} />
				<div data-dock-viewport="">
					<div data-testid="question-dock">
						<form onSubmit={(event) => { event.preventDefault(); calls.submitted++; }}>
							<div data-testid="thinking-field"><input data-file-path-input="" /></div>
						</form>
					</div>
				</div>
			</div>
		);
	}
	const f = await mountPluginChrome({ activate() {} }, <Harness />, {
		fetch: async () => { throw new Error("resume cue must not fetch"); },
	});
	try {
		const cue = f.document.querySelector<HTMLElement>('[data-testid="session-resume-cue"]');
		assert.ok(cue, "reading above reveals the compact cue");
		const jump = f.document.querySelector<HTMLButtonElement>('[data-testid="session-resume-jump"]')!;
		const field = f.document.querySelector<HTMLElement>('[data-testid="question-dock"] [data-file-path-input]')!;
		await f.click(jump);
		assert.equal(calls.scrolled, 1, "existing scroll context is used");
		assert.equal(calls.submitted, 0, "jump never submits the question");
		assert.equal(f.document.activeElement, field, "focus lands on the host field");
	} finally {
		await f.close();
	}
});

for (const perception of ["opened check hidden behind reveal", "expanded quiz already visible"] as const) test(`Chat resume cue — ${perception}`, async () => {
	const messages = perception === "opened check hidden behind reveal" ? teachCheck() : probeQuiz();
	const chat = perception === "opened check hidden behind reveal"
		? <AppearanceProvider initialAppearance={{ collapseTeachChecks: true }} initialTheme={DEFAULT_THEME}><Chat chatId="one" title="Synthetic lesson" initialMessages={messages} /></AppearanceProvider>
		: <Chat chatId="one" title="Synthetic lesson" initialMessages={messages} />;
	const requests: string[] = [];
	const f = await mountPluginChrome({ activate() {} }, chat, {
		pathname: "/chat/one",
		prepareDom(dom) {
			const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
			Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, writable: true, value: class { observe() {} unobserve() {} disconnect() {} } });
			const proto = dom.window.HTMLElement.prototype;
			const values = new Map<string, string>();
			const saved = [
				[dom.window, "location"], [dom.window, "localStorage"], [proto, "getAnimations"], [proto, "offsetWidth"],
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
				case "/api/chats/one": return Response.json({ id: "one", messages });
				case "/api/chats/one/side-chats": return Response.json({ threads: [], answering: {} });
				case "/api/jobs?chatId=one": return Response.json({ jobs: [], turnInFlight: false });
				default: throw new Error(`Unexpected fixture request: ${url}`);
			}
		},
	});
	try {
		const doc = f.document;
		if (perception === "expanded quiz already visible") {
			assert.ok(doc.querySelector('[data-testid="question-dock"]'), "the real dock owns the pending quiz");
			assert.equal(doc.querySelector('[data-testid="session-resume-cue"]'), null, "no duplicate banner beside the visible expanded dock");
			return;
		}

		const cue = doc.querySelector<HTMLElement>('[data-testid="session-resume-cue"]');
		assert.ok(cue, "collapsed check surfaces the return cue");
		assert.match(cue.textContent ?? "", /Unanswered check · waiting for you/);
		const reading = doc.querySelector<HTMLElement>('[data-testid="reading-thinking-field"] [data-file-path-input]');
		assert.ok(reading, "the check waits behind its reveal while reading");
		await act(async () => {
			reading.textContent = "my reading thought";
			reading.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		const before = requests.filter((entry) => entry === "GET /api/chats/one").length;
		const jump = doc.querySelector<HTMLButtonElement>('[data-testid="session-resume-jump"]');
		assert.ok(jump);
		await f.click(jump);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
		assert.equal(doc.querySelector('[data-testid="teach-check-reveal"]'), null, "explicit action uses the existing reveal path");
		const field = doc.querySelector<HTMLElement>('[data-testid="question-dock"] [data-file-path-input]');
		assert.ok(field, "the dock form is expanded");
		assert.equal(doc.activeElement, field, "the pending question's host field receives focus");
		assert.equal(requests.filter((entry) => entry === "GET /api/chats/one").length, before, "jump does not refetch the record");
		assert.ok(requests.every((entry) => entry.startsWith("GET ")), "no auto-submit or mutation request");
	} finally {
		await f.close();
	}
});
