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
	IntersectionObserver: (globalThis as Record<string, unknown>).IntersectionObserver,
	getComputedStyle: (globalThis as Record<string, unknown>).getComputedStyle,
});

const { installHostDialogShims } = await import("./helpers/dialog-dom-shims.ts");
installHostDialogShims(dom);

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { renderToStaticMarkup } = await import("react-dom/server");
const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
const { computeDrillSessionStats } = await import(
	"../components/harness/drill-session-stats.ts"
);
const { ReadingSummaryForm } = await import("../components/harness/reading-summary-form.tsx");
const { SidecarPromoteCard } = await import("../components/harness/sidecar-promote-card.tsx");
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

function setFieldValue(selector: string, value: string) {
	const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
	assert.ok(el, `expected field ${selector}`);
	const proto =
		el.tagName === "TEXTAREA"
			? dom.window.HTMLTextAreaElement.prototype
			: dom.window.HTMLInputElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
	setter.call(el, value);
	el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	el.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
}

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

describe("Drill session stats — computeDrillSessionStats", () => {
	it("computes session accuracy, streak, and median latency cleanly", () => {
		assert.deepEqual(computeDrillSessionStats([]), {
			answered: 0,
			correctCount: 0,
			streak: 0,
			accuracyPct: null,
			medianLatencyMs: null,
		});
		const stats = computeDrillSessionStats([
			{ drillId: "d1", correct: false, latencyMs: 500 },
			{ drillId: "d2", correct: true, latencyMs: 200 },
			{ drillId: "d3", correct: true, latencyMs: 300 },
		]);
		assert.equal(stats.answered, 3);
		assert.equal(stats.correctCount, 2);
		assert.equal(stats.streak, 2);
		assert.equal(stats.accuracyPct, 67);
		assert.equal(stats.medianLatencyMs, 300);
	});
});

describe("ReadingSummaryForm — rendering and submission flow", () => {
	it("renders summary, key points, confidence, and default node IDs", async () => {
		await mountNode(
			<ReadingSummaryForm
				chatId="chat_teach_1"
				defaultNodeIds={["n_1", "n_2"]}
				defaultCourseId="cs162"
			/>,
		);
		const openHtml = document.body.innerHTML;
		assert.ok(openHtml.includes('data-testid="reading-summary-input"'));
		assert.ok(openHtml.includes('data-testid="reading-summary-keypoints-input"'));
		assert.ok(openHtml.includes('data-testid="reading-summary-confidence-3"'));
		assert.ok(openHtml.includes("n_1, n_2"));
	});

	it("submits summary prose, key points, and confidence to POST /api/reading/summarize and renders errors", async () => {
		let shouldFail = false;
		const submitted: Array<Record<string, unknown>> = [];
		globalThis.fetch = async (input, init) => {
			if (String(input) === "/api/reading/summarize" && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as Record<string, unknown>;
				submitted.push(body);
				if (shouldFail) {
					return Response.json({ error: "At least one nodeId is required" }, { status: 400 });
				}
				return Response.json({
					ok: true,
					recordedEvents: 2,
					nodeIds: ["n_1", "n_2"],
					courseId: "cs162",
					summaryLength: 42,
					recordedAt: "2026-12-08T00:00:00.000Z",
				});
			}
			return Response.json({});
		};

		await mountNode(
			<ReadingSummaryForm
				chatId="chat_teach_1"
				defaultNodeIds={["n_1", "n_2"]}
				defaultCourseId="cs162"
			/>,
		);

		await act(async () => {
			setFieldValue(
				'[data-testid="reading-summary-input"]',
				"Total lock ordering eliminates circular wait.",
			);
			setFieldValue('[data-testid="reading-summary-keypoints-input"]', "total order, deadlock");
		});
		await clickEl('[data-testid="reading-summary-confidence-4"]');

		shouldFail = true;
		await act(async () => {
			const form = document.querySelector("form")!;
			form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
		});
		assert.ok(
			document
				.querySelector('[data-testid="reading-summary-error"]')
				?.textContent?.includes("At least one nodeId is required"),
		);

		shouldFail = false;
		await act(async () => {
			const form = document.querySelector("form")!;
			form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
		});
		assert.equal(submitted.length, 2);
		assert.deepEqual(submitted[1]!.keyPoints, ["total order", "deadlock"]);
		assert.deepEqual(submitted[1]!.nodeIds, ["n_1", "n_2"]);
		assert.equal(submitted[1]!.confidence, 0.75);
		assert.ok(
			document
				.querySelector('[data-testid="reading-summary-feedback"]')
				?.textContent?.includes("Summary Recorded"),
		);
	});
});

describe("SidecarPromoteCard and Chat wiring — SSR and error handling", () => {
	const candidates: SidecarPromoteCandidate[] = [
		{
			canonicalKey: "lock_order_invariant",
			name: "Lock Ordering Invariant",
			statement: "Acquiring locks in a fixed total order prevents circular wait deadlocks.",
			kliType: "principle",
		},
	];

	it("renders SidecarPromoteCard in renderToStaticMarkup and keeps unresolved when onPromote throws", async () => {
		const html = renderToStaticMarkup(
			<SidecarPromoteCard
				chatId="chat_sc_1"
				sessionKind="free_explore"
				candidates={candidates}
			/>,
		);
		assert.ok(html.includes('data-testid="sidecar-promote-card"'));
		assert.ok(html.includes("Free Explore"));
		assert.ok(html.includes("Lock Ordering Invariant"));

		await mountNode(
			<SidecarPromoteCard
				chatId="chat_sc_1"
				sessionKind="code_defense"
				candidates={candidates}
				onPromote={async () => {
					throw new Error("Promote failed on server");
				}}
			/>,
		);

		await clickEl('[data-testid="sidecar-promote-confirm"]');
		assert.equal(document.querySelector('[data-testid="sidecar-promote-resolved"]'), null);
		assert.ok(
			document
				.querySelector('[data-testid="sidecar-promote-card"]')
				?.textContent?.includes("Promote failed on server"),
		);
	});

	it("keeps standalone Recall out of the session header and posts SidecarPromoteCard to /api/graph/promote", async () => {
		const teachHtml = renderToStaticMarkup(
			wrapChat(
				<Chat
					chatId="chat_teach_rs"
					title="OS Deadlocks"
					kind="teach"
					initialMessages={[]}
					initialConfigured
				/>,
				"chat_teach_rs",
			),
		);
		assert.equal(teachHtml.includes('data-testid="reading-summary-toggle"'), false);

		const practiceHtml = renderToStaticMarkup(
			wrapChat(
				<Chat
					chatId="chat_prac_rs"
					title="Practice"
					kind="practice"
					initialMessages={[]}
					initialConfigured
				/>,
				"chat_prac_rs",
			),
		);
		assert.equal(practiceHtml.includes('data-testid="reading-summary-toggle"'), false);
		assert.ok(teachHtml.includes('data-testid="session-overflow-trigger"'));

		const promoteBodies: Array<Record<string, unknown>> = [];
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			if (url === "/api/graph/promote" && init?.method === "POST") {
				promoteBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
				return Response.json({ error: "Simulated promote failure" }, { status: 400 });
			}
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

		const sidecarMessages = [
			{
				id: "a1",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_prom_chat",
						name: "promote_session_candidates",
						arguments: { candidates },
					},
				],
			},
			{
				id: "r1",
				role: "toolResult",
				toolCallId: "call_prom_chat",
				toolName: "promote_session_candidates",
				content: [{ type: "text", text: "Proposed 1 candidate" }],
				details: { ok: true, pendingConfirmation: true, candidates },
				isError: false,
			},
		] as unknown as LhMessage[];

		await mountNode(
			wrapChat(
				<Chat
					chatId="chat_sc_wire"
					title="Code Defense: kv"
					kind="code_defense"
					initialMessages={sidecarMessages}
					initialConfigured
				/>,
				"chat_sc_wire",
			),
		);

		assert.equal(document.querySelector('[data-testid="reading-summary-toggle"]'), null);
		await clickEl('[data-testid="sidecar-promote-confirm"]');
		assert.equal(promoteBodies.length, 1);
		assert.equal(promoteBodies[0]!.chatId, "chat_sc_wire");
		assert.equal(promoteBodies[0]!.sessionKind, "code_defense");
		assert.equal(document.querySelector('[data-testid="sidecar-promote-resolved"]'), null);
		assert.ok(
			document
				.querySelector('[data-testid="sidecar-promote-card"]')
				?.textContent?.includes("Simulated promote failure"),
		);
	});
});

describe("ReadingSummaryForm — evaluation display", () => {
	it("renders LLM Evaluation badge, coveredPoints, missedPoints, and followUpPrompt", async () => {
		globalThis.fetch = async (input, init) => {
			if (String(input) === "/api/reading/summarize" && init?.method === "POST") {
				return Response.json({
					ok: true,
					recordedEvents: 1,
					nodeIds: ["n_conv"],
					summaryLength: 68,
					recordedAt: "2026-12-08T00:00:00.000Z",
					evaluation: {
						mode: "llm",
						coveredPoints: ["Convolution commutes with LTI impulse response"],
						missedPoints: ["BIBO stability requires absolute integrability"],
						followUpPrompt: "When is an LTI system BIBO stable in terms of h(t)?",
					},
				});
			}
			return Response.json({});
		};

		await mountNode(<ReadingSummaryForm defaultNodeIds={["n_conv"]} defaultCourseId="ee201" />);
		await act(async () => {
			setFieldValue(
				'[data-testid="reading-summary-input"]',
				"An LTI system output equals the convolution of input with impulse response.",
			);
		});
		await act(async () => {
			document.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
		});

		assert.ok(document.querySelector('[data-testid="reading-summary-evaluation"]')?.textContent?.includes("LLM Evaluation"));
		assert.ok(document.querySelector('[data-testid="reading-summary-covered-points"]')?.textContent?.includes("Convolution commutes with LTI impulse response"));
		assert.ok(document.querySelector('[data-testid="reading-summary-missed-points"]')?.textContent?.includes("BIBO stability requires absolute integrability"));
		assert.ok(document.querySelector('[data-testid="reading-summary-followup-prompt"]')?.textContent?.includes("When is an LTI system BIBO stable in terms of h(t)?"));
	});

	it("renders Deterministic Check badge and omits empty sections cleanly", async () => {
		globalThis.fetch = async (input, init) => {
			if (String(input) === "/api/reading/summarize" && init?.method === "POST") {
				return Response.json({
					ok: true,
					recordedEvents: 1,
					nodeIds: ["n_1"],
					summaryLength: 30,
					recordedAt: "2026-12-08T00:00:00.000Z",
					evaluation: {
						mode: "deterministic",
						coveredPoints: ["total order"],
						missedPoints: [],
						followUpPrompt: null,
					},
				});
			}
			return Response.json({});
		};

		await mountNode(<ReadingSummaryForm defaultNodeIds={["n_1"]} />);
		await act(async () => {
			setFieldValue('[data-testid="reading-summary-input"]', "Total order breaks circular wait.");
		});
		await act(async () => {
			document.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
		});

		assert.ok(document.querySelector('[data-testid="reading-summary-evaluation"]')?.textContent?.includes("Deterministic Check"));
		assert.ok(document.querySelector('[data-testid="reading-summary-covered-points"]'));
		assert.equal(document.querySelector('[data-testid="reading-summary-missed-points"]'), null);
		assert.equal(document.querySelector('[data-testid="reading-summary-followup-prompt"]'), null);
	});
});
