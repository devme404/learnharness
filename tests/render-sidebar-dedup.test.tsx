import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";

const dom = parseHTML("<html><body></body></html>");
Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
Object.defineProperty(dom.document, "cookie", {
	configurable: true,
	get() {
		return cookieJar.join("; ");
	},
	set(val: string) {
		const pair = val.split(";")[0]?.trim();
		if (!pair) return;
		const eq = pair.indexOf("=");
		if (eq < 0) return;
		const name = pair.slice(0, eq);
		cookieJar = cookieJar.filter((entry) => !entry.startsWith(`${name}=`));
		cookieJar.push(pair);
	},
});
const inputType = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "type")!;
Object.defineProperty(dom.window.HTMLInputElement.prototype, "type", {
	...inputType,
	get() {
		return inputType.get!.call(this) ?? "text";
	},
});
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
dom.window.HTMLElement.prototype.getBoundingClientRect = () =>
	({ top: 0, bottom: 36, left: 0, right: 48, width: 48, height: 36, x: 0, y: 0, toJSON() {} }) as DOMRect;

let cookieJar: string[] = [];
const storageMap = new Map<string, string>();
Object.assign(globalThis, {
	window: dom.window,
	self: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	KeyboardEvent: dom.window.Event,
	MouseEvent: dom.window.MouseEvent,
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
	IS_REACT_ACT_ENVIRONMENT: true,
});
installModalDom(dom);

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
const { AppSidebar, SidebarProvider, SidebarToggle } = await import("../components/sidebar.tsx");
const { CoursesContextPanel } = await import("../components/sidebar-workspace-panels.tsx");
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { ServerEventsProvider } = await import("../components/server-events.tsx");
const { ActivityProvider } = await import("../components/activity-dock.tsx");
const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
const { SettingsDialogProvider } = await import("../components/settings/settings-dialog.tsx");
const { TooltipProvider } = await import("../components/ui/tooltip.tsx");
const { requestNotesImport } = await import("../components/notes-import.tsx");
const { DEFAULT_THEME } = await import("../src/core/themes.ts");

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
	storageMap.clear();
	cookieJar = [];
	Object.defineProperty(dom.window, "innerWidth", { configurable: true, writable: true, value: 1280 });
});

function stubRouter() {
	return {
		bfcacheId: "fixture",
		back() {},
		forward() {},
		refresh() {},
		hmrRefresh() {},
		push() {},
		replace() {},
		async prefetch() {},
	};
}

function wrapApp(pathname: string, node: React.ReactNode, initialOpen = true) {
	return (
		<AppRouterContext.Provider value={stubRouter() as never}>
			<PathnameContext.Provider value={pathname}>
				<ServerEventsProvider connect={() => ({ close() {}, onOpen() {}, onEvent() {} })}>
					<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
						<TooltipProvider>
							<SidebarProvider initialOpen={initialOpen}>
								<ActivityProvider>
									<InteractionLayersProvider>
										<SettingsDialogProvider>{node}</SettingsDialogProvider>
									</InteractionLayersProvider>
								</ActivityProvider>
							</SidebarProvider>
						</TooltipProvider>
					</AppearanceProvider>
				</ServerEventsProvider>
			</PathnameContext.Provider>
		</AppRouterContext.Provider>
	);
}

async function settle() {
	for (let i = 0; i < 6; i += 1) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

function installFetch() {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		calls.push(url);
		if (url.includes("/api/chats")) return Response.json({ chats: [] });
		if (url.includes("/api/graph/sources")) {
			return Response.json({ sources: [], organization: { version: 1, folders: [], placements: {} } });
		}
		if (url.includes("/api/local-projects")) return Response.json({ projects: [] });
		if (url.includes("/api/curriculum")) return Response.json({ courses: [], terms: [] });
		if (url.includes("/api/activity")) {
			return Response.json({ jobs: [], pluginWorkers: [], extractions: [] });
		}
		return Response.json({});
	}) as typeof fetch;
}

describe("Sidebar deduplication and shell fixes", () => {
	it("renders SessionsPanel on /courses without fetching /api/curriculum for a duplicate sidebar panel", async () => {
		installFetch();
		Object.defineProperty(dom.window, "innerWidth", { configurable: true, writable: true, value: 1280 });
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
		await act(async () => {
			root!.render(wrapApp("/courses", <AppSidebar />, true));
		});
		await settle();
		const sidebar = document.querySelector<HTMLElement>('[data-testid="app-sidebar"]')!;
		assert.equal(sidebar.getAttribute("data-sidebar-state"), "open");
		assert.ok(sidebar.querySelector('[data-testid="session-search"]'));
		assert.equal(calls.filter((u) => u.includes("/api/curriculum")).length, 0);
	});

	it("renders SessionsPanel on /code instead of the duplicate Repositories panel", async () => {
		installFetch();
		Object.defineProperty(dom.window, "innerWidth", { configurable: true, writable: true, value: 1280 });
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
		await act(async () => {
			root!.render(wrapApp("/code", <AppSidebar />, true));
		});
		await settle();
		const sidebar = document.querySelector<HTMLElement>('[data-testid="app-sidebar"]')!;
		assert.ok(sidebar.querySelector('[data-testid="session-search"]'));
		assert.ok(!(sidebar.textContent ?? "").includes("Repositories"));
	});

	it("CoursesContextPanel links Import to /courses?tab=new", async () => {
		installFetch();
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
		await act(async () => {
			root!.render(
				<AppRouterContext.Provider value={stubRouter() as never}>
					<PathnameContext.Provider value="/courses">
						<CoursesContextPanel />
					</PathnameContext.Provider>
				</AppRouterContext.Provider>,
			);
		});
		await settle();
		const importLink = document.querySelector<HTMLAnchorElement>('a[href^="/courses?tab="]');
		assert.ok(importLink);
		assert.equal(importLink.getAttribute("href"), "/courses?tab=new");
	});

	it("supports narrow-browser drawer toggle and Escape close without overwriting persisted preference", async () => {
		installFetch();
		storageMap.set("lh:sidebar-open", "1");
		Object.defineProperty(dom.window, "innerWidth", { configurable: true, writable: true, value: 640 });
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
		await act(async () => {
			root!.render(
				wrapApp(
					"/",
					<>
						<AppSidebar />
						<SidebarToggle />
					</>,
					true,
				),
			);
		});
		await settle();
		const sidebar = document.querySelector<HTMLElement>('[data-testid="app-sidebar"]')!;
		assert.equal(sidebar.getAttribute("data-sidebar-state"), "collapsed");
		assert.equal(sidebar.getAttribute("role"), null);
		assert.equal(sidebar.getAttribute("aria-modal"), null);
		assert.equal(document.querySelector('[data-testid="sidebar-drawer-scrim"]'), null);

		const openBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Open sidebar"]')!;
		await act(async () => {
			openBtn.click();
		});
		assert.equal(sidebar.getAttribute("data-sidebar-state"), "open");
		assert.equal(sidebar.getAttribute("role"), "dialog");
		assert.equal(sidebar.getAttribute("aria-modal"), "true");
		assert.ok(document.querySelector('[data-testid="sidebar-drawer-scrim"]'));
		assert.equal(storageMap.get("lh:sidebar-open"), "1");

		await act(async () => {
			const esc = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperty(esc, "key", { value: "Escape" });
			dom.window.dispatchEvent(esc);
		});
		assert.equal(sidebar.getAttribute("data-sidebar-state"), "collapsed");
		assert.equal(sidebar.getAttribute("role"), null);
		assert.equal(sidebar.getAttribute("aria-modal"), null);
		assert.equal(document.querySelector('[data-testid="sidebar-drawer-scrim"]'), null);
		assert.equal(storageMap.get("lh:sidebar-open"), "1");
	});

	it("persists lh_sidebar_open cookie when collapsing the desktop sidebar", async () => {
		installFetch();
		storageMap.set("lh:sidebar-open", "1");
		Object.defineProperty(dom.window, "innerWidth", { configurable: true, writable: true, value: 1280 });
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
		await act(async () => {
			root!.render(wrapApp("/", <AppSidebar />, true));
		});
		await settle();
		assert.ok(cookieJar.includes("lh_sidebar_open=1"));
		const closeBtn = document.querySelector<HTMLButtonElement>('[data-testid="rail-sidebar-toggle"]')!;
		await act(async () => {
			closeBtn.click();
		});
		assert.equal(storageMap.get("lh:sidebar-open"), "0");
		assert.ok(cookieJar.includes("lh_sidebar_open=0"));
	});

	it("requestNotesImport dispatches lh:open-notes-import and falls back only when unprevented", () => {
		const btn = document.createElement("button");
		btn.setAttribute("data-testid", "import-notes");
		let clicks = 0;
		btn.addEventListener("click", () => {
			clicks += 1;
		});
		document.body.appendChild(btn);

		requestNotesImport();
		assert.equal(clicks, 1);

		const listener = (e: Event) => {
			e.preventDefault();
		};
		dom.window.addEventListener("lh:open-notes-import", listener);
		requestNotesImport();
		assert.equal(clicks, 1);
		dom.window.removeEventListener("lh:open-notes-import", listener);
		btn.remove();
	});
});
