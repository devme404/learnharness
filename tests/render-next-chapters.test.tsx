import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
const storageMap = new Map<string, string>();
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	HTMLButtonElement: dom.window.HTMLButtonElement,
	CustomEvent: dom.window.CustomEvent,
	localStorage: {
		getItem: (key: string) => storageMap.get(key) ?? null,
		setItem: (key: string, value: string) => {
			storageMap.set(key, value);
		},
		removeItem: (key: string) => {
			storageMap.delete(key);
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
		takeRecords() {
			return [];
		}
	},
	getComputedStyle: () => ({
		paddingLeft: "0px",
		paddingRight: "0px",
		overflow: "visible",
		overflowX: "visible",
		overflowY: "visible",
		getPropertyValue: () => "",
	}),
	IS_REACT_ACT_ENVIRONMENT: true,
	requestAnimationFrame: (callback: FrameRequestCallback) =>
		setTimeout(() => callback(performance.now()), 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
});

const { renderToStaticMarkup } = await import("react-dom/server");
const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { TodayQueueHome } = await import("../components/harness/today-queue-home.tsx");
const { NextChapters } = await import("../components/harness/today/NextChapters.tsx");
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

function queueWithNextChapters(overrides: Partial<TodayQueueData> = {}): TodayQueueData {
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
		courseTitles: { ee201: "Signals & Systems" },
		nextChapters: [
			{
				courseId: "ee201",
				chapterId: "ch_fourier",
				order: 2,
				title: "Fourier Transform",
			},
		],
		...overrides,
	};
}

describe("Today next chapters", () => {
	it("renders a compact collapsed summary bar for outline-only next chapters", () => {
		const html = renderToStaticMarkup(
			<TodayQueueHome queue={queueWithNextChapters()} />,
		);
		const parsed = parseHTML(`<html><body>${html}</body></html>`);
		const section = parsed.document.querySelector('[data-testid="today-next-chapters"]');
		assert.ok(section, "next chapters section renders with no queue items");
		assert.ok(section.textContent?.includes("Next chapters (1)"));
		assert.ok(section.textContent?.includes("Automatic prep on"));
		assert.ok(!section.textContent?.includes("Fourier Transform"));
		assert.ok(!section.textContent?.includes("Strong model"));
		const toggle = section.querySelector(
			'[data-testid="today-next-chapters-toggle"]',
		);
		assert.ok(toggle);
		assert.equal(toggle.getAttribute("aria-expanded"), "false");
	});

	it("expands to compact prepare links for outline-only next chapters even when there are no tasks", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					ok: true,
					status: {
						enabled: true,
						running: false,
						lookahead: 2,
						chapters: [],
						failures: [],
					},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as typeof fetch;

		host = dom.document.createElement("div") as unknown as HTMLDivElement;
		dom.document.body.appendChild(host);
		root = createRoot(host);
		await act(async () => {
			root!.render(
				<NextChapters
					chapters={[
						{
							courseId: "ee201",
							chapterId: "ch_fourier",
							order: 2,
							title: "Fourier Transform",
						},
					]}
					courseName={() => "Signals & Systems"}
				/>,
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
		});

		const section = host.querySelector('[data-testid="today-next-chapters"]');
		assert.ok(section);
		assert.ok(section.textContent?.includes("Next chapters (1)"));
		assert.ok(!section.textContent?.includes("Fourier Transform"));

		const toggle = section.querySelector<HTMLButtonElement>(
			'[data-testid="today-next-chapters-toggle"]',
		);
		assert.ok(toggle);
		await act(async () => {
			toggle.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
		});

		assert.equal(toggle.getAttribute("aria-expanded"), "true");
		assert.ok(section.textContent?.includes("Fourier Transform"));
		assert.ok(section.textContent?.includes("Signals & Systems"));
		assert.match(section.textContent ?? "", /Materialize.*before they can be scheduled/i);
		const link = section.querySelector<HTMLAnchorElement>(
			'[data-testid="today-next-chapter-link-ch_fourier"]',
		);
		assert.equal(link?.textContent?.trim(), "Prepare concepts");
		assert.equal(
			link?.getAttribute("href"),
			"/courses?course=ee201&chapter=ch_fourier",
		);
	});

	it("omits the section when there is no outline frontier", () => {
		const html = renderToStaticMarkup(
			<TodayQueueHome queue={queueWithNextChapters({ nextChapters: [] })} />,
		);
		assert.ok(!html.includes('data-testid="today-next-chapters"'));
	});
});
