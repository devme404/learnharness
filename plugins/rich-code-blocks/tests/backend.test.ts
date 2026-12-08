import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginBackendContext } from "learnharness-plugin-api";
import { activate, type RepairTexResult } from "../src/backend.ts";
import { DEFAULT_SETTINGS, FAMILIES, INSTRUCTIONS, parseSettings } from "../src/contract.ts";

function fixture(directory: string) {
  const controller = new AbortController();
  const handlers = new Map<string, (input: unknown) => unknown>();
  const instructions = new Set<{ agents: string[]; text: string }>();
  const events: { topic: string; data: unknown }[] = [];
  const ctx = {
    dataDirectory: directory, signal: controller.signal,
    handle(name: string, handler: (input: unknown) => unknown) { handlers.set(name, handler); return () => { handlers.delete(name); }; },
    registerInstructions(value: { agents: string[]; text: string }) { instructions.add(value); return () => { instructions.delete(value); }; },
    events: { emit(topic: string, data: unknown) { events.push({ topic, data }); } },
  } as unknown as PluginBackendContext;
  return { controller, handlers, instructions, events, activate: () => activate(ctx), call: (name: string, input?: unknown) => handlers.get(name)!(input) };
}

test("all-off startup is nonwriting; only accepted toggles contribute exact prober/teacher/practice prompts and survive restart", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "lh-rich-backend-"));
  const directory = path.join(temporary, "data");
  try {
    const host = fixture(directory);
    const dispose = host.activate();
    assert.deepEqual(host.call("get-settings"), DEFAULT_SETTINGS);
    assert.equal(host.instructions.size, 0); assert.equal(fs.existsSync(directory), false);
    for (const family of FAMILIES) {
      const accepted = parseSettings(host.call("set-family", { family, enabled: true }));
      assert.equal(accepted[family], true);
      assert.ok([...host.instructions].some(value => value.text === INSTRUCTIONS[family]));
      assert.ok([...host.instructions].every(value => JSON.stringify(value.agents) === '["prober","teacher","practice"]'));
    }
    assert.equal(host.instructions.size, 3);
    assert.equal(host.events.length, 3);
    const disk = fs.readFileSync(path.join(directory, "settings.json"), "utf8");
    assert.equal(parseSettings(JSON.parse(disk)).revision, 3);
    assert.deepEqual(fs.readdirSync(directory), ["settings.json"]);
    host.call("set-family", { family: "chemicalStructures", enabled: true });
    assert.equal(host.events.length, 3, "Idempotent accepted values don't rewrite or emit.");
    assert.throws(() => host.call("set-family", { family: "chemicalStructures", enabled: "yes" }));
    assert.equal(fs.readFileSync(path.join(directory, "settings.json"), "utf8"), disk);
    dispose(); dispose(); assert.equal(host.instructions.size, 0); assert.equal(host.handlers.size, 0);
    const second = fixture(directory); const disposeSecond = second.activate();
    assert.equal(second.instructions.size, 3);
    // Independent windows update only one key; the backend serializes whole-file writes.
    second.call("set-family", { family: "chemicalStructures", enabled: false });
    const next = parseSettings(second.call("set-family", { family: "musicalNotation", enabled: false }));
    assert.equal(next.technicalDiagrams, true); assert.equal(next.chemicalStructures, false); assert.equal(next.revision, 5);
    assert.deepEqual([...second.instructions], [{ agents: ["prober", "teacher", "practice"], text: INSTRUCTIONS.technicalDiagrams }]);
    second.call("set-family", { family: "technicalDiagrams", enabled: false });
    assert.equal(second.instructions.size, 0, "Disabling every family removes every role's instructions.");
    second.controller.abort(); assert.throws(() => second.call("set-family", { family: "technicalDiagrams", enabled: false }));
    disposeSecond();
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});

for (const inkColor of [undefined, "white", "black"]) test(`legacy ${inkColor ?? "absent"} ink is ignored without startup writes; real saves drop it and preserve families`, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-rich-theme-"));
  try {
    const file = path.join(directory, "settings.json");
    const canonical = { ...DEFAULT_SETTINGS, revision: 4, technicalDiagrams: true };
    const original = JSON.stringify({ ...canonical, inkColor }) + "\n";
    fs.writeFileSync(file, original);
    const host = fixture(directory); const dispose = host.activate();
    assert.deepEqual(host.call("get-settings"), canonical);
    assert.equal(fs.readFileSync(file, "utf8"), original, "Reading legacy settings must not rewrite them.");
    assert.equal(host.handlers.has("set-ink-color"), false, "the obsolete write operation is removed");
    const instructions = [...host.instructions];
    assert.equal(instructions.length, 1);
    assert.equal(instructions[0]!.text, INSTRUCTIONS.technicalDiagrams);
    host.call("set-family", { family: "technicalDiagrams", enabled: true });
    assert.equal(fs.readFileSync(file, "utf8"), original, "No-op toggles remain nonwriting too.");
    assert.equal([...host.instructions][0], instructions[0]);
    const next = parseSettings(host.call("set-family", { family: "chemicalStructures", enabled: true }));
    assert.deepEqual(next, { ...canonical, revision: 5, chemicalStructures: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), next);
    assert.equal("inkColor" in next, false);
    assert.deepEqual(host.events, [{ topic: "settings-changed", data: next }]);
    dispose(); assert.equal(host.handlers.size, 0);
    const restarted = fixture(directory); const off = restarted.activate();
    assert.deepEqual(restarted.call("get-settings"), next); off();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("malformed/newer settings are refused without overwriting; failed atomic save publishes no accepted state", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-rich-invalid-"));
  try {
    const file = path.join(directory, "settings.json");
    for (const original of ['{"version":2}', '{broken', JSON.stringify({ ...DEFAULT_SETTINGS, chemicalStructures: 1 })]) {
      fs.writeFileSync(file, original); assert.throws(() => fixture(directory).activate());
      assert.equal(fs.readFileSync(file, "utf8"), original);
    }
    fs.rmSync(file);
    const host = fixture(directory); const dispose = host.activate();
    fs.mkdirSync(file); // rename cannot replace a directory
    assert.throws(() => host.call("set-family", { family: "technicalDiagrams", enabled: true }));
    assert.deepEqual(host.call("get-settings"), DEFAULT_SETTINGS);
    assert.equal(host.instructions.size, 0); assert.equal(host.events.length, 0);
    assert.deepEqual(fs.readdirSync(directory), ["settings.json"]);
    dispose();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("get-repairs & repair-tex select cheap model, persist tex-repairs.json atomically, and reuse cache across restarts", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-rich-repair-backend-"));
  const dataDir = path.join(tempRoot, "data");
  try {
    const completeCalls: unknown[] = [];
    function createHost() {
      const controller = new AbortController();
      const handlers = new Map<string, (input: unknown) => unknown>();
      const ctx = {
        dataDirectory: dataDir,
        signal: controller.signal,
        handle(name: string, fn: (input: unknown) => unknown) {
          handlers.set(name, fn);
          return () => handlers.delete(name);
        },
        registerInstructions() { return () => {}; },
        events: { emit() {} },
        inference: {
          async catalog() {
            return {
              models: [
                { id: "cheap-fast", name: "Cheap", provider: "openai", reasoning: false, input: ["text"], supportedLevels: ["off"], cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 4096 },
                { id: "strong-main", name: "Strong", provider: "openai", reasoning: true, input: ["text"], supportedLevels: ["medium"], cost: { input: 5, output: 15, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 },
              ],
              defaults: { model: { provider: "openai", id: "strong-main" } },
              slots: {
                cheap: { model: { provider: "openai", id: "cheap-fast" } },
                strong: { model: { provider: "openai", id: "strong-main" } },
                vision: null,
              },
              rolePins: {},
              providers: [{ id: "openai", envVar: "OPENAI_API_KEY", keyPresent: true }],
            };
          },
          async complete(request: unknown) {
            completeCalls.push(request);
            return {
              role: "assistant",
              content: [{ type: "text", text: "```tikz\n\\usepackage{tikz}\n\\begin{document}\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}\\end{document}\n```" }],
              stopReason: "stop",
              timestamp: Date.now(),
            };
          },
        },
      } as unknown as PluginBackendContext;
      const dispose = activate(ctx);
      return {
        controller,
        handlers,
        dispose,
        call: <T = unknown>(name: string, input?: unknown) => handlers.get(name)!(input) as T,
      };
    }

    const host1 = createHost();
    assert.deepEqual(host1.call("get-repairs"), {});
    assert.equal(fs.existsSync(dataDir), false, "startup and get-repairs must remain nonwriting");

    const broken = String.raw`\begin{document}\begin{tikzpicture}\draw (0,0)--(1,1;\end{tikzpicture}\end{document}`;
    const expectedHash = createHash("sha256").update(broken, "utf8").digest("hex");

    const first = await host1.call<RepairTexResult>("repair-tex", {
      hash: expectedHash,
      source: broken,
      stderr: "Missing ) inserted.",
    });
    assert.equal(first.hash, expectedHash);
    assert.equal(first.cached, false);
    assert.match(first.source, /\\draw \(0,0\)--\(1,1\);/);
    assert.equal(completeCalls.length, 1);
    const req = completeCalls[0] as { model: { id: string }; purpose: string };
    assert.equal(req.model.id, "cheap-fast");
    assert.equal(req.purpose, "background");

    const second = await host1.call<RepairTexResult>("repair-tex", {
      hash: expectedHash,
      source: broken,
      stderr: "Missing ) inserted.",
    });
    assert.equal(second.cached, true);
    assert.equal(second.source, first.source);
    assert.equal(completeCalls.length, 1);

    host1.dispose();
    assert.equal(host1.handlers.size, 0);

    const host2 = createHost();
    const loaded = host2.call<Record<string, string>>("get-repairs");
    assert.equal(loaded[expectedHash], first.source);
    const afterRestart = await host2.call<RepairTexResult>("repair-tex", {
      hash: expectedHash,
      source: broken,
      stderr: "ignored",
    });
    assert.equal(afterRestart.cached, true);
    assert.equal(completeCalls.length, 1);
    host2.dispose();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
