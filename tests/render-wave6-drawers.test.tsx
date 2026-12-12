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
const { CurriculumManagerDrawer } = await import("../components/harness/curriculum-manager-drawer.tsx");
type CurriculumOverviewData = import("../components/harness/curriculum-manager-drawer.tsx").CurriculumOverviewData;
const { QuickDrillModal } = await import("../components/harness/quick-drill-modal.tsx");
const { ReadingSummaryDrawer } = await import("../components/harness/reading-summary-drawer.tsx");
type CompiledDrillItem = import("../src/core").CompiledDrillItem;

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

function emptyCurriculum(): CurriculumOverviewData {
	return {
		terms: [],
		courses: [],
		chapters: [],
		milestones: [],
		constraints: [],
		patches: [],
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

describe("Wave 6B — CurriculumManagerDrawer PDF syllabus upload", () => {
	it("renders .pdf in file input accept attribute", async () => {
		await mountNode(
			<CurriculumManagerDrawer
				open={true}
				initialTab="import"
				initialCurriculum={emptyCurriculum()}
				onClose={() => {}}
			/>,
		);
		assert.equal(
			document.querySelector<HTMLInputElement>('[data-testid="import-file-input"]')?.getAttribute("accept"),
			".pdf,.md,.txt,text/markdown,text/plain,application/pdf",
			"expected .pdf and application/pdf in file input accept attribute",
		);
	});

	it("attaches a PDF file, renders filename/size/Clear pill, and submits FormData without syllabusText", async () => {
		const calls: Array<{
			url: string;
			method: string;
			body: unknown;
			headers?: HeadersInit;
		}> = [];

		globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, method, body: init?.body, headers: init?.headers });
			if (url.includes("/api/curriculum") && method === "GET") {
				return Response.json(emptyCurriculum());
			}
			if (url === "/api/curriculum/import-syllabus" && method === "POST") {
				return Response.json({
					ok: true,
					course: { courseId: "ee201", title: "Signals_Syllabus" },
					chapters: [{ chapterId: "ch_1", title: "Week 1: LTI Systems" }],
					milestones: [],
				});
			}
			return Response.json({});
		};

		await mountNode(
			<CurriculumManagerDrawer open={true} initialTab="import" onClose={() => {}} />,
		);

		const fileInput = document.querySelector<HTMLInputElement>('[data-testid="import-file-input"]');
		assert.ok(fileInput);
		assert.equal(
			fileInput.getAttribute("accept"),
			".pdf,.md,.txt,text/markdown,text/plain,application/pdf",
		);

		const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
		const pdfFile = new File([pdfBytes], "Signals_Syllabus.pdf", { type: "application/pdf" });

		await act(async () => {
			Object.defineProperty(fileInput, "files", { configurable: true, value: [pdfFile] });
			fileInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
		});

		const selectedPill = document.querySelector('[data-testid="import-selected-pdf"]');
		assert.ok(selectedPill, "expected selected PDF pill");
		assert.ok(selectedPill.textContent?.includes("Signals_Syllabus.pdf"));
		assert.ok(selectedPill.textContent?.includes("8 B"));

		const submitBtn = document.querySelector<HTMLButtonElement>('[data-testid="import-submit-btn"]');
		assert.ok(submitBtn);
		assert.equal(submitBtn.disabled, false, "submit should be enabled with PDF attached and no pasted text");

		// Test Clear button removes PDF and disables submit when syllabusText is empty
		await clickEl('[data-testid="import-clear-pdf-btn"]');
		assert.equal(document.querySelector('[data-testid="import-selected-pdf"]'), null);
		assert.equal(submitBtn.disabled, true);

		// Re-attach PDF and submit
		await act(async () => {
			Object.defineProperty(fileInput, "files", { configurable: true, value: [pdfFile] });
			fileInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
		});
		await clickEl('[data-testid="import-submit-btn"]');

		const importCall = calls.find((c) => c.url === "/api/curriculum/import-syllabus");
		assert.ok(importCall, "expected POST /api/curriculum/import-syllabus");
		assert.ok(importCall.body instanceof FormData, "expected multipart FormData body for PDF upload");
		assert.equal(importCall.body.get("courseTitle"), "Signals_Syllabus");
		const uploaded = importCall.body.get("file");
		assert.ok(uploaded instanceof File);
		assert.equal(uploaded.name, "Signals_Syllabus.pdf");
		assert.ok(document.querySelector('[data-testid="import-summary-banner"]'));
	});
});

describe("Wave 6B — QuickDrillModal empty-state Q6 generation", () => {
	it("renders Precompile Timed Drills in empty state and explains when 0 drills are created", async () => {
		const maintenancePosts: Array<Record<string, unknown>> = [];
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			if (url.startsWith("/api/drills") && (!init?.method || init.method === "GET")) {
				return Response.json({ drills: [], total: 0 });
			}
			if (url === "/api/maintenance" && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as Record<string, unknown>;
				maintenancePosts.push(body);
				return Response.json({
					ok: true,
					kind: "drill_precompile",
					result: { attempted: 0, accepted: [], rejected: [], appendedCount: 0 },
				});
			}
			return Response.json({});
		};

		await mountNode(<QuickDrillModal open={true} onClose={() => {}} courseId="cs162" />);

		const genBtn = document.querySelector('[data-testid="quick-drill-generate-btn"]');
		assert.ok(genBtn, "expected Precompile Timed Drills button");
		assert.ok(genBtn.textContent?.includes("Precompile Timed Drills"));

		await clickEl('[data-testid="quick-drill-generate-btn"]');

		assert.equal(maintenancePosts.length, 1);
		assert.deepEqual(maintenancePosts[0], {
			action: "run",
			kind: "drill_precompile",
			deterministic: true,
			courseId: "cs162",
		});

		const msg = document.querySelector('[data-testid="quick-drill-generate-message"]')?.textContent ?? "";
		assert.ok(msg.includes("Scoped concepts in the knowledge graph are needed first"));
	});

	it("reloads GET /api/drills when Precompile Timed Drills creates drills", async () => {
		let drillFetchCount = 0;
		const generatedDrill: CompiledDrillItem = {
			drillId: "drill_gen_1",
			nodeId: "n_lti",
			courseId: "ee201",
			questionType: "short_answer",
			prompt: "What defines a linear time-invariant system?",
			correctAnswer: "Superposition and time invariance",
			verifiedBy: "manual",
			createdAt: "2026-12-08T00:00:00.000Z",
		};

		globalThis.fetch = async (input, init) => {
			const url = String(input);
			if (url.startsWith("/api/drills") && (!init?.method || init.method === "GET")) {
				drillFetchCount += 1;
				return Response.json({
					drills: drillFetchCount === 1 ? [] : [generatedDrill],
					total: drillFetchCount === 1 ? 0 : 1,
				});
			}
			if (url === "/api/maintenance" && init?.method === "POST") {
				return Response.json({
					ok: true,
					kind: "drill_precompile",
					result: { attempted: 1, accepted: [generatedDrill], rejected: [], appendedCount: 1 },
				});
			}
			return Response.json({});
		};

		await mountNode(<QuickDrillModal open={true} onClose={() => {}} />);
		assert.ok(document.querySelector('[data-testid="quick-drill-empty"]'));

		await clickEl('[data-testid="quick-drill-generate-btn"]');

		assert.equal(drillFetchCount, 2);
		const promptText = document.querySelector('[data-testid="quick-drill-prompt"]')?.textContent ?? "";
		assert.ok(promptText.includes("What defines a linear time-invariant system?"));
	});
});

describe("Wave 6B — ReadingSummaryDrawer evaluation display", () => {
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
			<ReadingSummaryDrawer
				open={true}
				onClose={() => {}}
				defaultNodeIds={["n_conv"]}
				defaultCourseId="ee201"
			/>,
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

		await mountNode(
			<ReadingSummaryDrawer open={true} onClose={() => {}} defaultNodeIds={["n_1"]} />,
		);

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
