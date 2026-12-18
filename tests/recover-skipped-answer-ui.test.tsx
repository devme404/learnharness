import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body><div id='root'></div></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	HTMLElement: dom.window.HTMLElement,
	Element: dom.window.Element,
	Node: dom.window.Node,
	Event: dom.window.Event,
	IS_REACT_ACT_ENVIRONMENT: true,
});

const { createRoot } = await import("react-dom/client");
const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
const { RecoverSkippedAnswer } = await import("../components/session/recover-skipped-answer.tsx");

const originalFetch = globalThis.fetch;
const originalBody = dom.document.body.innerHTML;

afterEach(() => {
	globalThis.fetch = originalFetch;
	dom.document.body.innerHTML = originalBody;
});

async function settle(ms = 10) {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, ms));
	});
}

async function waitFor(condition: () => boolean, what = "condition") {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > 2000) assert.fail(`timeout waiting for ${what}`);
		await settle(5);
	}
}

function testRouter(pushed: string[]) {
	return {
		bfcacheId: "fixture",
		back() {},
		forward() {},
		refresh() {},
		hmrRefresh() {},
		push(path: string) {
			pushed.push(path);
		},
		replace() {},
		async prefetch() {},
	};
}

type FetchCall = { url: string; method?: string; body?: unknown };
type FetchHandler = (call: FetchCall, count: number) => Response | Promise<Response> | undefined;

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function installFetch(
	calls: FetchCall[],
	options: {
		candidate?: Record<string, unknown> | null;
		recoverPost?: FetchHandler;
		chat?: FetchHandler;
	} = {},
) {
	const candidate = options.candidate === undefined
		? {
				chatId: "chat_original",
				problemCallId: "call_problem_original",
				answerMessageId: "msg_plain_answer",
				statement: "Prove that the sum of two even integers is even.",
				answerText: "2a + 2b = 2(a + b), so the sum is even.",
				targetIds: ["node_target"],
			}
		: options.candidate;
	let recoverPostCount = 0;
	let chatCount = 0;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const method = init?.method ?? "GET";
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		const call: FetchCall = { url, method, ...(body !== undefined ? { body } : {}) };
		calls.push(call);
		if (url.endsWith("/recover-skipped-answer") && method === "GET") {
			return jsonResponse({ candidate });
		}
		if (url.endsWith("/recover-skipped-answer") && method === "POST") {
			recoverPostCount += 1;
			const override = await options.recoverPost?.(call, recoverPostCount);
			if (override) return override;
			return jsonResponse({
				ok: true,
				chatId: "chat_linked",
				problemCallId: "call_problem_original",
				answerMessageId: "msg_plain_answer",
			});
		}
		if (url === "/api/chat" && method === "POST") {
			chatCount += 1;
			const override = await options.chat?.(call, chatCount);
			if (override) return override;
			return jsonResponse({ ok: true });
		}
		return jsonResponse({ error: "unexpected request" }, 500);
	}) as typeof fetch;
}

async function mountComponent(chatId: string, pushed: string[]) {
	const host = dom.document.createElement("div");
	dom.document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			<AppRouterContext.Provider value={testRouter(pushed)}>
				<PathnameContext.Provider value={`/chat/${chatId}`}>
					<RecoverSkippedAnswer chatId={chatId} />
				</PathnameContext.Provider>
			</AppRouterContext.Provider>,
		);
	});
	return {
		host,
		async unmount() {
			await act(async () => {
				root.unmount();
				await new Promise((resolve) => setTimeout(resolve, 5));
			});
			host.remove();
		},
	};
}

describe("RecoverSkippedAnswer component", () => {
	it("shows a preview and confirm only; confirming creates the linked session, triggers grading via /api/chat and navigates", async () => {
		const calls: FetchCall[] = [];
		const pushed: string[] = [];
		installFetch(calls);
		const mounted = await mountComponent("chat_original", pushed);
		try {
			await waitFor(() => mounted.host.querySelector('[data-testid="recover-skipped-answer-confirm"]') !== null, "preview render");
			const section = mounted.host.querySelector('[data-testid="recover-skipped-answer"]')!;
			assert.match(section.textContent ?? "", /Recover skipped answer/);
			assert.equal(
				mounted.host.querySelector('[data-testid="recover-skipped-answer-statement"]')?.textContent,
				"Prove that the sum of two even integers is even.",
			);
			assert.equal(
				mounted.host.querySelector('[data-testid="recover-skipped-answer-text"]')?.textContent,
				"2a + 2b = 2(a + b), so the sum is even.",
			);
			assert.deepEqual(calls, [
				{ url: "/api/chats/chat_original/recover-skipped-answer", method: "GET" },
			], "rendering preview never confirms or triggers grading");

			const confirm = mounted.host.querySelector<HTMLButtonElement>('[data-testid="recover-skipped-answer-confirm"]')!;
			await act(async () => {
				confirm.click();
			});
			await waitFor(() => pushed.length > 0, "navigation after confirmation");

			assert.equal(calls.length, 3);
			assert.deepEqual(calls[1], {
				url: "/api/chats/chat_original/recover-skipped-answer",
				method: "POST",
				body: { problemCallId: "call_problem_original", answerMessageId: "msg_plain_answer" },
			});
			assert.deepEqual(calls[2], {
				url: "/api/chat",
				method: "POST",
				body: { chatId: "chat_linked", input: { type: "continue" } },
			});
			assert.deepEqual(pushed, ["/chat/chat_linked"]);
		} finally {
			await mounted.unmount();
		}
	});

	it("renders nothing and performs no requests when the exam shield is active", async () => {
		const calls: FetchCall[] = [];
		const pushed: string[] = [];
		installFetch(calls);
		dom.document.body.innerHTML = '<div data-exam-shield="active"></div><div id="root"></div>';
		const mounted = await mountComponent("chat_original", pushed);
		try {
			await settle(20);
			assert.equal(mounted.host.querySelector('[data-testid="recover-skipped-answer"]'), null);
			assert.equal(calls.length, 0);
			assert.deepEqual(pushed, []);
		} finally {
			await mounted.unmount();
		}
	});

	it("stays hidden when no recoverable skipped answer exists", async () => {
		const calls: FetchCall[] = [];
		const pushed: string[] = [];
		installFetch(calls, { candidate: null });
		const mounted = await mountComponent("chat_original", pushed);
		try {
			await waitFor(() => calls.length === 1, "preview request");
			await settle(20);
			assert.equal(mounted.host.querySelector('[data-testid="recover-skipped-answer"]'), null);
		} finally {
			await mounted.unmount();
		}
	});

	it("offers the existing linked chat on 409 already_recovered without grading it again", async () => {
		const calls: FetchCall[] = [];
		const pushed: string[] = [];
		installFetch(calls, {
			recoverPost: () =>
				jsonResponse(
					{
						error: "This skipped answer was already recovered in a linked session.",
						code: "already_recovered",
						chatId: "chat_existing",
					},
					409,
				),
		});
		const mounted = await mountComponent("chat_original", pushed);
		try {
			await waitFor(() => mounted.host.querySelector('[data-testid="recover-skipped-answer-confirm"]') !== null, "preview render");
			await act(async () => {
				mounted.host.querySelector<HTMLButtonElement>('[data-testid="recover-skipped-answer-confirm"]')!.click();
			});
			await waitFor(() => mounted.host.querySelector('[data-testid="recover-skipped-answer-open"]') !== null, "open linked chat");
			await settle(20);
			assert.equal(calls.length, 2);
			assert.equal(calls.some((call) => call.url === "/api/chat"), false, "must not grade an already recovered answer again");
			assert.equal(mounted.host.querySelector('[data-testid="recover-skipped-answer-confirm"]'), null);
			assert.equal(mounted.host.querySelector('[data-testid="recover-skipped-answer-retry"]'), null);
			assert.match(
				mounted.host.querySelector('[data-testid="recover-skipped-answer-status"]')?.textContent ?? "",
				/already recovered/i,
			);
			await act(async () => {
				mounted.host.querySelector<HTMLButtonElement>('[data-testid="recover-skipped-answer-open"]')!.click();
			});
			await waitFor(() => pushed.length > 0, "navigation to existing linked chat");
			assert.deepEqual(pushed, ["/chat/chat_existing"]);
		} finally {
			await mounted.unmount();
		}
	});

	it("keeps a created linked chat and safely retries grading on the same session without creating again", async () => {
		const calls: FetchCall[] = [];
		const pushed: string[] = [];
		installFetch(calls, {
			chat: (_call, count) => {
				if (count === 1) return jsonResponse({ error: "The selected model is unavailable." }, 503);
				return jsonResponse({ ok: true });
			},
		});
		const mounted = await mountComponent("chat_original", pushed);
		try {
			await waitFor(() => mounted.host.querySelector('[data-testid="recover-skipped-answer-confirm"]') !== null, "preview render");
			await act(async () => {
				mounted.host.querySelector<HTMLButtonElement>('[data-testid="recover-skipped-answer-confirm"]')!.click();
			});
			await waitFor(() => mounted.host.querySelector('[data-testid="recover-skipped-answer-retry"]') !== null, "retry grading button");
			assert.equal(mounted.host.querySelector('[data-testid="recover-skipped-answer-confirm"]'), null, "confirm must not create another chat");
			assert.ok(mounted.host.querySelector('[data-testid="recover-skipped-answer-open"]'));
			assert.match(
				mounted.host.querySelector('[data-testid="recover-skipped-answer-error"]')?.textContent ?? "",
				/grading could not start/i,
			);
			assert.equal(calls.length, 3);
			assert.equal(
				calls.filter((call) => call.method === "POST" && call.url.endsWith("/recover-skipped-answer")).length,
				1,
			);

			await act(async () => {
				mounted.host.querySelector<HTMLButtonElement>('[data-testid="recover-skipped-answer-retry"]')!.click();
			});
			await waitFor(() => pushed.length > 0, "navigation after retried grading");
			assert.deepEqual(pushed, ["/chat/chat_linked"]);
			assert.equal(calls.length, 4);
			assert.ok(calls[1]);
			assert.equal(calls[1].method, "POST");
			assert.match(calls[1].url, /recover-skipped-answer$/);
			assert.deepEqual(calls[2], {
				url: "/api/chat",
				method: "POST",
				body: { chatId: "chat_linked", input: { type: "continue" } },
			});
			assert.deepEqual(calls[3], {
				url: "/api/chat",
				method: "POST",
				body: { chatId: "chat_linked", input: { type: "continue" } },
			});
		} finally {
			await mounted.unmount();
		}
	});

	it("prefers opening the linked chat over uncertain retry when the grading request fails at the network", async () => {
		const calls: FetchCall[] = [];
		const pushed: string[] = [];
		installFetch(calls, {
			chat: () => {
				throw new TypeError("network down");
			},
		});
		const mounted = await mountComponent("chat_original", pushed);
		try {
			await waitFor(() => mounted.host.querySelector('[data-testid="recover-skipped-answer-confirm"]') !== null, "preview render");
			await act(async () => {
				mounted.host.querySelector<HTMLButtonElement>('[data-testid="recover-skipped-answer-confirm"]')!.click();
			});
			await waitFor(() => mounted.host.querySelector('[data-testid="recover-skipped-answer-open"]') !== null, "open linked chat");
			await settle(20);
			assert.equal(mounted.host.querySelector('[data-testid="recover-skipped-answer-retry"]'), null, "uncertain network failure must prefer open");
			assert.equal(mounted.host.querySelector('[data-testid="recover-skipped-answer-confirm"]'), null);
			assert.match(
				mounted.host.querySelector('[data-testid="recover-skipped-answer-error"]')?.textContent ?? "",
				/could not be confirmed/i,
			);
			assert.equal(calls.length, 3);
			assert.equal(
				calls.filter((call) => call.method === "POST" && call.url.endsWith("/recover-skipped-answer")).length,
				1,
			);
			await act(async () => {
				mounted.host.querySelector<HTMLButtonElement>('[data-testid="recover-skipped-answer-open"]')!.click();
			});
			await waitFor(() => pushed.length > 0, "navigation to linked chat");
			assert.deepEqual(pushed, ["/chat/chat_linked"]);
			assert.equal(calls.length, 3, "opening the linked chat sends no further requests");
		} finally {
			await mounted.unmount();
		}
	});

	it("stops offering retry grading when a retry reports a turn is already running", async () => {
		const calls: FetchCall[] = [];
		const pushed: string[] = [];
		installFetch(calls, {
			chat: (_call, count) => {
				if (count === 1) return jsonResponse({ error: "Temporary failure" }, 500);
				return jsonResponse({ error: "A turn is already running for this session" }, 409);
			},
		});
		const mounted = await mountComponent("chat_original", pushed);
		try {
			await waitFor(() => mounted.host.querySelector('[data-testid="recover-skipped-answer-confirm"]') !== null, "preview render");
			await act(async () => {
				mounted.host.querySelector<HTMLButtonElement>('[data-testid="recover-skipped-answer-confirm"]')!.click();
			});
			await waitFor(() => mounted.host.querySelector('[data-testid="recover-skipped-answer-retry"]') !== null, "retry button");
			await act(async () => {
				mounted.host.querySelector<HTMLButtonElement>('[data-testid="recover-skipped-answer-retry"]')!.click();
			});
			await waitFor(() => mounted.host.querySelector('[data-testid="recover-skipped-answer-retry"]') === null, "retry removed after 409");
			assert.ok(mounted.host.querySelector('[data-testid="recover-skipped-answer-open"]'));
			assert.deepEqual(pushed, []);
			assert.equal(calls.length, 4);
			assert.equal(
				calls.filter((call) => call.method === "POST" && call.url.endsWith("/recover-skipped-answer")).length,
				1,
				"retry must never create another linked chat",
			);
			assert.match(
				mounted.host.querySelector('[data-testid="recover-skipped-answer-error"]')?.textContent ?? "",
				/already be running/i,
			);
		} finally {
			await mounted.unmount();
		}
	});

	it("does not offer an open action when 409 already_recovered has no valid chat id and never grades", async () => {
		const calls: FetchCall[] = [];
		const pushed: string[] = [];
		installFetch(calls, {
			recoverPost: () =>
				jsonResponse(
					{ error: "This skipped answer was already recovered in a linked session.", code: "already_recovered" },
					409,
				),
		});
		const mounted = await mountComponent("chat_original", pushed);
		try {
			await waitFor(() => mounted.host.querySelector('[data-testid="recover-skipped-answer-confirm"]') !== null, "preview render");
			await act(async () => {
				mounted.host.querySelector<HTMLButtonElement>('[data-testid="recover-skipped-answer-confirm"]')!.click();
			});
			await waitFor(() => mounted.host.querySelector('[data-testid="recover-skipped-answer-error"]') !== null, "error shown");
			await settle(20);
			assert.equal(calls.length, 2);
			assert.equal(calls.some((call) => call.url === "/api/chat"), false);
			assert.equal(mounted.host.querySelector('[data-testid="recover-skipped-answer-open"]'), null);
			assert.ok(mounted.host.querySelector('[data-testid="recover-skipped-answer-confirm"]'));
			assert.deepEqual(pushed, []);
		} finally {
			await mounted.unmount();
		}
	});

	it("bounds long preview math in scrollable containers while keeping the full text rendered", async () => {
		const calls: FetchCall[] = [];
		const pushed: string[] = [];
		const longStatement = "Prove for all n >= 1 that 1 + 2 + ... + n = n(n + 1) / 2. ".repeat(40);
		const longAnswer = "\\frac{n(n+1)}{2} + (n+1) = \\frac{(n+1)(n+2)}{2} ".repeat(40);
		installFetch(calls, {
			candidate: {
				chatId: "chat_original",
				problemCallId: "call_problem_original",
				answerMessageId: "msg_plain_answer",
				statement: longStatement,
				answerText: longAnswer,
			},
		});
		const mounted = await mountComponent("chat_original", pushed);
		try {
			await waitFor(() => mounted.host.querySelector('[data-testid="recover-skipped-answer-confirm"]') !== null, "preview render");
			const statement = mounted.host.querySelector('[data-testid="recover-skipped-answer-statement"]')!;
			const text = mounted.host.querySelector('[data-testid="recover-skipped-answer-text"]')!;
			assert.equal(statement.textContent, longStatement);
			assert.equal(text.textContent, longAnswer);
			assert.match(statement.className, /max-h-/);
			assert.match(statement.className, /overflow-y-auto/);
			assert.match(statement.className, /break-words/);
			assert.match(text.className, /max-h-/);
			assert.match(text.className, /overflow-y-auto/);
			assert.match(text.className, /break-words/);
			assert.deepEqual(calls, [
				{ url: "/api/chats/chat_original/recover-skipped-answer", method: "GET" },
			], "long preview still never auto submits");
		} finally {
			await mounted.unmount();
		}
	});
});
