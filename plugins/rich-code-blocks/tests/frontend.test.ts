import test from "node:test";
import assert from "node:assert/strict";
import type { PluginCodeBlockRenderer, PluginFrontendContext, PluginNotification, PluginSettingsSchema } from "learnharness-plugin-api";
import { activate } from "../src/main.ts";
import { DEFAULT_SETTINGS } from "../src/contract.ts";
import { RenderService, sha256HexBrowser } from "../src/render.ts";

function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function fixture() {
  const controller = new AbortController();
  const renderers = new Map<string, PluginCodeBlockRenderer>();
  const notifications = new Set<(event: PluginNotification) => void>(), reconnects = new Set<() => void>();
  let schema: PluginSettingsSchema | undefined;
  const calls: { operation: string; input: unknown; result: ReturnType<typeof deferred<unknown>> }[] = [];
  let cleanup!: () => void;
  const ctx = {
    signal: controller.signal, cleanup(fn: () => void) { cleanup = fn; },
    call(operation: string, input: unknown) { const result = deferred<unknown>(); calls.push({ operation, input, result }); return result.promise; },
    registerCodeBlock(value: PluginCodeBlockRenderer) { assert.ok(!renderers.has(value.language)); renderers.set(value.language, value); return () => { renderers.delete(value.language); }; },
    registerSettings(value: PluginSettingsSchema) { schema = value; return { update(value: PluginSettingsSchema) { schema = value; }, dispose() { schema = undefined; } }; },
    onNotification(fn: (event: PluginNotification) => void) { notifications.add(fn); return () => { notifications.delete(fn); }; },
    onResync(fn: () => void) { reconnects.add(fn); return () => { reconnects.delete(fn); }; },
  } as unknown as PluginFrontendContext;
  return { controller, renderers, notifications, reconnects, calls, get schema() { return schema; }, activate: () => activate(ctx), cleanup: () => cleanup(),
    publish(value: unknown) { notifications.forEach(fn => fn({ pluginId: "rich-code-blocks", topic: "settings-changed", data: value })); },
    reconnect() { reconnects.forEach(fn => fn()); } };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test("all-off registrations and accepted cross-window revisions alone control families and settings", async () => {
  const host = fixture(); const activation = host.activate(); await flush();
  assert.equal(host.calls[0]!.operation, "get-settings"); host.calls[0]!.result.resolve(DEFAULT_SETTINGS); const dispose = await activation;
  assert.equal(host.renderers.size, 0); assert.deepEqual(host.schema!.rows.map(row => [row.label, row.value]), [["Chemical structures", false], ["Musical notation", false], ["Technical diagrams", false]]);
  const save = host.schema!.rows[0]!.onChange(true as never);
  assert.deepEqual(host.calls[1]!.input, { family: "chemicalStructures", enabled: true }); assert.equal(host.renderers.size, 0);
  host.calls[1]!.result.reject(new Error("disk failure")); await assert.rejects(Promise.resolve(save), /disk failure/);
  assert.equal(host.schema!.rows[0]!.value, false);
  host.publish({ ...DEFAULT_SETTINGS, revision: 2, chemicalStructures: true, technicalDiagrams: true });
  assert.deepEqual([...host.renderers.keys()], ["smiles", "tikz"]);
  host.reconnect(); await flush();
  host.publish({ ...DEFAULT_SETTINGS, revision: 3, musicalNotation: true });
  host.calls[2]!.result.resolve({ ...DEFAULT_SETTINGS, revision: 1, chemicalStructures: true }); await flush();
  assert.deepEqual([...host.renderers.keys()], ["abc"], "An older reconnect snapshot cannot roll back accepted settings.");
  dispose(); dispose(); assert.equal(host.renderers.size, 0); assert.equal(host.schema, undefined); assert.equal(host.notifications.size, 0); assert.equal(host.reconnects.size, 0);
});

test("legacy ink snapshots expose only family toggles and do not replace renderer registrations", async () => {
  const host = fixture(); const activation = host.activate(); await flush();
  host.calls[0]!.result.resolve({ ...DEFAULT_SETTINGS, technicalDiagrams: true, inkColor: "black" }); const dispose = await activation;
  const renderer = host.renderers.get("tikz");
  assert.deepEqual(host.schema!.rows.map(row => row.key), ["chemicalStructures", "musicalNotation", "technicalDiagrams"]);
  host.publish({ ...DEFAULT_SETTINGS, revision: 2, technicalDiagrams: true, inkColor: "white" });
  assert.equal(host.renderers.get("tikz"), renderer);
  assert.equal(host.schema!.rows.some(row => row.key === "inkColor"), false);
  host.publish({ ...DEFAULT_SETTINGS, revision: 1, technicalDiagrams: false, inkColor: "black" });
  assert.equal(host.renderers.get("tikz"), renderer, "older snapshots still cannot roll back family choices");
  assert.equal(host.calls.length, 1, "no ink write or extra settings read is needed");
  dispose();
});

test("a reconnect during an earlier snapshot gets its own fresh read; disable fences late activation", async () => {
  const host = fixture(); const activation = host.activate(); await flush(); host.reconnect();
  host.calls[0]!.result.resolve(DEFAULT_SETTINGS); await activation; await flush();
  assert.equal(host.calls.length, 2); host.calls[1]!.result.resolve({ ...DEFAULT_SETTINGS, revision: 1, musicalNotation: true }); await flush();
  assert.deepEqual([...host.renderers.keys()], ["abc"]); host.cleanup();
  const late = fixture(); const pending = late.activate(); await flush(); late.controller.abort(); late.cleanup();
  late.calls[0]!.result.resolve({ ...DEFAULT_SETTINGS, revision: 1, chemicalStructures: true }); const dispose = await pending;
  assert.equal(late.renderers.size, 0); assert.equal(late.schema, undefined); dispose();
});

class StubElement {
  tagName: string;
  className = "";
  dataset: Record<string, string> = {};
  textContent: string | null = "";
  children: StubElement[] = [];
  attributes = new Map<string, string>();
  parent?: StubElement;
  classList = {
    add: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const n of names) set.add(n);
      this.className = [...set].join(" ");
    },
  };
  constructor(tagName: string) { this.tagName = tagName; }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  append(...nodes: (StubElement | string)[]): void {
    for (const n of nodes) {
      if (typeof n !== "string") { n.parent = this; this.children.push(n); }
    }
  }
  prepend(...nodes: StubElement[]): void {
    for (const n of [...nodes].reverse()) {
      n.parent = this;
      this.children.unshift(n);
    }
  }
  replaceChildren(...nodes: StubElement[]): void {
    this.children = [];
    this.append(...nodes);
  }
  remove(): void {
    if (!this.parent) return;
    const idx = this.parent.children.indexOf(this);
    if (idx >= 0) this.parent.children.splice(idx, 1);
    this.parent = undefined;
  }
}

function withStubDocument<T>(fn: () => Promise<T>): Promise<T> {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = {
    createElement: (tag: string) => new StubElement(tag),
  };
  return fn().finally(() => {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
  });
}

test("RenderService uses preloaded repairs with 0 retries, retries up to 2 times on failure, and rethrows original error when exhausted", async () => {
  await withStubDocument(async () => {
    const broken = "\\begin{document}\\broken\\end{document}";
    const brokenHash = await sha256HexBrowser(broken);
    const fixed = "\\begin{document}\\fixed\\end{document}";

    let preloadedLoads = 0;
    let repairCalls = 0;
    const compiledSources1: string[] = [];
    const svc1 = new RenderService({
      loadRepairs: async () => { preloadedLoads++; return { [brokenHash]: fixed }; },
      repairTex: async () => { repairCalls++; return { source: fixed }; },
      createTexRunner: () => ({
        async render(src: string) { compiledSources1.push(src); return `<svg id="${src.includes("fixed") ? "ok" : "bad"}"/>`; },
        dispose() {},
      }),
      sanitizeOutput: (svg) => { const el = new StubElement("svg"); el.textContent = svg; return el as unknown as Node; },
    });

    const container1 = new StubElement("div") as unknown as HTMLElement;
    const dispose1 = await svc1.mount(container1, { language: "tikz", source: broken, meta: "", incomplete: false, signal: new AbortController().signal });
    assert.equal(preloadedLoads, 1);
    assert.equal(repairCalls, 0);
    assert.deepEqual(compiledSources1, [fixed]);
    dispose1();
    svc1.dispose();

    const repairAttempts: number[] = [];
    const svc2 = new RenderService({
      repairTex: async ({ attempt }) => {
        repairAttempts.push(attempt);
        return { source: attempt === 1 ? "\\begin{document}\\stillbad\\end{document}" : fixed };
      },
      createTexRunner: () => ({
        async render(src: string) {
          if (src === fixed) return "<svg/>";
          throw new Error(`Compile failed for ${src}`);
        },
        dispose() {},
      }),
      sanitizeOutput: () => new StubElement("svg") as unknown as Node,
    });
    const container2 = new StubElement("div") as unknown as HTMLElement;
    const dispose2 = await svc2.mount(container2, { language: "tikz", source: broken, meta: "", incomplete: false, signal: new AbortController().signal });
    assert.deepEqual(repairAttempts, [1, 2]);
    assert.equal(svc2.getCachedRepair(brokenHash), fixed);
    dispose2();
    svc2.dispose();

    let attempts3 = 0;
    const svc3 = new RenderService({
      repairTex: async ({ attempt }) => {
        attempts3 = attempt;
        return { source: `\\begin{document}\\retry${attempt}\\end{document}` };
      },
      createTexRunner: () => ({
        async render(src: string) {
          if (src === broken) throw new Error("ORIGINAL_TEX_ERROR");
          throw new Error(`RETRY_ERROR_${src}`);
        },
        dispose() {},
      }),
      sanitizeOutput: () => new StubElement("svg") as unknown as Node,
    });
    const container3 = new StubElement("div") as unknown as HTMLElement;
    await assert.rejects(
      svc3.mount(container3, { language: "tikz", source: broken, meta: "", incomplete: false, signal: new AbortController().signal }),
      /ORIGINAL_TEX_ERROR/,
    );
    assert.equal(attempts3, 2);
    svc3.dispose();
  });
});

test("frontend activate wires get-repairs and repair-tex without adding extra startup calls before tikz mount", async () => {
  const controller = new AbortController();
  const renderers = new Map<string, PluginCodeBlockRenderer>();
  const calls: string[] = [];
  const ctx = {
    signal: controller.signal,
    cleanup() {},
    registerCodeBlock(renderer: PluginCodeBlockRenderer) {
      renderers.set(renderer.language, renderer);
      return () => renderers.delete(renderer.language);
    },
    registerSettings() { return { update() {}, dispose() {} }; },
    onNotification() { return () => {}; },
    onResync() { return () => {}; },
    async call(op: string) {
      calls.push(op);
      if (op === "get-settings") return { ...DEFAULT_SETTINGS, technicalDiagrams: true };
      if (op === "get-repairs") return {};
      throw new Error(`Unexpected call: ${op}`);
    },
  } as unknown as PluginFrontendContext;

  const dispose = await activate(ctx);
  assert.deepEqual(calls, ["get-settings"]);
  assert.ok(renderers.has("tikz"));
  dispose();
});
