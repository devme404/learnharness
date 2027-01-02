import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
// Enable React's input-event path before loading react-dom.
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

const storageMap = new Map<string, string>();
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	HTMLInputElement: dom.window.HTMLInputElement,
	HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
	CustomEvent: dom.window.CustomEvent,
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
	MutationObserver: class {
		observe() {}
		disconnect() {}
		takeRecords() {
			return [];
		}
	},
	// HostDialog mounts RemoveScroll, which reads computed padding/borders.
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
const { renderToStaticMarkup } = await import("react-dom/server");
const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
const { TodayQueueHome, dueState } = await import("../components/harness/today-queue-home.tsx");
const { TimeAllocation } = await import("../components/harness/today/TimeAllocation.tsx");
const { TodayHero } = await import("../components/harness/today/TodayHero.tsx");
const { AgendaList } = await import("../components/harness/today/AgendaList.tsx");
const { formatActionLabel, formatHumanReason, formatStudyBlockCount } = await import("../components/harness/today/format.ts");
type TodayQueueData = import("../components/harness/today-queue-home.tsx").TodayQueueData;
type TodayDiagnosticPrompt = import("../components/harness/today-queue-home.tsx").TodayDiagnosticPrompt;
const { ScheduleNegotiateDrawer } = await import("../components/harness/schedule-negotiate-drawer.tsx");
type ScheduleNegotiateResult = import("../components/harness/schedule-negotiate-drawer.tsx").ScheduleNegotiateResult;
const { Home } = await import("../components/home.tsx");
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { ServerEventsProvider } = await import("../components/server-events.tsx");
const { SidebarProvider } = await import("../components/sidebar.tsx");
const { ActivityProvider } = await import("../components/activity-dock.tsx");
const { PluginsProvider } = await import("../components/plugins.tsx");
const { AppearanceProvider } = await import("../components/settings/appearance.tsx");
const { SettingsDialogProvider } = await import("../components/settings/settings-dialog.tsx");
const { DEFAULT_THEME } = await import("../src/core/themes.ts");
const { learningDateIso } = await import("../src/core/learning-date.ts");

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

describe("dueState — malformed dates never become NaN, Shanghai learning day", () => {
	const now = new Date("2026-01-10T04:00:00Z"); // 12:00 Asia/Shanghai

	it("labels empty and invalid dates neutrally and never marks them overdue", () => {
		for (const dueDate of ["", "not-a-date", "2026-13-45", "2026-02-30"]) {
			assert.deepEqual(dueState(dueDate, now), { label: "no due date", overdue: false }, dueDate);
		}
	});

	it("keeps the real countdown for valid dates", () => {
		assert.deepEqual(dueState("2026-01-05", now), { label: "5d overdue", overdue: true });
		assert.deepEqual(dueState("2026-01-10", now), { label: "due today", overdue: false });
		assert.deepEqual(dueState("2026-01-12", now), { label: "in 2 days", overdue: false });
	});

	it("flips the learning day at Asia/Shanghai midnight, not browser-local midnight", () => {
		const beforeShanghaiMidnight = new Date("2026-01-10T15:30:00Z"); // Jan 10 23:30 Shanghai
		const afterShanghaiMidnight = new Date("2026-01-10T16:30:00Z"); // Jan 11 00:30 Shanghai
		assert.deepEqual(dueState("2026-01-11", beforeShanghaiMidnight), {
			label: "in 1 day",
			overdue: false,
		});
		assert.deepEqual(dueState("2026-01-11", afterShanghaiMidnight), {
			label: "due today",
			overdue: false,
		});
		assert.deepEqual(dueState("2026-01-10", afterShanghaiMidnight), {
			label: "1d overdue",
			overdue: true,
		});
	});
});

function sampleQueue(): TodayQueueData {
	return {
		items: [
			{
				itemId: "q:new_encode:n_laplace",
				nodeId: "n_laplace",
				title: "Laplace Transform Region of Convergence",
				courseId: "ee201",
				chapterId: "ch_laplace",
				actionKind: "new_encode",
				phase: "encode",
				estimatedMinutes: 20,
				expectedReadinessGain: 0.42,
				priorityScore: 0.021,
				retrievability: 0,
				milestoneIds: ["m_midterm"],
				reasons: ["outer_fringe_ready"],
			},
			{
				itemId: "q:practice_interleave:n_mutex",
				nodeId: "n_mutex",
				title: "Mutex Lock Ordering Deadlock Avoidance",
				courseId: "cs301",
				chapterId: "ch_sync",
				actionKind: "practice_interleave",
				phase: "interleave_practice",
				estimatedMinutes: 10,
				expectedReadinessGain: 0.18,
				priorityScore: 0.018,
				retrievability: 0.78,
				milestoneIds: ["m_os_quiz"],
				reasons: ["fsrs_due"],
			},
		],
		totalMinutes: 30,
		budgetMinutes: 60,
		rawBudgetMinutes: 60,
		budgetAssumption: "term_default",
		timeSource: "dtudy-autonomous",
		remainingMinutes: 30,
		energyLevel: 0.7,
		blockedByConstraints: [],
		outerFringeCount: 3,
		skippedNodeIds: [],
		triageProposal: {
			proposalId: "triage_21d_1000",
			reason: "Horizon budget deficit of 45 minutes",
			horizonDays: 21,
			totalRequiredMinutes: 645,
			totalAvailableMinutes: 600,
			deficitMinutes: 45,
			atRiskMilestoneIds: ["m_midterm"],
			preservedHubNodeIds: ["n_laplace", "n_eigen"],
			recommendedDeferrals: [
				{
					nodeId: "n_peripheral_bode",
					title: "Bode Asymptote Corner Tweaks",
					courseId: "ee201",
					outDegree: 0,
					downstreamReach: 0,
					estimatedMinutes: 25,
					reason: "Low-out-degree peripheral leaf node",
				},
			],
			estimatedMinutesSaved: 25,
			projectedReadinessAfterTriage: 0.87,
			suggestedPatch: {
				patchId: "triage_21d_1000",
				summary: "Defer 1 peripheral node (~25 min) to protect 2 core hub(s).",
				operations: [
					{
						op: "triage_defer_nodes",
						courseId: "ee201",
						nodeIds: ["n_peripheral_bode"],
						reason: "MPC horizon triage",
					},
				],
				createdAt: "2026-12-07T00:00:00.000Z",
			},
		},
		externalSyncPrompt: {
			pendingChapters: [
				{
					chapterId: "ch_fourier",
					courseId: "ee201",
					title: "Fourier Series & Convergence",
					targetDate: "2026-12-08",
					nodeCount: 4,
				},
			],
			message: "1 scheduled chapter(s) have uncovered nodes ready for external coverage confirmation.",
		},
		codeDefenseSummary: {
			pendingHotspots: 2,
			recentSnapshots: 1,
			projects: [{ projectId: "proj_raft", name: "raft-kv", pendingHotspots: 2 }],
			message: "2 hotspot(s) across raft-kv ready for oral code defense.",
		},
		horizonFeasible: false,
		milestoneForecasts: [],
	};
}

function dayIso(offsetDays: number): string {
	return learningDateIso(Date.now() + offsetDays * 86_400_000);
}

function unknownMilestoneForecast(
	overrides: Partial<TodayQueueData["milestoneForecasts"][number]> = {},
): TodayQueueData["milestoneForecasts"][number] {
	return {
		milestoneId: "m_midterm",
		courseId: "ee201",
		title: "Signals Midterm",
		dueDate: dayIso(5),
		targetRetention: 0.85,
		projectedReadiness: null,
		coveredNodeCount: 0,
		totalActiveNodeCount: 0,
		deferredNodeCount: 0,
		feasible: false,
		status: "unknown",
		riskStatus: "unknown",
		scopeStatus: "unspecified",
		evidenceStatus: "insufficient",
		deadlineStatus: "upcoming",
		timeAssumption: "unconfirmed",
		riskReasons: ["scope_unspecified"],
		...overrides,
	};
}

function curriculumFixture(overrides: {
	courses?: Array<Record<string, unknown>>;
	chapters?: Array<Record<string, unknown>>;
	milestones?: Array<Record<string, unknown>>;
} = {}) {
	return {
		terms: [],
		courses: overrides.courses ?? [
			{
				courseId: "ee201",
				title: "Signals & Systems",
				lifecycle: "active",
				memoryPoolId: "formal_derivation",
				targetRetentionBand: [0.85, 0.92],
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: ["exam"] },
			},
		],
		chapters: overrides.chapters ?? [
			{
				chapterId: "ch_laplace",
				courseId: "ee201",
				order: 1,
				title: "Laplace Transform",
				targetDate: dayIso(1),
				materializationStatus: "materialized",
				nodeIds: [],
			},
		],
		milestones: overrides.milestones ?? [],
		constraints: [],
		patches: [],
	};
}

function chapterRow(overrides: Record<string, unknown>) {
	return {
		chapterId: "ch_row",
		courseId: "ee201",
		order: 1,
		title: "Chapter",
		materializationStatus: "skeleton",
		nodeIds: [],
		...overrides,
	};
}

function chatRow(overrides: Record<string, unknown>) {
	return {
		id: "chat_row",
		title: "Session",
		createdAt: "2026-12-01T00:00:00.000Z",
		updatedAt: "2026-12-10T00:00:00.000Z",
		kind: "teach",
		messageCount: 2,
		phase: "probe",
		pendingQuestion: false,
		pendingProblem: false,
		busy: false,
		compacting: false,
		...overrides,
	};
}

function sampleNegotiatePreview(): ScheduleNegotiateResult {
	return {
		action: "preview",
		patch: {
			patchId: "patch_demo_1",
			summary: "Set daily budget to 40m and boost EE201 before midterm.",
			reason: "User requested lighter daily load while protecting EE201.",
			operations: [
				{
					op: "add_constraint",
					constraint: {
						id: "con_budget_40",
						kind: "daily_budget",
						maxMinutesPerDay: 40,
						active: true,
						createdAt: "2026-12-07T00:00:00.000Z",
					},
				},
			],
			createdAt: "2026-12-07T00:00:00.000Z",
		},
		preview: {
			patchId: "patch_demo_1",
			summary: "Set daily budget to 40m and boost EE201 before midterm.",
			horizonDays: 21,
			beforeFeasible: false,
			afterFeasible: true,
			beforeAvailableMinutes: 1260,
			afterAvailableMinutes: 840,
			deltaAvailableMinutes: -420,
			forgettingRiskBefore: 3,
			forgettingRiskAfter: 1,
			deltaForgettingRisk: -2,
			forgettingRiskNodeIdsAfter: ["n_extra"],
			deferredNodeCountBefore: 0,
			deferredNodeCountAfter: 1,
			affectedCourseIds: ["ee201"],
			milestoneDiffs: [
				{
					milestoneId: "m_midterm",
					courseId: "ee201",
					title: "Signals Midterm",
					dueDate: "2026-12-20",
					targetRetention: 0.85,
					beforeReadiness: 0.72,
					afterReadiness: 0.89,
					deltaReadiness: 0.17,
					beforeFeasible: false,
					afterFeasible: true,
				},
			],
		},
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

async function flush(ms = 0) {
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
		if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
	});
}

function emptyCurriculum() {
	return {
		terms: [],
		courses: [],
		chapters: [],
		milestones: [],
		constraints: [],
		patches: [],
	};
}

function installTodayFetch(
	handler?: (url: string, init?: RequestInit) => Response | Promise<Response> | null,
) {
	globalThis.fetch = async (input, init) => {
		const url = String(input);
		const handled = handler?.(url, init) ?? null;
		if (handled) return handled;
		if (url === "/api/chats") return Response.json({ chats: [] });
		if (url === "/api/curriculum") return Response.json(emptyCurriculum());
		if (url.startsWith("/api/queue")) return Response.json({});
		if (url.includes("/api/models")) {
			return Response.json({ providers: [], models: [], slots: { strong: null, cheap: null, vision: null } });
		}
		if (url.includes("/api/plugins")) return Response.json({ plugins: [] });
		return Response.json({});
	};
}

function setTextareaValue(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
	const proto =
		el instanceof dom.window.HTMLTextAreaElement
			? dom.window.HTMLTextAreaElement.prototype
			: dom.window.HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
	el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

describe("TodayQueueHome — SSR & interactive actions", () => {
	it("renders hero card, compact list, external confirmation strip, single Code Defense entry, and Triage banner", () => {
		const html = renderToStaticMarkup(<TodayQueueHome queue={sampleQueue()} />);
		assert.ok(html.includes('data-testid="today-queue-hero"'));
		assert.ok(html.includes("Laplace Transform Region of Convergence"));
		assert.ok(html.includes('data-testid="today-queue-list"'));
		assert.ok(html.includes("Mutex Lock Ordering Deadlock Avoidance"));
		assert.ok(html.includes('data-testid="external-sync-prompt"'));
		assert.ok(html.includes("Fourier Series &amp; Convergence"));
		assert.equal(html.split('data-testid="code-defense-entry"').length - 1, 1, "one daily Code Defense entry");
		assert.ok(html.includes('data-testid="triage-proposal-banner"'));
		assert.ok(html.includes("Bode Asymptote Corner Tweaks"));
		assert.ok(!html.includes('data-testid="today-queue-switch-canvas"'));
		assert.ok(html.includes('data-testid="today-queue-free-ask"'));
		assert.ok(html.includes('data-testid="today-queue-adjust-schedule"'));
		assert.ok(html.includes("Not yet encoded"), "unseen memory is labelled honestly");
		assert.ok(!html.includes('aria-label="Memory strength"'), "unseen work renders no fake 4% memory bar");
		assert.ok(html.includes("Confirm what class has covered to shape today"));
		assert.ok(!html.includes("Coverage choices never mark the chapter done or demonstrate mastery."));
		assert.ok(!html.includes("Study with Dtudy still teaches and practices it normally."));
		assert.ok(!html.includes("Test first checks what you already know."));
		assert.ok(!html.includes("Not covered hides this prompt for today only and keeps the lesson."));
		assert.ok(!html.includes("Keep for later leaves it pending."));
		assert.ok(html.includes("Covered · study with Dtudy"));
		assert.ok(html.includes("Covered · test first"));
		assert.ok(html.includes("Keep for later"));
		assert.ok(html.includes("Not covered"));
		assert.ok(!html.includes('data-testid="today-review-rail"'));
		assert.ok(!html.includes("No review items in today"));
	});

	it("renders nothing for diagnostics when none are ready and compact actionable rows when present", async () => {
		const base = sampleQueue();
		const emptyHtml = renderToStaticMarkup(<TodayQueueHome queue={{ ...base, diagnosticPrompts: [] }} />);
		assert.ok(!emptyHtml.includes('data-testid="today-diagnostic-prompts"'));
		const absentHtml = renderToStaticMarkup(<TodayQueueHome queue={base} />);
		assert.ok(!absentHtml.includes('data-testid="today-diagnostic-prompts"'));

		const prompts: TodayDiagnosticPrompt[] = [
			{
				kind: "active_batch",
				courseId: "ee201",
				courseTitle: "Signals & Systems",
				label: "Resume diagnostic batch",
				detail: "Batch 2 of 4",
				chatId: "chat_diag_batch",
				batchIndex: 1,
				totalBatches: 4,
			},
			{
				kind: "delayed_retest",
				courseId: "cs301",
				courseTitle: "Operating Systems",
				label: "Retest delayed errors",
				detail: "3 high-confidence misses ready",
				dueCount: 3,
			},
		];
		const html = renderToStaticMarkup(
			<TodayQueueHome queue={{ ...base, diagnosticPrompts: prompts }} />,
		);
		assert.ok(html.includes('data-testid="today-diagnostic-prompts"'));
		assert.ok(html.includes("Resume diagnostic batch"));
		assert.ok(html.includes("Batch 2 of 4"));
		assert.ok(html.includes("Retest delayed errors"));
		assert.ok(html.includes("3 high-confidence misses ready"));
		assert.ok(html.includes("Open batch"));
		assert.ok(html.includes("Start retest"));

		const opened: TodayDiagnosticPrompt[] = [];
		await mountNode(
			<TodayQueueHome
				queue={{ ...base, diagnosticPrompts: prompts }}
				onOpenDiagnosticPrompt={(prompt) => opened.push(prompt)}
			/>,
		);
		await clickEl(
			'[data-testid="today-diagnostic-prompt-action-active_batch-ee201"]',
		);
		await clickEl(
			'[data-testid="today-diagnostic-prompt-action-delayed_retest-cs301"]',
		);
		assert.deepEqual(opened, prompts);
	});

	it("renders at-risk triage without a zero-minute overload badge or unknown readiness", () => {
		const queue = sampleQueue();
		queue.triageProposal = {
			...queue.triageProposal!,
			reason: "Milestone at risk within 21 days: Midterm Exam",
			deficitMinutes: 0,
			atRiskMilestoneIds: ["m_midterm"],
			projectedReadinessAfterTriage: null,
		};
		const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
		assert.ok(html.includes("Milestone at risk"));
		assert.ok(!html.includes("Schedule overload"));
		assert.ok(!html.includes("−0 min"));
		assert.ok(!html.includes("Projected readiness"));
		assert.ok(!html.includes("未知"));
	});

	it("distinguishes an incomplete forecast from a tight schedule", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2030-04-10T04:00:00.000Z") }); // Apr 10 12:00 Shanghai
		try {
			const queue = sampleQueue();
			queue.triageProposal = null;
			queue.horizonFeasible = false;
			queue.milestoneForecasts = [unknownMilestoneForecast({ dueDate: dayIso(5) })];
			const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
			assert.ok(html.includes("Forecast incomplete"));
			assert.ok(!html.includes("Schedule tight"));
			assert.ok(!html.includes('data-testid="triage-proposal-banner"'));
		} finally {
			t.mock.timers.reset();
		}
	});

	it("marks a past-due milestone overdue instead of forecast incomplete", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2030-04-10T04:00:00.000Z") }); // Apr 10 12:00 Shanghai
		try {
			const queue = sampleQueue();
			queue.triageProposal = null;
			queue.horizonFeasible = false;
			queue.milestoneForecasts = [
				unknownMilestoneForecast({
					dueDate: dayIso(-5),
					status: "overdue",
					deadlineStatus: "overdue",
				}),
			];
			const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
			assert.ok(html.includes("Milestone overdue"));
			assert.ok(html.includes("5d overdue"));
			assert.ok(!html.includes("Forecast incomplete"));
			assert.ok(!html.includes("Schedule tight"));
			assert.ok(!html.includes('data-testid="today-forecast-incomplete"'));
			assert.ok(!html.includes('data-testid="triage-proposal-banner"'));
		} finally {
			t.mock.timers.reset();
		}
	});

	it("submits external chapter confirmation to POST /api/queue/external-confirm with optional exception note", async () => {
		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		installTodayFetch((url, init) => {
			if (url === "/api/queue/external-confirm") {
				calls.push({
					url,
					body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
				});
				return Response.json({
					ok: true,
					chapterId: "ch_fourier",
					courseId: "ee201",
					action: "confirm",
					updatedNodeIds: ["n1"],
					appendedEvents: 1,
				});
			}
			return null;
		});

		const confirmed: Array<{ id: string; action: string }> = [];
		await mountNode(
			<TodayQueueHome
				queue={sampleQueue()}
				onExternalConfirmed={(id, action) => confirmed.push({ id, action })}
			/>,
		);

		const noteInput = document.querySelector<HTMLInputElement>('[data-testid="external-note-ch_fourier"]');
		assert.equal(noteInput, null, "exception note stays hidden until requested");
		await clickEl('[data-testid="external-note-toggle-ch_fourier"]');
		const revealedNoteInput = document.querySelector<HTMLInputElement>('[data-testid="external-note-ch_fourier"]');
		assert.ok(revealedNoteInput);
		await act(async () => {
			setTextareaValue(revealedNoteInput, "Professor skipped Gibb's proof");
		});
		await clickEl('[data-testid="external-confirm-ch_fourier"]');

		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, "/api/queue/external-confirm");
		assert.deepEqual(calls[0]!.body, {
			chapterId: "ch_fourier",
			action: "confirm",
			exceptionNote: "Professor skipped Gibb's proof",
		});
		assert.deepEqual(confirmed, [{ id: "ch_fourier", action: "confirm" }]);
		assert.equal(document.querySelector('[data-testid="external-chapter-ch_fourier"]'), null);
	});
});

describe("Today desk — continue, reviews, week rail, and action honesty", () => {
	it("shows the newest real unfinished session as Continue with joined course/chapter names and chapter deep link", async () => {
		installTodayFetch((url) => {
			if (url === "/api/chats") {
				return Response.json({
					chats: [
						chatRow({
							id: "chat_old_open",
							title: "Older open loop",
							updatedAt: "2026-12-09T04:00:00.000Z",
							pendingQuestion: true,
							learningContext: { courseId: "ee201", chapterId: "ch_laplace" },
						}),
						chatRow({
							id: "chat_fresh_open",
							title: "Convolution intuition",
							updatedAt: "2026-12-11T04:00:00.000Z",
							pendingQuestion: true,
							learningContext: { courseId: "ee201", chapterId: "ch_laplace" },
						}),
						chatRow({
							id: "chat_completed",
							title: "Completed check",
							updatedAt: "2026-12-12T04:00:00.000Z",
							pendingQuestion: true,
							completedAt: "2026-12-12T05:00:00.000Z",
						}),
					],
				});
			}
			if (url === "/api/curriculum") return Response.json(curriculumFixture());
			return null;
		});

		await mountNode(<TodayQueueHome queue={sampleQueue()} />);
		await flush();

		const card = document.querySelector('[data-testid="today-continue-card"]');
		assert.ok(card, "open loop card renders");
		assert.ok(card.textContent?.includes("Convolution intuition"));
		assert.ok(card.textContent?.includes("Signals & Systems"));
		assert.ok(card.textContent?.includes("Laplace Transform"));
		assert.ok(card.textContent?.includes("Unanswered check waiting"));
		assert.ok(card.textContent?.includes("Last active"));
		assert.ok(!card.textContent?.includes("ee201"), "raw course slug never shown");
		assert.ok(!card.textContent?.includes("ch_laplace"), "raw chapter slug never shown");
		const returnLink = document.querySelector<HTMLAnchorElement>('[data-testid="today-continue-return"]');
		assert.equal(returnLink?.getAttribute("href"), "/chat/chat_fresh_open");
		assert.equal(returnLink?.textContent?.trim(), "Return to question");
		const chapterLink = document.querySelector<HTMLAnchorElement>('[data-testid="today-continue-chapter"]');
		assert.equal(chapterLink?.getAttribute("href"), "/courses?course=ee201&chapter=ch_laplace");
		assert.equal(chapterLink?.textContent?.trim(), "Open chapter");
	});

	it("deduplicates the Continue session from In progress active sessions", async () => {
		installTodayFetch((url) => {
			if (url === "/api/chats") {
				return Response.json({
					chats: [
						chatRow({
							id: "chat_fresh_open",
							title: "Convolution intuition",
							pendingQuestion: true,
							updatedAt: "2026-12-11T04:00:00.000Z",
							learningContext: { courseId: "ee201", chapterId: "ch_laplace" },
						}),
					],
				});
			}
			if (url === "/api/curriculum") return Response.json(curriculumFixture());
			return null;
		});
		const queue = sampleQueue();
		queue.progress = {
			active: [
				{
					chatId: "chat_fresh_open",
					title: "Convolution intuition",
					activityRef: "ref_active",
					courseId: "ee201",
					minutes: 5,
					measured: false,
				},
				{
					chatId: "chat_other_active",
					title: "Other active session",
					activityRef: "ref_other",
					courseId: "ee201",
					minutes: 4,
					measured: false,
				},
			],
			completed: [],
			measuredMinutes: 0,
			estimatedMinutes: 9,
			usedMinutes: 0,
			addedMinutes: 0,
			date: learningDateIso(),
		};
		await mountNode(<TodayQueueHome queue={queue} />);
		await flush();
		assert.ok(document.querySelector('[data-testid="today-continue-card"]'));
		assert.equal(
			document.querySelector('[data-testid="today-progress-active-chat_fresh_open"]'),
			null,
			"Continue session is not repeated in In progress",
		);
		assert.ok(
			document.querySelector('[data-testid="today-progress-active-chat_other_active"]'),
		);
	});

	it("omits the Continue card when no unfinished session is waiting, and labels a pending problem honestly", async () => {
		installTodayFetch((url) => {
			if (url === "/api/chats") {
				return Response.json({
					chats: [
						chatRow({ id: "idle", updatedAt: "2026-12-11T04:00:00.000Z" }),
						chatRow({
							id: "done",
							updatedAt: "2026-12-12T04:00:00.000Z",
							pendingProblem: true,
							completedAt: "2026-12-12T05:00:00.000Z",
						}),
					],
				});
			}
			if (url === "/api/curriculum") return Response.json(curriculumFixture());
			return null;
		});
		await mountNode(<TodayQueueHome queue={sampleQueue()} />);
		await flush();
		assert.equal(document.querySelector('[data-testid="today-continue-card"]'), null);

		await act(async () => root?.unmount());
		root = null;
		host?.remove();
		host = null;

		installTodayFetch((url) => {
			if (url === "/api/chats") {
				return Response.json({
					chats: [
						chatRow({
							id: "problem_open",
							title: "Eigenvalue problem",
							pendingProblem: true,
							updatedAt: "2026-12-11T04:00:00.000Z",
							learningContext: { courseId: "ee201", chapterId: "ch_laplace" },
						}),
					],
				});
			}
			if (url === "/api/curriculum") return Response.json(curriculumFixture());
			return null;
		});
		await mountNode(<TodayQueueHome queue={sampleQueue()} />);
		await flush();
		const card = document.querySelector('[data-testid="today-continue-card"]');
		assert.ok(card?.textContent?.includes("Problem in progress"));
	});

	it("keeps a deferred lecture-coverage row pending and triggers controlled refresh for both defer and skip", async () => {
		const posts: Array<Record<string, unknown>> = [];
		installTodayFetch((url, init) => {
			if (url === "/api/queue/external-confirm") {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				posts.push(body);
				return Response.json({
					ok: true,
					chapterId: "ch_fourier",
					courseId: "ee201",
					action: body.action,
					updatedNodeIds: [],
					appendedEvents: 0,
				});
			}
			return null;
		});
		let refreshes = 0;
		const confirmed: Array<{ id: string; action: string }> = [];
		await mountNode(
			<TodayQueueHome
				queue={sampleQueue()}
				onExternalConfirmed={(id, action) => confirmed.push({ id, action })}
				onRefreshQueue={() => {
					refreshes += 1;
				}}
			/>,
		);

		await clickEl('[data-testid="external-defer-ch_fourier"]');
		await flush();
		assert.equal(posts.at(-1)?.action, "defer");
		assert.ok(
			document.querySelector('[data-testid="external-chapter-ch_fourier"]'),
			"defer keeps the chapter row pending",
		);
		assert.ok(document.body.textContent?.includes("Kept for later"));
		assert.equal(refreshes, 1, "controlled defer triggers parent refresh");

		await clickEl('[data-testid="external-skip-ch_fourier"]');
		await flush();
		assert.equal(posts.at(-1)?.action, "skip");
		assert.equal(document.querySelector('[data-testid="external-chapter-ch_fourier"]'), null);
		assert.equal(refreshes, 2, "controlled skip triggers parent refresh");
		assert.deepEqual(confirmed, [
			{ id: "ch_fourier", action: "defer" },
			{ id: "ch_fourier", action: "skip" },
		]);
	});

	it("returns a skipped lecture-coverage prompt after the next Shanghai learning day refresh in a mounted view", async () => {
		const originalNow = Date.now;
		let now = Date.parse("2030-04-10T15:30:00.000Z"); // Apr 10 23:30 Shanghai
		Date.now = () => now;
		try {
			installTodayFetch((url, init) => {
				if (url === "/api/queue/external-confirm") {
					const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
					return Response.json({
						ok: true,
						chapterId: "ch_fourier",
						courseId: "ee201",
						action: body.action,
						updatedNodeIds: [],
						appendedEvents: 0,
					});
				}
				return null;
			});
			let publishQueue: ((next: TodayQueueData) => void) | null = null;
			function Harness() {
				const [queue, setQueue] = React.useState<TodayQueueData>(() => sampleQueue());
				publishQueue = setQueue;
				return <TodayQueueHome queue={queue} onRefreshQueue={() => {}} />;
			}
			await mountNode(<Harness />);
			assert.ok(document.querySelector('[data-testid="external-chapter-ch_fourier"]'));
			await clickEl('[data-testid="external-skip-ch_fourier"]');
			await flush();
			assert.equal(document.querySelector('[data-testid="external-chapter-ch_fourier"]'), null);

			now = Date.parse("2030-04-10T16:30:00.000Z"); // Apr 11 00:30 Shanghai
			await act(async () => {
				publishQueue?.(sampleQueue());
			});
			await flush();
			assert.ok(
				document.querySelector('[data-testid="external-chapter-ch_fourier"]'),
				"next day's refreshed queue shows the prompt even in the mounted view",
			);
		} finally {
			Date.now = originalNow;
		}
	});

	it("renders review items in the agenda with real reasons while preserving solver order and without a duplicate review rail", () => {
		const queue = sampleQueue();
		queue.triageProposal = null;
		queue.externalSyncPrompt = null;
		queue.codeDefenseSummary = { pendingHotspots: 0, recentSnapshots: 0, projects: [], message: null };
		queue.items = [
			{
				...(queue.items[0]!),
				itemId: "q:new_encode:n_first",
				nodeId: "n_first",
				title: "First new concept",
				actionKind: "new_encode",
				phase: "encode",
				reasons: ["outer_fringe_ready"],
			},
			{
				...(queue.items[0]!),
				itemId: "q:review_recall:n_review_a",
				nodeId: "n_review_a",
				title: "Review A",
				actionKind: "review_recall",
				phase: "encode",
				reasons: ["fsrs_due"],
				retrievability: 0.7,
			},
			{
				...(queue.items[0]!),
				itemId: "q:micro_repair:n_review_b",
				nodeId: "n_review_b",
				title: "Repair B",
				actionKind: "micro_repair",
				phase: "encode",
				reasons: ["retention_below_band"],
				retrievability: 0.4,
			},
		];
		const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
		assert.ok(!html.includes('data-testid="today-review-rail"'));
		assert.ok(!html.includes('data-testid="today-review-item-n_review_a"'));
		assert.ok(!html.includes('data-testid="today-review-item-n_review_b"'));
		assert.ok(!html.includes("No review items in today"));
		assert.ok(html.includes("Ideal review window"));
		assert.ok(html.includes("Memory strength dipping below target"));
		assert.ok(html.includes('data-review="true"'));
		const listStart = html.indexOf('data-testid="today-queue-list"');
		assert.ok(listStart >= 0);
		assert.ok(
			html.indexOf('data-testid="today-queue-item-n_review_a"') <
				html.indexOf('data-testid="today-queue-item-n_review_b"'),
			"solver order is preserved in the agenda",
		);
	});

	it("renders this week's dated chapters/milestones with personal states, overdue labels, and chapter links", async () => {
		const curriculum = curriculumFixture({
			chapters: [
				chapterRow({
					chapterId: "ch_week",
					order: 1,
					title: "Fourier Series",
					targetDate: dayIso(2),
					externallyCoveredAt: "2026-12-10T00:00:00.000Z",
					materializationStatus: "materialized",
				}),
				chapterRow({
					chapterId: "ch_overdue",
					order: 2,
					title: "Sampling Theorem",
					targetDate: dayIso(-2),
					materializationStatus: "materialized",
				}),
				chapterRow({
					chapterId: "ch_undated",
					order: 3,
					title: "Undated chapter",
					materializationStatus: "skeleton",
				}),
				chapterRow({
					chapterId: "ch_done",
					order: 4,
					title: "Completed chapter",
					targetDate: dayIso(1),
					completedAt: "2026-12-11T00:00:00.000Z",
					materializationStatus: "materialized",
				}),
				chapterRow({
					chapterId: "ch_far",
					order: 5,
					title: "Far chapter",
					targetDate: dayIso(10),
					materializationStatus: "skeleton",
				}),
			],
			milestones: [
				{
					milestoneId: "m_week",
					courseId: "ee201",
					title: "Signals Quiz",
					kind: "quiz",
					dueDate: dayIso(3),
					chapterIds: [],
				},
			],
		});
		installTodayFetch((url) => {
			if (url === "/api/curriculum") return Response.json(curriculum);
			if (url === "/api/chats") return Response.json({ chats: [] });
			return null;
		});
		await mountNode(<TodayQueueHome queue={sampleQueue()} />);
		await flush();

		const rail = document.querySelector('[data-testid="today-week-rail"]');
		assert.ok(rail);
		assert.ok(rail.textContent?.includes("Fourier Series"));
		assert.ok(rail.textContent?.includes("Lecture covered"));
		assert.ok(rail.textContent?.includes("Concepts ready"));
		assert.ok(rail.textContent?.includes("2d overdue"));
		assert.ok(rail.textContent?.includes("Signals Quiz"));
		const chapterLink = document.querySelector<HTMLAnchorElement>(
			'[data-testid="today-week-chapter-ch_week"]',
		);
		assert.equal(chapterLink?.getAttribute("href"), "/courses?course=ee201&chapter=ch_week");
		assert.ok(document.querySelector('[data-testid="today-week-chapter-ch_overdue"]'));
		assert.ok(document.querySelector('[data-testid="today-week-milestone-m_week"]'));
		assert.equal(document.querySelector('[data-testid="today-week-chapter-ch_undated"]'), null);
		assert.equal(document.querySelector('[data-testid="today-week-chapter-ch_done"]'), null);
		assert.equal(document.querySelector('[data-testid="today-week-chapter-ch_far"]'), null);
	});

	it("shows an honest week-rail read error with retry instead of an empty state", async () => {
		let fail = true;
		installTodayFetch((url) => {
			if (url === "/api/curriculum") {
				return fail
					? new Response("down", { status: 503 })
					: Response.json(curriculumFixture());
			}
			if (url === "/api/chats") return Response.json({ chats: [] });
			return null;
		});
		await mountNode(<TodayQueueHome queue={sampleQueue()} />);
		await flush();
		const rail = document.querySelector('[data-testid="today-week-rail"]');
		assert.ok(rail?.textContent?.includes("Could not load this week"));
		assert.ok(!rail?.textContent?.includes("No dated chapters"));
		fail = false;
		await clickEl('[data-testid="today-week-retry"]');
		await flush();
		const refreshed = document.querySelector('[data-testid="today-week-rail"]');
		assert.ok(refreshed?.textContent?.includes("Laplace Transform"));
	});

	it("labels unknown milestone readiness 'Not yet forecast' and links Forecast incomplete to schedule negotiation", async () => {
		const queue = sampleQueue();
		queue.triageProposal = null;
		queue.horizonFeasible = false;
		queue.milestoneForecasts = [
			{
				milestoneId: "m_midterm",
				courseId: "ee201",
				title: "Signals Midterm",
				dueDate: dayIso(5),
				targetRetention: 0.85,
				projectedReadiness: null,
				coveredNodeCount: 0,
				totalActiveNodeCount: 0,
				deferredNodeCount: 0,
				feasible: false,
				status: "unknown",
				riskStatus: "unknown",
				scopeStatus: "unspecified",
				evidenceStatus: "insufficient",
				deadlineStatus: "upcoming",
				timeAssumption: "unconfirmed",
				riskReasons: ["scope_unspecified"],
			},
		];
		installTodayFetch();
		let negotiated = 0;
		await mountNode(
			<TodayQueueHome
				queue={queue}
				onOpenNegotiate={() => {
					negotiated += 1;
				}}
			/>,
		);
		await flush();
		assert.ok(document.body.textContent?.includes("Not yet forecast"));
		assert.ok(!document.body.textContent?.includes("未知"));
		await clickEl('[data-testid="today-forecast-incomplete"]');
		assert.equal(negotiated, 1);
		await clickEl('[data-testid="milestone-forecast-incomplete"]');
		assert.equal(negotiated, 2);
	});

	it("notifies controlled energy changes without issuing a duplicate queue request", async () => {
		let queueFetches = 0;
		installTodayFetch((url) => {
			if (url.startsWith("/api/queue")) {
				queueFetches += 1;
				return Response.json(sampleQueue());
			}
			return null;
		});
		let chosen: string | null = null;
		await mountNode(
			<TodayQueueHome
				queue={sampleQueue()}
				onEnergyChange={(energy) => {
					chosen = String(energy);
				}}
			/>,
		);
		await clickEl('[data-testid="energy-high"]');
		await flush();
		assert.equal(chosen, "high");
		assert.equal(queueFetches, 0);
	});

	it("renders the server-returned energy preset as pressed on first render", () => {
		const html = renderToStaticMarkup(
			<TodayQueueHome queue={{ ...sampleQueue(), energyLevel: 0.25 }} />,
		);
		assert.match(html, /data-testid="energy-low"[^>]*aria-pressed="true"/);
	});

	it("keeps budget editing available after the queue empties", () => {
		const html = renderToStaticMarkup(<TodayQueueHome queue={{ ...sampleQueue(), items: [] }} />);
		assert.ok(html.includes('data-testid="today-rail-budget"'));
		assert.ok(html.includes('data-testid="today-budget-editor-toggle"'));
		assert.ok(html.includes('data-testid="today-extend-plan-toggle"'));
	});

	it("renders a restrained first-run checklist with one primary setup CTA and no empty status or rail", () => {
		const html = renderToStaticMarkup(<TodayQueueHome queue={null} onOpenSetup={() => {}} />);
		assert.ok(html.includes('data-testid="today-queue-empty"'));
		assert.ok(html.includes('data-testid="setup-cta"'));
		assert.ok(html.includes("Connect an AI provider"));
		assert.ok(html.includes("Import a course syllabus"));
		assert.ok(html.includes("Start your first session"));
		assert.ok(!html.includes("On track"), "empty unconfigured desk never claims On track");
		assert.ok(!html.includes("Step 1"), "the step marker is not duplicated as a text label");
		assert.ok(!html.includes("workbench"));
		assert.ok(!html.includes('data-testid="today-rail-budget"'));
		assert.ok(!html.includes('data-testid="today-review-rail"'));
	});

	it("keeps exactly one filled primary surface: Continue wins and Up next steps back to a restrained row", async () => {
		installTodayFetch((url) => {
			if (url === "/api/chats") {
				return Response.json({
					chats: [
						chatRow({
							id: "chat_open",
							title: "Open conditional check",
							pendingQuestion: true,
							updatedAt: "2026-12-11T04:00:00.000Z",
						}),
					],
				});
			}
			if (url === "/api/curriculum") return Response.json(curriculumFixture());
			return null;
		});

		await mountNode(<TodayQueueHome queue={sampleQueue()} />);
		await flush();

		const continueCard = document.querySelector('[data-testid="today-continue-card"]');
		const hero = document.querySelector('[data-testid="today-queue-hero"]');
		assert.equal(continueCard?.getAttribute("data-variant"), "primary");
		assert.equal(hero?.getAttribute("data-variant"), "row");
		assert.equal(document.querySelectorAll('[data-variant="primary"]').length, 1);
		assert.ok(hero?.textContent?.includes("Laplace Transform Region of Convergence"));
		assert.ok(hero?.textContent?.includes("Start session"));
	});

	it("renders the segmented time allocation from real agenda minutes with an accessible legend", async () => {
		await mountNode(<TodayQueueHome queue={sampleQueue()} />);
		await flush();

		const rail = document.querySelector('[data-testid="today-rail-budget"]');
		assert.ok(rail?.textContent?.includes("30 / 60 min"));
		assert.ok(rail?.textContent?.includes("Budget 60 min · Available 60 min"));
		assert.ok(rail?.textContent?.includes("30 min left after ready plans"));
		assert.ok(!rail?.textContent?.includes("Planned estimate — not measured."));
		assert.equal(rail?.getAttribute("data-budget-raw"), "60");
		assert.equal(rail?.getAttribute("data-budget-available"), "60");
		assert.equal(rail?.getAttribute("data-budget-planned"), "30");
		const chart = document.querySelector('[data-testid="today-time-allocation"]');
		assert.ok(chart);
		assert.equal(
			chart.querySelector('[data-testid="today-budget-track"]')?.getAttribute("data-available-minutes"),
			"60",
		);
		const segments = chart.querySelectorAll('[data-testid^="today-budget-segment-"]');
		assert.equal(segments.length, 2);
		assert.equal(segments[0]?.getAttribute("data-minutes"), "20");
		assert.equal(segments[1]?.getAttribute("data-minutes"), "10");
		assert.match(segments[0]?.getAttribute("aria-label") ?? "", /Laplace Transform Region of Convergence: ~20 planned minutes/);
		assert.ok((segments[0]?.getAttribute("title") ?? "").includes("~20 planned minutes"));
		assert.match(segments[1]?.getAttribute("aria-label") ?? "", /Mutex Lock Ordering Deadlock Avoidance: ~10 planned minutes/);
		const legend = chart.querySelectorAll('[data-testid^="today-budget-legend-"]');
		assert.equal(legend.length, 2);
		assert.ok(legend[0]?.textContent?.includes("Laplace Transform Region of Convergence"));
		assert.ok(legend[0]?.textContent?.includes("20m"));
		assert.ok(legend[1]?.textContent?.includes("10m"));
		assert.equal(chart.querySelector('[aria-label="Planned daily budget"]'), null, "plain budget bar is replaced");
	});

	it("explains spare plan time and grouped chapter probes without adding chrome", () => {
		const spare = renderToStaticMarkup(<TodayQueueHome queue={sampleQueue()} />);
		assert.ok(spare.includes('data-testid="today-budget-explanation"'));
		assert.ok(spare.includes("Next topics unlock as you demonstrate prerequisites. Return to Today after each session."));
		assert.ok(!spare.includes("Grouped chapter probes are single problems"));

		const queued = sampleQueue();
		queued.items.push({
			...queued.items[0]!,
			itemId: "q:l2_probe:chapter:ee201:ch_probe",
			nodeId: "n_probe",
			title: "Fourier Probe",
			chapterId: "ch_fourier",
			actionKind: "l2_probe",
			phase: "interleave_practice",
			estimatedMinutes: 6,
			probeTargets: [
				{ id: "n_probe_1", name: "Probe 1", statement: "Probe 1" },
				{ id: "n_probe_2", name: "Probe 2", statement: "Probe 2" },
			],
		});
		queued.totalMinutes = 36;
		const withProbe = renderToStaticMarkup(<TodayQueueHome queue={queued} />);
		assert.ok(withProbe.includes("Grouped chapter probes are single problems and are capped at 20% of available time."));

		const full = sampleQueue();
		full.totalMinutes = full.budgetMinutes;
		const fullHtml = renderToStaticMarkup(<TodayQueueHome queue={full} />);
		assert.ok(!fullHtml.includes("Next topics unlock as you demonstrate prerequisites"));
	});

	it("marks an over-budget allocation against the real planned total", () => {
		const queue = sampleQueue();
		queue.budgetMinutes = 60;
		queue.totalMinutes = 90;
		const base = queue.items[0]!;
		queue.items = [0, 1, 2].map((index) => ({
			...base,
			itemId: `q:new_encode:n_over_${index}`,
			nodeId: `n_over_${index}`,
			title: `Over-budget item ${index + 1}`,
			estimatedMinutes: 30,
		}));
		const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
		assert.ok(html.includes('data-testid="today-budget-threshold"'));
		assert.ok(html.includes("Over available time by 30 min"));
		assert.ok(html.includes("90 / 60 min"));
		assert.equal(html.split('data-testid="today-budget-segment-').length - 1, 3);
		const active = html.match(/data-testid="today-budget-active"[^>]*style="([^"]*)"/);
		assert.match(active?.[1] ?? "", /width:\s*100(?:\.0+)?%/);
		const threshold = html.match(/data-testid="today-budget-threshold"[^>]*style="([^"]*)"/);
		assert.match(threshold?.[1] ?? "", /left:\s*66\.6667%/);
	});

	it("fills only the planned share of max(total, budget) for under-budget queues", () => {
		const queue = sampleQueue();
		queue.budgetMinutes = 120;
		queue.totalMinutes = 87;
		const base = queue.items[0]!;
		queue.items = [20, 20, 20, 20, 7].map((minutes, index) => ({
			...base,
			itemId: `q:new_encode:n_under_${index}`,
			nodeId: `n_under_${index}`,
			title: `Under-budget item ${index + 1}`,
			estimatedMinutes: minutes,
		}));
		const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
		assert.ok(html.includes("87 / 120 min"));
		assert.ok(!html.includes('data-testid="today-budget-threshold"'));
		assert.equal(html.split('data-testid="today-budget-segment-').length - 1, 5);
		const active = html.match(/data-testid="today-budget-active"[^>]*style="([^"]*)"/);
		assert.match(active?.[1] ?? "", /width:\s*72\.5000%/);
	});

	it("handles zero-budget and empty allocations without fake duration or NaN", () => {
		const zeroBudget = renderToStaticMarkup(
			<TimeAllocation items={sampleQueue().items} totalMinutes={30} availableMinutes={0} />,
		);
		assert.equal(zeroBudget.split('data-testid="today-budget-segment-').length - 1, 2);
		const active = zeroBudget.match(/data-testid="today-budget-active"[^>]*style="([^"]*)"/);
		assert.match(active?.[1] ?? "", /width:\s*100(?:\.0+)?%/);
		const threshold = zeroBudget.match(/data-testid="today-budget-threshold"[^>]*style="([^"]*)"/);
		assert.match(threshold?.[1] ?? "", /left:\s*0(?:\.0+)?%/);

		const empty = renderToStaticMarkup(
			<TimeAllocation items={[]} totalMinutes={0} availableMinutes={60} />,
		);
		assert.ok(empty.includes('data-testid="today-budget-track"'));
		assert.ok(!empty.includes('data-testid="today-budget-active"'));
		assert.ok(!empty.includes('data-testid="today-budget-segment-'));
		assert.ok(!empty.includes('data-testid="today-budget-legend-'));
		assert.ok(!empty.includes('data-testid="today-budget-threshold"'));
		assert.ok(!empty.includes("NaN"));

		const emptyZero = renderToStaticMarkup(
			<TimeAllocation items={[]} totalMinutes={0} availableMinutes={0} />,
		);
		assert.ok(!emptyZero.includes('data-testid="today-budget-threshold"'));
		assert.ok(!emptyZero.includes('data-testid="today-budget-active"'));
		assert.ok(!emptyZero.includes("NaN"));
	});

	it("keeps legend titles readable in one column and discloses large queues with details", () => {
		const queue = sampleQueue();
		queue.triageProposal = null;
		queue.externalSyncPrompt = null;
		queue.codeDefenseSummary = { pendingHotspots: 0, recentSnapshots: 0, projects: [], message: null };
		queue.budgetMinutes = 160;
		queue.totalMinutes = 80;
		const base = queue.items[0]!;
		queue.items = Array.from({ length: 8 }, (_, index) => ({
			...base,
			itemId: `q:new_encode:n_legend_${index}`,
			nodeId: `n_legend_${index}`,
			title: `A very long agenda title that must remain readable ${index + 1}`,
			estimatedMinutes: 10,
		}));
		const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
		const moreDetails = html.indexOf('data-testid="today-budget-disclosure"');
		assert.ok(moreDetails >= 0, "large queue legend has a native disclosure");
		assert.ok(html.includes("<details"));
		assert.ok(html.includes("<summary"));
		assert.ok(html.includes("Show 3 more items"));
		assert.ok(html.includes("A very long agenda title that must remain readable 8"));
		const mainLegendStart = html.indexOf('aria-label="Time allocation legend"');
		const mainLegend = html.slice(mainLegendStart, moreDetails);
		assert.equal(mainLegend.split('data-testid="today-budget-legend-').length - 1, 5);
		assert.equal(html.split('data-testid="today-budget-legend-').length - 1, 8);
	});

	it("shows raw budget, clipped available minutes and plan status separately", () => {
		const queue = sampleQueue();
		queue.budgetMinutes = 40;
		queue.rawBudgetMinutes = 60;
		queue.budgetAssumption = "term_default";
		queue.timeSource = "ps-follow-slots";
		queue.dayBudgets = [
			{
				date: learningDateIso(),
				budgetMinutes: 40,
				rawBudgetMinutes: 60,
				plannedMinutes: 30,
				assumption: "term_default",
				blockedByConstraints: [],
				hardBlocked: false,
				slotMinutes: 40,
				slotsConfirmed: true,
			},
		];
		const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
		assert.ok(html.includes('data-testid="today-rail-budget"'));
		assert.ok(html.includes("30 / 40 min"));
		assert.ok(html.includes("Budget 60 min · Available 40 min"));
		assert.ok(html.includes("10 min left after ready plans"));
		assert.ok(html.includes("Limited to 40 min of confirmed study time"));
		assert.ok(!html.includes("Budget fully planned"));
		const track = html.match(/data-testid="today-budget-track"[^>]*data-available-minutes="(\d+)"/);
		assert.equal(track?.[1], "40");
	});

	it("explains a zero-gap day from confirmed slots instead of claiming the budget is fully planned", () => {
		const queue = sampleQueue();
		queue.items = [];
		queue.totalMinutes = 0;
		queue.budgetMinutes = 0;
		queue.rawBudgetMinutes = 60;
		queue.budgetAssumption = "term_default";
		queue.timeSource = "ps-follow-slots";
		queue.dayBudgets = [
			{
				date: learningDateIso(),
				budgetMinutes: 0,
				rawBudgetMinutes: 60,
				plannedMinutes: 0,
				assumption: "term_default",
				blockedByConstraints: [],
				hardBlocked: false,
				slotMinutes: 0,
				slotsConfirmed: true,
			},
		];
		const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
		assert.ok(html.includes('data-testid="today-rail-budget"'));
		assert.ok(html.includes("Budget 60 min · Available 0 min"));
		assert.ok(html.includes("No confirmed study gap today"));
		assert.ok(!html.includes("Budget fully planned"));
		assert.ok(!html.includes("All available time is planned"));
	});

	it("labels an explicit manual zero budget without inventing availability", () => {
		const queue = sampleQueue();
		queue.items = [];
		queue.totalMinutes = 0;
		queue.budgetMinutes = 0;
		queue.rawBudgetMinutes = 0;
		queue.budgetAssumption = "manual_today";
		queue.timeSource = "dtudy-autonomous";
		const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
		assert.ok(html.includes('data-testid="today-rail-budget"'));
		assert.ok(html.includes("Budget 0 min · Available 0 min"));
		assert.ok(html.includes("Manual budget is 0 min today"));
		assert.ok(!html.includes("Budget fully planned"));
		assert.ok(!html.includes("No confirmed study gap today"));
	});
});

describe("Today budget editor — term default and today override", () => {
	it("reveals independent term and today budget controls, plus extend controls, behind compact toggles", async () => {
		const queue = sampleQueue();
		queue.termDefaultMinutes = 180;
		queue.termId = "term_fall";
		queue.termName = "Fall 2026";
		queue.todayOverrideMinutes = 45;
		queue.fallbackBudgetMinutes = 180;
		const initialHtml = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
		assert.ok(initialHtml.includes('data-testid="today-budget-editor-toggle"'));
		assert.ok(initialHtml.includes('data-testid="today-extend-plan-toggle"'));
		assert.ok(!initialHtml.includes('data-testid="today-budget-editor"'));
		assert.ok(!initialHtml.includes('data-testid="today-extend-plan"'));

		await mountNode(<TodayQueueHome queue={queue} />);
		await clickEl('[data-testid="today-budget-editor-toggle"]');
		assert.equal(
			document.querySelector('[data-testid="today-budget-editor-toggle"]')?.getAttribute("aria-expanded"),
			"true",
		);
		const editor = document.querySelector('[data-testid="today-budget-editor"]');
		assert.ok(editor);
		assert.ok(document.querySelector('[data-testid="today-budget-term-input"]'));
		assert.ok(document.querySelector('[data-testid="today-budget-today-input"]'));
		assert.ok(document.querySelector('[data-testid="today-budget-term-save"]'));
		assert.ok(document.querySelector('[data-testid="today-budget-term-clear"]'));
		assert.ok(document.querySelector('[data-testid="today-budget-today-save"]'));
		assert.ok(document.querySelector('[data-testid="today-budget-today-clear"]'));
		assert.ok(editor.textContent?.includes("Term default"));
		assert.ok(editor.textContent?.includes("Fall 2026"));
		assert.ok(editor.textContent?.includes("Today only"));
		assert.equal(
			document.querySelector<HTMLInputElement>('[data-testid="today-budget-term-input"]')?.value,
			"180",
		);
		assert.equal(
			document.querySelector<HTMLInputElement>('[data-testid="today-budget-today-input"]')?.value,
			"45",
		);

		await clickEl('[data-testid="today-extend-plan-toggle"]');
		assert.equal(
			document.querySelector('[data-testid="today-extend-plan-toggle"]')?.getAttribute("aria-expanded"),
			"true",
		);
		assert.ok(document.querySelector('[data-testid="today-extend-plan"]'));
		assert.ok(document.querySelector('[data-testid="today-budget-editor"]'));

		await clickEl('[data-testid="today-budget-editor-toggle"]');
		assert.equal(
			document.querySelector('[data-testid="today-budget-editor-toggle"]')?.getAttribute("aria-expanded"),
			"false",
		);
		assert.equal(document.querySelector('[data-testid="today-budget-editor"]'), null);
		assert.ok(document.querySelector('[data-testid="today-extend-plan"]'));
	});

	it("saves and clears each scope independently, validates local input, and refreshes the queue", async () => {
		const posts: Array<Record<string, unknown>> = [];
		let state = { term: 120 as number | null, today: null as number | null };
		let refreshes = 0;
		installTodayFetch((url, init) => {
			if (url === "/api/learning/budget" && init?.method === "POST") {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				posts.push(body);
				if ("termDefaultMinutes" in body) {
					state = {
						...state,
						term: body.termDefaultMinutes as number | null,
					};
				}
				if ("todayBudgetMinutes" in body) {
					state = {
						...state,
						today: body.todayBudgetMinutes as number | null,
					};
				}
				return Response.json({
					ok: true,
					termDefaultMinutes: state.term,
					todayBudgetMinutes: state.today,
					termId: "term_fall",
					termName: "Fall 2026",
					fallbackBudgetMinutes: 180,
				});
			}
			return null;
		});
		const queue = sampleQueue();
		queue.termDefaultMinutes = 120;
		queue.termId = "term_fall";
		queue.termName = "Fall 2026";
		queue.todayOverrideMinutes = null;
		queue.fallbackBudgetMinutes = 180;
		queue.budgetAssumption = "term_default";
		await mountNode(
			<TodayQueueHome
				queue={queue}
				onRefreshQueue={() => {
					refreshes += 1;
				}}
			/>,
		);
		await clickEl('[data-testid="today-budget-editor-toggle"]');

		const termInput = document.querySelector<HTMLInputElement>(
			'[data-testid="today-budget-term-input"]',
		);
		const todayInput = document.querySelector<HTMLInputElement>(
			'[data-testid="today-budget-today-input"]',
		);
		assert.ok(termInput);
		assert.ok(todayInput);
		assert.equal(termInput.value, "120");
		assert.equal(todayInput.value, "");

		// Client validation rejects non-integer input without calling the API.
		await act(async () => {
			setTextareaValue(todayInput, "1.5");
		});
		await clickEl('[data-testid="today-budget-today-save"]');
		await flush();
		assert.equal(posts.length, 0);
		assert.ok(
			document.querySelector('[data-testid="today-budget-error"]')?.textContent?.includes(
				"whole number from 0 to 1440",
			),
		);

		// 0 is a real term default and clears only that scope when cleared.
		await act(async () => {
			setTextareaValue(termInput, "0");
		});
		await clickEl('[data-testid="today-budget-term-save"]');
		await flush();
		assert.deepEqual(posts.at(-1), { termDefaultMinutes: 0 });
		assert.equal(termInput.value, "0");
		assert.equal(refreshes, 1);

		// Today-only override is saved and cleared independently.
		await act(async () => {
			setTextareaValue(todayInput, "45");
		});
		await clickEl('[data-testid="today-budget-today-save"]');
		await flush();
		assert.deepEqual(posts.at(-1), { todayBudgetMinutes: 45 });
		assert.equal(todayInput.value, "45");
		assert.equal(termInput.value, "0");
		assert.equal(refreshes, 2);

		await clickEl('[data-testid="today-budget-today-clear"]');
		await flush();
		assert.deepEqual(posts.at(-1), { todayBudgetMinutes: null });
		assert.equal(todayInput.value, "");
		assert.equal(termInput.value, "0");
		assert.equal(refreshes, 3);

		await clickEl('[data-testid="today-budget-term-clear"]');
		await flush();
		assert.deepEqual(posts.at(-1), { termDefaultMinutes: null });
		assert.equal(termInput.value, "");
		assert.equal(refreshes, 4);
	});

	it("shows a server validation error without pretending the budget was saved", async () => {
		installTodayFetch((url, init) => {
			if (url === "/api/learning/budget" && init?.method === "POST") {
				return Response.json(
					{ error: "termDefaultMinutes must be an integer between 0 and 1440" },
					{ status: 400 },
				);
			}
			return null;
		});
		const queue = sampleQueue();
		queue.termDefaultMinutes = null;
		queue.todayOverrideMinutes = null;
		queue.fallbackBudgetMinutes = 180;
		await mountNode(<TodayQueueHome queue={queue} />);
		await clickEl('[data-testid="today-budget-editor-toggle"]');
		const termInput = document.querySelector<HTMLInputElement>(
			'[data-testid="today-budget-term-input"]',
		);
		assert.ok(termInput);
		await act(async () => {
			setTextareaValue(termInput, "90");
		});
		await clickEl('[data-testid="today-budget-term-save"]');
		await flush();
		const alert = document.querySelector('[data-testid="today-budget-error"]');
		assert.ok(alert);
		assert.match(alert.textContent ?? "", /between 0 and 1440/);
	});
});

describe("ScheduleNegotiateDrawer — preview diff before apply", () => {
	it("calls action='preview' first, renders milestone readiness diff, and sends action='apply' only upon user confirmation", async () => {
		const calls: Array<Record<string, unknown>> = [];
		const previewPayload = sampleNegotiatePreview();
		globalThis.fetch = async (input, init) => {
			assert.equal(String(input), "/api/schedule/negotiate");
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			calls.push(body);
			if (body.action === "preview") {
				return Response.json(previewPayload);
			}
			return Response.json({ ...previewPayload, action: "apply" });
		};

		let appliedCount = 0;
		await mountNode(
			<ScheduleNegotiateDrawer
				open={true}
				onClose={() => {}}
				onApplied={() => {
					appliedCount += 1;
				}}
			/>,
		);

		const textarea = document.querySelector<HTMLTextAreaElement>('[data-testid="negotiate-input"]');
		assert.ok(textarea);
		await act(async () => {
			setTextareaValue(textarea, "Cap study time to 40m/day and focus on EE201");
		});
		await clickEl('[data-testid="negotiate-preview-btn"]');

		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.action, "preview");
		assert.equal(appliedCount, 0, "apply must NOT run automatically after preview");

		const diffCard = document.querySelector('[data-testid="milestone-diff-m_midterm"]');
		assert.ok(diffCard, "milestone diff card rendered");
		assert.ok(diffCard.textContent?.includes("72%"));
		assert.ok(diffCard.textContent?.includes("89%"));
		assert.ok(diffCard.textContent?.includes("+17%"));

		await clickEl('[data-testid="negotiate-apply-btn"]');
		assert.equal(calls.length, 2);
		assert.equal(calls[1]!.action, "apply");
		assert.equal(appliedCount, 1);
		assert.ok(document.querySelector('[data-testid="negotiate-applied-banner"]'));
	});
});

describe("Home — Today Focus Brief & ScheduleNegotiateDrawer", () => {
	function wrapHome(node: React.ReactNode) {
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
		return (
			<AppRouterContext.Provider value={router}>
				<PathnameContext.Provider value="/">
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

	it("always renders Today Focus Brief empty state when no active queue is present (no legacy mode switches)", () => {
		const html = renderToStaticMarkup(wrapHome(<Home initialConfigured initialQueue={null} />));
		assert.ok(html.includes('data-testid="today-queue-home"'));
		assert.ok(html.includes('data-testid="today-queue-empty"'));
		assert.ok(!html.includes('data-testid="home-mode-switch"'));
		assert.ok(!html.includes('data-testid="home-view-toggle"'));
		assert.ok(!html.includes('data-testid="home-adjust-schedule"'));
	});

	it("renders TodayQueueHome when active queue is seeded and opens ScheduleNegotiateDrawer from today-queue-adjust-schedule", async () => {
		globalThis.fetch = async (input) => {
			const url = String(input);
			if (url.includes("/api/models")) {
				return Response.json({ providers: [], models: [], slots: { strong: null, cheap: null, vision: null } });
			}
			if (url.includes("/api/chats")) {
				return Response.json({ chats: [] });
			}
			if (url.includes("/api/plugins")) {
				return Response.json({ plugins: [] });
			}
			return Response.json({});
		};

		await mountNode(wrapHome(<Home initialConfigured initialQueue={sampleQueue()} />));
		assert.ok(document.querySelector('[data-testid="today-queue-home"]'));
		assert.ok(document.querySelector('[data-testid="today-queue-hero"]'));
		assert.equal(document.querySelector('[data-testid="home-mode-switch"]'), null);
		assert.equal(document.querySelector('[data-testid="home-view-toggle"]'), null);
		assert.equal(document.querySelector('[data-testid="home-adjust-schedule"]'), null);

		await clickEl('[data-testid="today-queue-adjust-schedule"]');
		assert.ok(document.querySelector('[data-testid="schedule-negotiate-drawer"]'));
	});

	it("refreshes the controlled queue through Home after a successful external check-in action", async () => {
		let queueRefreshes = 0;
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			if (url === "/api/models") {
				return Response.json({ providers: [], models: [], slots: { strong: null, cheap: null, vision: null } });
			}
			if (url === "/api/plugins") return Response.json({ plugins: [] });
			if (url === "/api/chats") return Response.json({ chats: [] });
			if (url === "/api/curriculum") return Response.json(emptyCurriculum());
			if (url === "/api/queue/external-confirm") {
				return Response.json({
					ok: true,
					chapterId: "ch_fourier",
					courseId: "ee201",
					action: "confirm",
					updatedNodeIds: [],
					appendedEvents: 1,
				});
			}
			if (url === "/api/queue" && (init?.method ?? "GET") === "GET") {
				queueRefreshes += 1;
				const updated = sampleQueue();
				updated.items = [
					{ ...updated.items[0]!, itemId: "q:new_encode:n_refreshed", nodeId: "n_refreshed", title: "Refreshed desk item" },
				];
				updated.externalSyncPrompt = null;
				updated.triageProposal = null;
				return Response.json(updated);
			}
			return Response.json({});
		};
		await mountNode(wrapHome(<Home initialConfigured initialQueue={sampleQueue()} />));
		await flush();
		assert.ok(document.querySelector('[data-testid="external-chapter-ch_fourier"]'));
		await clickEl('[data-testid="external-confirm-ch_fourier"]');
		await flush(10);
		assert.ok(queueRefreshes >= 1, "controlled action refreshes the parent queue");
		assert.ok(document.body.textContent?.includes("Refreshed desk item"));
	});
});

describe("TodayQueueHome — Code Defense link and telemetry mode", () => {
	it("omits legacy today-queue-projects button and links Code Defense card to /code", async () => {
		const queueWithDefense: TodayQueueData = {
			...sampleQueue(),
			codeDefenseSummary: {
				pendingHotspots: 2,
				recentSnapshots: 1,
				projects: [{ projectId: "proj_dtudy_1", name: "Dtudy Workspace", pendingHotspots: 2 }],
				message: "2 hotspot(s) ready for oral defense.",
			},
		};
		const html = renderToStaticMarkup(<TodayQueueHome queue={queueWithDefense} />);
		assert.ok(!html.includes('data-testid="today-queue-projects"'));
		assert.ok(html.includes('data-testid="code-defense-entry"'));
		assert.ok(html.includes('href="/code"'));

		let launched = 0;
		await mountNode(
			<TodayQueueHome
				queue={queueWithDefense}
				onStartCodeDefense={() => {
					launched += 1;
				}}
			/>,
		);
		assert.ok(document.querySelector('[data-testid="code-defense-entry"] a[href="/code"]'));
		await clickEl('[data-testid="start-code-defense"]');
		assert.equal(launched, 1);
	});

	it("hides raw R=xx% telemetry by default and reveals raw telemetry when telemetryMode is true", () => {
		const queue = sampleQueue();
		queue.items = [
			{
				...queue.items[0]!,
				itemId: "q:review:n_tel",
				nodeId: "n_tel",
				title: "Telemetry Item",
				retrievability: 0.72,
				expectedReadinessGain: 0.31,
				priorityScore: 0.042,
			},
		];
		const defaultHtml = renderToStaticMarkup(
			<AppearanceProvider initialAppearance={{ telemetryMode: false }} initialTheme={DEFAULT_THEME}>
				<TodayQueueHome queue={queue} />
			</AppearanceProvider>,
		);
		assert.ok(!defaultHtml.includes("R=72%"));
		assert.ok(!defaultHtml.includes("+0.31 readiness"));
		assert.ok(defaultHtml.includes("Settling (72%)"));

		const telemetryHtml = renderToStaticMarkup(
			<AppearanceProvider initialAppearance={{ telemetryMode: true }} initialTheme={DEFAULT_THEME}>
				<TodayQueueHome queue={queue} />
			</AppearanceProvider>,
		);
		assert.ok(telemetryHtml.includes("R=72%"));
		assert.ok(telemetryHtml.includes("+0.31 readiness"));
		assert.ok(telemetryHtml.includes("priority=0.042"));
	});
});

describe("Today targeted lesson, study-block count and human reasons", () => {
	const TARGETED_LESSON = {
		itemId: "q:new_encode:gap_target",
		nodeId: "gap_target",
		title: "Laplace Region of Convergence",
		courseId: "ece201",
		chapterId: "ch_1",
		actionKind: "new_encode" as const,
		phase: "encode" as const,
		estimatedMinutes: 25,
		expectedReadinessGain: 0.2,
		priorityScore: 0.02,
		retrievability: 0.5,
		milestoneIds: [],
		reasons: ["targeted_teaching", "verified_external_gap", "extra_plan", "extra_new_teaching"],
	};
	const GROUPED_PROBES = {
		...TARGETED_LESSON,
		itemId: "q:l2_probe:chapter:ece201:ch_1",
		nodeId: "probe_a",
		title: "Probe A · Probe B · Probe C",
		actionKind: "l2_probe" as const,
		phase: "interleave_practice" as const,
		estimatedMinutes: 18,
		reasons: ["external_coverage_probe"],
		studyBlock: {
			itemIds: ["q:l2_probe:probe_a", "q:l2_probe:probe_b", "q:l2_probe:probe_c"],
			minutes: 18,
			members: [
				{ itemId: "q:l2_probe:probe_a", nodeId: "probe_a", title: "Probe A", actionKind: "l2_probe" as const, estimatedMinutes: 6 },
				{ itemId: "q:l2_probe:probe_b", nodeId: "probe_b", title: "Probe B", actionKind: "l2_probe" as const, estimatedMinutes: 6 },
				{ itemId: "q:l2_probe:probe_c", nodeId: "probe_c", title: "Probe C", actionKind: "l2_probe" as const, estimatedMinutes: 6 },
			],
		},
	};

	it("labels targeted reteaching as Targeted lesson and humanizes extra/targeted reasons", () => {
		assert.equal(formatActionLabel(TARGETED_LESSON), "Targeted lesson");
		assert.equal(formatActionLabel({ ...TARGETED_LESSON, reasons: ["outer_fringe_ready"] }), "New Concept");
		assert.equal(formatStudyBlockCount(TARGETED_LESSON), null);
		assert.equal(formatStudyBlockCount(GROUPED_PROBES), "3 items");
		for (const reason of ["targeted_teaching", "verified_external_gap", "extra_plan", "extra_new_teaching", "extra_repair_teaching", "extra_mixed_practice"]) {
			const label = formatHumanReason(reason);
			assert.notEqual(label, reason);
			assert.ok(!label.includes("_"), `${reason} should have a human label`);
		}
		assert.equal(formatHumanReason("targeted_teaching"), "Targeted lesson for a diagnosed gap");
		assert.equal(formatHumanReason("extra_repair_teaching"), "Extra targeted lesson");

		const html = renderToStaticMarkup(
			<TodayHero hero={TARGETED_LESSON} courseName="Signals" chapterName="Fourier" chapterHrefValue={null} telemetry={false} onStart={() => {}} />,
		);
		assert.ok(html.includes("Targeted lesson"));
		assert.ok(!html.includes("New Concept"));
		assert.ok(html.includes("Targeted lesson for a diagnosed gap"));
		assert.ok(html.includes("Extra new lesson"));
		for (const raw of ["targeted_teaching", "verified_external_gap", "extra_plan", "extra_new_teaching"]) {
			assert.ok(!html.includes(raw), `hero must not show raw ${raw}`);
		}
	});

	it("shows Targeted lesson, grouped-item count and human extra reasons across agenda and allocation", () => {
		const extraReview = {
			...TARGETED_LESSON,
			itemId: "q:review_recall:extra_review",
			nodeId: "extra_review",
			title: "Extra Mixed Review",
			actionKind: "review_recall" as const,
			estimatedMinutes: 6,
			reasons: ["extra_plan", "extra_mixed_practice"],
		};
		const agenda = renderToStaticMarkup(
			<AgendaList items={[TARGETED_LESSON, GROUPED_PROBES, extraReview]} startIndex={2} courseName={() => "Signals"} chapterName={() => "Fourier"} telemetry={false} />,
		);
		assert.ok(agenda.includes("Targeted lesson"));
		assert.ok(!agenda.includes("New Concept"));
		assert.ok(agenda.includes("3 items"));
		assert.ok(agenda.includes("Extra study time"));
		assert.ok(!agenda.includes("extra_plan"));
		assert.ok(!agenda.includes("extra_mixed_practice"));

		const groupedHero = renderToStaticMarkup(
			<TodayHero hero={GROUPED_PROBES} courseName="Signals" chapterName="Fourier" chapterHrefValue={null} telemetry={false} primary={false} onStart={() => {}} />,
		);
		assert.ok(groupedHero.includes("3 items"));

		const allocation = renderToStaticMarkup(
			<TimeAllocation items={[TARGETED_LESSON]} totalMinutes={25} availableMinutes={60} />,
		);
		assert.ok(allocation.includes("Targeted lesson"));
		assert.ok(!allocation.includes("New Concept"));
	});
});
