import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";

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

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { renderToStaticMarkup } = await import("react-dom/server");
const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime.js");
const { PathnameContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
const { AppSidebar } = await import("../components/sidebar.tsx");
const { NewSessionControl } = await import("../components/sidebar-workspace-panels.tsx");
const { CommandPalette } = await import("../components/workspace/command-palette.tsx");
const { CoursesWorkspace } = await import("../components/workspace/courses-workspace.tsx");
const { GraphWorkspace } = await import("../components/workspace/graph-workspace.tsx");
const { DrillsWorkspace } = await import("../components/workspace/drills-workspace.tsx");
const { CodeWorkspace } = await import("../components/workspace/code-workspace.tsx");
const { SessionStudioPanel } = await import("../components/workspace/session-studio-panel.tsx");
const { CodeDefenseDiffPane } = await import("../components/workspace/code-defense-diff-pane.tsx");
const { TodayQueueHome } = await import("../components/harness/today-queue-home.tsx");
type TodayQueueData = import("../components/harness/today-queue-home.tsx").TodayQueueData;
type CurriculumOverviewData = import("../src/core/contracts/curriculum.ts").CurriculumOverviewData;
type LocalProjectsOverviewData = import("../components/harness/local-projects-types.ts").LocalProjectsOverviewData;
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

function wrapApp(
	node: React.ReactNode,
	opts: { pathname?: string; telemetryMode?: boolean } = {},
) {
	return (
		<AppRouterContext.Provider value={stubRouter()}>
			<PathnameContext.Provider value={opts.pathname ?? "/"}>
				<ServerEventsProvider connect={() => ({ close() {}, onOpen() {}, onEvent() {} })}>
					<PluginsProvider>
						<AppearanceProvider
							initialAppearance={
								opts.telemetryMode !== undefined ? { telemetryMode: opts.telemetryMode } : undefined
							}
							initialTheme={DEFAULT_THEME}
						>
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
				lifecycle: "active",
				memoryPoolId: "formal_derivation",
				targetRetentionBand: [0.85, 0.92],
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: ["exam"] },
			},
		],
		chapters: [
			{
				chapterId: "ch_laplace",
				courseId: "ee201",
				order: 1,
				title: "Laplace Transform",
				targetDate: "2026-12-10",
				materializationStatus: "materialized",
				nodeIds: ["n_roc", "n_poles"],
				estimatedMinutes: 35,
			},
			{
				chapterId: "ch_z",
				courseId: "ee201",
				order: 2,
				title: "Z-Transform",
				targetDate: "2026-12-16",
				materializationStatus: "skeleton",
				nodeIds: [],
				estimatedMinutes: 40,
			},
		],
		milestones: [
			{
				milestoneId: "ms_midterm",
				courseId: "ee201",
				title: "Signals Midterm",
				dueDate: "2026-12-20",
				kind: "exam",
				targetRetention: 0.9,
				chapterIds: ["ch_laplace", "ch_z"],
				nodeIds: ["n_roc"],
			},
		],
		deferredNodeIdsByCourse: {},
		constraints: [],
		patches: [],
	};
}

function sampleCodeOverview(): LocalProjectsOverviewData {
	return {
		projects: [
			{
				projectId: "proj_raft",
				name: "raft-kv",
				repoPath: "/home/user/projects/raft-kv",
				courseId: "cs162",
				registeredAt: "2026-12-01T00:00:00.000Z",
				lastSnapshotAt: "2026-12-08T02:00:00.000Z",
			},
		],
		snapshots: [
			{
				snapshotId: "snap_01",
				projectId: "proj_raft",
				courseId: "cs162",
				capturedAt: "2026-12-08T02:00:00.000Z",
				source: "post_commit",
				commitSha: "abcdef1234567890",
				branch: "feat/election-timer",
				diffSlices: [
					{
						filePath: "src/raft/election.rs",
						diffText: "@@ -10,2 +10,3 @@\n+ reset_election_timeout();",
						addedLines: 1,
						removedLines: 0,
					},
				],
			},
		],
		dailySummary: {
			date: "2026-12-08",
			hasRecommendation: true,
			projectId: "proj_raft",
			projectName: "raft-kv",
			snapshotId: "snap_01",
			primarySymbol: "reset_election_timeout",
			questionMode: "interleaving_walkthrough",
			suspicionScore: 0.82,
			commitCount: 1,
			snapshotCount: 1,
			hotspotCount: 2,
			recommendationText: "Defend the election timer reset across leader heartbeats.",
		},
		cliCommands: {
			hookInstall: "npm run dtudy -- hook-install <repoPath>",
			capture: "npm run dtudy -- capture -- <command>",
		},
	};
}

function sampleQueue(): TodayQueueData {
	return {
		items: [
			{
				itemId: "q:review_recall:n_roc",
				nodeId: "n_roc",
				title: "Laplace Region of Convergence",
				courseId: "ee201",
				chapterId: "ch_laplace",
				actionKind: "review_recall",
				phase: "encode",
				estimatedMinutes: 15,
				expectedReadinessGain: 0.31,
				priorityScore: 0.042,
				retrievability: 0.72,
				milestoneIds: ["ms_midterm"],
				reasons: ["fsrs_due"],
			},
		],
		totalMinutes: 15,
		budgetMinutes: 60,
		remainingMinutes: 45,
		energyLevel: 0.7,
		blockedByConstraints: [],
		outerFringeCount: 1,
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

describe("Editorial Overhaul — AppSidebar", () => {
	it("renders all 5 workspace links, active indicator state, and the app tool triggers", () => {
		const html = renderToStaticMarkup(wrapApp(<AppSidebar />, { pathname: "/courses" }));
		const doc = parseHTML(html).document;
		for (const [id, href] of [
			["today", "/"],
			["courses", "/courses"],
			["graph", "/graph"],
			["drills", "/drills"],
			["code", "/code"],
		] as const) {
			const link = doc.querySelector(`[data-testid="rail-nav-${id}"]`);
			assert.ok(link, `missing rail-nav-${id}`);
			assert.equal(link.getAttribute("href"), href, `missing href ${href}`);
		}
		assert.equal(
			doc.querySelector('[data-testid="rail-nav-courses"]')?.getAttribute("aria-current"),
			"page",
		);
		assert.equal(
			doc.querySelector('[data-testid="rail-nav-today"]')?.getAttribute("aria-current"),
			null,
		);
		assert.ok(doc.querySelector('[data-testid="rail-command-palette"]'));
		assert.ok(doc.querySelector('[data-testid="app-sidebar"]'));
		assert.ok(doc.querySelector('[data-testid="rail-activity-trigger"]'));
		assert.ok(doc.querySelector('[data-testid="settings-entry"]'));
	});
});

describe("Editorial Overhaul — NewSessionControl", () => {
	it("dismisses the mode menu on outside pointerdown and Escape", async () => {
		await mountNode(wrapApp(<NewSessionControl collapsed={false} />));
		await clickEl('[data-testid="new-session-menu"]');
		assert.ok(document.querySelector('[data-testid="new-session-teach"]'), "menu opened");

		await act(async () => {
			document.body.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
		});
		assert.ok(!document.querySelector('[data-testid="new-session-teach"]'), "outside pointer closes");

		await clickEl('[data-testid="new-session-menu"]');
		const escape = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(escape, "key", { value: "Escape" });
		await act(async () => {
			document.body.dispatchEvent(escape);
		});
		assert.ok(!document.querySelector('[data-testid="new-session-teach"]'), "Escape closes");
	});
});

function installMockFetch(
	handler?: (url: string, init?: RequestInit) => Response | Promise<Response> | null,
) {
	globalThis.fetch = async (input, init) => {
		const url = String(input);
		if (handler) {
			const handled = await handler(url, init);
			if (handled) return handled;
		}
		if (url.includes("/api/plugins")) return Response.json({ plugins: [] });
		if (url.includes("/api/chats")) return Response.json({ chats: [] });
		if (url.includes("/api/curriculum")) return Response.json({ courses: [] });
		if (url.includes("/api/models")) {
			return Response.json({ providers: [], models: [], slots: { strong: null, cheap: null, vision: null } });
		}
		if (url.includes("/api/local-projects")) {
			return Response.json({ projects: [], snapshots: [], dailySummary: { pendingHotspots: 0 } });
		}
		return Response.json({});
	};
}

describe("Editorial Overhaul — CommandPalette", () => {
	it("mounts via HostDialog/InteractionLayers on lh:kbd-open-command-palette, renders cmdk items, and closes on Escape", async () => {
		installMockFetch();

		await mountNode(wrapApp(<CommandPalette />));
		assert.ok(
			!document.querySelector('[data-testid="command-palette"]'),
			"expected command palette to be closed initially",
		);

		await act(async () => {
			window.dispatchEvent(new dom.window.CustomEvent("lh:kbd-open-command-palette"));
		});

		const palette = document.querySelector('[data-testid="command-palette"]');
		assert.ok(palette, "expected command palette dialog to mount");
		assert.ok(document.querySelector('[data-testid="command-palette-input"]'));
		assert.ok(palette.textContent?.includes("Today"));
		assert.ok(palette.textContent?.includes("Courses"));
		assert.ok(palette.textContent?.includes("Cognitive Graph"));

		await act(async () => {
			const escapeEvent = Object.assign(
				new dom.window.Event("keydown", { bubbles: true, cancelable: true }),
				{ key: "Escape" },
			);
			document.dispatchEvent(escapeEvent);
		});
		assert.ok(
			!document.querySelector('[data-testid="command-palette"]'),
			"expected command palette dialog to close on Escape",
		);
	});
});

describe("Editorial Overhaul — CoursesWorkspace", () => {
	it("renders course cards, human vs telemetry chapter badges, and the Syllabus Importer view", () => {
		const curriculum = sampleCurriculum();

		const defaultHtml = renderToStaticMarkup(
			wrapApp(<CoursesWorkspace initialCurriculum={curriculum} />, { telemetryMode: false }),
		);
		// A single course with a single milestone keeps the fact in the course
		// band below; the cross-course horizon strip is only for multiples.
		assert.ok(!defaultHtml.includes('data-testid="milestone-horizon-bar"'));
		assert.ok(defaultHtml.includes("Signals Midterm"), "the milestone still shows in the course band");
		assert.ok(defaultHtml.includes('data-testid="workspace-course-ee201"'));
		assert.ok(defaultHtml.includes('data-testid="workspace-chapter-ch_laplace"'));
		assert.ok(defaultHtml.includes("Concepts ready"));
		assert.ok(defaultHtml.includes("Outline"));
		assert.ok(!defaultHtml.includes("L1 · Materialized"));
		assert.ok(!defaultHtml.includes("L0 · Skeleton"));

		const telemetryHtml = renderToStaticMarkup(
			wrapApp(<CoursesWorkspace initialCurriculum={curriculum} />, { telemetryMode: true }),
		);
		assert.ok(telemetryHtml.includes("L1 · Materialized"));
		assert.ok(telemetryHtml.includes("L0 · Skeleton"));

		const createHtml = renderToStaticMarkup(
			wrapApp(<CoursesWorkspace initialCurriculum={curriculum} initialTab="new" />),
		);
		assert.ok(createHtml.includes('data-testid="course-create-form"'));
		assert.ok(createHtml.includes('data-testid="course-create-title"'));
	});
});

describe("Editorial Overhaul — CoursesWorkspace long-list navigation", () => {
	function twoCourseCurriculum(): CurriculumOverviewData {
		const base = sampleCurriculum();
		return {
			...base,
			courses: [
				...base.courses,
				{ ...base.courses[0]!, courseId: "ee202", title: "Control Systems" },
			],
		};
	}

	it("offers a compact course switcher and resets the chapter scroller on course switch", async () => {
		const curriculum = twoCourseCurriculum();
		installMockFetch((url) => (url.includes("/api/curriculum") ? Response.json(curriculum) : null));
		const proto = dom.window.HTMLElement.prototype as unknown as {
			scrollTo?: (opts: { top?: number }) => void;
		};
		const originalScrollTo = proto.scrollTo;
		const scrolls: Array<{ top?: number }> = [];
		proto.scrollTo = (opts) => {
			scrolls.push(opts);
		};
		try {
			await mountNode(
				wrapApp(<CoursesWorkspace initialCurriculum={curriculum} />, { telemetryMode: false }),
			);
			// The course list lives in the app sidebar; the page carries a compact
			// switcher so a collapsed sidebar still switches courses.
			const switcher = document.querySelector<HTMLSelectElement>(
				'[data-testid="courses-course-switcher"]',
			);
			assert.ok(switcher, "expected the course switcher");
			assert.ok(document.querySelector('[data-testid="workspace-course-ee202"]'), "every course is listed");

			Object.defineProperty(switcher, "value", { configurable: true, value: "ee202" });
			await act(async () => {
				switcher.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
			});
			assert.deepEqual(scrolls.at(-1), { top: 0 }, "switching courses returns to the top");
		} finally {
			proto.scrollTo = originalScrollTo;
		}
	});
});

describe("Editorial Overhaul — CoursesWorkspace syllabus groups", () => {
	function groupedCurriculum(): CurriculumOverviewData {
		const base = sampleCurriculum();
		return {
			...base,
			chapters: [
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
			],
		};
	}

	it("renders module headers, collapses a module, and prefills materialization from key points", async () => {
		installMockFetch();
		await mountNode(
			wrapApp(<CoursesWorkspace initialCurriculum={groupedCurriculum()} />, {
				telemetryMode: false,
			}),
		);

		const firstGroup = document.querySelector('[data-testid="workspace-chapter-group-1"]');
		assert.ok(firstGroup, "expected the first syllabus module header");
		assert.ok(firstGroup.textContent?.includes("Module A · Foundations"));
		assert.ok(firstGroup.textContent?.includes("2 chapters"));
		assert.ok(document.querySelector('[data-testid="workspace-chapter-group-2"]'));
		assert.ok(document.querySelector('[data-testid="workspace-chapter-ch_a1"]'));
		// The header is scoped to its own module and pinned inside the page
		// scroller, so a long syllabus keeps its context while scrolling.
		assert.match(firstGroup.className, /(^|\s)sticky(\s|$)/);
		assert.match(firstGroup.className, /(^|\s)top-0(\s|$)/);
		const firstGroupSection = firstGroup.parentElement;
		assert.ok(firstGroupSection?.querySelector('[data-testid="workspace-chapter-ch_a1"]'));
		assert.equal(
			firstGroupSection?.querySelector('[data-testid="workspace-chapter-ch_b1"]'),
			null,
			"the next module stays outside this header's group",
		);

		await clickEl('[data-testid="workspace-chapter-group-toggle-1"]');
		assert.equal(
			document
				.querySelector('[data-testid="workspace-chapter-group-toggle-1"]')
				?.getAttribute("aria-expanded"),
			"false",
		);
		assert.equal(
			document.querySelector('[data-testid="workspace-chapter-ch_a1"]'),
			null,
			"collapsed module hides its chapters",
		);
		assert.ok(
			document.querySelector('[data-testid="workspace-chapter-ch_b1"]'),
			"other modules stay visible",
		);

		await clickEl('[data-testid="workspace-chapter-group-toggle-1"]');
		await clickEl('[data-testid="ws-materialize-toggle-ch_a1"]');
		const source = document.querySelector<HTMLTextAreaElement>(
			'[data-testid="ws-materialize-source-ch_a1"]',
		);
		assert.ok(source, "expected the materialize source textarea");
		assert.ok(source.textContent?.includes("- Sampling theorem"));
		assert.ok(source.textContent?.includes("- Aliasing"));
		assert.ok(document.body.textContent?.includes("Prefilled from the imported syllabus outline."));
	});

	it("anchors the materialize editor and reports the result in the chapter row", async () => {
		const curriculum = groupedCurriculum();
		installMockFetch((url) => (url.includes("/api/curriculum") ? Response.json(curriculum) : null));
		const scrolled: Element[] = [];
		const proto = dom.window.HTMLElement.prototype;
		const originalScrollIntoView = proto.scrollIntoView;
		proto.scrollIntoView = function (this: Element) {
			scrolled.push(this);
		};
		try {
			await mountNode(
				wrapApp(<CoursesWorkspace initialCurriculum={curriculum} />, { telemetryMode: false }),
			);
			await clickEl('[data-testid="ws-materialize-toggle-ch_a1"]');
			const form = document.querySelector('[data-testid="ws-materialize-form-ch_a1"]');
			assert.ok(form, "expected the materialize editor");
			assert.ok(scrolled.includes(form), "the editor scrolls itself into view");

			await clickEl('[data-testid="ws-materialize-submit-ch_a1"]');
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			const feedback = document.querySelector('[data-testid="ws-materialize-feedback-ch_a1"]');
			assert.ok(feedback, "expected row-local feedback");
			assert.equal(feedback.getAttribute("role"), "status");
			assert.match(feedback.textContent ?? "", /Extracted concepts for "01 · Sampling"/);
			assert.equal(document.querySelector('[data-testid="ws-materialize-form-ch_a1"]'), null);
		} finally {
			proto.scrollIntoView = originalScrollIntoView;
		}
	});

	it("reports a materialize failure in the row instead of the top banner", async () => {
		const curriculum = groupedCurriculum();
		installMockFetch((url) => {
			if (url.includes("/api/curriculum")) return Response.json(curriculum);
			if (url.includes("/api/maintenance")) {
				return Response.json({ error: "extractor offline" }, { status: 502 });
			}
			return null;
		});
		await mountNode(
			wrapApp(<CoursesWorkspace initialCurriculum={curriculum} />, { telemetryMode: false }),
		);
		await clickEl('[data-testid="ws-materialize-toggle-ch_a1"]');
		await clickEl('[data-testid="ws-materialize-submit-ch_a1"]');
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const feedback = document.querySelector('[data-testid="ws-materialize-feedback-ch_a1"]');
		assert.ok(feedback, "expected row-local failure feedback");
		assert.equal(feedback.getAttribute("role"), "alert");
		assert.match(feedback.textContent ?? "", /extractor offline/);
		assert.equal(document.querySelector('[data-testid="courses-error"]'), null);
		assert.ok(
			document.querySelector('[data-testid="ws-materialize-form-ch_a1"]'),
			"the editor stays open for a retry",
		);
	});
});

describe("Editorial Overhaul — page scroll contract", () => {
	it("workspaces fill the viewport so the top bar never scrolls with the content", () => {
		const pages = [
			["courses-workspace", <CoursesWorkspace initialCurriculum={sampleCurriculum()} />],
			["drills-workspace", <DrillsWorkspace />],
			["code-workspace", <CodeWorkspace initialData={sampleCodeOverview()} />],
		] as const;
		for (const [testId, node] of pages) {
			const html = renderToStaticMarkup(wrapApp(node));
			const { document: doc } = parseHTML(`<html><body>${html}</body></html>`);
			const root = doc.querySelector(`[data-testid="${testId}"]`);
			assert.ok(root, `${testId} missing`);
			// The root owns the viewport height; the document must not grow with
			// the content (the 2026-12-11 long-syllabus bug).
			assert.match(root.className, /(^|\s)h-dvh(\s|$)/, `${testId} must be height-constrained`);
			const header = root.firstElementChild;
			assert.equal(header?.tagName, "HEADER", `${testId} top bar must stay outside the scroller`);
			const scroller = header?.nextElementSibling;
			assert.ok(scroller, `${testId} has no content scroller`);
			assert.match(scroller.className, /(^|\s)overflow-y-auto(\s|$)/);
		}
	});
});

describe("Editorial Overhaul — GraphWorkspace", () => {
	it("renders Canvas/Table mode switch, Clusters/Memory/Frontier color lenses, and KnowledgeTableContent in table mode", async () => {
		installMockFetch((url) => {
			if (url.includes("/api/graph/costs")) return Response.json({ runs: [], totalCost: 0 });
			if (url.includes("/api/graph/sources")) {
				return Response.json({ organization: { version: 1, folders: [], placements: {} }, sources: [] });
			}
			if (url.includes("/api/graph/status")) return Response.json({ runs: [] });
			if (url.includes("/api/graph")) {
				return Response.json({
					nodes: [],
					propositions: [],
					edges: [],
					logicalEdges: [],
					impLinks: [],
					chains: [],
					sessions: {},
					fileSources: {},
					nodeSessions: {},
					clusters: [],
				});
			}
			return null;
		});

		await mountNode(wrapApp(<GraphWorkspace initialRendering={true} />, { pathname: "/graph" }));
		assert.ok(document.querySelector('[data-testid="graph-mode-canvas"]'));
		assert.ok(document.querySelector('[data-testid="graph-mode-table"]'));
		assert.ok(document.querySelector('[data-testid="graph-lens-clusters"]'));
		assert.ok(document.querySelector('[data-testid="graph-lens-memory"]'));
		assert.ok(document.querySelector('[data-testid="graph-lens-frontier"]'));

		await clickEl('[data-testid="graph-lens-memory"]');
		assert.ok(document.querySelector('[data-testid="graph-lens-legend"]'));

		await clickEl('[data-testid="graph-mode-table"]');
		assert.ok(document.querySelector('[data-testid="chain-table"]'));
	});
});

describe("Editorial Overhaul — DrillsWorkspace & CodeWorkspace", () => {
	it("renders DrillsWorkspace empty state and active timed drill arena", async () => {
		let mode: "empty" | "active" = "empty";
		installMockFetch((url) => {
			if (url.startsWith("/api/drills")) {
				if (mode === "empty") return Response.json({ drills: [], total: 0 });
				return Response.json({
					drills: [
						{
							drillId: "drill_1",
							nodeId: "n_roc",
							courseId: "ee201",
							questionType: "short_answer",
							prompt: "State the ROC property for a causal right-sided signal.",
							correctAnswer: "Re(s) > sigma_max",
							expectedTimeLimitMs: 15000,
							verifiedBy: "manual",
							createdAt: "2026-12-08T00:00:00.000Z",
						},
					],
					total: 1,
				});
			}
			return null;
		});

		await mountNode(wrapApp(<DrillsWorkspace />, { pathname: "/drills" }));
		assert.ok(document.querySelector('[data-testid="drills-empty"]'));
		assert.ok(document.querySelector('[data-testid="drills-empty-precompile-btn"]'));

		mode = "active";
		await act(async () => {
			root?.unmount();
		});
		await mountNode(wrapApp(<DrillsWorkspace />, { pathname: "/drills" }));
		assert.ok(document.querySelector('[data-testid="drills-prompt-card"]'));
		assert.ok(
			document.querySelector('[data-testid="drills-prompt-text"]')?.textContent?.includes(
				"State the ROC property",
			),
		);
	});

	it("renders CodeWorkspace daily recommendation hero and snapshot diff list", () => {
		const html = renderToStaticMarkup(
			wrapApp(<CodeWorkspace initialData={sampleCodeOverview()} />, { pathname: "/code" }),
		);
		assert.ok(html.includes('data-testid="code-daily-hero"'));
		assert.ok(html.includes("Defend reset_election_timeout"));
		assert.ok(html.includes('data-testid="code-snapshot-snap_01"'));
		assert.ok(html.includes('data-testid="code-snapshot-diff-snap_01"'));
		assert.ok(html.includes("src/raft/election.rs"));
		assert.ok(html.includes("reset_election_timeout();"));
	});

	it("renders all 3 Quick CLI setup commands and substitutes the selected repository path and dataDir", async () => {
		const base = sampleCodeOverview();
		const overview: LocalProjectsOverviewData = {
			...base,
			dataDir: "/home/user/.config/LearnHarness/data",
			cliCommands: {
				hookInstall:
					"npm run dtudy -- hook-install --repo <repoPath> --data-dir /home/user/.config/LearnHarness/data",
				capture:
					"npm run dtudy -- capture --repo <repoPath> --data-dir /home/user/.config/LearnHarness/data -- <command>",
				defend:
					"npm run dtudy -- defend --repo <repoPath> --data-dir /home/user/.config/LearnHarness/data",
			},
		};

		await mountNode(
			wrapApp(<CodeWorkspace initialData={overview} />, { pathname: "/code" }),
		);

		assert.ok(document.querySelector('[data-testid="code-cli-copy-hookInstall"]'));
		assert.ok(document.querySelector('[data-testid="code-cli-copy-capture"]'));
		assert.ok(document.querySelector('[data-testid="code-cli-copy-defend"]'));

		const cliCard = document.querySelector('[data-testid="code-cli-setup"]');
		assert.ok(cliCard);
		assert.ok(cliCard.textContent?.includes("--repo <repoPath> --data-dir /home/user/.config/LearnHarness/data"));
		assert.ok(cliCard.textContent?.includes("Data dir: /home/user/.config/LearnHarness/data"));

		const repoBtn = document.querySelector<HTMLButtonElement>('[data-testid="code-repo-proj_raft"]');
		assert.ok(repoBtn);
		await act(async () => {
			repoBtn.click();
		});

		const updatedText = cliCard.textContent ?? "";
		assert.ok(updatedText.includes("Target: raft-kv"));
		assert.ok(
			updatedText.includes(
				"npm run dtudy -- hook-install --repo /home/user/projects/raft-kv --data-dir /home/user/.config/LearnHarness/data",
			),
		);
		assert.ok(
			updatedText.includes(
				"npm run dtudy -- capture --repo /home/user/projects/raft-kv --data-dir /home/user/.config/LearnHarness/data -- <command>",
			),
		);
		assert.ok(
			updatedText.includes(
				"npm run dtudy -- defend --repo /home/user/projects/raft-kv --data-dir /home/user/.config/LearnHarness/data",
			),
		);
	});
});

describe("Editorial Overhaul — SessionStudioPanel & CodeDefenseDiffPane", () => {
	it("renders Plan, Recall Summary, and Promote tabs in SessionStudioPanel", async () => {
		await mountNode(
			wrapApp(
				<SessionStudioPanel
					open={true}
					activeTab="plan"
					onTabChange={() => {}}
					onClose={() => {}}
					chatId="chat_1"
					sessionKind="code_defense"
					sidecarKind="code_defense"
					planTree={{
						nodes: [
							{ id: "p1", title: "Inspect Commit Diff" },
							{ id: "p2", title: "Verify Timer Invariant" },
						],
						edges: [{ from: "p1", to: "p2" }],
						version: 1,
					}}
					messages={[]}
					onOpenPlan={() => {}}
					readingDefaultNodeIds={["n_roc"]}
					sidecarCandidates={[
						{
							canonicalKey: "heartbeat_preemption_guard",
							name: "Heartbeat Preemption Guard",
							statement: "Resetting the timer requires a valid higher-term leader heartbeat.",
						},
					]}
				/>,
			),
		);
		assert.ok(document.querySelector('[data-testid="session-studio-panel"]'));
		assert.ok(document.querySelector('[data-testid="studio-tab-plan"]'));
		assert.ok(document.querySelector('[data-testid="studio-plan-view"]'));
		assert.ok(document.querySelector('[data-testid="studio-tab-promote"]'));

		const recallHtml = renderToStaticMarkup(
			wrapApp(
				<SessionStudioPanel
					open={true}
					activeTab="recall"
					onTabChange={() => {}}
					onClose={() => {}}
					chatId="chat_1"
					sessionKind="teach"
					sidecarKind={null}
					planTree={null}
					messages={[]}
					onOpenPlan={() => {}}
					readingDefaultNodeIds={["n_roc"]}
					sidecarCandidates={[]}
				/>,
			),
		);
		assert.ok(recallHtml.includes('data-testid="studio-tab-recall"'));
		assert.ok(recallHtml.includes('data-testid="studio-recall-view"'));
	});

	it("renders repository, branch, SHA, and diff lines in CodeDefenseDiffPane", () => {
		const html = renderToStaticMarkup(
			<CodeDefenseDiffPane
				context={{
					projectName: "raft-kv",
					branch: "feat/election-timer",
					commitSha: "abcdef1234567890",
					questionMode: "counterfactual_mutation",
					selectedSymbols: ["reset_election_timeout"],
					diffSlices: [
						{
							filePath: "src/raft/election.rs",
							diffText: "@@ -10,2 +10,3 @@\n- old_reset();\n+ reset_election_timeout();",
							addedLines: 1,
							removedLines: 1,
						},
					],
				}}
			/>,
		);
		assert.ok(html.includes('data-testid="code-defense-diff-pane"'));
		assert.ok(html.includes("raft-kv"));
		assert.ok(html.includes("feat/election-timer"));
		assert.ok(html.includes("abcdef1"));
		assert.ok(html.includes("reset_election_timeout();"));
		assert.ok(html.includes("old_reset();"));
	});
});

describe("Editorial Overhaul — TodayQueueHome telemetryMode", () => {
	it("hides raw R=xx% telemetry by default and reveals raw telemetry when telemetryMode is true", () => {
		const queue = sampleQueue();

		const defaultHtml = renderToStaticMarkup(
			wrapApp(<TodayQueueHome queue={queue} />, { telemetryMode: false }),
		);
		assert.ok(!defaultHtml.includes("R=72%"));
		assert.ok(!defaultHtml.includes("+0.31 readiness"));
		assert.ok(defaultHtml.includes("Settling (72%)"));

		const telemetryHtml = renderToStaticMarkup(
			wrapApp(<TodayQueueHome queue={queue} />, { telemetryMode: true }),
		);
		assert.ok(telemetryHtml.includes("R=72%"));
		assert.ok(telemetryHtml.includes("+0.31 readiness"));
		assert.ok(telemetryHtml.includes("priority=0.042"));
	});
});

describe("Editorial Overhaul — CoursesWorkspace batch materialization", () => {
	function batchCurriculum(
		chapters: CurriculumOverviewData["chapters"],
	): CurriculumOverviewData {
		const base = sampleCurriculum();
		return {
			...base,
			chapters,
		};
	}

	function cliChapters(): CurriculumOverviewData["chapters"] {
		return [
			{
				chapterId: "ch_batch_1",
				courseId: "ee201",
				order: 1,
				title: "01 · Sampling",
				targetDate: "2026-12-10",
				materializationStatus: "skeleton",
				nodeIds: [],
				keyPoints: ["Sampling theorem", "Aliasing"],
			},
			{
				chapterId: "ch_batch_2",
				courseId: "ee201",
				order: 2,
				title: "02 · Reconstruction",
				targetDate: "2026-12-12",
				materializationStatus: "skeleton",
				nodeIds: [],
				keyPoints: ["Reconstruction"],
			},
			{
				chapterId: "ch_batch_3",
				courseId: "ee201",
				order: 3,
				title: "03 · Filters",
				targetDate: "2026-12-14",
				materializationStatus: "skeleton",
				nodeIds: [],
				keyPoints: ["Filters"],
			},
			{
				chapterId: "ch_batch_ready",
				courseId: "ee201",
				order: 4,
				title: "04 · Ready",
				targetDate: "2026-12-16",
				materializationStatus: "materialized",
				nodeIds: ["n_ready"],
				keyPoints: ["Already materialized"],
			},
		];
	}

	function installBatchFetch(
		curriculum: CurriculumOverviewData,
		options: {
			singleResult?: unknown;
			progressChapters?: Record<string, unknown>;
		} = {},
	) {
		const maintenanceRequests: Array<Record<string, unknown>> = [];
		const maintenanceResolvers: Array<(response: Response) => void> = [];
		const nonReadRequests: Array<{ url: string; method: string }> = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = (init?.method ?? "GET").toUpperCase();
			if (method !== "GET") nonReadRequests.push({ url, method });
			if (url.includes("/api/curriculum/progress")) {
				return Response.json({
					chapters: options.progressChapters ?? {},
				});
			}
			if (url.includes("/api/maintenance")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<
					string,
					unknown
				>;
				maintenanceRequests.push(body);
				if (options.singleResult) {
					return Response.json({
						ok: true,
						kind: "chapter_materialize",
						result: options.singleResult,
					});
				}
				return await new Promise<Response>((resolve) => {
					maintenanceResolvers.push(resolve);
				});
			}
			if (url.includes("/api/curriculum")) {
				return Response.json(curriculum);
			}
			if (url.includes("/api/chats")) return Response.json({ chats: [] });
			if (url.includes("/api/queue")) {
				return Response.json({ milestoneForecasts: [] });
			}
			if (url.includes("/api/models")) {
				return Response.json({
					providers: [
						{ id: "fixture", envVar: "FIXTURE_KEY", keyPresent: true },
					],
					models: [
						{
							id: "fixture-model",
							name: "Fixture",
							provider: "fixture",
							input: ["text"],
							contextWindow: 8192,
							maxTokens: 1024,
							reasoning: false,
							supportedLevels: ["off"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						},
					],
					slots: {
						strong: {
							model: { provider: "fixture", id: "fixture-model" },
						},
						cheap: {
							model: { provider: "fixture", id: "fixture-model" },
						},
						vision: {
							model: { provider: "fixture", id: "fixture-model" },
						},
					},
					defaults: {},
					rolePins: {},
				});
			}
			if (url.includes("/api/plugins")) return Response.json({ plugins: [] });
			return Response.json({});
		}) as typeof fetch;
		return { maintenanceRequests, maintenanceResolvers, nonReadRequests };
	}

	async function flushAsync(rounds = 6) {
		for (let i = 0; i < rounds; i += 1) {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		}
	}

	async function shiftClickEl(selector: string) {
		const el = document.querySelector<HTMLElement>(selector);
		assert.ok(el, `expected ${selector}`);
		await act(async () => {
			const event = new dom.window.Event("click", {
				bubbles: true,
				cancelable: true,
			});
			Object.defineProperty(event, "shiftKey", { value: true });
			el.dispatchEvent(event);
		});
	}

	it("selects a range and runs LLM extraction strictly serially in order", async () => {
		const curriculum = batchCurriculum(cliChapters());
		const { maintenanceRequests, maintenanceResolvers } =
			installBatchFetch(curriculum);
		await mountNode(
			wrapApp(<CoursesWorkspace initialCurriculum={curriculum} />, {
				telemetryMode: false,
			}),
		);

		await clickEl('[data-testid="ws-materialize-select-ch_batch_1"]');
		await shiftClickEl('[data-testid="ws-materialize-select-ch_batch_3"]');
		assert.equal(
			document.querySelector('[data-testid="batch-materialize-selected-count"]')
				?.textContent,
			"3 selected",
		);
		assert.equal(
			document.querySelector('[data-testid="ws-materialize-select-ch_batch_ready"]'),
			null,
			"already materialized chapter is not selectable",
		);

		await clickEl('[data-testid="batch-materialize-submit"]');
		await flushAsync(2);
		assert.equal(maintenanceRequests.length, 1, "one request in flight");
		const first = maintenanceRequests[0]!;
		assert.equal(first.chapterId, "ch_batch_1");
		assert.equal(first.kind, "chapter_materialize");
		assert.equal(first.sourceText, "- Sampling theorem\n- Aliasing");
		assert.equal(
			Object.hasOwn(first, "deterministic"),
			false,
			"batch must use the LLM extractor",
		);

		await act(async () => {
			maintenanceResolvers.shift()!(
				Response.json({
					ok: true,
					kind: "chapter_materialize",
					result: { addedNodeIds: ["n_new"], linkedNodeIds: [] },
				}),
			);
		});
		await flushAsync(4);
		assert.equal(maintenanceRequests.length, 2, "next request starts after first");
		assert.equal(maintenanceRequests[1]!.chapterId, "ch_batch_2");
		assert.equal(maintenanceRequests[1]!.sourceText, "- Reconstruction");
		const firstStatus = document.querySelector(
			'[data-testid="ws-materialize-batch-status-ch_batch_1"]',
		);
		assert.equal(firstStatus?.getAttribute("data-status"), "succeeded");
		assert.match(firstStatus?.textContent ?? "", /1 created, 0 linked/);

		await act(async () => {
			maintenanceResolvers.shift()!(
				Response.json({
					ok: true,
					kind: "chapter_materialize",
					result: { addedNodeIds: ["n_new2"], linkedNodeIds: ["n_link"] },
				}),
			);
		});
		await flushAsync(4);
		assert.equal(maintenanceRequests.length, 3);
		assert.equal(maintenanceRequests[2]!.chapterId, "ch_batch_3");
		assert.equal(maintenanceRequests[2]!.sourceText, "- Filters");

		await act(async () => {
			maintenanceResolvers.shift()!(
				Response.json({
					ok: true,
					kind: "chapter_materialize",
					result: { addedNodeIds: [], linkedNodeIds: [] },
				}),
			);
		});
		await flushAsync(4);
		assert.deepEqual(
			maintenanceRequests.map((request) => request.chapterId),
			["ch_batch_1", "ch_batch_2", "ch_batch_3"],
		);
		assert.match(
			document.querySelector('[data-testid="batch-materialize-progress"]')
				?.textContent ?? "",
			/Finished 3\/3/,
		);
	});

	it("stops the batch immediately on any failure and keeps remaining chapters pending", async () => {
		const curriculum = batchCurriculum(cliChapters());
		const { maintenanceRequests, maintenanceResolvers } =
			installBatchFetch(curriculum);
		await mountNode(
			wrapApp(<CoursesWorkspace initialCurriculum={curriculum} />, {
				telemetryMode: false,
			}),
		);

		await clickEl('[data-testid="ws-materialize-select-ch_batch_1"]');
		await clickEl('[data-testid="ws-materialize-select-ch_batch_2"]');
		await clickEl('[data-testid="batch-materialize-submit"]');
		await flushAsync(2);
		assert.equal(maintenanceRequests.length, 1);

		await act(async () => {
			maintenanceResolvers.shift()!(
				Response.json({ error: "extractor offline" }, { status: 502 }),
			);
		});
		await flushAsync(5);
		assert.equal(
			maintenanceRequests.length,
			1,
			"the next chapter must not run after a failure",
		);
		assert.match(
			document.querySelector('[data-testid="batch-materialize-error"]')
				?.textContent ?? "",
			/Stopped at "01 · Sampling".*extractor offline/,
		);
		assert.equal(
			document
				.querySelector('[data-testid="ws-materialize-batch-status-ch_batch_1"]')
				?.getAttribute("data-status"),
			"failed",
		);
		assert.equal(
			document
				.querySelector('[data-testid="ws-materialize-batch-status-ch_batch_2"]')
				?.getAttribute("data-status"),
			"queued",
		);
		assert.equal(
			document.querySelector('[data-testid="batch-materialize-selected-count"]')
				?.textContent,
			"2 selected",
			"failed batch keeps the selection for retry",
		);
	});

	it("fails before any model call when a selected chapter has no source", async () => {
		const chapters = cliChapters();
		chapters[1] = { ...chapters[1]!, keyPoints: [] };
		const curriculum = batchCurriculum(chapters);
		const { maintenanceRequests } = installBatchFetch(curriculum);
		await mountNode(
			wrapApp(<CoursesWorkspace initialCurriculum={curriculum} />, {
				telemetryMode: false,
			}),
		);

		await clickEl('[data-testid="ws-materialize-select-ch_batch_1"]');
		await clickEl('[data-testid="ws-materialize-select-ch_batch_2"]');
		await clickEl('[data-testid="batch-materialize-submit"]');
		await flushAsync(4);
		assert.equal(maintenanceRequests.length, 0);
		assert.match(
			document.querySelector('[data-testid="batch-materialize-error"]')
				?.textContent ?? "",
			/Stopped before extraction: "02 · Reconstruction" has no key points/,
		);
		assert.equal(
			document
				.querySelector('[data-testid="ws-materialize-batch-status-ch_batch_2"]')
				?.getAttribute("data-status"),
			"failed",
		);
	});

	it("reports the server's addedNodeIds count for single-chapter extraction", async () => {
		const curriculum = batchCurriculum(cliChapters());
		installBatchFetch(curriculum, {
			singleResult: { addedNodeIds: ["n1", "n2"], linkedNodeIds: ["n3"] },
		});
		await mountNode(
			wrapApp(<CoursesWorkspace initialCurriculum={curriculum} />, {
				telemetryMode: false,
			}),
		);
		await clickEl('[data-testid="ws-materialize-toggle-ch_batch_1"]');
		await clickEl('[data-testid="ws-materialize-submit-ch_batch_1"]');
		await flushAsync(4);
		const feedback = document.querySelector(
			'[data-testid="ws-materialize-feedback-ch_batch_1"]',
		);
		assert.match(feedback?.textContent ?? "", /2 created, 1 linked/);
	});

	it("shows derived chapter progress and a ready badge without writing completion", async () => {
		const curriculum = batchCurriculum(cliChapters());
		const { nonReadRequests } = installBatchFetch(curriculum, {
			progressChapters: {
				ch_batch_ready: {
					chapterId: "ch_batch_ready",
					totalNodes: 2,
					demonstratedNodes: 2,
					externallyCoveredOnlyNodes: 0,
					groundedNodes: 2,
					unseenNodes: 0,
					misconceptionNodes: 0,
					percentDemonstrated: 100,
					readyToMarkDone: true,
					reasons: [],
				},
			},
		});
		await mountNode(
			wrapApp(<CoursesWorkspace initialCurriculum={curriculum} />, {
				telemetryMode: false,
			}),
		);
		await flushAsync(4);
		const progress = document.querySelector(
			'[data-testid="chapter-progress-ch_batch_ready"]',
		);
		assert.match(progress?.textContent ?? "", /2\/2 demonstrated/);
		assert.ok(document.querySelector('[data-testid="chapter-ready-ch_batch_ready"]'));
		assert.ok(
			document.body.textContent?.includes("Ready to mark done"),
			"ready badge is advisory only",
		);
		assert.equal(
			document.querySelector('[data-testid="chapter-progress-ch_batch_1"]'),
			null,
			"skeleton chapters without progress are not given a fake badge",
		);
		assert.deepEqual(nonReadRequests, [], "progress read writes nothing");
	});
	it("omits the ready badge on completed chapters while keeping it on incomplete ones", async () => {
		const chapters = [
			...cliChapters().map((chapter) =>
				chapter.chapterId === "ch_batch_ready"
					? {
							...chapter,
							completedAt: "2026-12-20T00:00:00.000Z",
							completionSource: "auto" as const,
						}
					: chapter,
			),
			{
				chapterId: "ch_batch_open",
				courseId: "ee201",
				order: 5,
				title: "05 · Still open",
				targetDate: "2026-12-18",
				materializationStatus: "materialized" as const,
				nodeIds: ["n_open"],
				keyPoints: [],
			},
		];
		const curriculum = batchCurriculum(chapters);
		installBatchFetch(curriculum, {
			progressChapters: {
				ch_batch_ready: {
					chapterId: "ch_batch_ready",
					totalNodes: 2,
					demonstratedNodes: 2,
					externallyCoveredOnlyNodes: 0,
					groundedNodes: 2,
					unseenNodes: 0,
					misconceptionNodes: 0,
					percentDemonstrated: 100,
					readyToMarkDone: true,
					reasons: [],
				},
				ch_batch_open: {
					chapterId: "ch_batch_open",
					totalNodes: 2,
					demonstratedNodes: 2,
					externallyCoveredOnlyNodes: 0,
					groundedNodes: 2,
					unseenNodes: 0,
					misconceptionNodes: 0,
					percentDemonstrated: 100,
					readyToMarkDone: true,
					reasons: [],
				},
			},
		});
		await mountNode(
			wrapApp(<CoursesWorkspace initialCurriculum={curriculum} />, {
				telemetryMode: false,
			}),
		);
		await flushAsync(4);
		assert.ok(
			document.querySelector('[data-testid="chapter-ready-ch_batch_open"]'),
			"an incomplete chapter still shows the ready badge",
		);
		assert.equal(
			document.querySelector('[data-testid="workspace-chapter-ch_batch_ready"]'),
			null,
			"completed chapters start hidden behind Show completed",
		);

		await clickEl('[data-testid="course-toggle-completed"]');
		await flushAsync(4);
		assert.ok(
			document.querySelector('[data-testid="workspace-chapter-ch_batch_ready"]'),
			"completed chapter is shown after toggling",
		);
		assert.ok(
			document.querySelector('[data-testid="chapter-progress-ch_batch_ready"]'),
			"completed chapter still renders its progress readout",
		);
		assert.equal(
			document.querySelector('[data-testid="chapter-ready-ch_batch_ready"]'),
			null,
			"a completed chapter does not show Ready to mark done",
		);
		assert.ok(
			document.querySelector('[data-testid="chapter-ready-ch_batch_open"]'),
			"the incomplete chapter keeps its ready badge",
		);
	});

});
