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
const { MaintenancePanelDrawer } = await import("../components/harness/maintenance-panel-drawer.tsx");
type MaintenanceStatusData = import("../components/harness/maintenance-panel-drawer.tsx").MaintenanceStatusData;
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

function sampleCurriculum(): CurriculumOverviewData {
	return {
		terms: [
			{
				termId: "term_fall_2026",
				name: "Fall 2026",
				startDate: "2026-09-01",
				endDate: "2026-12-20",
				active: true,
			},
		],
		courses: [
			{
				courseId: "ee201",
				termId: "term_fall_2026",
				title: "Signals & Systems",
				memoryPoolId: "formal_derivation",
				lifecycle: "active",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: ["exam"] },
				targetRetentionBand: [0.8, 0.9],
			},
		],
		chapters: [
			{
				chapterId: "ch_lti",
				courseId: "ee201",
				order: 1,
				title: "LTI Systems & Convolution",
				targetDate: "2026-09-15",
				materializationStatus: "materialized",
				nodeIds: ["n_conv", "n_impulse"],
				prerequisiteNodeIds: ["n_diff_eq"],
			},
			{
				chapterId: "ch_laplace",
				courseId: "ee201",
				order: 2,
				title: "Laplace Transform",
				targetDate: "2026-10-10",
				materializationStatus: "skeleton",
				nodeIds: [],
			},
		],
		milestones: [
			{
				milestoneId: "ms_midterm",
				courseId: "ee201",
				title: "Midterm Exam",
				kind: "exam",
				dueDate: "2026-10-25",
				chapterIds: ["ch_lti", "ch_laplace"],
			},
		],
		constraints: [],
		patches: [],
	};
}

function sampleMaintenanceStatus(): MaintenanceStatusData {
	return {
		config: {
			nightWindowEnabled: true,
			startHour: 1,
			endHour: 5,
		},
		runningKind: null,
		lastRuns: {
			consolidation_batch: {
				at: "2026-12-08T01:15:00.000Z",
				ok: true,
				summary: { updatedNodes: 14 },
			},
			llama_embed_batch: {
				at: "2026-12-08T01:10:00.000Z",
				ok: false,
				error: "llama-server unreachable",
			},
		},
		drillCount: 42,
		unmaterializedChapters: 3,
		llamaConfigured: true,
	};
}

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

function setFieldValue(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
	const proto =
		el instanceof dom.window.HTMLTextAreaElement
			? dom.window.HTMLTextAreaElement.prototype
			: dom.window.HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
	el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

describe("CurriculumManagerDrawer — SSR & interactions", () => {
	it("returns empty markup when closed and renders Terms, Courses, Milestones, Chapters, and L0/L1/L2 badges when open", async () => {
		assert.equal(
			renderToStaticMarkup(<CurriculumManagerDrawer open={false} onClose={() => {}} />),
			"",
		);

		// The drawer is Sheet/HostDialog-backed: open state portals into body,
		// so the assertion runs against a real mount (C2 test migration).
		await mountNode(
			<CurriculumManagerDrawer
				open={true}
				onClose={() => {}}
				initialCurriculum={sampleCurriculum()}
			/>,
		);
		const html = document.body.innerHTML;
		assert.ok(html.includes('data-testid="curriculum-manager-drawer"'));
		assert.ok(html.includes("Fall 2026"));
		assert.ok(html.includes("Signals &amp; Systems"));
		assert.ok(html.includes("Midterm Exam"));
		assert.ok(html.includes("LTI Systems &amp; Convolution"));
		assert.ok(html.includes("L1 · Materialized"));
		assert.ok(html.includes("L2 · 1 prereq"));
		assert.ok(html.includes("Laplace Transform"));
		assert.ok(html.includes("L0 · Skeleton"));
		assert.ok(html.includes('data-testid="materialize-toggle-ch_laplace"'));
		assert.ok(!html.includes('data-testid="materialize-toggle-ch_lti"'));

		await act(async () => {
			root?.unmount();
		});
		root = null;
		host?.remove();
		host = null;

		await mountNode(
			<CurriculumManagerDrawer
				open={true}
				onClose={() => {}}
				initialTab="import"
				initialCurriculum={sampleCurriculum()}
			/>,
		);
		const importHtml = document.body.innerHTML;
		assert.ok(importHtml.includes('data-testid="curriculum-import-form"'));
		assert.ok(importHtml.includes('data-testid="import-course-title"'));
		assert.ok(importHtml.includes('data-testid="import-syllabus-text"'));
		assert.ok(importHtml.includes('data-testid="import-file-input"'));
	});

	it("renders syllabus module groups, collapses them, and prefills materialization key points", async () => {
		const grouped = sampleCurriculum();
		grouped.chapters = [
			{
				chapterId: "ch_a1",
				courseId: "ee201",
				order: 1,
				title: "01 · Sampling",
				targetDate: "2026-12-10",
				materializationStatus: "skeleton",
				nodeIds: [],
				groupTitle: "Module A · Foundations",
				keyPoints: ["Sampling theorem", "Aliasing"],
			},
			{
				chapterId: "ch_a2",
				courseId: "ee201",
				order: 2,
				title: "02 · Reconstruction",
				targetDate: "2026-12-12",
				materializationStatus: "skeleton",
				nodeIds: [],
				groupTitle: "Module A · Foundations",
				keyPoints: [],
			},
			{
				chapterId: "ch_b1",
				courseId: "ee201",
				order: 3,
				title: "03 · Filters",
				targetDate: "2026-12-14",
				materializationStatus: "skeleton",
				nodeIds: [],
				groupTitle: "Module B · Systems",
			},
		];
		globalThis.fetch = async () => Response.json(grouped);

		await mountNode(
			<CurriculumManagerDrawer open={true} onClose={() => {}} initialCurriculum={grouped} />,
		);

		const header = document.querySelector('[data-testid="chapter-group-ee201-1"]');
		assert.ok(header, "expected a module header for the first syllabus module");
		assert.ok(header.textContent?.includes("Module A · Foundations"));
		assert.ok(header.textContent?.includes("2 ch"));
		assert.ok(document.querySelector('[data-testid="chapter-group-ee201-2"]'));
		assert.ok(document.querySelector('[data-testid="chapter-row-ch_a1"]'));

		await clickEl('[data-testid="chapter-group-toggle-ee201-1"]');
		assert.equal(
			document
				.querySelector('[data-testid="chapter-group-toggle-ee201-1"]')
				?.getAttribute("aria-expanded"),
			"false",
		);
		assert.equal(document.querySelector('[data-testid="chapter-row-ch_a1"]'), null);
		assert.ok(document.querySelector('[data-testid="chapter-row-ch_b1"]'));

		await clickEl('[data-testid="chapter-group-toggle-ee201-1"]');
		await clickEl('[data-testid="materialize-toggle-ch_a1"]');
		const source = document.querySelector<HTMLTextAreaElement>(
			'[data-testid="materialize-source-ch_a1"]',
		);
		assert.ok(source, "expected the L1 materialization textarea");
		assert.ok(source.textContent?.includes("- Sampling theorem"));
		assert.ok(source.textContent?.includes("- Aliasing"));
		assert.ok(
			document.body.textContent?.includes("Prefilled from the imported syllabus outline."),
		);
	});

	it("materializes an unmaterialized chapter via POST /api/maintenance and notifies onCurriculumUpdated", async () => {
		const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
		const initial = sampleCurriculum();
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.includes("/api/curriculum") && method === "GET") {
				calls.push({ url, method });
				return Response.json(initial);
			}
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			calls.push({ url, method, body });
			return Response.json({
				ok: true,
				kind: "chapter_materialize",
				result: { materialized: true, createdNodeIds: ["n_roc"], linkedNodeIds: [] },
			});
		};

		let updatedCount = 0;
		await mountNode(
			<CurriculumManagerDrawer
				open={true}
				onClose={() => {}}
				onCurriculumUpdated={() => {
					updatedCount += 1;
				}}
			/>,
		);

		await clickEl('[data-testid="materialize-toggle-ch_laplace"]');
		const srcInput = document.querySelector<HTMLTextAreaElement>(
			'[data-testid="materialize-source-ch_laplace"]',
		);
		assert.ok(srcInput);
		await act(async () => {
			setFieldValue(srcInput, "Region of Convergence: bilateral Laplace integral converges where Re(s) in ROC.");
		});
		await clickEl('[data-testid="materialize-submit-ch_laplace"]');

		const postCall = calls.find((c) => c.url === "/api/maintenance" && c.method === "POST");
		assert.ok(postCall, "expected POST /api/maintenance");
		assert.equal(postCall.body?.action, "run");
		assert.equal(postCall.body?.kind, "chapter_materialize");
		assert.equal(postCall.body?.chapterId, "ch_laplace");
		assert.equal(postCall.body?.deterministic, true);
		assert.equal(updatedCount, 1);
		assert.ok(document.querySelector('[data-testid="curriculum-notice"]'));
	});

	it("imports a syllabus via POST /api/curriculum/import-syllabus and renders import summary", async () => {
		const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
		const initial = sampleCurriculum();
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.includes("/api/curriculum") && method === "GET") {
				calls.push({ url, method });
				return Response.json(initial);
			}
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			calls.push({ url, method, body });
			return Response.json({
				ok: true,
				course: { courseId: "os301", title: "Operating Systems" },
				chapters: [
					{ chapterId: "ch_1", title: "Processes & Threads" },
					{ chapterId: "ch_2", title: "Mutexes & Deadlocks" },
				],
				milestones: [{ milestoneId: "ms_1", title: "OS Midterm" }],
			});
		};

		let updatedCount = 0;
		await mountNode(
			<CurriculumManagerDrawer
				open={true}
				initialTab="import"
				onClose={() => {}}
				onCurriculumUpdated={() => {
					updatedCount += 1;
				}}
			/>,
		);

		const titleInput = document.querySelector<HTMLInputElement>('[data-testid="import-course-title"]');
		const termInput = document.querySelector<HTMLInputElement>('[data-testid="import-term-title"]');
		const syllabusInput = document.querySelector<HTMLTextAreaElement>('[data-testid="import-syllabus-text"]');
		const msTitleInput = document.querySelector<HTMLInputElement>('[data-testid="import-milestone-title"]');
		const msDateInput = document.querySelector<HTMLInputElement>('[data-testid="import-milestone-date"]');
		assert.ok(titleInput && termInput && syllabusInput && msTitleInput && msDateInput);

		await act(async () => {
			setFieldValue(titleInput, "Operating Systems");
			setFieldValue(termInput, "Fall 2026");
			setFieldValue(msTitleInput, "OS Midterm");
			setFieldValue(msDateInput, "2026-11-01");
			setFieldValue(syllabusInput, "# Processes & Threads\n# Mutexes & Deadlocks");
		});
		await clickEl('[data-testid="import-submit-btn"]');

		const importCall = calls.find((c) => c.url === "/api/curriculum/import-syllabus");
		assert.ok(importCall, "expected POST /api/curriculum/import-syllabus");
		assert.equal(importCall.body?.courseTitle, "Operating Systems");
		assert.equal(importCall.body?.termTitle, "Fall 2026");
		assert.equal(updatedCount, 1);
		const summaryBanner = document.querySelector('[data-testid="import-summary-banner"]');
		assert.ok(summaryBanner);
		assert.ok(summaryBanner.textContent?.includes("Operating Systems"));
		assert.ok(summaryBanner.textContent?.includes("2 L0 chapter(s)"));
	});
});

describe("MaintenancePanelDrawer — SSR & interactions", () => {
	it("returns empty markup when closed and renders night window, metrics, and task cards when open", async () => {
		assert.equal(
			renderToStaticMarkup(<MaintenancePanelDrawer open={false} onClose={() => {}} />),
			"",
		);

		await mountNode(
			<MaintenancePanelDrawer open={true} onClose={() => {}} initialStatus={sampleMaintenanceStatus()} />,
		);
		const html = document.body.innerHTML;
		assert.ok(html.includes('data-testid="maintenance-panel-drawer"'));
		assert.ok(html.includes('data-testid="maintenance-drill-count"'));
		assert.ok(html.includes(">42<"));
		assert.ok(html.includes(">3<"));
		assert.ok(html.includes("Connected"));
		assert.ok(html.includes("Night Consolidation"));
		assert.ok(html.includes("Local Embedding (/data/llama.cpp)"));
		assert.ok(html.includes("Reconcile Epistemic Sync"));
		assert.ok(html.includes("v1 Data Migration"));
		assert.ok(html.includes("llama-server unreachable"));
		assert.ok(html.includes("2026-12-08 01:15:00Z"));
	});

	it("triggers maintenance run and config update via POST /api/maintenance", async () => {
		const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
		const status = sampleMaintenanceStatus();
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url === "/api/maintenance" && method === "GET") {
				calls.push({ url, method });
				return Response.json(status);
			}
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			calls.push({ url, method, body });
			return Response.json({ ok: true });
		};

		await mountNode(<MaintenancePanelDrawer open={true} onClose={() => {}} />);

		await clickEl('[data-testid="maintenance-run-consolidation_batch"]');
		const runCall = calls.find(
			(c) => c.method === "POST" && c.body?.action === "run",
		);
		assert.ok(runCall);
		assert.equal(runCall.body?.kind, "consolidation_batch");

		await clickEl('[data-testid="maintenance-save-config"]');
		const cfgCall = calls.find(
			(c) => c.method === "POST" && c.body?.action === "update_config",
		);
		assert.ok(cfgCall);
		assert.equal(cfgCall.body?.nightWindowEnabled, true);
		assert.equal(cfgCall.body?.startHour, 1);
		assert.equal(cfgCall.body?.endHour, 5);
	});
});

describe("TodayQueueHome — Focus Brief actions (no duplicate workspace rail buttons)", () => {
	it("omits legacy Curriculum/Quick Drills/Maintenance/Canvas buttons and invokes Focus Brief actions when clicked", async () => {
		const html = renderToStaticMarkup(<TodayQueueHome queue={sampleQueue()} />);
		assert.ok(!html.includes('data-testid="today-queue-curriculum"'));
		assert.ok(!html.includes('data-testid="today-queue-drills"'));
		assert.ok(!html.includes('data-testid="today-queue-maintenance"'));
		assert.ok(!html.includes('data-testid="today-queue-switch-canvas"'));
		assert.ok(html.includes('data-testid="today-queue-adjust-schedule"'));
		assert.ok(html.includes('data-testid="today-queue-free-ask"'));

		let negotiated = 0;
		let asked = 0;
		await mountNode(
			<TodayQueueHome
				queue={sampleQueue()}
				onOpenNegotiate={() => {
					negotiated += 1;
				}}
				onFreeQuestion={() => {
					asked += 1;
				}}
			/>,
		);
		await clickEl('[data-testid="today-queue-adjust-schedule"]');
		await clickEl('[data-testid="today-queue-free-ask"]');
		assert.equal(negotiated, 1);
		assert.equal(asked, 1);
	});
});
