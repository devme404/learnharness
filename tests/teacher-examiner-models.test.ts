/**
 * Teacher/examiner model selection: optional independent pins over Strong,
 * birth-stamp resolution for new teaching and native practice chats, legacy
 * historical preservation, and actual handler execution.
 *
 * Isolated data/auth provider: no live settings or external network.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-teacher-examiner-"));
process.env.LH_DATA_DIR = TMP;
process.env.LH_AUTH_FILE = path.join(TMP, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
process.env.OPENROUTER_API_KEY = "test-key-teacher-examiner";

const core = await import("../src/core/index.ts");
const { parseModelsSettingsBody } = await import("../src/server/settings-body.ts");
const settingsRoute = await import("../app/api/settings/[section]/route.ts");
const chatsRoute = await import("../app/api/chats/route.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } = await import("@earendil-works/pi-ai");
const { newProblemDismissedMarker, concludedByDismissalPair, newUserMessage } = await import("../src/core/native-messages.ts");
const { confirmSkippedAnswerRecovery } = await import("../src/server/recover-skipped-answer.ts");

after(() => {
	fs.rmSync(TMP, { recursive: true, force: true });
});

const GLM = { provider: "openrouter", id: "z-ai/glm-5.3-flash" };
const QWEN = { provider: "openrouter", id: "qwen/qwen3.8-flash" };
const OTHER = { provider: "openrouter", id: "qwen/qwen3.8-max-0902" };

async function putModels(body: unknown): Promise<Response> {
	return settingsRoute.PUT(
		new Request("http://test/api/settings/models", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		{ params: Promise.resolve({ section: "models" }) },
	);
}

beforeEach(() => {
	fs.rmSync(path.join(TMP, "settings.json"), { force: true });
	fs.mkdirSync(path.join(TMP, "chats"), { recursive: true });
	for (const summary of chatStore.listChats()) chatStore.deleteChat(summary.id);
});

describe("teacher/examiner model settings: validation, persistence and resolution", () => {
	it("parses optional teacher/examiner pins and enforces thinking-only needs Strong", () => {
		const withStrong = parseModelsSettingsBody({
			strong: { model: GLM },
			teacher: { model: QWEN, thinkingLevel: "high" },
			examiner: { thinkingLevel: "low" },
		});
		assert.ok(withStrong.ok);
		if (withStrong.ok) {
			assert.deepEqual(withStrong.settings.teacher, { model: QWEN, thinkingLevel: "high" });
			assert.deepEqual(withStrong.settings.examiner, { thinkingLevel: "low" });
		}
		const noStrong = parseModelsSettingsBody({ teacher: { thinkingLevel: "high" } });
		assert.equal(noStrong.ok, false);
		if (!noStrong.ok) assert.match(noStrong.error, /no Strong model is set/);
		const empty = parseModelsSettingsBody({ examiner: {} });
		assert.equal(empty.ok, false);
		if (!empty.ok) assert.match(empty.error, /slot "examiner" must set a model/);
	});

	it("persists independent teacher/examiner pins through PUT /api/settings/models and sanitizer", async () => {
		const response = await putModels({
			strong: { model: GLM, thinkingLevel: "low" },
			teacher: { model: QWEN, thinkingLevel: "high" },
			examiner: { model: OTHER, thinkingLevel: "low" },
		});
		assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
		const stored = readSettings()!;
		assert.deepEqual(stored.models?.strong, { model: GLM, thinkingLevel: "low" });
		assert.deepEqual(stored.models?.teacher, { model: QWEN, thinkingLevel: "high" });
		assert.deepEqual(stored.models?.examiner, { model: OTHER, thinkingLevel: "low" });
		assert.equal(stored.models?.cheap, undefined);
		assert.equal(stored.models?.vision, undefined);

		// Thinking-only role persists when Strong is present and is rejected alone.
		const thinkingOnly = await putModels({
			strong: { model: GLM },
			teacher: { thinkingLevel: "high" },
		});
		assert.equal(thinkingOnly.status, 200);
		assert.deepEqual(readSettings()!.models?.teacher, { thinkingLevel: "high" });
		const before = JSON.stringify(readSettings());
		const rejectedNoStrong = await putModels({ teacher: { thinkingLevel: "high" } });
		assert.equal(rejectedNoStrong.status, 400);
		assert.equal(JSON.stringify(readSettings()), before, "rejected write leaves the record untouched");
		const rejectedUnknown = await putModels({
			strong: { model: GLM },
			examiner: { model: { provider: "openrouter", id: "does/not-exist" } },
		});
		assert.equal(rejectedUnknown.status, 400);
		assert.equal(JSON.stringify(readSettings()), before);
	});

	it("resolves teacher and examiner independently with Strong fallback field by field", () => {
		const record = {
			version: 1,
			models: {
				strong: { model: GLM, thinkingLevel: "low" as const },
				teacher: { model: QWEN, thinkingLevel: "high" as const },
				examiner: { thinkingLevel: "off" as const },
			},
		};
		assert.deepEqual(core.resolveConversationRoleSpec("teacher", record), {
			provider: QWEN.provider,
			id: QWEN.id,
			thinkingLevel: "high",
		});
		assert.deepEqual(core.resolveConversationRoleSpec("examiner", record), {
			provider: GLM.provider,
			id: GLM.id,
			thinkingLevel: "off",
		});
		assert.deepEqual(core.resolveConversationRoleSpec("teacher", null), null);
		assert.deepEqual(
			core.resolveConversationRoleSpec("teacher", { version: 1, models: { strong: { model: GLM, thinkingLevel: "low" } } }),
			{ provider: GLM.provider, id: GLM.id, thinkingLevel: "low" },
		);
		assert.deepEqual(core.resolveChatCreationSettings("practice", record), {
			model: { provider: GLM.provider, id: GLM.id },
			thinkingLevel: "off",
		});
		assert.deepEqual(core.resolveChatCreationSettings("teach", record), {
			model: { provider: QWEN.provider, id: QWEN.id },
			thinkingLevel: "high",
		});
		assert.deepEqual(core.resolveChatCreationSettings(undefined, record), {
			model: { provider: QWEN.provider, id: QWEN.id },
			thinkingLevel: "high",
		});
		assert.deepEqual(core.resolveChatCreationSettings("code_defense", record), {
			model: { provider: GLM.provider, id: GLM.id },
			thinkingLevel: "low",
		});
	});
});

describe("birth stamps for every creation kind", () => {
	it("teaching uses teacher, practice/diagnostic/retest/recovered use examiner, sidecars use Strong", async () => {
		const write = await putModels({
			strong: { model: GLM, thinkingLevel: "low" },
			teacher: { model: QWEN, thinkingLevel: "high" },
			examiner: { model: OTHER, thinkingLevel: "medium" },
		});
		assert.equal(write.status, 200);

		const post = (body: unknown) =>
			chatsRoute.POST(
				new Request("http://test/api/chats", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				}),
			);
		const teach = (await (await post({ title: "teach" })).json()) as { id: string };
		assert.deepEqual(chatStore.getChat(teach.id)?.settings, {
			model: { provider: QWEN.provider, id: QWEN.id },
			thinkingLevel: "high",
		});
		for (const body of [
			{ title: "practice", kind: "practice" },
			{ title: "diagnostic", kind: "practice" },
			{ title: "retest", kind: "practice" },
		]) {
			const response = await post(body);
			assert.equal(response.status, 200);
			const { id } = (await response.json()) as { id: string };
			assert.deepEqual(chatStore.getChat(id)?.settings, {
				model: { provider: OTHER.provider, id: OTHER.id },
				thinkingLevel: "medium",
			});
		}
		const sidecar = (await (await post({ title: "defense", kind: "code_defense" })).json()) as { id: string };
		assert.deepEqual(chatStore.getChat(sidecar.id)?.settings, {
			model: { provider: GLM.provider, id: GLM.id },
			thinkingLevel: "low",
		});
	});

	it("stamps an ACP (Antigravity) role model verbatim at creation for later native execution", async () => {
		writeSettings({
			version: 1,
			models: {
				strong: { model: GLM, thinkingLevel: "low" },
				teacher: { model: { provider: "antigravity", id: "native-fixture" }, thinkingLevel: "high" },
				examiner: { model: { provider: "antigravity", id: "native-examiner" }, thinkingLevel: "low" },
			},
		});
		const response = await chatsRoute.POST(
			new Request("http://test/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "ACP teaching" }),
			}),
		);
		const { id } = (await response.json()) as { id: string };
		assert.deepEqual(chatStore.getChat(id)?.settings, {
			model: { provider: "antigravity", id: "native-fixture" },
			thinkingLevel: "high",
		});
		assert.deepEqual(core.resolveConversationSpec(chatStore.getChat(id)?.settings, null), {
			provider: "antigravity",
			id: "native-fixture",
			thinkingLevel: "high",
		});
	});

	it("unset roles fall back to Strong; no configured model stamps nothing (no phantom Strong default)", async () => {
		const write = await putModels({ strong: { model: GLM, thinkingLevel: "low" } });
		assert.equal(write.status, 200);
		const response = await chatsRoute.POST(
			new Request("http://test/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "fallback", kind: "practice" }),
			}),
		);
		const { id } = (await response.json()) as { id: string };
		assert.deepEqual(chatStore.getChat(id)?.settings, {
			model: { provider: GLM.provider, id: GLM.id },
			thinkingLevel: "low",
		});

		fs.rmSync(path.join(TMP, "settings.json"), { force: true });
		const unconfigured = await chatsRoute.POST(
			new Request("http://test/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "nothing configured" }),
			}),
		);
		const { id: emptyId } = (await unconfigured.json()) as { id: string };
		assert.equal(chatStore.getChat(emptyId)?.settings, undefined);
	});
});

describe("handler execution: stamped roles run, historical chats are not rerouted", () => {
	function fauxEngine() {
		const faux = createFauxCore({});
		faux.setResponses([fauxAssistantMessage([fauxText("ok")])]);
		return { model: faux.getModel(), streamFn: faux.streamSimple };
	}

	async function runTurn(chatId: string): Promise<{ provider: string; id: string; level: string | undefined }> {
		let captured: { provider: string; id: string; level: string | undefined } | undefined;
		const response = await handleChatRequest(
			new Request("http://test/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId, input: { type: "text", text: "hi" } }),
			}),
			(opts) => {
				assert.ok(opts.engine);
				captured = { provider: opts.engine.model.provider, id: opts.engine.model.id, level: opts.engine.level };
				return createTeacherAgent(undefined, { ...opts, engine: fauxEngine() });
			},
		);
		assert.equal(response.status, 200, await response.clone().text());
		const handle = runningTurn(chatId);
		if (handle) await new Response(handle.subscribe()).text();
		assert.ok(captured, "handler built an engine");
		return captured!;
	}

	it("new teaching chats execute teacher, new practice chats execute examiner, explicit per-chat override wins", async () => {
		await putModels({
			strong: { model: GLM, thinkingLevel: "low" },
			teacher: { model: QWEN, thinkingLevel: "high" },
			examiner: { model: OTHER, thinkingLevel: "low" },
		});
		const create = async (body: Record<string, unknown>) => {
			const res = await chatsRoute.POST(
				new Request("http://test/api/chats", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				}),
			);
			return ((await res.json()) as { id: string }).id;
		};
		const teachId = await create({ title: "teach" });
		assert.deepEqual(await runTurn(teachId), { provider: QWEN.provider, id: QWEN.id, level: "high" });
		const practiceId = await create({ title: "practice", kind: "practice" });
		assert.deepEqual(await runTurn(practiceId), { provider: OTHER.provider, id: OTHER.id, level: "low" });

		// Explicit per-chat override remains authoritative.
		chatStore.saveSettings(practiceId, { model: GLM, thinkingLevel: "low" });
		assert.deepEqual(await runTurn(practiceId), { provider: GLM.provider, id: GLM.id, level: "low" });
	});

	it("existing historical unstamped teaching and practice sessions keep Strong fallback, never rerouted", async () => {
		await putModels({
			strong: { model: GLM, thinkingLevel: "low" },
			teacher: { model: QWEN, thinkingLevel: "high" },
			examiner: { model: OTHER, thinkingLevel: "medium" },
		});
		const legacyTeach = chatStore.createChat("legacy teach");
		const legacyPractice = chatStore.createChat("legacy practice", "practice");
		assert.equal(chatStore.getChat(legacyTeach.id)?.settings, undefined);
		assert.equal(chatStore.getChat(legacyPractice.id)?.settings, undefined);
		assert.deepEqual(await runTurn(legacyTeach.id), { provider: GLM.provider, id: GLM.id, level: "low" });
		assert.deepEqual(await runTurn(legacyPractice.id), { provider: GLM.provider, id: GLM.id, level: "low" });
	});
});

describe("recovered native practice exercises use examiner fallback when the source is unstamped", () => {
	it("stamps the linked practice session from examiner and leaves the historical source untouched", async () => {
		await putModels({
			strong: { model: GLM, thinkingLevel: "low" },
			teacher: { model: QWEN, thinkingLevel: "high" },
			examiner: { model: OTHER, thinkingLevel: "medium" },
		});
		const args = {
			statement: "Prove that the sum of two even integers is even.",
			mode: "recall",
			target: ["n_recover_target"],
			modelSolution: "SECRET",
		};
		const callId = "call_problem_original";
		const messages = [
			{ ...fauxAssistantMessage([fauxToolCall("problem", args as never, { id: callId })], { stopReason: "toolUse" }), id: "msg_pose" },
			{
				id: "msg_ack",
				role: "toolResult",
				toolCallId: callId,
				toolName: "problem",
				content: [{ type: "text", text: "Problem posed." }],
				details: null,
				isError: false,
				timestamp: 1001,
			},
			newProblemDismissedMarker(callId),
			...concludedByDismissalPair(callId),
			{ ...newUserMessage("2a + 2b = 2(a + b), so the sum is even."), id: "msg_answer", timestamp: 2000 },
		];
		const source = chatStore.createChat("historical source", "practice");
		chatStore.saveMessages(source.id, messages as never);
		const before = structuredClone(chatStore.getChat(source.id));
		const confirmed = await confirmSkippedAnswerRecovery(source.id, {
			problemCallId: callId,
			answerMessageId: "msg_answer",
		});
		assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
		if (!confirmed.ok) return;
		const linked = chatStore.getChat(confirmed.chatId);
		assert.deepEqual(linked?.settings, {
			model: { provider: OTHER.provider, id: OTHER.id },
			thinkingLevel: "medium",
		});
		assert.deepEqual(chatStore.getChat(source.id), before, "historical source remains untouched");
	});
});
