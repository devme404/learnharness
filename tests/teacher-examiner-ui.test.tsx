import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { parseHTML } from "linkedom";
import { createRoot, type Root } from "react-dom/client";
import { installModalDom } from "./modal-dom.ts";
import { AgentSection, composeSlotModel } from "../components/settings/agent-section.tsx";
import { SetupDialog } from "../components/setup-dialog.tsx";
import { ModelControl } from "../components/model-picker.tsx";
import { creationModelIdentity, creationModelKey, creationModelSpec, creationModelUnavailable } from "../components/setup-cta.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import type { ModelCatalogEntry, ModelCatalogHttpResponse, ModelsSettings } from "../src/core/index.ts";

const dom = parseHTML("<html><body></body></html>");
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
after(installModalDom(dom));
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const provider = { id: "fixture", envVar: "FIXTURE_KEY", label: "Fixture" };
function entry(id: string, levels: ModelCatalogEntry["supportedLevels"] = ["off", "low", "high"]): ModelCatalogEntry {
	return {
		id,
		name: id,
		provider: provider.id,
		reasoning: true,
		input: ["text", "image"],
		supportedLevels: levels,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	};
}
const strongModel = entry("strong-model");
const teacherModel = entry("teacher-model");
const examinerModel = entry("examiner-model");
const pickedModel = entry("picked-model");
const allModels = [strongModel, teacherModel, examinerModel, pickedModel];

function catalog(overrides: Partial<ModelCatalogHttpResponse> = {}): ModelCatalogHttpResponse {
	return {
		models: allModels,
		defaults: null,
		rolePins: { researcher: null, demoBuilder: null, visualMaker: null, extractor: null, auditor: null, sideQuestion: null },
		slots: {
			strong: { model: { provider: provider.id, id: strongModel.id }, thinkingLevel: "low" },
			cheap: { model: { provider: provider.id, id: strongModel.id }, thinkingLevel: "low" },
			vision: { model: { provider: provider.id, id: strongModel.id }, thinkingLevel: "low" },
		},
		conversationSlots: {
			teacher: { model: { provider: provider.id, id: teacherModel.id }, thinkingLevel: "high" },
			examiner: { model: { provider: provider.id, id: examinerModel.id }, thinkingLevel: "low" },
		},
		providers: [{ ...provider, keyPresent: true }],
		...overrides,
	};
}

const originalFetch = globalThis.fetch;
let root: Root | undefined;
let host: HTMLDivElement | undefined;

async function flush() {
	await act(async () => {
		for (let i = 0; i < 5; i++) await Promise.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

function installFetch(options: {
	catalogBody?: ModelCatalogHttpResponse;
	settingsModels?: ModelsSettings;
	onModelsPut?: (body: ModelsSettings) => void;
} = {}) {
	const catalogBody = options.catalogBody ?? catalog();
	const settingsModels = options.settingsModels ?? {
		strong: { model: { provider: provider.id, id: strongModel.id }, thinkingLevel: "low" as const },
		teacher: { model: { provider: provider.id, id: teacherModel.id }, thinkingLevel: "high" as const },
		examiner: { model: { provider: provider.id, id: examinerModel.id }, thinkingLevel: "low" as const },
	};
	globalThis.fetch = async (input, init) => {
		const url = String(input);
		if (url === "/api/models") return Response.json(catalogBody);
		if (url === "/api/settings/models" && init?.method === "PUT") {
			const body = JSON.parse(String(init.body)) as ModelsSettings;
			options.onModelsPut?.(body);
			return Response.json({ settings: { models: body } });
		}
		if (url === "/api/settings") return Response.json({ settings: { models: settingsModels } });
		if (url === "/api/keys") return Response.json({ keys: [], providers: [provider] });
		if (url === "/api/settings/prompts") return Response.json({ teacher: [], prober: [], practice: [] });
		if (url === "/api/search") return Response.json({ available: false, engine: null, reason: "fixture" });
		throw new Error(`Unexpected request ${url}`);
	};
}

async function render(node: React.ReactNode) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root!.render(<InteractionLayersProvider>{node}</InteractionLayersProvider>));
	await flush();
}

function element(testid: string): HTMLElement {
	const found = document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
	assert.ok(found, testid);
	return found;
}
async function click(testid: string) {
	await act(async () => element(testid).click());
	await flush();
}

afterEach(async () => {
	if (root) await act(async () => root!.unmount());
	host?.remove();
	root = undefined;
	host = undefined;
	globalThis.fetch = originalFetch;
});

test("setup guards resolve teacher/examiner over Strong without requiring Strong when the role is set", () => {
	const strongMissingTeacherSet = catalog({
		slots: { strong: null, cheap: null, vision: null },
		conversationSlots: {
			teacher: { model: { provider: provider.id, id: teacherModel.id }, thinkingLevel: "high" },
			examiner: null,
		},
	});
	assert.deepEqual(creationModelSpec(strongMissingTeacherSet, "teach"), {
		provider: provider.id,
		id: teacherModel.id,
		thinkingLevel: "high",
	});
	assert.equal(creationModelKey(strongMissingTeacherSet, "teach"), `${provider.id}:${teacherModel.id}`);
	assert.equal(creationModelUnavailable(strongMissingTeacherSet, "teach"), false, "never blocks on missing Strong when teacher is set");
	assert.equal(creationModelKey(strongMissingTeacherSet, "practice"), undefined, "no phantom Strong default for unset examiner");
	assert.equal(creationModelIdentity(strongMissingTeacherSet, "teach"), JSON.stringify(creationModelSpec(strongMissingTeacherSet, "teach")));

	const teacherMissingStrongSet = catalog({
		models: [strongModel, pickedModel],
		slots: { strong: { model: { provider: provider.id, id: strongModel.id } }, cheap: null, vision: null },
		conversationSlots: {
			teacher: { model: { provider: provider.id, id: teacherModel.id }, thinkingLevel: "high" },
			examiner: { model: { provider: provider.id, id: examinerModel.id }, thinkingLevel: "low" },
		},
	});
	assert.equal(creationModelUnavailable(teacherMissingStrongSet, "teach"), true, "guards the effective teacher model");
	assert.equal(creationModelUnavailable(teacherMissingStrongSet, "practice"), true, "guards the effective examiner model");

	const practice = catalog({
		conversationSlots: {
			teacher: { model: { provider: provider.id, id: teacherModel.id } },
			examiner: { model: { provider: provider.id, id: examinerModel.id }, thinkingLevel: "low" },
		},
	});
	assert.equal(creationModelSpec(practice, "practice")?.id, examinerModel.id);
	assert.equal(creationModelSpec(practice, undefined)?.id, teacherModel.id);
});

test("AgentSection renders Teacher/Examiner rows and writes independent role pins through the shared picker", async () => {
	const writes: ModelsSettings[] = [];
	installFetch();
	const initial: ModelsSettings = {
		strong: { model: { provider: provider.id, id: strongModel.id }, thinkingLevel: "low" },
		teacher: { model: { provider: provider.id, id: teacherModel.id }, thinkingLevel: "high" },
		cheap: { model: { provider: provider.id, id: strongModel.id } },
	};
	function Wrapper() {
		const [models, setModels] = React.useState(initial);
		return <AgentSection agent={undefined} models={models} graph={undefined} compaction={undefined} onSectionChange={() => true}
			onModelsChange={(next) => { writes.push(next); setModels(next); }} onCompactionChange={() => true} />;
	}
	await render(<Wrapper />);
	assert.ok(element("slot-row-teacher"));
	assert.ok(element("slot-row-examiner"));
	assert.equal(element("slot-model-teacher").textContent?.includes("teacher-model"), true);
	assert.equal(element("slot-model-examiner").textContent?.trim(), "—▾");

	await click("slot-model-teacher");
	await click("model-option-picked-model");
	const updated = writes.at(-1)!;
	assert.deepEqual(updated.strong, initial.strong, "Strong untouched");
	assert.deepEqual(updated.cheap, initial.cheap, "siblings preserved");
	assert.deepEqual(updated.teacher?.model, { provider: provider.id, id: pickedModel.id });
	assert.equal(updated.teacher?.thinkingLevel, "high", "stored reasoning rides the fresh model pick");
	assert.equal(updated.examiner, undefined, "other optional role untouched");

	// A thinking-only role edit rides Strong's model without copying Strong into the role pin.
	await click("slot-thinking-examiner");
	await click("thinking-option-high");
	const thinking = writes.at(-1)!;
	assert.deepEqual(thinking.strong, initial.strong);
	assert.deepEqual(thinking.examiner, { thinkingLevel: "high" });
	assert.deepEqual(thinking.teacher?.model, { provider: provider.id, id: pickedModel.id });
});

test("AgentSection disables optional-role thinking when neither role nor Strong provides a model", async () => {
	installFetch({ catalogBody: catalog({ slots: { strong: null, cheap: null, vision: null }, conversationSlots: { teacher: null, examiner: null } }) });
	await render(<AgentSection agent={undefined} models={undefined} graph={undefined} compaction={undefined}
		onSectionChange={() => true} onModelsChange={() => assert.fail("must not write")} onCompactionChange={() => true} />);
	const teacherThinking = element("slot-thinking-teacher");
	assert.ok(teacherThinking.className.includes("cursor-not-allowed"));
	await click("slot-thinking-teacher");
	assert.equal(document.querySelector('[data-testid="slot-thinking-menu-teacher"]'), null, "no menu opens without a model");
});

test("SetupDialog preserves saved teacher/examiner pins on its replace-whole models save", async () => {
	const puts: ModelsSettings[] = [];
	installFetch({ onModelsPut: (body) => puts.push(body) });
	let done = false;
	await render(<SetupDialog open onClose={() => {}} onDone={() => { done = true; }} />);
	// Setup reads /api/keys; provider list is present and slots are complete.
	await click("setup-save");
	assert.equal(done, true);
	const body = puts.at(-1)!;
	assert.deepEqual(body.teacher, { model: { provider: provider.id, id: teacherModel.id }, thinkingLevel: "high" });
	assert.deepEqual(body.examiner, { model: { provider: provider.id, id: examinerModel.id }, thinkingLevel: "low" });
	assert.deepEqual(body.strong?.model, { provider: provider.id, id: strongModel.id });
});

test("draft ModelControl binds examiner independently and preserves Strong/teacher on write", async () => {
	const puts: ModelsSettings[] = [];
	installFetch({ onModelsPut: (body) => puts.push(body) });
	await render(<ModelControl conversationRole="examiner" />);
	assert.equal(element("stats-model").textContent?.includes("examiner-model"), true);
	await click("stats-model");
	await click("model-option-picked-model");
	const body = puts.at(-1)!;
	assert.deepEqual(body.examiner?.model, { provider: provider.id, id: pickedModel.id });
	assert.deepEqual(body.strong, { model: { provider: provider.id, id: strongModel.id }, thinkingLevel: "low" });
	assert.deepEqual(body.teacher, { model: { provider: provider.id, id: teacherModel.id }, thinkingLevel: "high" });
});

test("composeSlotModel accepts optional roles without mutating siblings", () => {
	const before: ModelsSettings = {
		strong: { model: { provider: "p", id: "s" } },
		teacher: { model: { provider: "p", id: "t" }, thinkingLevel: "high" },
		examiner: { thinkingLevel: "low" },
	};
	const next = composeSlotModel(before, "examiner", "p", "e", "medium");
	assert.deepEqual(next.examiner, { model: { provider: "p", id: "e" }, thinkingLevel: "medium" });
	assert.deepEqual(next.strong, before.strong);
	assert.deepEqual(next.teacher, before.teacher);
	assert.deepEqual(before.examiner, { thinkingLevel: "low" }, "input not mutated");
});
