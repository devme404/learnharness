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

const cheapCatalog = {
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

function repairHost(dataDir: string, options: {
  catalog?: () => unknown;
  complete?: (request: unknown) => unknown;
} = {}) {
  const controller = new AbortController();
  const handlers = new Map<string, (input: unknown) => unknown>();
  const completeCalls: unknown[] = [];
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
      async catalog() { return options.catalog ? options.catalog() : cheapCatalog; },
      async complete(request: unknown) {
        completeCalls.push(request);
        if (options.complete) return options.complete(request);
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
    completeCalls,
    call: <T = unknown>(name: string, input?: unknown) => handlers.get(name)!(input) as T,
  };
}

test("repair-tex returns unverified candidates without writing; save/delete persist only explicit admitted repairs", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-rich-repair-backend-"));
  const dataDir = path.join(tempRoot, "data");
  try {
    const host1 = repairHost(dataDir);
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
    assert.equal(host1.completeCalls.length, 1);
    const req = host1.completeCalls[0] as { model: { id: string }; purpose: string };
    assert.equal(req.model.id, "cheap-fast");
    assert.equal(req.purpose, "background");
    assert.deepEqual(host1.call("get-repairs"), {}, "Unverified model output is never cached.");
    assert.equal(fs.existsSync(path.join(dataDir, "tex-repairs.json")), false);

    const second = await host1.call<RepairTexResult>("repair-tex", { hash: expectedHash, source: broken, stderr: "ignored" });
    assert.equal(second.cached, false, "The backend only generates fresh candidates; the frontend owns reuse.");
    assert.equal(host1.completeCalls.length, 2);

    await assert.rejects(host1.call("save-repair", { hash: "not-a-hash", source: first.source }), /hash/i);
    await assert.rejects(host1.call("save-repair", { hash: expectedHash, source: "   " }), /Empty/i);
    assert.equal(fs.existsSync(path.join(dataDir, "tex-repairs.json")), false);

    await host1.call("save-repair", { hash: expectedHash, source: first.source });
    assert.deepEqual(host1.call("get-repairs"), { [expectedHash]: first.source });
    assert.equal(fs.readFileSync(path.join(dataDir, "tex-repairs.json"), "utf8").endsWith("\n"), true);
    assert.deepEqual(fs.readdirSync(dataDir), ["tex-repairs.json"]);
    await host1.call("save-repair", { hash: expectedHash, source: first.source });

    host1.dispose();
    assert.equal(host1.handlers.size, 0);

    const host2 = repairHost(dataDir);
    const loaded = host2.call<Record<string, string>>("get-repairs");
    assert.equal(loaded[expectedHash], first.source);
    assert.equal(((await host2.call("delete-repair", { hash: expectedHash })) as { deleted: boolean }).deleted, true);
    assert.deepEqual(host2.call("get-repairs"), {});
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, "tex-repairs.json"), "utf8")), {});
    assert.equal(((await host2.call("delete-repair", { hash: expectedHash })) as { deleted: boolean }).deleted, false);
    assert.deepEqual(host2.call("get-repairs"), {});
    await host2.call("save-repair", { hash: expectedHash, source: first.source });
    host2.dispose();

    const host3 = repairHost(dataDir);
    assert.equal(host3.call<Record<string, string>>("get-repairs")[expectedHash], first.source);
    host3.dispose();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("repair model selection requires host availability and raw-inference eligibility, and failures stay safe", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-rich-repair-model-"));
  const broken = String.raw`\begin{document}\x\end{document}`;
  try {
    const antigravityModel = { id: "agy", name: "ACP", provider: "antigravity", reasoning: false, input: ["text"], supportedLevels: ["off"], cost: null, contextWindow: null, maxTokens: null };
    const eligibleCheap = cheapCatalog.models[0]!;
    const strong = cheapCatalog.models[1]!;

    // Unexecutable ACP cheap slot is skipped in favor of an eligible strong slot.
    const acp = repairHost(path.join(root, "acp"), {
      catalog: () => ({
        ...cheapCatalog,
        models: [antigravityModel, strong],
        slots: { cheap: { model: { provider: "antigravity", id: "agy" } }, strong: { model: { provider: "openai", id: "strong-main" } }, vision: null },
        providers: [{ id: "openai", envVar: "OPENAI_API_KEY", keyPresent: true }, { id: "antigravity", envVar: "", keyPresent: true }],
      }),
    });
    await acp.call("repair-tex", { source: broken });
    assert.equal((acp.completeCalls[0] as { model: { id: string } }).model.id, "strong-main");
    acp.dispose();

    // Missing key and missing catalog model disqualify configured slots.
    const missingKey = repairHost(path.join(root, "key"), {
      catalog: () => ({
        ...cheapCatalog,
        slots: { cheap: { model: { provider: "openai", id: "cheap-fast" } }, strong: { model: { provider: "openai", id: "strong-main" } }, vision: null },
        providers: [{ id: "openai", envVar: "OPENAI_API_KEY", keyPresent: false }],
      }),
    });
    await assert.rejects(missingKey.call("repair-tex", { source: broken }), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /TeX repair failed: unavailable:/);
      assert.match(error.message, /No eligible raw-inference model/);
      return true;
    });
    assert.equal(missingKey.completeCalls.length, 0);
    assert.equal(fs.existsSync(path.join(root, "key", "data")), false);
    missingKey.dispose();

    const imageOnly = repairHost(path.join(root, "image"), {
      catalog: () => ({
        ...cheapCatalog,
        models: [{ ...eligibleCheap, input: ["image"] }],
        slots: { cheap: { model: { provider: "openai", id: "cheap-fast" } }, strong: null, vision: null },
        defaults: null,
        providers: [{ id: "openai", envVar: "OPENAI_API_KEY", keyPresent: true }],
      }),
    });
    await assert.rejects(imageOnly.call("repair-tex", { source: broken }), /TeX repair failed: unavailable:/);
    assert.equal(imageOnly.completeCalls.length, 0);
    imageOnly.dispose();

    const unavailableCatalog = repairHost(path.join(root, "catalog"), {
      catalog: () => { throw new Error("catalog secret token"); },
    });
    await assert.rejects(unavailableCatalog.call("repair-tex", { source: broken }), error => {
      assert.match((error as Error).message, /TeX repair failed: unavailable:/);
      assert.doesNotMatch((error as Error).message, /secret|token/);
      return true;
    });
    unavailableCatalog.dispose();

    const failedInference = repairHost(path.join(root, "inference"), {
      complete: () => ({ role: "assistant", content: [], stopReason: "error", errorMessage: "Provider leaked <script>secret</script>", timestamp: 1 }),
    });
    await assert.rejects(failedInference.call("repair-tex", { source: broken }), error => {
      assert.match((error as Error).message, /TeX repair failed: inference:/);
      assert.doesNotMatch((error as Error).message, /Provider leaked|<script>|secret/);
      return true;
    });
    assert.equal(failedInference.completeCalls.length, 1);
    failedInference.dispose();

    const invalidOutput = repairHost(path.join(root, "invalid"), {
      complete: () => ({ role: "assistant", content: [{ type: "text", text: "   " }], stopReason: "stop", timestamp: 1 }),
    });
    await assert.rejects(invalidOutput.call("repair-tex", { source: broken }), /TeX repair failed: invalid-output:/);
    assert.equal(fs.existsSync(path.join(root, "invalid", "data")), false);
    invalidOutput.dispose();

    const oversized = repairHost(path.join(root, "oversized"), {
      complete: () => ({ role: "assistant", content: [{ type: "text", text: "x".repeat(32 * 1024 + 1) }], stopReason: "stop", timestamp: 1 }),
    });
    await assert.rejects(oversized.call("repair-tex", { source: broken }), /TeX repair failed: too-large:/);
    oversized.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("repair selection skips background-ineligible subscription slots and keeps eligible fallback policy", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-rich-repair-background-"));
  const broken = String.raw`\begin{document}\x\end{document}`;
  const subscription = { id: "sub-model", name: "Subscription", provider: "chatgpt", reasoning: true, input: ["text"], supportedLevels: ["off", "medium"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 };
  const eligibleCheap = cheapCatalog.models[0]!;
  const strong = cheapCatalog.models[1]!;
  try {
    const preferred = repairHost(path.join(root, "preferred"), {
      catalog: () => ({
        models: [subscription, strong],
        defaults: { model: { provider: "chatgpt", id: "sub-model" } },
        slots: { cheap: { model: { provider: "chatgpt", id: "sub-model" } }, strong: { model: { provider: "openai", id: "strong-main" } }, vision: null },
        providers: [
          { id: "chatgpt", envVar: "", keyPresent: true, backgroundAllowed: false },
          { id: "openai", envVar: "OPENAI_API_KEY", keyPresent: true, backgroundAllowed: true },
        ],
      }),
    });
    await preferred.call("repair-tex", { source: broken });
    assert.equal(preferred.completeCalls.length, 1);
    assert.equal((preferred.completeCalls[0] as { model: { id: string } }).model.id, "strong-main");
    preferred.dispose();

    const fallback = repairHost(path.join(root, "fallback"), {
      catalog: () => ({
        models: [subscription, eligibleCheap],
        defaults: null,
        slots: { cheap: { model: { provider: "chatgpt", id: "sub-model" } }, strong: null, vision: null },
        providers: [
          { id: "chatgpt", envVar: "", keyPresent: true, backgroundAllowed: false },
          { id: "openai", envVar: "OPENAI_API_KEY", keyPresent: true, backgroundAllowed: true },
        ],
      }),
    });
    await fallback.call("repair-tex", { source: broken });
    assert.equal((fallback.completeCalls[0] as { model: { id: string } }).model.id, "cheap-fast");
    fallback.dispose();

    const none = repairHost(path.join(root, "none"), {
      catalog: () => ({
        models: [subscription, eligibleCheap],
        defaults: { model: { provider: "chatgpt", id: "sub-model" } },
        slots: { cheap: { model: { provider: "chatgpt", id: "sub-model" } }, strong: null, vision: null },
        providers: [
          { id: "chatgpt", envVar: "", keyPresent: true, backgroundAllowed: false },
          { id: "openai", envVar: "OPENAI_API_KEY", keyPresent: true, backgroundAllowed: false },
        ],
      }),
    });
    await assert.rejects(none.call("repair-tex", { source: broken }), error => {
      assert.match((error as Error).message, /TeX repair failed: unavailable:/);
      assert.match((error as Error).message, /No eligible raw-inference model/);
      return true;
    });
    assert.equal(none.completeCalls.length, 0);
    assert.equal(fs.existsSync(path.join(root, "none", "data")), false);
    none.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("repair-tex extracts embedded fenced blocks, sets low thinkingLevel on reasoning fallback, and includes engine rules", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-rich-repair-hardening-"));
  const broken = String.raw`\begin{document}\x\end{document}`;
  try {
    const antigravityModel = { id: "agy", name: "ACP", provider: "antigravity", reasoning: false, input: ["text"], supportedLevels: ["off"], cost: null, contextWindow: null, maxTokens: null };
    const freeReasoning = { id: "free-reasoner", name: "Free", provider: "openai", reasoning: true, input: ["text"], supportedLevels: ["low", "medium", "high"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 };

    const host = repairHost(path.join(root, "data"), {
      catalog: () => ({
        models: [antigravityModel, freeReasoning],
        defaults: null,
        slots: { cheap: { model: { provider: "antigravity", id: "agy" } }, strong: null, vision: null },
        providers: [
          { id: "antigravity", envVar: "", keyPresent: true },
          { id: "openai", envVar: "OPENAI_API_KEY", keyPresent: true, backgroundAllowed: true },
        ],
      }),
      complete: () => ({
        role: "assistant",
        content: [{
          type: "text",
          text: "Here is the fixed diagram:\n```tikz\n\\usepackage{tikz}\n\\begin{document}\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}\\end{document}\n```\nHope this helps!",
        }],
        stopReason: "stop",
        timestamp: Date.now(),
      }),
    });

    const result = await host.call<RepairTexResult>("repair-tex", { source: broken });
    assert.equal(
      result.source,
      "\\usepackage{tikz}\n\\begin{document}\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}\\end{document}",
    );
    const req = host.completeCalls[0] as {
      model: { provider: string; id: string; thinkingLevel?: string };
      context: { systemPrompt: string };
    };
    assert.equal(req.model.id, "free-reasoner");
    assert.equal(req.model.thinkingLevel, "low");
    assert.match(req.context.systemPrompt, /pgfmathfloatparse/);
    assert.match(req.context.systemPrompt, /amssymb/);
    assert.match(req.context.systemPrompt, /cmmib5/);
    host.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
