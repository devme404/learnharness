import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";

/**
 * The two full-canvas context panels in the sidebar (polish P2, review fixes):
 * Graph prints the graph's size and Drills prints the course shortcuts. Both
 * are fetch-backed, so this pins their three states each, the counts facet the
 * Graph panel reads (it must NOT mount a second full snapshot), and the
 * Drills panel's "a failed read is not an empty one" rule.
 */

const dom = parseHTML("<html><body></body></html>");
Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
dom.window.HTMLElement.prototype.focus = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const storageMap = new Map<string, string>();
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	// next/link's prefetch scheduler reads `self` (request-idle-callback).
	self: dom.window,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	HTMLInputElement: dom.window.HTMLInputElement,
	HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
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
		paddingTop: "0px",
		paddingBottom: "0px",
		borderLeftWidth: "0px",
		borderRightWidth: "0px",
		overflow: "visible",
		overflowX: "visible",
		overflowY: "visible",
		getPropertyValue: () => "",
	}),
	IS_REACT_ACT_ENVIRONMENT: true,
	requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
});

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
const { DrillsContextPanel, GraphContextPanel, NewSessionControl } = await import("../components/sidebar-workspace-panels.tsx");

const originalFetch = globalThis.fetch;
let root: Root | null = null;
let host: HTMLDivElement | null = null;
let calls: string[] = [];

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	root = null;
	host?.remove();
	host = null;
	globalThis.fetch = originalFetch;
	calls = [];
});

function stubRouter() {
	return {
		push: () => {},
		replace: () => {},
		refresh: () => {},
		back: () => {},
		forward: () => {},
		prefetch: () => {},
	} as never;
}

function wrap(node: React.ReactNode) {
	return (
		<AppRouterContext.Provider value={stubRouter()}>
			<PathnameContext.Provider value="/graph">{node}</PathnameContext.Provider>
		</AppRouterContext.Provider>
	);
}

async function mount(node: React.ReactNode) {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(wrap(node));
	});
	// Let the effect's promise chain settle.
	await act(async () => {
		await Promise.resolve();
	});
	await act(async () => {
		await Promise.resolve();
	});
}

function stubFetch(handler: (url: string) => Response | Promise<Response>) {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		calls.push(url);
		return handler(url);
	}) as typeof fetch;
}

const text = () => document.body.textContent ?? "";

function buttonByText(label: string): HTMLButtonElement | null {
	return (
		[...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === label) ?? null
	);
}

describe("GraphContextPanel", () => {
	it("reads the counts facet — never a second full snapshot — and prints the size", async () => {
		stubFetch(() => Response.json({ propositions: 12, clusters: 2 }));
		await mount(<GraphContextPanel />);
		assert.deepEqual(
			calls.filter((url) => url.includes("/api/graph")),
			["/api/graph/counts"],
			"one cheap read, never /api/graph itself",
		);
		assert.ok(text().includes("12 nodes"), text());
		assert.deepEqual(
			[...document.querySelectorAll("dd")].map((el) => el.textContent),
			["12", "2"],
			"Concepts / Clusters",
		);
	});

	it("singularises the header count", async () => {
		stubFetch(() => Response.json({ propositions: 1, clusters: 0 }));
		await mount(<GraphContextPanel />);
		assert.ok(text().includes("1 node"), text());
	});

	it("empty graph: the quiet invitation, whose button forwards to Import notes", async () => {
		stubFetch(() => Response.json({ propositions: 0, clusters: 0 }));
		const target = document.createElement("button");
		target.setAttribute("data-testid", "import-notes");
		let forwarded = 0;
		target.addEventListener("click", () => {
			forwarded += 1;
		});
		document.body.appendChild(target);
		await mount(<GraphContextPanel />);
		assert.ok(text().includes("Import notes or start a session to grow your knowledge graph."));
		const importButton = buttonByText("Import notes");
		assert.ok(importButton, "the panel's own Import notes button");
		await act(async () => {
			importButton.click();
		});
		assert.equal(forwarded, 1, "forwards to the page's own import control");
		target.remove();
	});

	it("a failed read stays silent (no counts, no empty-state lie)", async () => {
		stubFetch(() => new Response(null, { status: 503 }));
		await mount(<GraphContextPanel />);
		assert.ok(!text().includes("nodes"), text());
		assert.ok(!text().includes("Import notes"), "a broken read never claims an empty graph");
	});
});

describe("DrillsContextPanel", () => {
	it("lists courses as links into the scoped drill queue, title first", async () => {
		stubFetch(() =>
			Response.json({
				courses: [
					{ courseId: "ee201", title: "Signals & Systems" },
					{ courseId: "cs162", title: "" },
				],
			}),
		);
		await mount(<DrillsContextPanel />);
		const links = [...document.querySelectorAll("a[href^='/drills?course=']")].map((a) => ({
			href: a.getAttribute("href"),
			label: a.textContent?.trim(),
		}));
		assert.deepEqual(links, [
			{ href: "/drills?course=ee201", label: "Signals & Systems" },
			{ href: "/drills?course=cs162", label: "cs162" },
		]);
		assert.ok(text().includes("Confidence"), "the keyboard cheat sheet rides along");
	});

	it("a genuinely empty curriculum says so", async () => {
		stubFetch(() => Response.json({ courses: [] }));
		await mount(<DrillsContextPanel />);
		assert.ok(text().includes("No courses yet. Import a syllabus to drill its chapters."));
	});

	it("a FAILED read says so (never 'no courses yet') and retries on demand", async () => {
		let attempt = 0;
		stubFetch(() => {
			attempt += 1;
			return attempt === 1
				? new Response(null, { status: 503 })
				: Response.json({ courses: [{ courseId: "ee201", title: "Signals & Systems" }] });
		});
		await mount(<DrillsContextPanel />);
		assert.ok(text().includes("Courses could not be loaded."), text());
		assert.ok(!text().includes("No courses yet"), "a broken read must not claim an empty catalog");
		const retry = buttonByText("Retry");
		assert.ok(retry, "a retry affordance");
		await act(async () => {
			retry.click();
		});
		await act(async () => {
			await Promise.resolve();
		});
		assert.ok(text().includes("Signals & Systems"), text());
		assert.ok(!text().includes("Courses could not be loaded."));
	});
});

describe("NewSessionControl", () => {
	it("opens the mode menu as an overlay anchored to the control, never as a layout row", async () => {
		await mount(<NewSessionControl collapsed={false} />);
		assert.equal(document.querySelector('[data-testid="new-session-teach"]'), null, "closed by default");
		const trigger = document.querySelector<HTMLButtonElement>('[data-testid="new-session-menu"]');
		assert.ok(trigger, "the split chevron");
		await act(async () => {
			trigger.click();
		});
		const teach = document.querySelector('[data-testid="new-session-teach"]');
		assert.ok(teach, "the menu opened");
		const panel = teach.parentElement!;
		const classes = panel.className.split(/\s+/);
		for (const token of ["absolute", "top-full", "z-30", "rounded-card", "shadow-[var(--shadow-popover)]"]) {
			assert.ok(classes.includes(token), token);
		}
		assert.ok(panel.parentElement?.className.includes("relative"), "anchored to the control");
		assert.ok(!panel.parentElement?.className.includes("flex-col"), "the menu is out of flow");
	});
});
