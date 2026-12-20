/**
 * Shadow usage observation — synthetic-only coverage for the env-gated local
 * JSONL observer: numeric-only records, missing fields stay null, duplicate
 * request ids are ignored, and raw message/tool content never reaches disk.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SystemMessage } from "@earendil-works/pi-ai";
import { measureRequestFootprint } from "../src/core/request-footprint.ts";
import {
	createRequestObserver,
	footprintNumbers,
	normalizeObservedUsage,
	observationChannel,
	usageObservationCap,
	usageObservationDir,
} from "../src/agent/usage-observation.ts";

const originalDir = usageObservationDir.current;
const originalCap = usageObservationCap.current;
const originalEnabled = process.env.LH_USAGE_OBSERVATION;
const tempDirs: string[] = [];

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-usage-observation-"));
	tempDirs.push(dir);
	return dir;
}

function sampleFootprint(systemText = "SYSTEM_SECRET") {
	const system: SystemMessage = { role: "system", content: systemText, timestamp: 1 };
	const messages = [
		system,
		{ role: "user", content: "USER_INPUT_SECRET", timestamp: 2 },
		{
			role: "toolResult",
			toolCallId: "call_secret",
			toolName: "quiz",
			content: [{ type: "text", text: "TOOL_RESULT_SECRET" }],
			isError: false,
			timestamp: 3,
		},
	] as unknown as AgentMessage[];
	return measureRequestFootprint({ messages }, { role: "teacher" });
}

afterEach(() => {
	usageObservationDir.current = originalDir;
	usageObservationCap.current = originalCap;
	if (originalEnabled === undefined) delete process.env.LH_USAGE_OBSERVATION;
	else process.env.LH_USAGE_OBSERVATION = originalEnabled;
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("usage observation normalization and channel mapping", () => {
	it("preserves reported usage fields and keeps absent/invalid fields null", () => {
		assert.deepEqual(normalizeObservedUsage(undefined), {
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
		const normalized = normalizeObservedUsage({
			input: 10,
			output: 0,
			cacheRead: 5,
			cacheWrite: 2,
			cacheWrite1h: 1,
			reasoning: 3,
			imageOutput: 4,
			totalTokens: 20,
			cost: { total: 0.25, totalFromProvider: true },
		});
		assert.deepEqual(normalized, {
			inputTokens: 10,
			outputTokens: 0,
			cacheReadTokens: 5,
			cacheWriteTokens: 2,
			cacheWrite1hTokens: 1,
			reasoningTokens: 3,
			imageOutputTokens: 4,
			totalTokens: 20,
			reportedCostTotal: 0.25,
			reportedCostFromProvider: true,
		});
		const invalid = normalizeObservedUsage({ input: -1, output: Infinity, cacheRead: "5", cost: { total: NaN } });
		assert.equal(invalid.inputTokens, null);
		assert.equal(invalid.outputTokens, null);
		assert.equal(invalid.cacheReadTokens, null);
		assert.equal(invalid.reportedCostTotal, null);
	});

	it("maps providers to the predefined observation channels", () => {
		assert.equal(observationChannel("chatgpt"), "subscription");
		assert.equal(observationChannel("openai"), "api");
		assert.equal(observationChannel("claude-code"), "claude_code");
		assert.equal(observationChannel("antigravity"), "acp");
		assert.equal(observationChannel("custom"), "custom");
	});

	it("flattens footprint numbers without text or labels", () => {
		const numbers = footprintNumbers(sampleFootprint("SECRET_LABEL"));
		assert.ok(Number(numbers.totalChars ?? 0) > 0);
		assert.equal(typeof numbers.historyChars, "number");
		assert.doesNotMatch(JSON.stringify(numbers), /SECRET/);
	});
});

describe("shadow request observer", () => {
	it("is disabled by default and writes only sanitized numeric records when enabled", () => {
		delete process.env.LH_USAGE_OBSERVATION;
		assert.equal(createRequestObserver("anchor"), undefined);
		process.env.LH_USAGE_OBSERVATION = "1";
		usageObservationDir.current = tempDir();
		const anchor = `turn_${randomUUID()}`;
		const observer = createRequestObserver(anchor)!;
		observer.finish({ status: "no_response" }); // no pending request: no-op
		const footprint = sampleFootprint();
		observer.begin({ role: "teacher", model: "fixture:model", provider: "fixture", footprint });
		observer.finish({ status: "stop", usage: { input: 10, cacheRead: 2, cacheWrite: 1, output: 100, totalTokens: 2 } });
		observer.begin({ role: "practice", model: "fixture:model", provider: "fixture", footprint });
		observer.finish({
			status: "stop",
			usage: { input: 3, cacheRead: 1, output: 2 },
			usageAvailable: true,
			message: { stopReason: "stop", content: [{ type: "toolCall" }, { type: "text" }] },
		});
		observer.begin({ role: "teacher", model: "fixture:model", provider: "fixture", footprint });
		observer.finishPending();
		observer.finish({ status: "late" });

		const file = path.join(usageObservationDir.current, "requests.jsonl");
		const text = fs.readFileSync(file, "utf-8");
		const records = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
		assert.equal(records.length, 3);
		assert.deepEqual(records.map((record) => record.requestId), [`${anchor}:1`, `${anchor}:2`, `${anchor}:3`]);
		assert.deepEqual(records.map((record) => record.role), ["teacher", "practice", "teacher"]);
		assert.equal(records[0]!.status, "stop");
		assert.equal(records[0]!.usageMissing, false);
		assert.equal(records[0]!.toolCalls, null);
		assert.equal(records[0]!.actualPromptTokens, 13);
		const calibration0 = records[0]!.calibration as Record<string, unknown>;
		assert.equal(calibration0.perCategoryMeasured, false);
		assert.deepEqual(calibration0.missing, []);
		const usage0 = records[0]!.usage as Record<string, unknown>;
		assert.equal(usage0.inputTokens, 10);
		assert.equal(usage0.cacheReadTokens, 2);
		assert.equal(usage0.cacheWriteTokens, 1);
		// Missing cacheWrite stays explicit: no fabricated actual total.
		assert.equal(records[1]!.actualPromptTokens, null);
		const calibration1 = records[1]!.calibration as Record<string, unknown>;
		assert.deepEqual(calibration1.missing, ["cacheWrite"]);
		assert.equal((records[1]!.usage as Record<string, unknown>).cacheWriteTokens, null);
		assert.equal(records[1]!.toolCalls, 1);
		assert.equal(records[2]!.status, "no_response");
		assert.equal(records[2]!.usageMissing, true);
		assert.equal((records[2]!.usage as Record<string, unknown>).inputTokens, null);
		for (const record of records) {
			assert.equal(typeof record.latencyMs, "number");
			assert.ok(record.cpuUserMs === null || typeof record.cpuUserMs === "number");
			assert.ok(record.ioRead === null || typeof record.ioRead === "number");
		}
		for (const secret of ["SYSTEM_SECRET", "USER_INPUT_SECRET", "TOOL_RESULT_SECRET", "call_secret"]) {
			assert.doesNotMatch(text, new RegExp(secret));
		}
		assert.deepEqual(records.map((record) => record.model), ["fixture:model", "fixture:model", "fixture:model"]);
	});

	it("ignores duplicate request ids and stops at the configured byte cap", () => {
		process.env.LH_USAGE_OBSERVATION = "1";
		usageObservationDir.current = tempDir();
		const anchor = `dup_${randomUUID()}`;
		const footprint = sampleFootprint();
		for (let i = 0; i < 2; i++) {
			const observer = createRequestObserver(anchor)!;
			observer.begin({ role: "teacher", model: "fixture:model", provider: "fixture", footprint });
			observer.finish({ status: "stop", usage: { input: 1, cacheRead: 0, cacheWrite: 0 } });
		}
		const file = path.join(usageObservationDir.current, "requests.jsonl");
		assert.equal(fs.readFileSync(file, "utf-8").trim().split("\n").length, 1);

		usageObservationCap.current = 1;
		const second = createRequestObserver(`cap_${randomUUID()}`)!;
		second.begin({ role: "teacher", model: "fixture:model", provider: "fixture", footprint });
		second.finish({ status: "stop", usage: { input: 1, cacheRead: 0, cacheWrite: 0 } });
		assert.equal(fs.readFileSync(file, "utf-8").trim().split("\n").length, 1);
	});
});
