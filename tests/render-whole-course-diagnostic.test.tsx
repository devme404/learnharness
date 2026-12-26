import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
dom.window.HTMLElement.prototype.focus = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	HTMLInputElement: dom.window.HTMLInputElement,
	HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
	HTMLButtonElement: dom.window.HTMLButtonElement,
	CustomEvent: dom.window.CustomEvent,
	Event: dom.window.Event,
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
	requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
});

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { WholeCourseDiagnostic } = await import("../components/whole-course-diagnostic.tsx");
const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
const { DEFAULT_THEME } = await import("../src/core/themes.ts");
type DiagnosticOverviewResponse = import("../src/core/index.ts").DiagnosticOverviewResponse;

function withTelemetry(node: React.ReactNode, telemetryMode: boolean) {
	return (
		<AppearanceProvider initialAppearance={{ telemetryMode }} initialTheme={DEFAULT_THEME}>
			{node}
		</AppearanceProvider>
	);
}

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

function overview(overrides: Partial<NonNullable<DiagnosticOverviewResponse["overview"]>> = {}) {
	const base = {
		courseId: "c_diag",
		courseTitle: "Signals & Systems",
		lifecycle: "active",
		chapters: [
			{
				chapterId: "ch1",
				title: "Fourier",
				order: 1,
				materializationStatus: "materialized",
				nodeCount: 2,
				skeleton: false,
				completed: false,
			},
			{
				chapterId: "ch2",
				title: "Skeleton Chapter",
				order: 2,
				materializationStatus: "skeleton",
				nodeCount: 0,
				skeleton: true,
				completed: false,
			},
		],
		run: {
			runId: "run_1",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			status: "active" as const,
			batchSize: 4,
			currentBatchIndex: 0,
			totalBatches: 2,
			completedBatches: 0,
			plannedNodeCount: 2,
			plannedChapterCount: 2,
			assessedPlannedNodeCount: 1,
			outlineChapterCount: 1,
			assessedOutlineChapterCount: 0,
			skippedNodeIds: ["n_known"],
			batches: [
				{
					batchId: "batch_1",
					index: 0,
					chapterIds: ["ch1"],
					nodeIds: ["n1", "n2"],
					outlineOnlyChapterIds: [],
					status: "in_progress" as const,
					chatId: "chat_batch_1",
					assessedNodeIds: ["n1"],
					assessedNodeCount: 1,
					outlineAssessed: false,
				},
				{
					batchId: "batch_2",
					index: 1,
					chapterIds: ["ch2"],
					nodeIds: [],
					outlineOnlyChapterIds: ["ch2"],
					status: "pending" as const,
					assessedNodeIds: [],
					assessedNodeCount: 0,
					outlineAssessed: false,
				},
			],
		},
		mixed: null,
		delayedRetest: null,
		delayedRetestEntries: [
			{
				nodeId: "n_missed",
				nodeName: "Eigenvalue shift",
				chapterId: "ch1",
				chapterTitle: "Fourier",
				confidence: 0.9,
				mistakenAt: "2025-12-01T00:00:00.000Z",
				eventId: "ev_missed",
			},
		],
		stats: {
			delayedIndependentPasses: { numerator: 1, denominator: 2, percent: 50 },
			highConfidenceMistakeRecurrence: { numerator: 0, denominator: 1, percent: 0 },
			independentMethodChoice: { numerator: 1, denominator: 1, percent: 100 },
			skippedPractice: { numerator: 1, denominator: 4, percent: 25 },
			dismissedProblems: { numerator: 2, denominator: 5, percent: 40 },
			assessedCourseCoverage: { numerator: 2, denominator: 4, percent: 50 },
			assessedChapterCoverage: { numerator: 1, denominator: 2, percent: 50 },
			skeletonChapters: 1,
		},
		hasNodes: true,
		...overrides,
	};
	return base;
}

function responsePayload(): DiagnosticOverviewResponse {
	return {
		courses: [{ courseId: "c_diag", title: "Signals & Systems", lifecycle: "active" }],
		selectedCourseId: "c_diag",
		overview: overview(),
	};
}

async function flush() {
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
	});
}

async function mount(node: React.ReactNode) {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	await act(async () => root!.render(node));
	await flush();
}

describe("WholeCourseDiagnostic", () => {
	it("renders clean learner-facing copy, coverage progress, delayed retest entry, and evidence denominators", async () => {
		globalThis.fetch = (async (input) => {
			assert.equal(String(input).startsWith("/api/diagnostics"), true);
			return Response.json(responsePayload());
		}) as typeof fetch;
		await mount(
			<WholeCourseDiagnostic configured onOpenSetup={() => {}} onOpenSession={() => {}} />,
		);
		const panel = document.querySelector<HTMLElement>('[data-testid="whole-course-diagnostic"]');
		assert.ok(panel);
		assert.match(panel!.getAttribute("class") ?? "", /max-w-\[1240px\]/);
		const text = panel!.textContent ?? "";
		assert.match(text, /Whole-course diagnostic/);
		assert.match(text, /Check understanding across chapters, run timed chapter probes, or practice mixing methods\./);
		assert.match(text, /Batch 1 of 2/);
		assert.match(text, /Coverage: 1 \/ 2 concepts checked/);
		assert.match(text, /Outline only/);
		assert.doesNotMatch(text, /skeleton\/outline-only/);
		assert.doesNotMatch(text, /planned nodes assessed/);
		assert.doesNotMatch(text, /independent of automatic caps/);
		assert.doesNotMatch(text, /method \+ per-problem target/);
		assert.doesNotMatch(text, /allowed evidence/);
		assert.match(text, /Mistakes ready to retest/);
		assert.match(text, /Eigenvalue shift/);
		const delayedPasses = document.querySelector('[data-testid="diagnostic-stat-delayed-passes"]')!.textContent ?? "";
		assert.match(delayedPasses, /1 \/ 2/);
		assert.match(delayedPasses, /50%/);
		const recurrence = document.querySelector('[data-testid="diagnostic-stat-recurrence"]')!.textContent ?? "";
		assert.match(recurrence, /0 \/ 1/);
		const skipped = document.querySelector('[data-testid="diagnostic-stat-skipped"]')!.textContent ?? "";
		assert.match(skipped, /1 \/ 4/);
		const chapterCoverage = document.querySelector('[data-testid="diagnostic-stat-chapter-coverage"]')!.textContent ?? "";
		assert.match(chapterCoverage, /1 \/ 2/);
		assert.match(chapterCoverage, /1 outline only/);
		assert.match(panel!.textContent ?? "", /older drill types are excluded/);
	});

	it("keeps full technical qualifiers visible in telemetry mode", async () => {
		globalThis.fetch = (async (input) => {
			const url = String(input);
			if (url === "/api/themes") return Response.json({ themes: [] });
			assert.equal(url.startsWith("/api/diagnostics"), true);
			return Response.json(responsePayload());
		}) as typeof fetch;
		await mount(
			withTelemetry(
				<WholeCourseDiagnostic configured onOpenSetup={() => {}} onOpenSession={() => {}} />,
				true,
			),
		);
		const panel = document.querySelector('[data-testid="whole-course-diagnostic"]');
		assert.ok(panel);
		const text = panel!.textContent ?? "";
		assert.match(text, /Check a few concepts at a time, including chapters with only an outline\./);
		assert.match(text, /Coverage progress: 1 \/ 2 planned nodes assessed/);
		assert.match(text, /skeleton\/outline-only/);
		assert.match(text, /Delayed high-confidence errors ready for retest/);
		assert.match(text, /independent of automatic caps/);
		assert.match(text, /method \+ per-problem target/);
		assert.match(text, /allowed evidence/);
		const chapterCoverage = document.querySelector('[data-testid="diagnostic-stat-chapter-coverage"]')!.textContent ?? "";
		assert.match(chapterCoverage, /1 skeleton\/outline-only/);
		assert.match(panel!.textContent ?? "", /summaries and older text-matched drills are excluded/);
	});

	it("pins the diagnostic to courseId, fetches it directly, and hides the course dropdown", async () => {
		const urls: string[] = [];
		const payload: DiagnosticOverviewResponse = {
			...responsePayload(),
			courses: [
				...responsePayload().courses,
				{ courseId: "c_other", title: "Control Systems", lifecycle: "active" },
			],
		};
		globalThis.fetch = (async (input) => {
			urls.push(String(input));
			return Response.json(payload);
		}) as typeof fetch;
		await mount(
			<WholeCourseDiagnostic
				courseId="c_diag"
				configured
				onOpenSetup={() => {}}
				onOpenSession={() => {}}
			/>,
		);
		assert.equal(urls[0], "/api/diagnostics?courseId=c_diag");
		assert.equal(document.querySelector('[data-testid="diagnostic-course-select"]'), null);
	});

	it("omits page-level wrapper margins when embedded", async () => {
		globalThis.fetch = (async () => Response.json(responsePayload())) as typeof fetch;
		await mount(
			<WholeCourseDiagnostic
				configured
				embedded
				onOpenSetup={() => {}}
				onOpenSession={() => {}}
			/>,
		);
		const panel = document.querySelector<HTMLElement>('[data-testid="whole-course-diagnostic"]');
		assert.ok(panel);
		const className = panel!.getAttribute("class") ?? "";
		assert.ok(!className.includes("max-w-[1240px]"));
		assert.ok(!className.includes("px-6"));
	});

	it("starts mixed practice and advances through POST /api/diagnostics", async () => {
		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		globalThis.fetch = (async (input, init) => {
			const url = String(input);
			if (init?.method === "POST") {
				const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
				calls.push({ url, body });
				return Response.json({
					ok: true,
					action: body.action,
					overview: overview(),
					session: {
						chatId: body.action === "start_mixed" ? "chat_mixed" : "chat_batch_2",
						title: "Diagnostic",
						openingPrompt: "Start now",
					},
				});
			}
			return Response.json(responsePayload());
		}) as typeof fetch;
		const opened: Array<{ chatId: string; openingPrompt?: string }> = [];
		await mount(
			<WholeCourseDiagnostic
				configured
				onOpenSetup={() => {}}
				onOpenSession={(session) => opened.push(session)}
			/>,
		);

		const mixedButton = document.querySelector<HTMLButtonElement>('[data-testid="diagnostic-start-mixed"]');
		assert.ok(mixedButton);
		await act(async () => {
			mixedButton!.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
		});
		await flush();
		assert.deepEqual(calls[0], {
			url: "/api/diagnostics",
			body: { action: "start_mixed", courseId: "c_diag" },
		});
		assert.equal(opened[0]?.chatId, "chat_mixed");
		assert.equal(opened[0]?.openingPrompt, "Start now");

		const advanceButton = document.querySelector<HTMLButtonElement>('[data-testid="diagnostic-advance"]');
		assert.ok(advanceButton);
		await act(async () => {
			advanceButton!.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
		});
		await flush();
		assert.deepEqual(calls[1]?.body, { action: "advance", courseId: "c_diag" });
		assert.equal(opened[1]?.chatId, "chat_batch_2");
	});

	it("routes unconfigured starts to setup without creating a session", async () => {
		let fetchCount = 0;
		let setupOpened = 0;
		globalThis.fetch = (async (input, init) => {
			if (init?.method === "POST") fetchCount++;
			if (String(input).startsWith("/api/diagnostics") && !init?.method) {
				return Response.json(responsePayload());
			}
			return Response.json({});
		}) as typeof fetch;
		await mount(
			<WholeCourseDiagnostic
				configured={false}
				onOpenSetup={() => {
					setupOpened++;
				}}
				onOpenSession={() => {}}
			/>,
		);
		const start = document.querySelector<HTMLButtonElement>('[data-testid="diagnostic-advance"]');
		assert.ok(start);
		await act(async () => {
			start!.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
		});
		await flush();
		assert.equal(setupOpened, 1);
		assert.equal(fetchCount, 0);
	});

	it("starts a voluntary chapter gap probe from the accessible chapter selector", async () => {
		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		globalThis.fetch = (async (input, init) => {
			const url = String(input);
			if (init?.method === "POST") {
				const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
				calls.push({ url, body });
				return Response.json({
					ok: true,
					action: body.action,
					overview: overview(),
					session: {
						chatId: "chat_chapter_probe",
						title: "Chapter probe · Fourier",
						openingPrompt: "One integrated no-hint problem.",
					},
				});
			}
			return Response.json(responsePayload());
		}) as typeof fetch;
		const opened: Array<{ chatId: string; openingPrompt?: string }> = [];
		await mount(
			<WholeCourseDiagnostic
				configured
				onOpenSetup={() => {}}
				onOpenSession={(session) => opened.push(session)}
			/>,
		);
		const select = document.querySelector<HTMLSelectElement>(
			'select[aria-label="Chapter to probe"]',
		);
		assert.ok(select);
		const budgetSelect = document.querySelector<HTMLSelectElement>(
			'select[aria-label="Chapter probe time budget"]',
		);
		assert.ok(budgetSelect);
		assert.deepEqual(
			[...budgetSelect!.options].map((option) => option.value),
			["6", "15", "30"],
		);
		await act(async () => {
			const option = [...budgetSelect!.options].find((candidate) => candidate.value === "30");
			assert.ok(option);
			option.selected = true;
			budgetSelect!.dispatchEvent(
				new dom.window.Event("change", { bubbles: true, cancelable: true }),
			);
		});
		await flush();
		const probeButton = document.querySelector<HTMLButtonElement>(
			'[data-testid="diagnostic-start-chapter-probe"]',
		);
		assert.ok(probeButton);
		assert.equal(probeButton!.disabled, false);
		await act(async () => {
			probeButton!.dispatchEvent(
				new dom.window.Event("click", { bubbles: true, cancelable: true }),
			);
		});
		await flush();
		assert.deepEqual(calls[0], {
			url: "/api/diagnostics",
			body: {
				action: "start_chapter_probe",
				courseId: "c_diag",
				chapterId: "ch1",
				budgetMinutes: 30,
			},
		});
		assert.equal(opened[0]?.chatId, "chat_chapter_probe");
		assert.equal(opened[0]?.openingPrompt, "One integrated no-hint problem.");
	});
});
