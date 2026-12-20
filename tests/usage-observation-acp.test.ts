/**
 * Shadow usage observation on the native ACP path: aggregate prompt usage is
 * never FIFO-paired or used as per-window calibration, while the real onUsage
 * callback and answer path stay unchanged. Synthetic fixtures only.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import type { RunAcpBinary } from "../src/agent/antigravity/acp-agent.ts";
import { modelFromAntigravityOffer, setAntigravityModels } from "../src/agent/antigravity/catalog.ts";
import { createTeacherAgent } from "../src/agent/teacher-agent.ts";
import { usageObservationDir } from "../src/agent/usage-observation.ts";

const REAL_DIR = usageObservationDir.current;
const dirs: string[] = [];
after(() => {
	delete process.env.LH_USAGE_OBSERVATION;
	usageObservationDir.current = REAL_DIR;
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const engine = {
	model: modelFromAntigravityOffer({ id: "gemini-4-neon", name: "Gemini Neon" }),
	level: "off" as const,
	streamFn: () => { throw new Error("Native ACP must not run Pi inference"); },
};
setAntigravityModels([engine.model]);

const fixtureScript = (promptProgram: string) => `
const rl = require('node:readline').createInterface({ input: process.stdin });
let server;
const sessionId = 'fixture-session';
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
rl.on('line', async line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') reply(request.id, { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' }, agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {} } } });
  else if (request.method === 'session/new' || request.method === 'session/resume') {
    server = request.params.mcpServers?.[0];
    if (server) await fetch(server.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: server.headers[0].value }, body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list', params: {} }) });
    reply(request.id, { sessionId, configOptions: [{ id: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }] }] });
  } else if (request.method === 'session/close') reply(request.id, {});
  else if (request.method === 'session/prompt') { ${promptProgram} }
});`;

const runFixture = (program: string): RunAcpBinary => (_args, options) =>
	spawn(process.execPath, ["-e", fixtureScript(program)], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });

function readRecords(dir: string): Array<Record<string, any>> {
	const file = path.join(dir, "requests.jsonl");
	if (!fs.existsSync(file)) return [];
	return fs.readFileSync(file, "utf-8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

describe("shadow usage observation — native ACP aggregate usage", () => {
	it("keeps onUsage/answer intact and marks dispatched windows missing/uncalibratable", async (t) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-usage-observe-acp-"));
		dirs.push(dir);
		usageObservationDir.current = dir;
		process.env.LH_USAGE_OBSERVATION = "1";
		t.after(() => {
			delete process.env.LH_USAGE_OBSERVATION;
			usageObservationDir.current = REAL_DIR;
		});
		const usages: number[] = [];
		const runAcp = runFixture(`
			send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP answer' } } } });
			reply(request.id, { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 } });
		`);
		const agent = createTeacherAgent(undefined, {
			engine, runAcp, observationAnchor: "acp-obs-anchor",
			onUsage: (usage) => usages.push(usage.totalTokens ?? 0),
		});
		await agent.prompt("Start");
		await agent.waitForIdle();
		assert.deepEqual(usages, [16], "existing onUsage accounting unchanged");
		const assistant = agent.state.messages.findLast((message) => message.role === "assistant");
		assert(assistant && assistant.role === "assistant");
		assert(assistant.content.some((block) => block.type === "text" && block.text === "ACP answer"));
		const records = readRecords(dir);
		assert.equal(records.length, 1);
		const record = records[0]!;
		assert.equal(record.channel, "acp");
		assert.equal(record.status, "uncalibrated");
		assert.equal(record.usageMissing, true);
		assert.equal(record.calibrationUnavailable, "acp_aggregate_usage");
		assert.equal(record.actualPromptTokens, null);
		assert.equal(record.calibration.signedErrorTokens, null);
		assert.deepEqual(record.calibration.missing, ["acp_aggregate_usage"]);
		assert.equal(record.usage.inputTokens, null);
		assert.equal(record.usage.outputTokens, null);
		const raw = fs.readFileSync(path.join(dir, "requests.jsonl"), "utf-8");
		for (const secret of ["ACP answer", "Start"]) assert.equal(raw.includes(secret), false);
	});
});
