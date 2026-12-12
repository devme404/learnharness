/**
 * TEACHING PACE (owner, 2026-12-12): the three-gear rhythm model.
 *
 * Pins the whole chain — the factory default, the sanitizer's tolerance,
 * both settings parsers' strictness, the session-over-global resolution,
 * the Teacher note the handler injects, the Agent-section compose helper,
 * and the per-session write route carrying the pace beside the model pins.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

// ── the seam, BEFORE any config-loading import (the birth-stamp discipline) ──
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-teaching-pace-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-teaching-pace";

const {
	FACTORY_SETTINGS,
	TEACHING_PACES,
	isTeachingPace,
	sanitizeUserSettings,
} = await import("../src/core/settings.ts");
const { resolveSettings, resolveTeachingPace } = await import("../src/core/settings-resolution.ts");
const { parseAgentSettingsBody, parseSettingsBody } = await import("../src/server/settings-body.ts");
const { buildTeachingPaceNote } = await import("../src/server/chat-handler.ts");
const { composeTeachingPace } = await import("../components/settings/agent-section.tsx");
const { chatStore } = await import("../src/store/chats.ts");
const settingsRoute = await import("../app/api/chats/[id]/settings/route.ts");

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("the pace vocabulary", () => {
	it("three gears, factory default standard", () => {
		assert.deepEqual([...TEACHING_PACES], ["concise", "standard", "deep"]);
		assert.equal(FACTORY_SETTINGS.agent.teachingPace, "standard");
		assert.equal(resolveSettings(null).agent.teachingPace, "standard");
		assert.equal(isTeachingPace("concise"), true);
		assert.equal(isTeachingPace("deep"), true);
		assert.equal(isTeachingPace("fast"), false);
		assert.equal(isTeachingPace(3), false);
	});

	it("the sanitizer keeps valid paces and drops junk", () => {
		assert.equal(sanitizeUserSettings({ agent: { teachingPace: "deep" } })?.agent?.teachingPace, "deep");
		assert.equal(sanitizeUserSettings({ agent: { teachingPace: "turbo" } })?.agent?.teachingPace, undefined);
		assert.equal(sanitizeUserSettings({ agent: { teachingPace: 3 } })?.agent?.teachingPace, undefined);
	});

	it("session override beats the global default; absence falls through", () => {
		const agent = { teachingPace: "deep" as const };
		assert.equal(resolveTeachingPace({ teachingPace: "concise" }, agent), "concise");
		assert.equal(resolveTeachingPace({}, agent), "deep");
		assert.equal(resolveTeachingPace(undefined, agent), "deep");
	});
});

describe("the settings parsers", () => {
	it("accept the three paces and reject anything else with the same message", () => {
		for (const pace of TEACHING_PACES) {
			const agent = parseAgentSettingsBody({ teachingPace: pace });
			assert.equal(agent.ok, true);
			if (!agent.ok) return;
			assert.equal(agent.settings.teachingPace, pace);

			const chat = parseSettingsBody({ teachingPace: pace });
			assert.equal(chat.ok, true);
			if (!chat.ok) return;
			assert.equal(chat.settings.teachingPace, pace);
		}
		for (const bad of ["fast", "", 1, null, true]) {
			const agent = parseAgentSettingsBody({ teachingPace: bad });
			assert.equal(agent.ok, false);
			if (agent.ok) return;
			assert.match(agent.error, /teachingPace must be "concise", "standard", or "deep"/);
			assert.equal(parseSettingsBody({ teachingPace: bad }).ok, false);
		}
	});

	it("absent pace stays absent (the global default / inherit path)", () => {
		const agent = parseAgentSettingsBody({});
		assert.equal(agent.ok && agent.settings.teachingPace, undefined);
		const chat = parseSettingsBody({});
		assert.equal(chat.ok && chat.settings.teachingPace, undefined);
	});
});

describe("the injected Teacher note", () => {
	it("each gear says what changes and what never does", () => {
		const concise = buildTeachingPaceNote("concise");
		assert.match(concise, /\[Teaching Pace: concise\]/);
		assert.match(concise, /Skip `type: "predict"` questions/);
		assert.match(concise, /ONE sharp applied `type: "check"`/);

		const standard = buildTeachingPaceNote("standard");
		assert.match(standard, /\[Teaching Pace: standard\]/);
		assert.match(standard, /coherent concept chunks/);
		assert.match(standard, /Do NOT fire `type: "predict"` routinely/);
		assert.match(standard, /ONE diagnostic `type: "check"`/);

		const deep = buildTeachingPaceNote("deep");
		assert.match(deep, /\[Teaching Pace: deep\]/);
		assert.match(deep, /predict → teach → check/);
	});
});

describe("the Agent section compose helper", () => {
	it("carries the rest of the section verbatim (replace-whole discipline)", () => {
		const before = {
			workerRequestConcurrency: 4,
			tools: { research: false },
			prompts: { "teacher/10-planning": true },
			graphTools: { enabled: false },
		};
		const next = composeTeachingPace(before, "deep");
		assert.deepEqual(next, { ...before, teachingPace: "deep" });
	});
});

describe("PUT /api/chats/[id]/settings", () => {
	it("round-trips the pace beside the model pins and drops invalid values with 400", async () => {
		const chat = chatStore.createChat("Pace write");
		chatStore.saveSettings(chat.id, {
			model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" },
			thinkingLevel: "high",
		});
		const res = await settingsRoute.PUT(
			new Request("http://test/api/chats/x/settings", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" },
					thinkingLevel: "high",
					teachingPace: "concise",
				}),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(res.status, 200);
		const body = (await res.json()) as { settings: { teachingPace?: string; model?: unknown; thinkingLevel?: string } };
		assert.equal(body.settings.teachingPace, "concise");
		assert.deepEqual(body.settings.model, { provider: "openrouter", id: "z-ai/glm-5.3-flash" });
		assert.equal(body.settings.thinkingLevel, "high");
		const stored = chatStore.getChat(chat.id)!.settings!;
		assert.deepEqual(
			{ model: stored.model, thinkingLevel: stored.thinkingLevel, teachingPace: stored.teachingPace },
			{
				model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" },
				thinkingLevel: "high",
				teachingPace: "concise",
			},
		);

		const rejected = await settingsRoute.PUT(
			new Request("http://test/api/chats/x/settings", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ teachingPace: "turbo" }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(rejected.status, 400);
		assert.equal(chatStore.getChat(chat.id)!.settings!.teachingPace, "concise", "a rejected write changes nothing");
	});
});

describe("per-session settings writers coexist (review fix)", () => {
	it("a model-only PUT preserves the stored pace; the pace PATCH preserves the model", async () => {
		const chat = chatStore.createChat("Pace/model writers");
		chatStore.saveSettings(chat.id, {
			model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" },
			thinkingLevel: "high",
			teachingPace: "deep",
		});

		const modelOnly = await settingsRoute.PUT(
			new Request("http://test/api/chats/x/settings", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" }, thinkingLevel: "high" }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(modelOnly.status, 200);
		assert.equal(chatStore.getChat(chat.id)!.settings!.teachingPace, "deep", "a model write no longer clears the pace");

		const paceOnly = await settingsRoute.PATCH(
			new Request("http://test/api/chats/x/settings", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ teachingPace: "concise" }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(paceOnly.status, 200);
		const stored = chatStore.getChat(chat.id)!.settings!;
		assert.equal(stored.teachingPace, "concise");
		assert.deepEqual(stored.model, { provider: "openrouter", id: "z-ai/glm-5.3-flash" }, "the pace write keeps the model");
		assert.equal(stored.thinkingLevel, "high", "the pace write keeps the thinking level");

		const badPace = await settingsRoute.PATCH(
			new Request("http://test/api/chats/x/settings", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ teachingPace: "turbo" }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(badPace.status, 400);

		const modelThroughPatch = await settingsRoute.PATCH(
			new Request("http://test/api/chats/x/settings", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" }, teachingPace: "deep" }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(modelThroughPatch.status, 400, "PATCH is narrow: pace only");

		const missing = await settingsRoute.PATCH(
			new Request("http://test/api/chats/x/settings", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ teachingPace: "deep" }),
			}),
			{ params: Promise.resolve({ id: "chat_missing" }) },
		);
		assert.equal(missing.status, 404);
	});
});
