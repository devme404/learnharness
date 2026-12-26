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
	HTMLSelectElement: dom.window.HTMLSelectElement,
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

describe("TodayQueueHome — Code Defense link to /code (no duplicate Projects button)", () => {
	it("omits legacy today-queue-projects button and links Code Defense card to /code", async () => {
		const queueWithDefense: TodayQueueData = {
			...sampleQueue(),
			codeDefenseSummary: {
				pendingHotspots: 2,
				recentSnapshots: 1,
				projects: [{ projectId: "proj_dtudy_1", name: "Dtudy Workspace", pendingHotspots: 2 }],
				message: "2 hotspot(s) ready for oral defense.",
			},
		};
		const html = renderToStaticMarkup(<TodayQueueHome queue={queueWithDefense} />);
		assert.ok(!html.includes('data-testid="today-queue-projects"'));
		assert.ok(html.includes('data-testid="code-defense-entry"'));
		assert.ok(html.includes('href="/code"'));

		let launched = 0;
		await mountNode(
			<TodayQueueHome
				queue={queueWithDefense}
				onStartCodeDefense={() => {
					launched += 1;
				}}
			/>,
		);
		const codeLink = document.querySelector('[data-testid="code-defense-entry"] a[href="/code"]');
		assert.ok(codeLink, "expected Code Lab link to /code inside code-defense-entry");
		await clickEl('[data-testid="start-code-defense"]');
		assert.equal(launched, 1);
	});
});
