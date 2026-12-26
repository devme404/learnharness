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
const { QuickDrillModal, computeDrillSessionStats } = await import(
	"../components/harness/quick-drill-modal.tsx"
);
const { ReadingSummaryDrawer } = await import("../components/harness/reading-summary-drawer.tsx");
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
type CompiledDrillItem = import("../src/core").CompiledDrillItem;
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

const SEEDED_DRILLS: CompiledDrillItem[] = [
	{
		drillId: "drill_1",
		nodeId: "n_os_1",
		courseId: "cs162",
		questionType: "recall_mcq",
		prompt: "Which condition breaks circular wait in lock acquisition?",
		options: [
			{ id: "opt_order", label: "Global total ordering of locks" },
			{ id: "opt_spin", label: "Busy-waiting on trylock" },
		],
		correctAnswer: "opt_order",
		expectedTimeLimitMs: 15_000,
		verifiedBy: "manual",
		createdAt: "2026-12-07T00:00:00.000Z",
	},
	{
		drillId: "drill_2",
		nodeId: "n_os_2",
		courseId: "cs162",
		questionType: "short_answer",
		prompt: "Name the register that translates virtual to physical pages with a TLB.",
		correctAnswer: "CR3",
		verifiedBy: "manual",
		createdAt: "2026-12-07T00:00:00.000Z",
	},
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

describe("QuickDrillModal — SSR rendering, stats helper, and interactive drill flow", () => {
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

	it("renders closed, empty, and open seeded drills cleanly", async () => {
		assert.equal(
			renderToStaticMarkup(<QuickDrillModal open={false} onClose={() => {}} />),
			"",
		);

		await mountNode(<QuickDrillModal open={true} onClose={() => {}} initialDrills={[]} />);
		assert.ok(document.body.innerHTML.includes('data-testid="quick-drill-empty"'));

		await act(async () => {
			root?.unmount();
		});
		root = null;
		host?.remove();
		host = null;

		await mountNode(
			<QuickDrillModal
				open={true}
				onClose={() => {}}
				courseId="cs162"
				initialDrills={SEEDED_DRILLS}
			/>,
		);
		const seededHtml = document.body.innerHTML;
		assert.ok(seededHtml.includes('data-testid="quick-drill-modal"'));
		assert.ok(seededHtml.includes("recall_mcq"));
		assert.ok(seededHtml.includes("Global total ordering of locks"));
		assert.ok(seededHtml.includes('data-testid="quick-drill-timer"'));
	});

	it("fetches drills on open, submits answer with confidence, displays feedback, and advances", async () => {
		const postedPayloads: Array<Record<string, unknown>> = [];
		let fetchedUrl = "";
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			if (url.startsWith("/api/drills") && (!init?.method || init.method === "GET")) {
				fetchedUrl = url;
				return Response.json({ drills: SEEDED_DRILLS, total: SEEDED_DRILLS.length });
			}
			if (url === "/api/drills" && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as Record<string, unknown>;
				postedPayloads.push(body);
				return Response.json({
					ok: true,
					drillId: body.drillId,
					correct: true,
					expectedAnswer: body.drillId === "drill_1" ? "opt_order" : "CR3",
					latencyMs: body.latencyMs,
				});
			}
			return Response.json({});
		};

		await mountNode(<QuickDrillModal open={true} onClose={() => {}} courseId="cs162" />);
		assert.equal(fetchedUrl, "/api/drills?courseId=cs162");
		assert.ok(document.querySelector('[data-testid="quick-drill-option-opt_order"]'));

		await clickEl('[data-testid="quick-drill-confidence-5"]');
		await clickEl('[data-testid="quick-drill-option-opt_order"]');

		assert.equal(postedPayloads.length, 1);
		assert.equal(postedPayloads[0]!.drillId, "drill_1");
		assert.equal(postedPayloads[0]!.answer, "opt_order");
		assert.equal(postedPayloads[0]!.confidence, 1);
		assert.equal(typeof postedPayloads[0]!.latencyMs, "number");

		const feedbackText =
			document.querySelector('[data-testid="quick-drill-feedback"]')?.textContent ?? "";
		assert.ok(feedbackText.includes("Correct"));
		assert.ok(feedbackText.includes("opt_order"));

		await clickEl('[data-testid="quick-drill-next-btn"]');
		assert.ok(document.querySelector('[data-testid="quick-drill-answer-input"]'));
	});

	it("shows ungraded retry feedback without recording attempts, then renders semantic rationale after retry", async () => {
		const postedPayloads: Array<Record<string, unknown>> = [];
		let postCount = 0;
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			if (url === "/api/drills" && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as Record<string, unknown>;
				postedPayloads.push(body);
				postCount += 1;
				if (postCount === 1) {
					return Response.json({
						ok: true,
						drillId: body.drillId,
						graded: false,
						ungraded: true,
						correct: null,
						expectedAnswer: "",
						rationale: "Model uncertain about this answer.",
						latencyMs: body.latencyMs,
						retry: true,
						reason: "uncertain",
					});
				}
				return Response.json({
					ok: true,
					drillId: body.drillId,
					graded: true,
					ungraded: false,
					correct: true,
					expectedAnswer: "CR3",
					rationale: "Chinese/English equivalence accepted.",
					matchedConcepts: ["CR3"],
					latencyMs: body.latencyMs,
				});
			}
			return Response.json({});
		};

		await mountNode(
			<QuickDrillModal
				open={true}
				onClose={() => {}}
				initialDrills={[SEEDED_DRILLS[1]!]}
			/>,
		);
		await act(async () => {
			setFieldValue('[data-testid="quick-drill-answer-input"]', "CR3 (maybe)");
		});
		await clickEl('[data-testid="quick-drill-submit-btn"]');

		const ungradedFeedback =
			document.querySelector('[data-testid="quick-drill-feedback"]')?.textContent ?? "";
		assert.ok(ungradedFeedback.includes("Ungraded"));
		assert.ok(ungradedFeedback.includes("no evidence"));
		assert.ok(ungradedFeedback.includes("Model uncertain"));
		assert.ok(document.querySelector('[data-testid="quick-drill-retry-btn"]'));
		assert.equal(document.querySelector('[data-testid="quick-drill-next-btn"]'), null);

		await clickEl('[data-testid="quick-drill-retry-btn"]');
		assert.equal(document.querySelector('[data-testid="quick-drill-feedback"]'), null);
		await act(async () => {
			setFieldValue('[data-testid="quick-drill-answer-input"]', "CR3");
		});
		await clickEl('[data-testid="quick-drill-submit-btn"]');
		const gradedFeedback =
			document.querySelector('[data-testid="quick-drill-feedback"]')?.textContent ?? "";
		assert.ok(gradedFeedback.includes("Correct"));
		assert.ok(gradedFeedback.includes("Chinese/English equivalence accepted."));
		assert.ok(document.querySelector('[data-testid="quick-drill-next-btn"]'));
		assert.equal(postedPayloads.length, 2);
		assert.equal(postedPayloads[0]!.answer, "CR3 (maybe)");
		assert.equal(postedPayloads[1]!.answer, "CR3");
	});
});

describe("ReadingSummaryDrawer — rendering and submission flow", () => {
	it("renders closed and open states cleanly", async () => {
		assert.equal(
			renderToStaticMarkup(<ReadingSummaryDrawer open={false} onClose={() => {}} />),
			"",
		);

		await mountNode(
			<ReadingSummaryDrawer
				open={true}
				onClose={() => {}}
				chatId="chat_teach_1"
				defaultNodeIds={["n_1", "n_2"]}
				defaultCourseId="cs162"
			/>,
		);
		const openHtml = document.body.innerHTML;
		assert.ok(openHtml.includes('data-testid="reading-summary-drawer"'));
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
			<ReadingSummaryDrawer
				open={true}
				onClose={() => {}}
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
