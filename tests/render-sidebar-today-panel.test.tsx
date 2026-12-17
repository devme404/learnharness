import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";

/**
 * Today's sidebar must stay the session list, as it was before the renewal
 * branch. The Today workspace already renders the day's desk in the main
 * area; mounting a second desk panel in the sidebar duplicates the same
 * information and adds redundant reads. These tests pin direct session
 * reachability on "/" and the absence of a duplicate Today panel/fetches.
 */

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
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
dom.window.HTMLElement.prototype.getBoundingClientRect = () =>
	({ top: 0, bottom: 36, left: 0, right: 48, width: 48, height: 36, x: 0, y: 0, toJSON() {} }) as DOMRect;

const storageMap = new Map<string, string>();
Object.assign(globalThis, {
	window: dom.window,
	self: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	KeyboardEvent: dom.window.Event,
	MouseEvent: dom.window.MouseEvent,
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
	IS_REACT_ACT_ENVIRONMENT: true,
});
installModalDom(dom);

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
const { AppSidebar } = await import("../components/sidebar.tsx");
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { ServerEventsProvider } = await import("../components/server-events.tsx");
const { SidebarProvider } = await import("../components/sidebar.tsx");
const { ActivityProvider } = await import("../components/activity-dock.tsx");
const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
const { SettingsDialogProvider } = await import("../components/settings/settings-dialog.tsx");
const { DEFAULT_THEME } = await import("../src/core/themes.ts");

const originalFetch = globalThis.fetch;
let root: Root | null = null;
let host: HTMLDivElement | null = null;
let calls: string[] = [];
let pushes: string[] = [];

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	root = null;
	host?.remove();
	host = null;
	globalThis.fetch = originalFetch;
	calls = [];
	pushes = [];
	storageMap.clear();
});

function stubRouter() {
	return {
		bfcacheId: "fixture",
		back() {},
		forward() {},
		refresh() {},
		hmrRefresh() {},
		push(href: string) {
			pushes.push(href);
		},
		replace() {},
		async prefetch() {},
	};
}

function wrapApp(node: React.ReactNode) {
	return (
		<AppRouterContext.Provider value={stubRouter() as never}>
			<PathnameContext.Provider value="/">
				<ServerEventsProvider connect={() => ({ close() {}, onOpen() {}, onEvent() {} })}>
					<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
						<SidebarProvider>
							<ActivityProvider>
								<InteractionLayersProvider>
									<SettingsDialogProvider>{node}</SettingsDialogProvider>
								</InteractionLayersProvider>
							</ActivityProvider>
						</SidebarProvider>
					</AppearanceProvider>
				</ServerEventsProvider>
			</PathnameContext.Provider>
		</AppRouterContext.Provider>
	);
}

async function settle() {
	for (let i = 0; i < 8; i += 1) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

function stubFetch(handler: (url: string) => Response | Promise<Response>) {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		calls.push(url);
		return handler(url);
	}) as typeof fetch;
}

function chat(overrides: Record<string, unknown> = {}) {
	return {
		id: "chat_open",
		title: "Open loop session",
		kind: "teach",
		createdAt: "2026-12-16T08:00:00.000Z",
		updatedAt: new Date(Date.now() - 60_000).toISOString(),
		messageCount: 8,
		phase: "teach",
		pendingQuestion: true,
		pendingProblem: false,
		busy: false,
		compacting: false,
		...overrides,
	};
}

function installSidebarFetch(chats = [chat()]) {
	stubFetch((url) => {
		if (url.includes("/api/chats")) return Response.json({ chats });
		if (url.includes("/api/graph/sources")) {
			return Response.json({ sources: [], organization: { version: 1, folders: [], placements: {} } });
		}
		if (url.includes("/api/local-projects")) return Response.json({ projects: [] });
		if (url.includes("/api/activity")) {
			return Response.json({ jobs: [], pluginWorkers: [], extractions: [] });
		}
		return Response.json({});
	});
}

async function mountTodaySidebar() {
	storageMap.set("lh:sidebar-open", "1");
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(wrapApp(<AppSidebar />));
	});
	await settle();
	await settle();
	const sidebar = document.querySelector<HTMLElement>('[data-testid="app-sidebar"]');
	assert.ok(sidebar, "sidebar mounted");
	return sidebar;
}

describe("Today route sidebar", () => {
	it("shows SessionsPanel directly on / with sessions reachable and no extra back toggle", async () => {
		installSidebarFetch();
		const sidebar = await mountTodaySidebar();

		assert.equal(sidebar.getAttribute("data-sidebar-state"), "open");
		assert.ok(sidebar.querySelector('[data-testid="session-search"]'), "session search stays reachable");
		assert.equal(sidebar.querySelector('[data-testid="sidebar-sessions-back"]'), null, "no Today detour toggle");
		assert.match(sidebar.textContent ?? "", /Sessions/);

		const rows = sidebar.querySelectorAll<HTMLButtonElement>('[data-testid="session-row"]');
		assert.equal(rows.length, 1, "the session list is the Today sidebar");
		assert.match(rows[0]!.textContent ?? "", /Open loop session/);
		await act(async () => {
			rows[0]!.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
		});
		assert.deepEqual(pushes, ["/chat/chat_open"], "a session row opens the session immediately");
	});

	it("renders no duplicate Today desk panel and performs no Today desk reads on /", async () => {
		installSidebarFetch([chat({ title: "Laplace review" })]);
		const sidebar = await mountTodaySidebar();

		assert.equal(sidebar.querySelector('[data-testid="sidebar-today-panel"]'), null);
		for (const duplicate of [
			"sidebar-today-open-loop-section",
			"sidebar-today-reviews",
			"sidebar-today-week",
			"sidebar-today-recent",
			"sidebar-today-all-sessions",
		]) {
			assert.equal(sidebar.querySelector(`[data-testid="${duplicate}"]`), null, duplicate);
		}
		for (const duplicateText of ["Open loop", "Due reviews", "This week", "Recent sessions"]) {
			assert.ok(!(sidebar.textContent ?? "").includes(duplicateText), `no duplicated ${duplicateText}`);
		}
		assert.ok(!(sidebar.textContent ?? "").includes("Study ledger"), "brand drops internal ledger jargon");
		assert.ok(calls.some((url) => url.includes("/api/chats")), "the sessions panel still reads chats");
		assert.equal(calls.filter((url) => url.includes("/api/queue")).length, 0, "no Today queue read");
		assert.equal(calls.filter((url) => url.includes("/api/curriculum")).length, 0, "no Today curriculum read");
	});
});
