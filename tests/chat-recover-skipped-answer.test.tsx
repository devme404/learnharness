/**
 * Chat integration for skipped-answer recovery: native practice sessions
 * with a dismissed problem followed by ordinary learner text preview the
 * recovery surface (including completed sessions), while non-practice,
 * restricted, undone, unanswered, busy and active-question states do not.
 */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { test } from "node:test";
import { Chat } from "../components/chat.tsx";
import {
	newProblemDismissalUndoneMarker,
	newProblemDismissedMarker,
	newUserMessage,
	type LhMessage,
} from "../src/core/native-messages.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

function pose(callId = "call-p"): LhMessage[] {
	return [
		{
			id: `pose-${callId}`,
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: callId,
					name: "problem",
					arguments: {
						statement: "Show that the sum is even.",
						mode: "recall",
						modelSolution: "Pair the terms.",
					},
				},
			],
			api: "faux",
			provider: "fixture",
			model: "fixture",
			stopReason: "toolUse",
			timestamp: 1,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
		{
			id: `ack-${callId}`,
			role: "toolResult",
			toolCallId: callId,
			toolName: "problem",
			content: [{ type: "text", text: "Problem posed." }],
			details: null,
			isError: false,
			timestamp: 2,
		},
	];
}

function skippedMessages(options: { answer?: boolean; undone?: boolean; activeAfter?: boolean; pendingAfter?: boolean } = {}): LhMessage[] {
	const messages: LhMessage[] = [...pose(), newProblemDismissedMarker("call-p")];
	if (options.undone) messages.push(newProblemDismissalUndoneMarker("call-p"));
	if (options.answer !== false) {
		messages.push({ ...newUserMessage("2a + 2b = 2(a + b)."), id: "msg-answer", timestamp: 5 } as LhMessage);
	}
	if (options.activeAfter) messages.push(...pose("call-second"));
	if (options.pendingAfter) {
		messages.push({
			id: "pending-question",
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call-quiz",
					name: "quiz",
					arguments: {
						question: "Which number is even?",
						options: [{ label: "2", value: "two" }, { label: "3", value: "three" }],
						correctAnswer: "two",
						explanation: "Two is even.",
					},
				},
			],
			api: "faux",
			provider: "fixture",
			model: "fixture",
			stopReason: "toolUse",
			timestamp: 6,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		} as LhMessage);
	}
	return messages;
}

const candidate = {
	chatId: "one",
	problemCallId: "call-p",
	answerMessageId: "msg-answer",
	statement: "Show that the sum is even.",
	answerText: "2a + 2b = 2(a + b).",
	targetIds: [],
};

async function mountChat(options: {
	kind?: "teach" | "practice";
	messages: LhMessage[];
	completedAt?: string | null;
	restricted?: boolean;
	candidate?: typeof candidate | null;
}) {
	const requests: string[] = [];
	const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
	Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
	const fixture = await mountPluginChrome({ activate() {} }, (
		<Chat
			chatId="one"
			title="Recovery fixture"
			kind={options.kind ?? "practice"}
			initialMessages={options.messages}
			initialCompletedAt={options.completedAt ?? null}
			scopeRestricted={options.restricted ?? false}
			initialConfigured={false}
		/>
	), {
		pathname: "/chat/one",
		prepareDom(dom) {
			const prototype = dom.window.HTMLElement.prototype;
			const saved = [[dom.window, "location"], [dom.window, "localStorage"], [prototype, "getAnimations"], [prototype, "offsetWidth"]]
				.map(([object, key]) => ({ object: object as object, key: key as string, descriptor: Object.getOwnPropertyDescriptor(object, key as string) }));
			const values = new Map<string, string>();
			Object.defineProperty(dom.window, "location", { configurable: true, value: new URL("http://fixture/chat/one") });
			Object.defineProperty(dom.window, "localStorage", { configurable: true, value: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) } });
			Object.defineProperty(prototype, "getAnimations", { configurable: true, value: () => [] });
			Object.defineProperty(prototype, "offsetWidth", { configurable: true, get() { return this.clientWidth; } });
			return () => { for (const { object, key, descriptor } of saved) { if (descriptor) Object.defineProperty(object, key, descriptor); else Reflect.deleteProperty(object, key); } };
		},
		fetch: async input => {
			const url = String(input);
			requests.push(url);
			if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
			if (url === "/api/settings") return Response.json({});
			if (url === "/api/jobs?chatId=one") return Response.json({ jobs: [], turnInFlight: false });
			if (url === "/api/chats/one/side-chats") return Response.json({ threads: [], answering: {} });
			if (url === "/api/chats/one/recover-skipped-answer") {
				return Response.json({ candidate: options.candidate === undefined ? candidate : options.candidate });
			}
			if (url === "/api/chats/one?view=stats") return Response.json({ turns: [], pricing: null });
			if (url === "/api/chats/one") return Response.json({ id: "one", messages: options.messages });
			if (url === "/api/chats/one/side-chats/stream") return Response.json({});
			return Response.json({});
		},
	});
	await act(async () => {
		await Promise.resolve();
		await new Promise(resolve => setTimeout(resolve, 20));
	});
	return {
		document: fixture.document,
		requests,
		recoveryRequests: () => requests.filter(url => url === "/api/chats/one/recover-skipped-answer").length,
		async close() {
			await fixture.close();
			if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver);
			else Reflect.deleteProperty(globalThis, "ResizeObserver");
		},
	};
}

test("native practice chat with skip + plain text mounts recovery before the completed banner", async () => {
	const f = await mountChat({ messages: skippedMessages(), completedAt: "2026-12-01T10:00:00.000Z" });
	try {
		assert.equal(f.recoveryRequests(), 1);
		const recovery = f.document.querySelector('[data-testid="recover-skipped-answer"]');
		const banner = f.document.querySelector('[data-testid="session-completed-banner"]');
		assert.ok(recovery, "recovery surface renders");
		assert.ok(banner, "completed banner still renders");
		const children = Array.from(recovery.parentElement?.children ?? []);
		assert.ok(children.indexOf(recovery) !== -1 && children.indexOf(recovery) < children.indexOf(banner), "recovery appears before the completed banner");
		assert.match(f.document.querySelector('[data-testid="recover-skipped-answer-statement"]')?.textContent ?? "", /sum is even/);
		assert.match(f.document.querySelector('[data-testid="recover-skipped-answer-text"]')?.textContent ?? "", /2a \+ 2b/);
	} finally {
		await f.close();
	}
});

test("recovery is not mounted or fetched for ineligible chats and active questions", async () => {
	const cases: Array<{ label: string; options: Parameters<typeof mountChat>[0] }> = [
		{ label: "teach", options: { kind: "teach", messages: skippedMessages() } },
		{ label: "restricted", options: { messages: skippedMessages(), restricted: true } },
		{ label: "undone skip", options: { messages: skippedMessages({ undone: true }) } },
		{ label: "no plain text", options: { messages: skippedMessages({ answer: false }) } },
		{ label: "active problem", options: { messages: skippedMessages({ activeAfter: true }) } },
		{ label: "pending question", options: { messages: skippedMessages({ pendingAfter: true }) } },
	];
	for (const entry of cases) {
		const f = await mountChat(entry.options);
		try {
			assert.equal(f.recoveryRequests(), 0, `${entry.label} must not fetch recovery`);
			assert.equal(f.document.querySelector('[data-testid="recover-skipped-answer"]'), null, `${entry.label} must not render recovery`);
		} finally {
			await f.close();
		}
	}
});
