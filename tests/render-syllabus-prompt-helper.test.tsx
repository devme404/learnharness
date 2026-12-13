import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";
import { installHostDialogShims } from "./helpers/dialog-dom-shims.ts";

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
	IS_REACT_ACT_ENVIRONMENT: true,
});
installModalDom(dom);
installHostDialogShims(dom);

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { renderToStaticMarkup } = await import("react-dom/server");
const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
const { CoursesWorkspace } = await import("../components/workspace/courses-workspace.tsx");
const { SYLLABUS_OUTLINE_PROMPT } = await import("../components/harness/syllabus-prompt-helper.tsx");
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { ServerEventsProvider } = await import("../components/server-events.tsx");
const { SidebarProvider } = await import("../components/sidebar.tsx");
const { ActivityProvider } = await import("../components/activity-dock.tsx");
const { PluginsProvider } = await import("../components/plugins.tsx");
const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
const { SettingsDialogProvider } = await import("../components/settings/settings-dialog.tsx");
const { DEFAULT_THEME } = await import("../src/core/themes.ts");

const originalFetch = globalThis.fetch;
const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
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
	if (originalClipboardDescriptor) {
		Object.defineProperty(globalThis.navigator, "clipboard", originalClipboardDescriptor);
	} else {
		Reflect.deleteProperty(globalThis.navigator, "clipboard");
	}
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

function wrapApp(node: React.ReactNode) {
	return (
		<AppRouterContext.Provider value={stubRouter()}>
			<PathnameContext.Provider value="/courses">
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

async function mountNode(node: React.ReactNode) {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(node);
	});
}

async function clickEl(selector: string) {
	const el = document.querySelector<HTMLElement>(selector);
	assert.ok(el, `expected element ${selector}`);
	await act(async () => {
		el.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
	});
}

function mockEmptyCurriculumFetch() {
	globalThis.fetch = (async () =>
		new Response(
			JSON.stringify({
				terms: [],
				courses: [],
				chapters: [],
				milestones: [],
				constraints: [],
				patches: [],
			}),
			{ status: 200, headers: { "Content-Type": "application/json" } },
		)) as typeof fetch;
}

describe("SyllabusPromptHelper", () => {
	it("defines SYLLABUS_OUTLINE_PROMPT with ##, ###, and - rules and no roleplay opening", () => {
		assert.ok(SYLLABUS_OUTLINE_PROMPT.includes("只允许用 `##` 和 `###` 两级标题"));
		assert.ok(SYLLABUS_OUTLINE_PROMPT.includes("每个 `##` 下至少有一个 `###`"));
		assert.ok(SYLLABUS_OUTLINE_PROMPT.includes("每个 `###` 下面用 3–6 条平级 `- ` 要点"));
		assert.ok(SYLLABUS_OUTLINE_PROMPT.startsWith("把下面给你的资料整理成一份课程大纲"));
		assert.ok(!/^(?:你是一位|你是|请扮演|作为一名)/.test(SYLLABUS_OUTLINE_PROMPT));
	});

	it("renders copy and preview controls in the course create form with preview hidden by default", async () => {
		mockEmptyCurriculumFetch();
		const curriculum = {
			terms: [],
			courses: [],
			chapters: [],
			milestones: [],
			constraints: [],
			patches: [],
			deferredNodeIdsByCourse: {},
		};
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.startsWith("/api/curriculum")) return Response.json(curriculum);
			if (url.includes("/api/models")) {
				return Response.json({
					providers: [],
					models: [],
					slots: { strong: null, cheap: null, vision: null },
				});
			}
			if (url.includes("/api/plugins")) return Response.json({ plugins: [] });
			if (url.includes("/api/chats")) return Response.json({ chats: [] });
			return Response.json({});
		}) as typeof fetch;

		await mountNode(
			wrapApp(<CoursesWorkspace initialTab="new" initialCurriculum={curriculum} />),
		);
		await clickEl('[data-testid="course-source-text"]');

		const copyBtn = document.querySelector<HTMLButtonElement>(
			'[data-testid="ws-syllabus-prompt-copy-btn"]',
		);
		const previewToggle = document.querySelector<HTMLButtonElement>(
			'[data-testid="ws-syllabus-prompt-preview-toggle"]',
		);
		assert.ok(copyBtn, "expected ws-syllabus-prompt-copy-btn");
		assert.ok(previewToggle, "expected ws-syllabus-prompt-preview-toggle");
		assert.equal(previewToggle.getAttribute("aria-expanded"), "false");
		assert.equal(document.querySelector('[data-testid="ws-syllabus-prompt-preview"]'), null);

		await clickEl('[data-testid="ws-syllabus-prompt-preview-toggle"]');
		assert.equal(previewToggle.getAttribute("aria-expanded"), "true");
		const previewEl = document.querySelector<HTMLElement>(
			'[data-testid="ws-syllabus-prompt-preview"]',
		);
		assert.ok(previewEl, "expected ws-syllabus-prompt-preview after toggle");
		assert.equal(previewEl.querySelector("pre")?.textContent, SYLLABUS_OUTLINE_PROMPT);

		await clickEl('[data-testid="ws-syllabus-prompt-preview-toggle"]');
		assert.equal(previewToggle.getAttribute("aria-expanded"), "false");
		assert.equal(document.querySelector('[data-testid="ws-syllabus-prompt-preview"]'), null);
	});

	it("copies the outline prompt from the course create form", async () => {
		const copiedTexts: string[] = [];
		Object.defineProperty(globalThis.navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: async (text: string) => {
					copiedTexts.push(text);
				},
			},
		});
		const curriculum = {
			terms: [],
			courses: [],
			chapters: [],
			milestones: [],
			constraints: [],
			patches: [],
			deferredNodeIdsByCourse: {},
		};
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.startsWith("/api/curriculum")) return Response.json(curriculum);
			if (url.includes("/api/models")) {
				return Response.json({
					providers: [],
					models: [],
					slots: { strong: null, cheap: null, vision: null },
				});
			}
			if (url.includes("/api/plugins")) return Response.json({ plugins: [] });
			if (url.includes("/api/chats")) return Response.json({ chats: [] });
			return Response.json({});
		}) as typeof fetch;

		await mountNode(
			wrapApp(<CoursesWorkspace initialTab="new" initialCurriculum={curriculum} />),
		);
		await clickEl('[data-testid="course-source-text"]');
		await clickEl('[data-testid="ws-syllabus-prompt-copy-btn"]');
		assert.deepEqual(copiedTexts, [SYLLABUS_OUTLINE_PROMPT]);
		const copyBtn = document.querySelector<HTMLButtonElement>(
			'[data-testid="ws-syllabus-prompt-copy-btn"]',
		);
		assert.ok(copyBtn?.textContent?.includes("Copied"));
	});

});
