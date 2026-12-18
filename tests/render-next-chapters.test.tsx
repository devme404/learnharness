import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
const storageMap = new Map<string, string>();
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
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
const { TodayQueueHome } = await import("../components/harness/today-queue-home.tsx");
type TodayQueueData = import("../components/harness/today-queue-home.tsx").TodayQueueData;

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
	it("renders compact prepare links for outline-only next chapters even when there are no tasks", () => {
		const html = renderToStaticMarkup(
			<TodayQueueHome queue={queueWithNextChapters()} />,
		);
		const parsed = parseHTML(`<html><body>${html}</body></html>`);
		const section = parsed.document.querySelector('[data-testid="today-next-chapters"]');
		assert.ok(section, "next chapters section renders with no queue items");
		assert.ok(section.textContent?.includes("Next chapters"));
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
