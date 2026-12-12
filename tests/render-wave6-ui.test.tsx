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
	HTMLSelectElement: dom.window.HTMLSelectElement,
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
const { MaintenancePanelDrawer } = await import("../components/harness/maintenance-panel-drawer.tsx");
type MaintenanceStatusData = import("../components/harness/maintenance-panel-drawer.tsx").MaintenanceStatusData;
const { LocalProjectsDrawer } = await import("../components/harness/local-projects-drawer.tsx");
type LocalProjectsOverviewData = import("../components/harness/local-projects-drawer.tsx").LocalProjectsOverviewData;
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

function sampleMaintenanceStatus(): MaintenanceStatusData {
	return {
		config: {
			nightWindowEnabled: true,
			startHour: 0,
			endHour: 6,
			llamaEmbed: {
				mode: "auto",
				endpointUrl: "http://127.0.0.1:8080/embedding",
				serverBinaryPath: "/data/llama.cpp/build/bin/llama-server",
				modelPath: "/data/models/bge-m3-q4_k_m.gguf",
				extraArgs: ["-ngl", "all", "--ctx-size", "2048"],
			},
		},
		runningKind: null,
		lastRuns: {},
		drillCount: 18,
		unmaterializedChapters: 2,
		llamaConfigured: true,
		llamaDetected: {
			binaryPath: "/data/llama.cpp/build/bin/llama-server",
			modelPath: "/data/models/bge-m3-q4_k_m.gguf",
			candidateModels: [
				"/data/models/bge-m3-q4_k_m.gguf",
				"/data/models/nomic-embed-text-v1.5.Q8_0.gguf",
			],
		},
		llamaResolved: {
			mode: "auto",
			endpointUrl: "http://127.0.0.1:8080/embedding",
			binaryPath: null,
			modelPath: null,
		},
	};
}

function sampleLocalProjectsOverview(): LocalProjectsOverviewData {
	return {
		projects: [
			{
				projectId: "proj_dtudy_1",
				name: "Dtudy Workspace",
				repoPath: "/home/devme/src/workspace/Dtudy",
				courseId: "cs301",
				registeredAt: "2026-12-01T10:00:00.000Z",
				lastSnapshotAt: "2026-12-08T02:30:00.000Z",
			},
		],
		snapshots: [
			{
				snapshotId: "snap_abc123",
				projectId: "proj_dtudy_1",
				courseId: "cs301",
				capturedAt: "2026-12-08T02:30:00.000Z",
				source: "post_commit",
				commitSha: "9f8e7d6c5b4a3210",
				branch: "feat/wave6-ui",
				diffSlices: [
					{
						filePath: "src/core/fsrs.ts",
						diffText: "+ stability *= 1.2",
						addedLines: 1,
						removedLines: 1,
					},
					{
						filePath: "src/server/queue-service.ts",
						diffText: "+ sortByPriority()",
						addedLines: 4,
						removedLines: 0,
					},
				],
			},
		],
		dailySummary: {
			date: "2026-12-08",
			hasRecommendation: true,
			projectId: "proj_dtudy_1",
			projectName: "Dtudy Workspace",
			snapshotId: "snap_abc123",
			commitCount: 1,
			snapshotCount: 1,
			hotspotCount: 2,
			recommendationText: "1 commit with 2 hotspots ready for oral defense.",
		},
		cliCommands: {
			hookInstall: "npm run dtudy -- hook-install <repoPath>",
			capture: "npm run dtudy -- capture -- <command>",
		},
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

function setFieldValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
	if (el instanceof dom.window.HTMLSelectElement) {
		const match = Array.from(el.querySelectorAll("option")).find(
			(option) => option.value === value,
		);
		assert.ok(match, `expected option with value "${value}"`);
		match.selected = true;
		el.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
		return;
	}
	Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(
		el,
		value,
	);
	el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

describe("MaintenancePanelDrawer — llama.cpp config & drill_precompile", () => {
	it("renders llama.cpp fields, candidate model select, and Precompile Q6 Drills card", async () => {
		await mountNode(
			<MaintenancePanelDrawer
				open={true}
				onClose={() => {}}
				initialStatus={sampleMaintenanceStatus()}
			/>,
		);
		const html = document.body.innerHTML;

		assert.ok(html.includes('data-testid="maintenance-llama-form"'));
		assert.ok(html.includes('data-testid="maintenance-llama-mode"'));
		assert.ok(html.includes('data-testid="maintenance-llama-binary"'));
		assert.ok(html.includes('data-testid="maintenance-llama-model"'));
		assert.ok(html.includes('data-testid="maintenance-llama-model-select"'));
		assert.ok(html.includes("/data/models/nomic-embed-text-v1.5.Q8_0.gguf"));
		assert.ok(html.includes('data-testid="maintenance-llama-endpoint"'));
		assert.ok(html.includes('data-testid="maintenance-llama-args"'));
		assert.ok(html.includes('data-testid="maintenance-save-llama"'));
		assert.ok(html.includes('data-testid="maintenance-test-llama"'));
		assert.ok(html.includes('data-testid="maintenance-card-drill_precompile"'));
		assert.ok(html.includes("Precompile Q6 Drills"));
	});

	it("quick-picks candidate model, saves llamaEmbed config, probes llama.cpp, and runs deterministic drill_precompile", async () => {
		const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
		const status = sampleMaintenanceStatus();
		let probeShouldFail = false;

		globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url === "/api/maintenance" && method === "GET") {
				calls.push({ url, method });
				return Response.json(status);
			}
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			calls.push({ url, method, body });
			if (body.action === "test_llama") {
				if (probeShouldFail) {
					return Response.json({ error: "llama-server offline" }, { status: 400 });
				}
				return Response.json({ ok: true, dimensions: 1024, latencyMs: 14 });
			}
			return Response.json({ ok: true });
		};

		await mountNode(<MaintenancePanelDrawer open={true} onClose={() => {}} />);

		const modelSelect = document.querySelector<HTMLSelectElement>(
			'[data-testid="maintenance-llama-model-select"]',
		);
		const modelInput = document.querySelector<HTMLInputElement>(
			'[data-testid="maintenance-llama-model"]',
		);
		assert.ok(modelSelect && modelInput);

		await act(async () => {
			setFieldValue(modelSelect, "/data/models/nomic-embed-text-v1.5.Q8_0.gguf");
		});
		assert.equal(modelInput.value, "/data/models/nomic-embed-text-v1.5.Q8_0.gguf");

		const modeSelect = document.querySelector<HTMLSelectElement>(
			'[data-testid="maintenance-llama-mode"]',
		);
		assert.ok(modeSelect);
		await act(async () => {
			setFieldValue(modeSelect, "managed");
		});

		await clickEl('[data-testid="maintenance-save-llama"]');
		const saveCall = calls.find(
			(c) =>
				c.method === "POST" &&
				c.body?.action === "update_config" &&
				c.body?.llamaEmbed !== undefined,
		);
		assert.ok(saveCall, "expected update_config with llamaEmbed");
		const savedLlama = saveCall.body!.llamaEmbed as Record<string, unknown>;
		assert.equal(savedLlama.mode, "managed");
		assert.equal(savedLlama.modelPath, "/data/models/nomic-embed-text-v1.5.Q8_0.gguf");
		assert.deepEqual(savedLlama.extraArgs, ["-ngl", "all", "--ctx-size", "2048"]);

		await clickEl('[data-testid="maintenance-test-llama"]');
		const probeCall = calls.find((c) => c.method === "POST" && c.body?.action === "test_llama");
		assert.ok(probeCall, "expected test_llama POST");
		const probeBanner = document.querySelector('[data-testid="maintenance-llama-probe-result"]');
		assert.ok(probeBanner);
		assert.ok(probeBanner.textContent?.includes("OK · 1024-dim · 14ms"));

		probeShouldFail = true;
		await clickEl('[data-testid="maintenance-test-llama"]');
		const probeErr = document.querySelector('[data-testid="maintenance-llama-probe-error"]');
		assert.ok(probeErr);
		assert.ok(probeErr.textContent?.includes("llama-server offline"));

		await clickEl('[data-testid="maintenance-run-drill_precompile"]');
		const drillRunCall = calls.find(
			(c) =>
				c.method === "POST" &&
				c.body?.action === "run" &&
				c.body?.kind === "drill_precompile",
		);
		assert.ok(drillRunCall, "expected drill_precompile run POST");
		assert.equal(drillRunCall.body?.deterministic, true);
	});
});

describe("LocalProjectsDrawer — SSR & interactions", () => {
	it("returns empty markup when closed and renders projects, snapshots, Defend, register form, and CLI commands when open", async () => {
		assert.equal(
			renderToStaticMarkup(<LocalProjectsDrawer open={false} onClose={() => {}} />),
			"",
		);

		await mountNode(
			<LocalProjectsDrawer
				open={true}
				onClose={() => {}}
				initialData={sampleLocalProjectsOverview()}
			/>,
		);
		const html = document.body.innerHTML;

		assert.ok(html.includes('data-testid="local-projects-drawer"'));
		assert.ok(html.includes("Dtudy Workspace"));
		assert.ok(html.includes("feat/wave6-ui"));
		assert.ok(html.includes("9f8e7d6"));
		assert.ok(html.includes("2 hotspots"));
		assert.ok(html.includes("2026-12-08 02:30:00Z"));
		assert.ok(html.includes('data-testid="local-snapshot-defend-snap_abc123"'));
		assert.ok(html.includes('data-testid="local-projects-register-form"'));
		assert.ok(html.includes("npm run dtudy -- hook-install &lt;repoPath&gt;"));
		assert.ok(html.includes("npm run dtudy -- capture -- &lt;command&gt;"));
	});

	it("fetches GET /api/local-projects, triggers onStartDefense, and registers a local repo via POST /api/local-projects", async () => {
		const initial = sampleLocalProjectsOverview();
		const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
		let currentOverview = initial;
		let failNextRegister = false;

		globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url === "/api/local-projects" && method === "GET") {
				calls.push({ url, method });
				return Response.json(currentOverview);
			}
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			calls.push({ url, method, body });
			if (failNextRegister) {
				return Response.json({ error: "Repository directory does not exist" }, { status: 404 });
			}
			const newProj = {
				projectId: "proj_new_2",
				name: (body.name as string) || "algo-lab",
				repoPath: body.repoPath as string,
				registeredAt: "2026-12-08T03:00:00.000Z",
			};
			currentOverview = {
				...currentOverview,
				projects: [...currentOverview.projects, newProj],
			};
			return Response.json({ ok: true, project: newProj });
		};

		const defenseCalls: Array<{ snapshotId: string; projectId: string }> = [];
		await mountNode(
			<LocalProjectsDrawer
				open={true}
				onClose={() => {}}
				onStartDefense={(snapshotId, projectId) =>
					defenseCalls.push({ snapshotId, projectId })
				}
			/>,
		);

		assert.ok(calls.some((c) => c.url === "/api/local-projects" && c.method === "GET"));

		await clickEl('[data-testid="local-snapshot-defend-snap_abc123"]');
		assert.deepEqual(defenseCalls, [
			{ snapshotId: "snap_abc123", projectId: "proj_dtudy_1" },
		]);

		const pathInput = document.querySelector<HTMLInputElement>(
			'[data-testid="local-project-repo-path"]',
		);
		const nameInput = document.querySelector<HTMLInputElement>(
			'[data-testid="local-project-name"]',
		);
		const form = document.querySelector<HTMLFormElement>(
			'[data-testid="local-projects-register-form"]',
		);
		assert.ok(pathInput && nameInput && form);

		await act(async () => {
			setFieldValue(pathInput, "/home/devme/src/algo-lab");
			setFieldValue(nameInput, "Algo Lab");
		});
		await act(async () => {
			form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
		});

		const postCall = calls.find(
			(c) => c.url === "/api/local-projects" && c.method === "POST",
		);
		assert.ok(postCall);
		assert.deepEqual(postCall.body, {
			repoPath: "/home/devme/src/algo-lab",
			name: "Algo Lab",
		});
		assert.ok(document.querySelector('[data-testid="local-projects-notice"]'));
		assert.ok(document.querySelector('[data-testid="local-project-proj_new_2"]'));

		failNextRegister = true;
		await act(async () => {
			setFieldValue(pathInput, "/missing/dir");
		});
		await act(async () => {
			form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
		});
		const errEl = document.querySelector('[data-testid="local-projects-error"]');
		assert.ok(errEl);
		assert.ok(errEl.textContent?.includes("Repository directory does not exist"));
	});
});

describe("TodayQueueHome — Code Defense link to /code (no duplicate Projects button)", () => {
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
		const codeLink = document.querySelector('[data-testid="code-defense-entry"] a[href="/code"]');
		assert.ok(codeLink, "expected Code Lab link to /code inside code-defense-entry");
		await clickEl('[data-testid="start-code-defense"]');
		assert.equal(launched, 1);
	});
});
