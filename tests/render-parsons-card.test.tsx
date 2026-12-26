import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
const inputType = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "type")!;
Object.defineProperty(dom.window.HTMLInputElement.prototype, "type", {
	...inputType,
	get() {
		return inputType.get!.call(this) ?? "text";
	},
});
dom.window.HTMLElement.prototype.focus = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
dom.window.HTMLElement.prototype.getAnimations = () => [];
const nativeClick = dom.window.HTMLInputElement.prototype.click;
dom.window.HTMLInputElement.prototype.click = function () {
	if (this.type === "checkbox") this.checked = !this.checked;
	nativeClick.call(this);
};

const storageMap = new Map<string, string>();
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	HTMLInputElement: dom.window.HTMLInputElement,
	HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
	CustomEvent: dom.window.CustomEvent,
	location: { hash: "", pathname: "/", search: "" },
	localStorage: {
		getItem: (k: string) => storageMap.get(k) ?? null,
		setItem: (k: string, v: string) => {
			storageMap.set(k, v);
		},
		removeItem: (k: string) => {
			storageMap.delete(k);
		},
	},
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	MutationObserver: class {
		observe() {}
		disconnect() {}
		takeRecords() { return []; }
	},
	IntersectionObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	getComputedStyle: () => ({
		overflowY: "visible",
		fontSize: "16px",
		getPropertyValue: () => "",
	}),
	IS_REACT_ACT_ENVIRONMENT: true,
	requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.assign(dom.window, {
	location: (globalThis as Record<string, unknown>).location,
	ResizeObserver: (globalThis as Record<string, unknown>).ResizeObserver,
	MutationObserver: (globalThis as Record<string, unknown>).MutationObserver,
	IntersectionObserver: (globalThis as Record<string, unknown>).IntersectionObserver,
	getComputedStyle: (globalThis as Record<string, unknown>).getComputedStyle,
});

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { renderToStaticMarkup } = await import("react-dom/server");
const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
const {
	ParsonsOrderCard,
	moveParsonsItem,
	excludeParsonsItem,
	restoreParsonsItem,
} = await import("../components/harness/parsons-order-card.tsx");
type ParsonsSubmissionPayload = import("../components/harness/parsons-order-card.tsx").ParsonsSubmissionPayload;
const {
	ExamSimulationBar,
	computeExamTimingSummary,
	formatExamCountdown,
} = await import("../components/harness/exam-simulation-bar.tsx");
const {
	SidecarPromoteCard,
	extractPromoteCandidatesFromMessages,
} = await import("../components/harness/sidecar-promote-card.tsx");
type SidecarPromoteCandidate = import("../components/harness/sidecar-promote-card.tsx").SidecarPromoteCandidate;
const { Chat } = await import("../components/chat.tsx");
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { ServerEventsProvider } = await import("../components/server-events.tsx");
const { PluginsProvider } = await import("../components/plugins.tsx");
const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
const { SidebarProvider } = await import("../components/sidebar.tsx");
const { ActivityProvider } = await import("../components/activity-dock.tsx");
const { SettingsDialogProvider } = await import("../components/settings/settings-dialog.tsx");
const { DEFAULT_THEME } = await import("../src/core/themes.ts");
type LhMessage = import("../src/core").LhMessage;
type LhViewMessage = import("../src/core").LhViewMessage;
type ParsonsItem = import("../src/core").ParsonsItem;

const originalFetch = globalThis.fetch;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	root = null;
	host?.remove();
	host = null;
	globalThis.fetch = originalFetch;
});

const SAMPLE_PARSONS: ParsonsItem[] = [
	{ id: "s2", text: "Acquire mutex_B after mutex_A", orderIndex: 1 },
	{ id: "s1", text: "Acquire mutex_A first", orderIndex: 0 },
	{ id: "d1", text: "Spin forever without unlocking", isDistractor: true },
	{ id: "s3", text: "Release mutex_B then mutex_A", orderIndex: 2 },
];

async function mountNode(node: React.ReactNode) {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(<InteractionLayersProvider>{node}</InteractionLayersProvider>);
	});
}

async function clickEl(selector: string) {
	const el = document.querySelector<HTMLElement>(selector);
	assert.ok(el, `expected element ${selector}`);
	await act(async () => {
		el.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
	});
}

async function pressKey(selector: string, key: string) {
	const el = document.querySelector<HTMLElement>(selector);
	assert.ok(el, `expected element ${selector}`);
	await act(async () => {
		const ev = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
		Object.assign(ev, { key });
		el.dispatchEvent(ev);
	});
}

describe("ParsonsOrderCard — pure helpers, buttons, keyboard, and evaluation", () => {
	it("pure state helpers move, exclude, and restore items deterministically", () => {
		assert.deepEqual(moveParsonsItem(["s2", "s1", "s3"], "s1", "up"), ["s1", "s2", "s3"]);
		assert.deepEqual(moveParsonsItem(["s1", "s2", "s3"], "s1", "down"), ["s2", "s1", "s3"]);
		const ex = excludeParsonsItem(["s1", "d1", "s2"], [], "d1");
		assert.deepEqual(ex, { sequenceIds: ["s1", "s2"], excludedIds: ["d1"] });
		const res = restoreParsonsItem(ex.sequenceIds, ex.excludedIds, "d1");
		assert.deepEqual(res, { sequenceIds: ["s1", "s2", "d1"], excludedIds: [] });
	});

	it("renders sequence and distractor zones cleanly in SSR", () => {
		const html = renderToStaticMarkup(
			<ParsonsOrderCard items={SAMPLE_PARSONS} statement="Order the deadlock-free lock protocol." />,
		);
		assert.ok(html.includes('data-testid="parsons-order-card"'));
		assert.ok(html.includes('data-testid="parsons-sequence-zone"'));
		assert.ok(html.includes('data-testid="parsons-distractor-zone"'));
		assert.ok(html.includes("Order the deadlock-free lock protocol."));
		assert.ok(html.includes("Acquire mutex_A first"));
	});

	it("supports Up/Down buttons, keyboard reordering & distractor exclusion, and evaluates via evaluateParsonsSubmission", async () => {
		const submissions: ParsonsSubmissionPayload[] = [];
		await mountNode(
			<ParsonsOrderCard
				items={SAMPLE_PARSONS}
				onSubmit={(payload) => submissions.push(payload)}
			/>,
		);

		// Initial order: [s2, s1, d1, s3]
		// Move s1 up using button -> [s1, s2, d1, s3]
		await clickEl('[data-testid="parsons-move-up-s1"]');
		// Move d1 to distractor bin via keyboard Delete -> [s1, s2, s3]
		await pressKey('[data-testid="parsons-step-d1"]', "Delete");
		assert.ok(document.querySelector('[data-testid="parsons-excluded-d1"]'));

		// Restore d1 via button, then exclude again via button
		await clickEl('[data-testid="parsons-restore-d1"]');
		assert.equal(document.querySelector('[data-testid="parsons-excluded-d1"]'), null);
		await clickEl('[data-testid="parsons-exclude-d1"]');
		assert.ok(document.querySelector('[data-testid="parsons-excluded-d1"]'));

		// Submit -> exact match [s1, s2, s3] with d1 rejected
		await clickEl('[data-testid="parsons-submit-btn"]');
		assert.equal(submissions.length, 1);
		assert.deepEqual(submissions[0]!.submittedOrder, ["s1", "s2", "s3"]);
		assert.deepEqual(submissions[0]!.excludedIds, ["d1"]);
		assert.equal(submissions[0]!.evaluation.passed, true);
		assert.equal(submissions[0]!.evaluation.distractorsRejected, true);
		assert.ok(document.querySelector('[data-testid="parsons-evaluation-feedback"]')?.textContent?.includes("100%"));
	});

	it("suppresses instant accuracy/correctness feedback when examMode is enabled", async () => {
		const submissions: ParsonsSubmissionPayload[] = [];
		await mountNode(
			<ParsonsOrderCard
				items={SAMPLE_PARSONS}
				examMode={true}
				onSubmit={(payload) => submissions.push(payload)}
			/>,
		);
		await clickEl('[data-testid="parsons-submit-btn"]');
		assert.equal(submissions.length, 1);
		assert.equal(document.querySelector('[data-testid="parsons-evaluation-feedback"]'), null);
		assert.ok(document.querySelector('[data-testid="parsons-exam-recorded"]'));
	});
});

describe("ExamSimulationBar — countdown, R0-R5 shield notice, and post-submission stats", () => {
	it("formats countdowns and computes per-item timing summaries accurately", () => {
		assert.equal(formatExamCountdown(90_000), "01:30");
		assert.equal(formatExamCountdown(3_665_000), "1:01:05");
		const summary = computeExamTimingSummary(
			[
				{ id: "p1", label: "Problem 1", elapsedMs: 120_000 },
				{ id: "p2", label: "Problem 2", elapsedMs: 60_000 },
			],
			180_000,
			150_000,
		);
		assert.equal(summary.overBudget, true);
		assert.equal(summary.averageMsPerItem, 90_000);
	});

	it("renders active countdown bar and switches to time allocation breakdown on submit", () => {
		const activeHtml = renderToStaticMarkup(
			<ExamSimulationBar
				active={true}
				submitted={false}
				durationMinutes={30}
				startedAtMs={1_000_000}
				nowMs={1_120_000}
			/>,
		);
		assert.ok(activeHtml.includes('data-testid="exam-simulation-bar"'));
		assert.ok(activeHtml.includes("28:00"));
		assert.ok(activeHtml.includes('data-testid="exam-restrictions-badge"'));

		const summaryHtml = renderToStaticMarkup(
			<ExamSimulationBar
				active={true}
				submitted={true}
				durationMinutes={30}
				startedAtMs={1_000_000}
				nowMs={1_180_000}
				itemTimings={[
					{ id: "q1", label: "Eigenvalue check", elapsedMs: 60_000 },
					{ id: "q2", label: "SVD proof", elapsedMs: 120_000 },
				]}
			/>,
		);
		assert.ok(summaryHtml.includes('data-testid="exam-summary-panel"'));
		assert.ok(summaryHtml.includes("03:00 / 30:00"));
		assert.ok(summaryHtml.includes("Eigenvalue check"));
		assert.ok(summaryHtml.includes("SVD proof"));
	});
});

describe("SidecarPromoteCard — candidate extraction and selective promotion", () => {
	const candidates: SidecarPromoteCandidate[] = [
		{
			canonicalKey: "lock_order_invariant",
			name: "Lock Ordering Invariant",
			statement: "Acquiring locks in a fixed total order prevents circular wait deadlocks.",
			kliType: "principle",
		},
		{
			canonicalKey: "trylock_backoff",
			name: "Try-Lock Backoff",
			statement: "Releasing held locks on trylock failure avoids hold-and-wait cycles.",
			kliType: "procedure",
		},
	];

	it("extracts candidates from tool-promote_session_candidates view parts", () => {
		const viewMsgs: LhViewMessage[] = [
			{
				id: "a1",
				role: "assistant",
				parts: [
					{
						type: "tool-promote_session_candidates",
						state: "output-available",
						toolCallId: "call_prom_1",
						input: { candidates },
						output: { ok: true, pendingConfirmation: true, candidates },
					},
				],
			},
		];
		const extracted = extractPromoteCandidatesFromMessages(viewMsgs);
		assert.equal(extracted.length, 2);
		assert.equal(extracted[0]!.canonicalKey, "lock_order_invariant");
	});

	it("allows unchecking candidates and promotes only checked items, or keeps session local", async () => {
		const promotedBatches: SidecarPromoteCandidate[][] = [];
		await mountNode(
			<SidecarPromoteCard
				chatId="c_sidecar_1"
				sessionKind="code_defense"
				candidates={candidates}
				onPromote={(sel) => {
					promotedBatches.push(sel);
				}}
			/>,
		);

		await clickEl('[data-testid="sidecar-candidate-check-trylock_backoff"]');
		await clickEl('[data-testid="sidecar-promote-confirm"]');
		assert.equal(promotedBatches.length, 1);
		assert.equal(promotedBatches[0]!.length, 1);
		assert.equal(promotedBatches[0]![0]!.canonicalKey, "lock_order_invariant");
		assert.ok(document.querySelector('[data-testid="sidecar-promote-resolved"]'));
	});
});

describe("Chat integration — Parsons dock, SidecarPromoteCard, and ExamSimulationBar", () => {
	function wrapChat(node: React.ReactNode, chatId: string) {
		const router = {
			bfcacheId: "fixture",
			back() {},
			forward() {},
			refresh() {},
			hmrRefresh() {},
			push() {},
			replace() {},
			async prefetch() {},
		};
		return (
			<AppRouterContext.Provider value={router}>
				<PathnameContext.Provider value={`/chat/${chatId}`}>
					<ServerEventsProvider connect={() => ({ close() {}, onOpen() {}, onEvent() {} })}>
						<PluginsProvider>
							<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
								<SidebarProvider>
									<ActivityProvider>
										<InteractionLayersProvider>
											<SettingsDialogProvider>{node}</SettingsDialogProvider>
										</InteractionLayersProvider>
									</ActivityProvider>
								</SidebarProvider>
							</AppearanceProvider>
						</PluginsProvider>
					</ServerEventsProvider>
				</PathnameContext.Provider>
			</AppRouterContext.Provider>
		);
	}

	it("renders ParsonsOrderCard in dock for active Q4 problem and SidecarPromoteCard for sidecar candidates", () => {
		const parsonsMessages = [
			{
				id: "a1",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_prob_q4",
						name: "problem",
						arguments: {
							statement: "Order the mutex acquisition steps.",
							questionKind: "Q4",
							parsonsItems: SAMPLE_PARSONS,
						},
					},
				],
			},
			{
				id: "r1",
				role: "toolResult",
				toolCallId: "call_prob_q4",
				toolName: "problem",
				content: [{ type: "text", text: "Problem posed" }],
				details: null,
				isError: false,
			},
		] as unknown as LhMessage[];

		const parsonsHtml = renderToStaticMarkup(
			wrapChat(
				<Chat
					chatId="chat_q4"
					title="Practice Q4"
					kind="practice"
					initialMessages={parsonsMessages}
					initialConfigured
				/>,
				"chat_q4",
			),
		);
		assert.ok(parsonsHtml.includes('data-testid="parsons-order-card"'));
		assert.ok(parsonsHtml.includes('data-testid="session-overflow-trigger"'));

		const sidecarMessages = [
			{
				id: "a2",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_prom_2",
						name: "promote_session_candidates",
						arguments: {
							candidates: [
								{
									canonicalKey: "lock_order_invariant",
									name: "Lock Ordering Invariant",
									statement: "Fixed lock order prevents circular wait.",
								},
							],
						},
					},
				],
			},
			{
				id: "r2",
				role: "toolResult",
				toolCallId: "call_prom_2",
				toolName: "promote_session_candidates",
				content: [{ type: "text", text: "Proposed 1 candidate" }],
				details: {
					ok: true,
					pendingConfirmation: true,
					candidates: [
						{
							canonicalKey: "lock_order_invariant",
							name: "Lock Ordering Invariant",
							statement: "Fixed lock order prevents circular wait.",
						},
					],
				},
				isError: false,
			},
		] as unknown as LhMessage[];

		const sidecarHtml = renderToStaticMarkup(
			wrapChat(
				<Chat
					chatId="chat_sidecar"
					title="Code Defense: raft-kv"
					kind="code_defense"
					initialMessages={sidecarMessages}
					initialConfigured
				/>,
				"chat_sidecar",
			),
		);
		assert.ok(sidecarHtml.includes('data-testid="sidecar-promote-card"'));
		assert.ok(sidecarHtml.includes("Lock Ordering Invariant"));
	});

	it("toggles closed-book exam mode in Chat, shielding AnsweredCard until exam submission", async () => {
		globalThis.fetch = async (input) => {
			const url = String(input);
			if (url.includes("/api/chats/") && url.endsWith("/stream")) {
				return new Response("", { status: 200 });
			}
			if (url.includes("/api/models")) {
				return Response.json({ providers: [], models: [], slots: { strong: null, cheap: null, vision: null } });
			}
			if (url.includes("/api/jobs")) {
				return Response.json({ jobs: [] });
			}
			if (url.includes("/side-chats")) {
				return Response.json({ threads: [], answering: [] });
			}
			if (url.includes("/api/plugins")) {
				return Response.json({ plugins: [] });
			}
			return Response.json({});
		};

		const answeredMessages = [
			{
				id: "a1",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_q1",
						name: "quiz",
						arguments: {
							type: "check",
							nodeId: "n1",
							question: "Which invariant prevents deadlock?",
							options: [
								{ label: "Total lock order", value: "order" },
								{ label: "Random sleep", value: "sleep" },
							],
							correctAnswer: "order",
							explanation: "Total order breaks circular wait.",
						},
					},
				],
			},
			{
				id: "r1",
				role: "toolResult",
				toolCallId: "call_q1",
				toolName: "quiz",
				content: [{ type: "text", text: "Total lock order" }],
				details: {
					kind: "quiz",
					questionText: "Which invariant prevents deadlock?",
					options: [
						{ index: 1, label: "Total lock order" },
						{ index: 2, label: "Random sleep" },
					],
					answers: [{ index: 1, label: "Total lock order", value: "order" }],
					correct: true,
					correctIndices: [1],
					dontKnow: false,
					answeredAt: "2026-12-07T00:00:00.000Z",
				},
				isError: false,
			},
		] as unknown as LhMessage[];

		await mountNode(
			wrapChat(
				<Chat
					chatId="chat_exam"
					title="Exam Prep"
					kind="teach"
					initialMessages={answeredMessages}
					initialConfigured
				/>,
				"chat_exam",
			),
		);

		assert.ok(document.querySelector('[data-testid="answered-card"]'));
		assert.equal(document.querySelector('[data-testid="exam-simulation-bar"]'), null);

		await clickEl('[data-testid="session-overflow-trigger"]');
		await clickEl('[data-testid="exam-simulation-toggle"]');
		assert.ok(document.querySelector('[data-testid="exam-simulation-active-chip"]'));
		assert.ok(document.querySelector('[data-testid="exam-simulation-bar"]'));
		assert.ok(document.querySelector('[data-testid="exam-dock-shield"]'));
		assert.equal(document.querySelector('[data-testid="answered-card"]'), null);
		assert.ok(document.querySelector('[data-testid="exam-recorded-answer"]'));

		await clickEl('[data-testid="exam-submit-btn"]');
		assert.ok(document.querySelector('[data-testid="exam-summary-panel"]'));
		assert.ok(document.querySelector('[data-testid="answered-card"]'), "explanations unlock after submission");
	});
});
