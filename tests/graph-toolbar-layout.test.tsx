/**
 * Graph canvas toolbar layout pins (graph polish):
 * the workspace controls (sidebar toggle, view mode, color lens, folder
 * filter) and the graph actions (search, chains, extract, settings) share
 * one wrapping top rail inside GraphView. Neither group is absolutely
 * positioned against the other, so the pane width after sidebar layout
 * determines wrapping instead of overlapping.
 */
import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { parseHTML } from "linkedom";
import { renderWithInteractionLayers as renderToStaticMarkup } from "./interaction-layer-render.tsx";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { GraphChromeRow } from "../components/graph-view.tsx";
import type { GraphRenderSettings } from "../components/graph-canvas.ts";
import { GraphWorkspace } from "../components/workspace/graph-workspace.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";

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

function renderWorkspaceHtml() {
	return renderToStaticMarkup(
		createElement(
			AppRouterContext.Provider,
			{ value: router as never },
			createElement(
				PathnameContext.Provider,
				{ value: "/graph" },
				createElement(ServerEventsProvider, {
					connect: () => ({ close() {}, onOpen() {}, onEvent() {} }),
					children: createElement(GraphWorkspace, { initialRendering: true, initialConfigured: false }),
				}),
			),
		),
	);
}

describe("graph top toolbar layout", () => {
	it("composes workspace switches and right-side actions in one wrapping toolbar", () => {
		const html = renderWorkspaceHtml();
		const { document } = parseHTML(`<html><body>${html}</body></html>`);
		const toolbar = document.querySelector<HTMLElement>("[data-graph-top-toolbar]");
		assert.ok(toolbar, "toolbar root renders");
		assert.match(toolbar.className, /\bflex-wrap\b/, "groups can wrap onto another line");
		assert.match(toolbar.className, /\bpointer-events-none\b/, "empty rail lets pointer events reach the canvas");
		assert.match(toolbar.className, /\babsolute inset-x-0 top-2\b/, "rail spans the actual graph pane");

		const left = toolbar.querySelector<HTMLElement>('[data-testid="graph-top-left-controls"]');
		assert.ok(left, "workspace controls live inside the shared toolbar");
		assert.doesNotMatch(left.className, /\babsolute\b/, "left controls are flow children, not a competing overlay");
		assert.match(left.className, /\bpointer-events-auto\b/);
		assert.match(left.className, /\blh-no-drag\b/);
		assert.match(left.className, /\bflex-wrap\b/);
		for (const testid of [
			"graph-mode-canvas",
			"graph-mode-table",
			"graph-lens-clusters",
			"graph-lens-memory",
			"graph-lens-frontier",
		]) {
			assert.ok(left.querySelector(`[data-testid="${testid}"]`), `${testid} stays reachable in the shared toolbar`);
		}

		const right = toolbar.querySelector<HTMLElement>("[data-graph-right-chrome]");
		assert.ok(right, "right chrome is inside the same toolbar");
		assert.ok(toolbar.contains(left) && toolbar.contains(right));
		assert.doesNotMatch(right.className, /\babsolute\b/, "right chrome is flow-positioned inside the rail");
		assert.match(right.className, /\bpointer-events-auto\b/);
		assert.match(right.className, /\blh-no-drag\b/);
		assert.match(right.className, /\bml-auto\b/);
		assert.match(right.className, /\bmin-w-0\b/);
		assert.match(right.className, /\bmax-w-\[calc\(/, "right group is capped to the available pane width");
		assert.ok(right.querySelector(".flex-wrap"), "actions row can wrap internally at narrow pane widths");
		assert.ok(right.querySelector('[data-testid="open-chain-table"]'), "chains stays in the actions row");
		assert.ok(right.querySelector('[data-testid="import-notes"]'), "extract stays in the actions row");
	});

	it("keeps search shrinkable and capped inside a populated actions row", () => {
		const html = renderToStaticMarkup(
			createElement(GraphChromeRow, {
				isEmpty: false,
				query: "",
				onQuery: () => {},
				noMatch: false,
				importing: false,
				searchInputRef: { current: null },
				onImportFiles: () => {},
				settings: {} as GraphRenderSettings,
				changeSettings: () => {},
				onOpenChains: () => {},
			}),
		);
		const { document } = parseHTML(`<html><body>${html}</body></html>`);
		const search = document.querySelector<HTMLInputElement>('input[aria-label="Search nodes"]');
		assert.ok(search);
		const wrapper = search.closest<HTMLElement>(".graph-chrome-fade-in");
		assert.ok(wrapper);
		assert.match(wrapper.className, /\bw-56\b/);
		assert.match(wrapper.className, /\bmin-w-0\b/);
		assert.match(wrapper.className, /\bmax-w-full\b/);
		assert.ok(document.querySelector('[data-testid="open-chain-table"]'));
		assert.ok(document.querySelector('[data-testid="import-notes"]'));
		assert.ok(document.querySelector(".lucide-settings"));
	});
});
