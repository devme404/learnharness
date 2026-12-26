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
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { ReadingSummaryForm } = await import("../components/harness/reading-summary-form.tsx");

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

async function mountNode(node: React.ReactNode) {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(<InteractionLayersProvider>{node}</InteractionLayersProvider>);
	});
}

function setFieldValue(selector: string, value: string) {
	const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
	assert.ok(el, `expected field ${selector}`);
	const proto =
		el.tagName === "TEXTAREA"
			? dom.window.HTMLTextAreaElement.prototype
			: dom.window.HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
	el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	el.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
}

describe("Wave 6B — ReadingSummaryForm evaluation display", () => {
	it("renders LLM Evaluation badge, coveredPoints, missedPoints, and followUpPrompt", async () => {
		globalThis.fetch = async (input, init) => {
			if (String(input) === "/api/reading/summarize" && init?.method === "POST") {
				return Response.json({
					ok: true,
					recordedEvents: 1,
					nodeIds: ["n_conv"],
					summaryLength: 68,
					recordedAt: "2026-12-08T00:00:00.000Z",
					evaluation: {
						mode: "llm",
						coveredPoints: ["Convolution commutes with LTI impulse response"],
						missedPoints: ["BIBO stability requires absolute integrability"],
						followUpPrompt: "When is an LTI system BIBO stable in terms of h(t)?",
					},
				});
			}
			return Response.json({});
		};

		await mountNode(
			<ReadingSummaryForm defaultNodeIds={["n_conv"]} defaultCourseId="ee201" />,
		);

		await act(async () => {
			setFieldValue(
				'[data-testid="reading-summary-input"]',
				"An LTI system output equals the convolution of input with impulse response.",
			);
		});

		await act(async () => {
			const form = document.querySelector("form")!;
			form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
		});

		const evalEl = document.querySelector('[data-testid="reading-summary-evaluation"]');
		assert.ok(evalEl, "expected evaluation section");
		assert.ok(evalEl.textContent?.includes("LLM Evaluation"));

		const coveredEl = document.querySelector('[data-testid="reading-summary-covered-points"]');
		assert.ok(coveredEl?.textContent?.includes("Convolution commutes with LTI impulse response"));

		const missedEl = document.querySelector('[data-testid="reading-summary-missed-points"]');
		assert.ok(missedEl?.textContent?.includes("BIBO stability requires absolute integrability"));

		const followUpEl = document.querySelector('[data-testid="reading-summary-followup-prompt"]');
		assert.ok(followUpEl?.textContent?.includes("When is an LTI system BIBO stable in terms of h(t)?"));
	});

	it("renders Deterministic Check badge and omits empty sections cleanly", async () => {
		globalThis.fetch = async (input, init) => {
			if (String(input) === "/api/reading/summarize" && init?.method === "POST") {
				return Response.json({
					ok: true,
					recordedEvents: 1,
					nodeIds: ["n_1"],
					summaryLength: 30,
					recordedAt: "2026-12-08T00:00:00.000Z",
					evaluation: {
						mode: "deterministic",
						coveredPoints: ["total order"],
						missedPoints: [],
						followUpPrompt: null,
					},
				});
			}
			return Response.json({});
		};

		await mountNode(<ReadingSummaryForm defaultNodeIds={["n_1"]} />);

		await act(async () => {
			setFieldValue('[data-testid="reading-summary-input"]', "Total order breaks circular wait.");
		});

		await act(async () => {
			const form = document.querySelector("form")!;
			form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
		});

		const evalEl = document.querySelector('[data-testid="reading-summary-evaluation"]');
		assert.ok(evalEl);
		assert.ok(evalEl.textContent?.includes("Deterministic Check"));
		assert.ok(document.querySelector('[data-testid="reading-summary-covered-points"]'));
		assert.equal(document.querySelector('[data-testid="reading-summary-missed-points"]'), null);
		assert.equal(document.querySelector('[data-testid="reading-summary-followup-prompt"]'), null);
	});
});
