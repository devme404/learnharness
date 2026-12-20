/**
 * Shadow usage observation on the real main-session request path:
 * env-gated, provider request/answer/persisted-usage identical on/off,
 * tool loop + failure/missing usage, and sanitized numeric output only.
 * All fixtures are synthetic.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type FauxResponseStep,
} from "@earendil-works/pi-ai";
import { createTeacherAgent } from "../src/agent/teacher-agent.ts";
import { handleChatRequest } from "../src/server/chat-handler.ts";
import { runningTurn } from "../src/server/turn-runs.ts";
import { chatStore } from "../src/store/chats.ts";
import { PATHS } from "../config.ts";
import { measureRequestFootprint } from "../src/core/request-footprint.ts";
import {
	createRequestObserver,
	usageObservationDir,
} from "../src/agent/usage-observation.ts";
import type { PiEngine } from "../src/agent/models.ts";

process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const ENV = "LH_USAGE_OBSERVATION";
const REAL_DIR = usageObservationDir.current;
const createdChats: string[] = [];

after(() => {
	delete process.env[ENV];
	usageObservationDir.current = REAL_DIR;
	for (const id of createdChats) {
		try { fs.unlinkSync(path.join(PATHS.chats, `${id}.json`)); } catch { /* isolated */ }
	}
});

function createTeacherChat(title: string) {
	const chat = chatStore.createChat(title);
	chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	createdChats.push(chat.id);
	return chat;
}

function post(chatId: string, input: unknown): Request {
	return new Request("http://test/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input }),
	});
}

async function drainTurn(req: Request, factory: Parameters<typeof handleChatRequest>[1]): Promise<string> {
	const cloned = req.clone();
	const ack = await handleChatRequest(req, factory);
	if (ack.status !== 200) assert.fail(`expected 200 ack, got ${ack.status}: ${await ack.text()}`);
	const { chatId } = (await cloned.json()) as { chatId: string };
	const handle = runningTurn(chatId);
	return handle ? new Response(handle.subscribe()).text() : "";
}

function factoryWith(engine: PiEngine): Parameters<typeof handleChatRequest>[1] {
	return (opts) => createTeacherAgent(undefined, {
		engine,
		messages: opts.messages,
		callPurpose: opts.callPurpose,
		contextUpdates: opts.contextUpdates,
		validateContext: opts.validateContext,
		onUsage: opts.onUsage,
		observationAnchor: opts.observationAnchor,
		legacySystemPromptTokens: opts.legacySystemPromptTokens,
		legacyEstimateModel: opts.legacyEstimateModel,
	});
}

interface CapturedCall {
	messages: Array<Record<string, unknown>>;
}

function captureContext(context: { messages: readonly unknown[] }): CapturedCall {
	return {
		messages: context.messages.map((message) => {
			const value = message as Record<string, unknown>;
			return {
				role: value.role,
				content: value.content,
				...(value.role === "system" ? {
					sections: value.sections,
					toolsAdded: value.toolsAdded,
					toolsRemoved: value.toolsRemoved,
				} : {}),
			};
		}),
	};
}

function readRecords(dir: string): Array<Record<string, any>> {
	const file = path.join(dir, "requests.jsonl");
	if (!fs.existsSync(file)) return [];
	return fs.readFileSync(file, "utf-8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function withTempDir(t: { after: (fn: () => void) => void }, enabled: boolean): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-usage-observe-int-"));
	usageObservationDir.current = dir;
	if (enabled) process.env[ENV] = "1";
	else delete process.env[ENV];
	t.after(() => {
		delete process.env[ENV];
		usageObservationDir.current = REAL_DIR;
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

async function runToolLoopTurn(observe: boolean, title: string) {
	const dir = withTempDir({ after: () => {} }, observe);
	const chat = createTeacherChat(title);
	const calls: CapturedCall[] = [];
	const faux = createFauxCore({});
	const steps: FauxResponseStep[] = [
		(context) => {
			calls.push(captureContext(context));
			return fauxAssistantMessage(
				[fauxToolCall("no_such_tool", { secretArg: "SECRET_TOOL_ARGUMENT" }, { id: "call-loop" })],
				{ stopReason: "toolUse" },
			);
		},
		(context) => {
			calls.push(captureContext(context));
			return fauxAssistantMessage([fauxText("Done after tool loop.")]);
		},
	];
	faux.setResponses(steps);
	const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
	const body = await drainTurn(post(chat.id, { type: "text", text: "SECRET_LEARNER_INPUT teach me" }), factoryWith(engine));
	const record = chatStore.getChat(chat.id)!;
	return { dir, chatId: chat.id, calls, body, record };
}

describe("shadow usage observation — main session integration", () => {
	it("switch off writes nothing and on/off provider requests, answers and persisted usage are identical", async (t) => {
		const onDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-usage-observe-int-on-"));
		usageObservationDir.current = onDir;
		delete process.env[ENV];

		const off = await runToolLoopTurn(false, "Test: observation off");
		const on = await runToolLoopTurn(true, "Test: observation on");
		t.after(() => {
			delete process.env[ENV];
			usageObservationDir.current = REAL_DIR;
			fs.rmSync(onDir, { recursive: true, force: true });
			fs.rmSync(off.dir, { recursive: true, force: true });
			fs.rmSync(on.dir, { recursive: true, force: true });
		});

		assert.deepEqual(off.calls, on.calls, "provider request contexts unchanged by observation");
		assert.equal(on.calls.length, 2, "one request per tool-loop step");
		const textOf = (record: typeof off.record) => {
			const assistants = record.messages.filter((m) => m.role === "assistant");
			return assistants.at(-1)?.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("");
		};
		assert.equal(textOf(off.record), "Done after tool loop.");
		assert.equal(textOf(on.record), textOf(off.record), "answer unchanged");
		assert.deepEqual(on.record.turns?.map((turn) => turn.steps), off.record.turns?.map((turn) => turn.steps), "existing persisted turn usage unchanged");

		assert.deepEqual(readRecords(off.dir), []);

		const records = readRecords(on.dir);
		assert.equal(records.length, 2);
		assert.deepEqual(records.map((r) => r.sequence), [1, 2]);
		assert.deepEqual(records.map((r) => r.role), ["teacher", "teacher"]);
		assert.deepEqual(records.map((r) => r.model), ["faux:faux-1", "faux:faux-1"]);
		assert.deepEqual(records.map((r) => r.channel), ["api", "api"]);
		assert.deepEqual(records.map((r) => r.status), ["toolUse", "stop"]);
		assert.deepEqual(records.map((r) => r.toolCalls), [1, 0]);
		const prefix = String(records[0]!.requestId).split(":")[0]!;
		assert.ok(prefix.length > 0);
		assert.equal(records[1]!.requestId, `${prefix}:2`, "same turn anchor, stable per-request index");

		const persistedSteps = on.record.turns![0]!.steps;
		for (let i = 0; i < 2; i++) {
			const record = records[i]!;
			const step = persistedSteps[i]!;
			assert.equal(record.usage.inputTokens, step.inputTokens);
			assert.equal(record.usage.outputTokens, step.outputTokens);
			assert.equal(record.usage.cacheReadTokens, step.cacheReadTokens);
			assert.equal(record.usage.cacheWriteTokens, step.cacheWriteTokens);
			// Existing persisted format coerces absent reasoning to 0; the
			// shadow observation preserves it as missing.
			assert.equal(record.usage.reasoningTokens, null);
			assert.equal(record.usage.cacheWrite1hTokens, null);
			assert.equal(record.usageMissing, false);
			assert.equal(
				record.actualPromptTokens,
				record.usage.inputTokens + record.usage.cacheReadTokens + record.usage.cacheWriteTokens,
			);
			assert.equal(record.shadowEstimatedPromptTokens, record.footprint.totalEstimatedTokens);
			assert.equal(record.estimatedPromptTokens, record.shadowEstimatedPromptTokens);
			assert.equal(record.calibration.signedErrorTokens, record.shadowEstimatedPromptTokens - record.actualPromptTokens);
			assert.equal(record.calibration.perCategoryMeasured, false);
			assert.equal(typeof record.legacyEstimatedPromptTokens, "number");
			assert.equal(record.legacySignedErrorTokens, record.legacyEstimatedPromptTokens - record.actualPromptTokens);
			assert.ok(record.footprint.totalEstimatedTokens > 0);
			assert.ok(record.footprint.systemTokens > 0);
			assert.ok(record.footprint.toolsTokens > 0, "actual built tool declarations are measured");
			assert.ok(record.latencyMs >= 0);
			assert.ok(record.cpuUserMs === null || record.cpuUserMs >= 0);
			assert.ok(record.cpuSystemMs === null || record.cpuSystemMs >= 0);
			assert.ok(record.ioRead === null || record.ioRead >= 0);
			assert.ok(record.ioWrite === null || record.ioWrite >= 0);
		}

		const raw = fs.readFileSync(path.join(on.dir, "requests.jsonl"), "utf-8");
		for (const secret of ["SECRET_LEARNER_INPUT", "SECRET_TOOL_ARGUMENT", "Done after tool loop", on.chatId, "no_such_tool"]) {
			assert.equal(raw.includes(secret), false, `observation must not leak ${secret}`);
		}
	});

	it("records failed/no-usage requests with explicit missing usage and never fakes zero", async (t) => {
		const dir = withTempDir(t, true);
		const chat = createTeacherChat("Test: observation failure");
		const faux = createFauxCore({});
		faux.setResponses([
			() => fauxAssistantMessage([fauxText("partial")], { stopReason: "error", errorMessage: "synthetic provider failure" }),
		]);
		const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
		await drainTurn(post(chat.id, { type: "text", text: "fail this turn" }), factoryWith(engine));
		const records = readRecords(dir);
		assert.equal(records.length, 1);
		const record = records[0]!;
		assert.equal(record.status, "error");
		assert.equal(record.usageMissing, true);
		assert.equal(record.actualPromptTokens, null);
		assert.equal(record.calibration.signedErrorTokens, null);
		assert.deepEqual(record.calibration.missing, ["usage"]);
		assert.deepEqual(record.usage, {
			inputTokens: null,
			outputTokens: null,
			cacheReadTokens: null,
			cacheWriteTokens: null,
			cacheWrite1hTokens: null,
			reasoningTokens: null,
			imageOutputTokens: null,
			totalTokens: null,
			reportedCostTotal: null,
			reportedCostFromProvider: null,
		});
	});

	it("usage observation keys a missing-usage direct finish and keeps calibration missing explicit", (t) => {
		const dir = withTempDir(t, true);
		const footprint = measureRequestFootprint({
			messages: [
				{ role: "system", content: "system", timestamp: 1 } as never,
				{ role: "user", content: "current", timestamp: 2 } as never,
			],
		}, { role: "teacher" });
		const observer = createRequestObserver("anchor-missing")!;
		observer.begin({ role: "teacher", model: "openrouter:fixture", provider: "openrouter", footprint, legacyEstimateTokens: 10 });
		observer.finish({ status: "stop", usage: { input: 4, output: 2 }, usageAvailable: true, message: { content: [] } });
		const records = readRecords(dir);
		assert.equal(records.length, 1);
		assert.equal(records[0]!.actualPromptTokens, null);
		assert.deepEqual(records[0]!.calibration.missing, ["cacheRead", "cacheWrite"]);
		assert.equal(records[0]!.usage.cacheReadTokens, null);
		assert.equal(records[0]!.usage.cacheWriteTokens, null);
	});
});
