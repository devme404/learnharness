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
type TodayQueueData = import("../components/harness/today-queue-home.tsx").TodayQueueData;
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

describe("dueState — malformed dates never become NaN", () => {
	const now = new Date("2026-01-10T12:00:00");

	it("labels empty and invalid dates neutrally and never marks them overdue", () => {
		for (const dueDate of ["", "not-a-date", "2026-13-45"]) {
			assert.deepEqual(dueState(dueDate, now), { label: "no due date", overdue: false }, dueDate);
		}
	});

	it("keeps the real countdown for valid dates", () => {
		assert.deepEqual(dueState("2026-01-05", now), { label: "5d overdue", overdue: true });
		assert.deepEqual(dueState("2026-01-10", now), { label: "due today", overdue: false });
		assert.deepEqual(dueState("2026-01-12", now), { label: "in 2 days", overdue: false });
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

	it("distinguishes an incomplete forecast from a tight schedule", () => {
		const queue = sampleQueue();
		queue.triageProposal = null;
		queue.horizonFeasible = false;
		queue.milestoneForecasts = [
			{
				milestoneId: "m_midterm",
				courseId: "ee201",
				title: "Signals Midterm",
				dueDate: "2026-12-20",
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
		const html = renderToStaticMarkup(<TodayQueueHome queue={queue} />);
		assert.ok(html.includes("Forecast incomplete"));
		assert.ok(!html.includes("Schedule tight"));
		assert.ok(!html.includes('data-testid="triage-proposal-banner"'));
	});

	it("submits external chapter confirmation to POST /api/queue/external-confirm with optional exception note", async () => {
		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		globalThis.fetch = async (input, init) => {
			calls.push({
				url: String(input),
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
		};

		const confirmed: Array<{ id: string; action: string }> = [];
		await mountNode(
			<TodayQueueHome
				queue={sampleQueue()}
				onExternalConfirmed={(id, action) => confirmed.push({ id, action })}
			/>,
		);

		const noteInput = document.querySelector<HTMLInputElement>('[data-testid="external-note-ch_fourier"]');
		assert.ok(noteInput);
		await act(async () => {
			setTextareaValue(noteInput, "Professor skipped Gibb's proof");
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
});
