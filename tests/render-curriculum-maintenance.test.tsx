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
Object.defineProperty(dom.window.HTMLTextAreaElement.prototype, "defaultValue", {
	configurable: true,
	get() {
		return this.textContent;
	},
	set(text) {
		this.textContent = text;
	},
});
dom.window.HTMLElement.prototype.focus = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	HTMLInputElement: dom.window.HTMLInputElement,
	HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
	CustomEvent: dom.window.CustomEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
});

const { installHostDialogShims } = await import("./helpers/dialog-dom-shims.ts");
installHostDialogShims(dom);

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { renderToStaticMarkup } = await import("react-dom/server");
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { MaintenancePanelDrawer } = await import("../components/harness/maintenance-panel-drawer.tsx");
type MaintenanceStatusData = import("../components/harness/maintenance-panel-drawer.tsx").MaintenanceStatusData;
const { TodayQueueHome } = await import("../components/harness/today-queue-home.tsx");
type TodayQueueData = import("../components/harness/today-queue-home.tsx").TodayQueueData;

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

function sampleMaintenanceStatus(): MaintenanceStatusData {
	return {
		config: {
			nightWindowEnabled: true,
			startHour: 1,
			endHour: 5,
		},
		runningKind: null,
		lastRuns: {
			consolidation_batch: {
				at: "2026-12-08T01:15:00.000Z",
				ok: true,
				summary: { updatedNodes: 14 },
			},
			llama_embed_batch: {
				at: "2026-12-08T01:10:00.000Z",
				ok: false,
				error: "llama-server unreachable",
			},
		},
		drillCount: 42,
		unmaterializedChapters: 3,
		llamaConfigured: true,
	};
}

function sampleQueue(): TodayQueueData {
	return {
		items: [],
		totalMinutes: 0,
		budgetMinutes: 60,
		remainingMinutes: 60,
		energyLevel: 0.7,
		blockedByConstraints: [],
		outerFringeCount: 0,
		skippedNodeIds: [],
		triageProposal: null,
		externalSyncPrompt: null,
		codeDefenseSummary: {
			pendingHotspots: 0,
			recentSnapshots: 0,
			projects: [],
			message: null,
		},
		horizonFeasible: true,
		milestoneForecasts: [],
	};
}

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

describe("MaintenancePanelDrawer — SSR & interactions", () => {
	it("returns empty markup when closed and renders night window, metrics, and task cards when open", async () => {
		assert.equal(
			renderToStaticMarkup(<MaintenancePanelDrawer open={false} onClose={() => {}} />),
			"",
		);

		await mountNode(
			<MaintenancePanelDrawer open={true} onClose={() => {}} initialStatus={sampleMaintenanceStatus()} />,
		);
		const html = document.body.innerHTML;
		assert.ok(html.includes('data-testid="maintenance-panel-drawer"'));
		assert.ok(html.includes('data-testid="maintenance-drill-count"'));
		assert.ok(html.includes(">42<"));
		assert.ok(html.includes(">3<"));
		assert.ok(html.includes("Connected"));
		assert.ok(html.includes("Night Consolidation"));
		assert.ok(html.includes("Local Embedding (/data/llama.cpp)"));
		assert.ok(html.includes("Reconcile Epistemic Sync"));
		assert.ok(html.includes("v1 Data Migration"));
		assert.ok(html.includes("llama-server unreachable"));
		assert.ok(html.includes("2026-12-08 01:15:00Z"));
		const summaryEl = document.querySelector(
			'[data-testid="maintenance-summary-consolidation_batch"]',
		);
		assert.ok(summaryEl);
		assert.ok(summaryEl.textContent?.includes("Updated nodes:"));
		assert.ok(summaryEl.textContent?.includes("14"));
		assert.equal(summaryEl.textContent?.includes("{"), false);
	});

	it("renders compact scalar summary stats directly without raw JSON or nested payloads", async () => {
		const status = sampleMaintenanceStatus();
		status.lastRuns = {
			consolidation_batch: {
				at: "2026-12-08T01:15:00.000Z",
				ok: true,
				summary: {
					sccCliqueCount: 2,
					crossCourseCandidateCount: 0,
					crossCourseCandidateDiscoverySkipped: true,
					appliedCrossEdgeCount: 1,
					indexReady: true,
					legacyNested: [{ secret: "SYNTHETIC_NESTED" }],
				},
			},
			drill_precompile: {
				at: "2026-12-08T01:20:00.000Z",
				ok: true,
				summary: {
					attempted: 4,
					acceptedCount: 3,
					rejectedCount: 1,
					appendedCount: 2,
				},
			},
		};
		await mountNode(
			<MaintenancePanelDrawer open={true} onClose={() => {}} initialStatus={status} />,
		);
		const consolidation = document.querySelector(
			'[data-testid="maintenance-summary-consolidation_batch"]',
		);
		assert.ok(consolidation);
		const consolidationText = consolidation.textContent ?? "";
		assert.ok(consolidationText.includes("SCC cliques:"));
		assert.ok(consolidationText.includes("2"));
		assert.ok(consolidationText.includes("Cross-course candidates:"));
		assert.ok(consolidationText.includes("Candidate discovery:"));
		assert.ok(consolidationText.includes("Skipped"));
		assert.ok(consolidationText.includes("Index ready:"));
		assert.ok(consolidationText.includes("Yes"));
		assert.equal(consolidationText.includes("{"), false);
		assert.equal(consolidationText.includes("SYNTHETIC_NESTED"), false);
		const drill = document.querySelector(
			'[data-testid="maintenance-summary-drill_precompile"]',
		);
		assert.ok(drill);
		assert.ok(drill.textContent?.includes("Accepted:"));
		assert.ok(drill.textContent?.includes("3"));
	});

	it("sends explicit summary mode for every built-in panel action without needing full result fields", async () => {
		const calls: Array<{ method: string; body?: Record<string, unknown> }> = [];
		const status = sampleMaintenanceStatus();
		globalThis.fetch = async (input, init) => {
			const method = init?.method ?? "GET";
			if (method === "GET") return Response.json(status);
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			calls.push({ method, body });
			return Response.json({ ok: true, kind: body.kind, result: { compactScalar: 1 } });
		};
		await mountNode(<MaintenancePanelDrawer open={true} onClose={() => {}} />);
		const kinds = [
			"consolidation_batch",
			"llama_embed_batch",
			"drill_precompile",
			"reconcile_epistemic",
			"migrate_v1",
		];
		for (const kind of kinds) {
			await clickEl(`[data-testid="maintenance-run-${kind}"]`);
			await act(async () => {});
		}
		const runCalls = calls.filter((call) => call.body?.action === "run");
		assert.equal(runCalls.length, kinds.length);
		assert.deepEqual(
			runCalls.map((call) => call.body?.kind),
			kinds,
		);
		for (const call of runCalls) {
			assert.equal(call.body?.summary, true);
		}
		assert.equal(document.querySelector('[data-testid="maintenance-error"]'), null);
	});

	it("triggers maintenance run and config update via POST /api/maintenance", async () => {
		const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
		const status = sampleMaintenanceStatus();
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url === "/api/maintenance" && method === "GET") {
				calls.push({ url, method });
				return Response.json(status);
			}
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			calls.push({ url, method, body });
			return Response.json({ ok: true });
		};

		await mountNode(<MaintenancePanelDrawer open={true} onClose={() => {}} />);

		await clickEl('[data-testid="maintenance-run-consolidation_batch"]');
		const runCall = calls.find(
			(c) => c.method === "POST" && c.body?.action === "run",
		);
		assert.ok(runCall);
		assert.equal(runCall.body?.kind, "consolidation_batch");
		assert.equal(runCall.body?.summary, true, "built-in panel uses explicit summary mode");

		await clickEl('[data-testid="maintenance-save-config"]');
		const cfgCall = calls.find(
			(c) => c.method === "POST" && c.body?.action === "update_config",
		);
		assert.ok(cfgCall);
		assert.equal(cfgCall.body?.nightWindowEnabled, true);
		assert.equal(cfgCall.body?.startHour, 1);
		assert.equal(cfgCall.body?.endHour, 5);
	});
});

describe("TodayQueueHome — Focus Brief actions (no duplicate workspace rail buttons)", () => {
	it("omits legacy Curriculum/Quick Drills/Maintenance/Canvas buttons and invokes Focus Brief actions when clicked", async () => {
		const html = renderToStaticMarkup(<TodayQueueHome queue={sampleQueue()} />);
		assert.ok(!html.includes('data-testid="today-queue-curriculum"'));
		assert.ok(!html.includes('data-testid="today-queue-drills"'));
		assert.ok(!html.includes('data-testid="today-queue-maintenance"'));
		assert.ok(!html.includes('data-testid="today-queue-switch-canvas"'));
		assert.ok(html.includes('data-testid="today-queue-adjust-schedule"'));
		assert.ok(html.includes('data-testid="today-queue-free-ask"'));

		let negotiated = 0;
		let asked = 0;
		await mountNode(
			<TodayQueueHome
				queue={sampleQueue()}
				onOpenNegotiate={() => {
					negotiated += 1;
				}}
				onFreeQuestion={() => {
					asked += 1;
				}}
			/>,
		);
		await clickEl('[data-testid="today-queue-adjust-schedule"]');
		await clickEl('[data-testid="today-queue-free-ask"]');
		assert.equal(negotiated, 1);
		assert.equal(asked, 1);
	});
});
