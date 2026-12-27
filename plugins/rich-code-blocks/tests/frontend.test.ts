import test from "node:test";
import assert from "node:assert/strict";
import type { PluginCodeBlockRenderer, PluginFrontendContext, PluginNotification, PluginSettingsSchema } from "learnharness-plugin-api";
import { activate } from "../src/main.ts";
import { DEFAULT_SETTINGS, SVG_LIMIT, TEX_REPAIR_FAILURE_REASONS } from "../src/contract.ts";
import { TexRenderError } from "../src/tex-diagnostics.ts";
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

function compileFailure(detail: string): TexRenderError {
  return new TexRenderError(`TeX compilation failed: ${detail}`, "compile");
}

test("RenderService uses preloaded repairs with 0 retries and saves fresh repairs only after compilation and SVG admission", async () => {
  await withStubDocument(async () => {
    const broken = "\\begin{document}\\broken\\end{document}";
    const brokenHash = await sha256HexBrowser(broken);
    const fixed = "\\begin{document}\\fixed\\end{document}";

    let preloadedLoads = 0;
    let repairCalls = 0;
    const compiledSources: string[] = [];
    const svc1 = new RenderService({
      loadRepairs: async () => { preloadedLoads++; return { [brokenHash]: fixed }; },
      repairTex: async () => { repairCalls++; return { source: fixed }; },
      createTexRunner: () => ({
        async render(src: string) { compiledSources.push(src); return `<svg id="ok"/>`; },
        dispose() {},
      }),
      sanitizeOutput: () => new StubElement("svg") as unknown as Node,
    });
    const container1 = new StubElement("div") as unknown as HTMLElement;
    const dispose1 = await svc1.mount(container1, { language: "tikz", source: broken, meta: "", incomplete: false, signal: new AbortController().signal });
    assert.equal(preloadedLoads, 1);
    assert.equal(repairCalls, 0);
    assert.deepEqual(compiledSources, [fixed]);
    dispose1(); svc1.dispose();

    const events: string[] = [];
    const saved: { hash: string; source: string }[] = [];
    const repairAttempts: number[] = [];
    const svc2 = new RenderService({
      repairTex: async ({ attempt, stderr, previousSource }) => {
        repairAttempts.push(attempt);
        assert.equal(attempt, 1);
        assert.match(stderr, /ORIGINAL_TEX_ERROR/);
        assert.equal(previousSource, undefined);
        return { source: "\\begin{document}\\candidate1\\end{document}" };
      },
      createTexRunner: () => ({
        async render(src: string) {
          if (src === broken) throw compileFailure("ORIGINAL_TEX_ERROR");
          assert.equal(src, "\\begin{document}\\candidate1\\end{document}");
          return "<svg>ok</svg>";
        },
        dispose() {},
      }),
      sanitizeOutput: (svg) => { events.push(`admit:${svg}`); return new StubElement("svg") as unknown as Node; },
      saveRepair: async input => { events.push("save"); saved.push(input); },
      deleteRepair: async () => { events.push("delete"); },
    });
    const container2 = new StubElement("div") as unknown as HTMLElement;
    const dispose2 = await svc2.mount(container2, { language: "tikz", source: broken, meta: "", incomplete: false, signal: new AbortController().signal });
    assert.deepEqual(repairAttempts, [1]);
    assert.deepEqual(saved, [{ hash: brokenHash, source: "\\begin{document}\\candidate1\\end{document}" }]);
    assert.deepEqual(events, ["admit:<svg>ok</svg>", "save"]);
    assert.equal(svc2.getCachedRepair(brokenHash), "\\begin{document}\\candidate1\\end{document}");
    dispose2(); svc2.dispose();

    for (const [name, renderOk] of [
      ["size", () => `<svg>${"x".repeat(SVG_LIMIT)}</svg>`],
      ["sanitizer", () => "<svg>rejected</svg>"],
    ] as const) {
      let saveCalls = 0, deleteCalls = 0, attemptCalls = 0;
      const svc = new RenderService({
        repairTex: async () => { attemptCalls++; return { source: "\\begin{document}\\candidate\\end{document}" }; },
        createTexRunner: () => ({
          async render(src: string) { if (src === broken) throw compileFailure("ORIGINAL_TEX_ERROR"); return renderOk(); },
          dispose() {},
        }),
        sanitizeOutput: () => {
          if (name === "sanitizer") throw new Error("Rendered SVG was rejected by SVG admission.");
          return new StubElement("svg") as unknown as Node;
        },
        saveRepair: async () => { saveCalls++; },
        deleteRepair: async () => { deleteCalls++; },
      });
      await assert.rejects(svc.mount(new StubElement("div") as unknown as HTMLElement, {
        language: "tikz", source: broken, meta: "", incomplete: false, signal: new AbortController().signal,
      }), error => {
        const message = (error as Error).message;
        assert.match(message, /ORIGINAL_TEX_ERROR/);
        assert.ok(message.includes(TEX_REPAIR_FAILURE_REASONS.limit), `${name}: ${message}`);
        return true;
      });
      assert.equal(attemptCalls, 1, `${name}: admission failure is not a compiler retry`);
      assert.equal(saveCalls, 0, `${name}: unadmitted SVG is never saved`);
      assert.equal(deleteCalls, 0);
      assert.equal(svc.getCachedRepair(brokenHash), undefined);
      svc.dispose();
    }
  });
});

test("RenderService makes at most two fresh compile-error attempts and preserves the original diagnostic", async () => {
  await withStubDocument(async () => {
    const broken = "\\begin{document}\\broken\\end{document}";
    const fixed = "\\begin{document}\\fixed\\end{document}";
    const hash = await sha256HexBrowser(broken);
    const repairInputs: { attempt: number; stderr: string; previousSource?: string }[] = [];
    const saved: string[] = [];
    const svc = new RenderService({
      repairTex: async ({ attempt, stderr, previousSource }) => {
        repairInputs.push({ attempt, stderr, ...(previousSource ? { previousSource } : {}) });
        return { source: attempt === 1 ? "\\begin{document}\\stillbad\\end{document}" : fixed };
      },
      createTexRunner: () => ({
        async render(src: string) {
          if (src === fixed) return "<svg>fixed</svg>";
          if (src === broken) throw compileFailure("ORIGINAL_TEX_ERROR");
          throw compileFailure("SECOND_ATTEMPT_ERROR");
        },
        dispose() {},
      }),
      sanitizeOutput: () => new StubElement("svg") as unknown as Node,
      saveRepair: async ({ source }) => { saved.push(source); },
    });
    const dispose = await svc.mount(new StubElement("div") as unknown as HTMLElement, {
      language: "tikz", source: broken, meta: "", incomplete: false, signal: new AbortController().signal,
    });
    assert.deepEqual(repairInputs.map(input => input.attempt), [1, 2]);
    assert.equal(repairInputs[0]!.previousSource, undefined);
    assert.match(repairInputs[0]!.stderr, /ORIGINAL_TEX_ERROR/);
    assert.equal(repairInputs[1]!.previousSource, "\\begin{document}\\stillbad\\end{document}");
    assert.match(repairInputs[1]!.stderr, /SECOND_ATTEMPT_ERROR/);
    assert.deepEqual(saved, [fixed]);
    assert.equal(svc.getCachedRepair(hash), fixed);
    dispose(); svc.dispose();

    let attempts = 0, saved3 = 0;
    const svc3 = new RenderService({
      repairTex: async ({ attempt }) => {
        attempts = attempt;
        return { source: `\\begin{document}\\retry${attempt}\\end{document}` };
      },
      createTexRunner: () => ({
        async render(src: string) {
          if (src === broken) throw compileFailure("ORIGINAL_TEX_ERROR");
          throw compileFailure(`RETRY_ERROR_${src}`);
        },
        dispose() {},
      }),
      sanitizeOutput: () => new StubElement("svg") as unknown as Node,
      saveRepair: async () => { saved3++; },
    });
    await assert.rejects(
      svc3.mount(new StubElement("div") as unknown as HTMLElement, {
        language: "tikz", source: broken, meta: "", incomplete: false, signal: new AbortController().signal,
      }),
      error => {
        const message = (error as Error).message;
        assert.match(message, /ORIGINAL_TEX_ERROR/);
        assert.doesNotMatch(message, /RETRY_ERROR/);
        assert.ok(message.includes(TEX_REPAIR_FAILURE_REASONS.exhausted));
        return true;
      },
    );
    assert.equal(attempts, 2);
    assert.equal(saved3, 0);
    assert.equal(svc3.getCachedRepair(hash), undefined);
    svc3.dispose();
  });
});

test("RenderService only retries genuine compiler errors, keeping worker, infrastructure and limit errors separate", async () => {
  await withStubDocument(async () => {
    const broken = "\\begin{document}\\broken\\end{document}";
    for (const error of [
      new TexRenderError("TeX rendering exceeded 10 seconds.", "infrastructure"),
      new TexRenderError("Rendered SVG exceeds the 2 MiB limit.", "limit"),
      new Error("Failed to fetch local asset: 404"),
      new Error("The TeX render queue is full (16 waiting jobs)."),
    ]) {
      let repairCalls = 0, saveCalls = 0, deleteCalls = 0;
      const svc = new RenderService({
        repairTex: async () => { repairCalls++; return { source: "\\begin{document}\\fixed\\end{document}" }; },
        createTexRunner: () => ({ async render() { throw error; }, dispose() {} }),
        sanitizeOutput: () => new StubElement("svg") as unknown as Node,
        saveRepair: async () => { saveCalls++; },
        deleteRepair: async () => { deleteCalls++; },
      });
      await assert.rejects(svc.mount(new StubElement("div") as unknown as HTMLElement, {
        language: "tikz", source: broken, meta: "", incomplete: false, signal: new AbortController().signal,
      }), thrown => thrown === error || (thrown as Error).message === error.message);
      assert.equal(repairCalls, 0, `No repair for: ${error.message}`);
      assert.equal(saveCalls, 0);
      assert.equal(deleteCalls, 0);
      svc.dispose();
    }
  });
});

test("a failed legacy repair cache is deleted without consuming either fresh attempt and original diagnostics win", async () => {
  await withStubDocument(async () => {
    const broken = "\\begin{document}\\broken\\end{document}";
    const stale = "\\begin{document}\\stale\\end{document}";
    const candidate = "\\begin{document}\\candidate1\\end{document}";
    const fixed = "\\begin{document}\\fixed\\end{document}";
    const hash = await sha256HexBrowser(broken);
    const repairInputs: { attempt: number; stderr: string; previousSource?: string }[] = [];
    const deleted: string[] = [];
    const saved: { hash: string; source: string }[] = [];
    const svc = new RenderService({
      initialRepairs: { [hash]: stale },
      repairTex: async ({ attempt, stderr, previousSource }) => {
        repairInputs.push({ attempt, stderr, ...(previousSource ? { previousSource } : {}) });
        return { source: attempt === 1 ? candidate : fixed };
      },
      createTexRunner: () => ({
        async render(src: string) {
          if (src === stale) throw compileFailure("STALE_CACHE_ERROR");
          if (src === broken) throw compileFailure("ORIGINAL_TEX_ERROR");
          if (src === candidate) throw compileFailure("FIRST_FRESH_ERROR");
          if (src === fixed) return "<svg>fixed</svg>";
          throw new Error(`Unexpected source ${src}`);
        },
        dispose() {},
      }),
      sanitizeOutput: () => new StubElement("svg") as unknown as Node,
      saveRepair: async input => { saved.push(input); },
      deleteRepair: async value => { deleted.push(value); },
    });
    const dispose = await svc.mount(new StubElement("div") as unknown as HTMLElement, {
      language: "tikz", source: broken, meta: "", incomplete: false, signal: new AbortController().signal,
    });
    assert.deepEqual(deleted, [hash]);
    assert.deepEqual(repairInputs.map(input => input.attempt), [1, 2]);
    assert.equal(repairInputs[0]!.previousSource, undefined);
    assert.match(repairInputs[0]!.stderr, /ORIGINAL_TEX_ERROR/);
    assert.doesNotMatch(repairInputs[0]!.stderr, /STALE_CACHE_ERROR/);
    assert.equal(repairInputs[1]!.previousSource, candidate);
    assert.match(repairInputs[1]!.stderr, /FIRST_FRESH_ERROR/);
    assert.deepEqual(saved, [{ hash, source: fixed }]);
    assert.equal(svc.getCachedRepair(hash), fixed);
    dispose(); svc.dispose();

    // A stale cached repair rejected by SVG admission is also forgotten first.
    const admittedStale = "\\begin{document}\\admitted-stale\\end{document}";
    const deleted2: string[] = [];
    const attempts2: number[] = [];
    const svc2 = new RenderService({
      initialRepairs: { [hash]: admittedStale },
      repairTex: async ({ attempt }) => { attempts2.push(attempt); return { source: fixed }; },
      createTexRunner: () => ({
        async render(src: string) {
          if (src === admittedStale) return "<svg>stale</svg>";
          if (src === broken) throw compileFailure("ORIGINAL_TEX_ERROR");
          if (src === fixed) return "<svg>fixed</svg>";
          throw new Error(`Unexpected source ${src}`);
        },
        dispose() {},
      }),
      sanitizeOutput: svg => {
        if (svg.includes("stale")) throw new Error("Cyclic local SVG reference.");
        return new StubElement("svg") as unknown as Node;
      },
      deleteRepair: async value => { deleted2.push(value); },
    });
    const dispose2 = await svc2.mount(new StubElement("div") as unknown as HTMLElement, {
      language: "tikz", source: broken, meta: "", incomplete: false, signal: new AbortController().signal,
    });
    assert.deepEqual(deleted2, [hash]);
    assert.deepEqual(attempts2, [1]);
    dispose2(); svc2.dispose();
  });
});

test("repair bridge failures surface only safe reasons while preserving the original diagnostic, and cancellation stops cleanly", async () => {
  await withStubDocument(async () => {
    const broken = "\\begin{document}\\broken\\end{document}";
    for (const [thrown, expectedReason, forbidden] of [
      [new Error("provider secret <script>alert(1)</script>"), TEX_REPAIR_FAILURE_REASONS.unknown, /secret|<script>/],
      [new Error("TeX repair failed: unavailable: internal token secret"), TEX_REPAIR_FAILURE_REASONS.unavailable, /token|secret/],
      [new Error("TeX repair failed: inference: provider body secret"), TEX_REPAIR_FAILURE_REASONS.inference, /provider body|secret/],
    ] as const) {
      let repairCalls = 0, saveCalls = 0;
      const svc = new RenderService({
        repairTex: async () => { repairCalls++; throw thrown; },
        createTexRunner: () => ({
          async render(src: string) {
            if (src === broken) throw compileFailure("ORIGINAL_TEX_ERROR");
            throw new Error("Unexpected compile");
          },
          dispose() {},
        }),
        sanitizeOutput: () => new StubElement("svg") as unknown as Node,
        saveRepair: async () => { saveCalls++; },
      });
      await assert.rejects(svc.mount(new StubElement("div") as unknown as HTMLElement, {
        language: "tikz", source: broken, meta: "", incomplete: false, signal: new AbortController().signal,
      }), error => {
        const message = (error as Error).message;
        assert.match(message, /ORIGINAL_TEX_ERROR/);
        assert.ok(message.includes(expectedReason), message);
        assert.doesNotMatch(message, forbidden);
        return true;
      });
      assert.equal(repairCalls, 1, "bridge failure is not a compiler retry");
      assert.equal(saveCalls, 0);
      svc.dispose();
    }

    const pending = deferred<{ source: string }>();
    let repairCalls = 0, saveCalls = 0;
    const svc = new RenderService({
      repairTex: async () => { repairCalls++; return pending.promise; },
      createTexRunner: () => ({
        async render(src: string) {
          if (src === broken) throw compileFailure("ORIGINAL_TEX_ERROR");
          throw new Error("Unexpected compile");
        },
        dispose() {},
      }),
      sanitizeOutput: () => new StubElement("svg") as unknown as Node,
      saveRepair: async () => { saveCalls++; },
    });
    const controller = new AbortController();
    const mounting = svc.mount(new StubElement("div") as unknown as HTMLElement, {
      language: "tikz", source: broken, meta: "", incomplete: false, signal: controller.signal,
    });
    for (let index = 0; index < 10 && repairCalls === 0; index++) await flush();
    assert.equal(repairCalls, 1);
    controller.abort();
    const dispose = await mounting;
    dispose();
    pending.resolve({ source: "\\begin{document}\\fixed\\end{document}" });
    await flush();
    assert.equal(saveCalls, 0);
    assert.equal(svc.getCachedRepair(await sha256HexBrowser(broken)), undefined);
    svc.dispose();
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

test("concurrent mounts for the same broken TikZ hash deduplicate in-flight repairs and keep distinct DOM nodes", async () => {
  await withStubDocument(async () => {
    const broken = "\\begin{document}\\broken-shared\\end{document}";
    const fixed = "\\begin{document}\\fixed-shared\\end{document}";
    const gate = deferred<{ source: string }>();
    let repairCalls = 0;
    let saveCalls = 0;
    let admitCalls = 0;
    const svc = new RenderService({
      repairTex: async () => {
        repairCalls++;
        return gate.promise;
      },
      createTexRunner: () => ({
        async render(src: string) {
          if (src === broken) throw compileFailure("SHARED_ERROR");
          if (src === fixed) return "<svg>shared-ok</svg>";
          throw new Error(`Unexpected source: ${src}`);
        },
        dispose() {},
      }),
      sanitizeOutput: () => {
        admitCalls++;
        return new StubElement(`svg-${admitCalls}`) as unknown as Node;
      },
      saveRepair: async () => { saveCalls++; },
    });

    const c1 = new StubElement("div") as unknown as HTMLElement;
    const c2 = new StubElement("div") as unknown as HTMLElement;
    const a1 = new AbortController();
    const a2 = new AbortController();

    const p1 = svc.mount(c1, { language: "tikz", source: broken, meta: "", incomplete: false, signal: a1.signal });
    const p2 = svc.mount(c2, { language: "tikz", source: broken, meta: "", incomplete: false, signal: a2.signal });

    for (let i = 0; i < 10 && repairCalls === 0; i++) await flush();
    assert.equal(repairCalls, 1);

    // Aborting one waiter must NOT cancel the shared repair for the remaining waiter.
    a1.abort();
    const d1 = await p1;
    d1();

    gate.resolve({ source: fixed });
    const d2 = await p2;
    assert.equal(repairCalls, 1);
    assert.equal(saveCalls, 1);
    assert.equal((c2 as unknown as StubElement).children.length, 1);
    const renderedNode2 = (c2 as unknown as StubElement).children[0]!.children[0]!;
    assert.ok(renderedNode2.tagName.startsWith("svg-"));
    d2();

    // Verify two live concurrent waiters both get distinct admitted DOM nodes and save once.
    const broken2 = "\\begin{document}\\broken-both\\end{document}";
    const fixed2 = "\\begin{document}\\fixed-both\\end{document}";
    const gate2 = deferred<{ source: string }>();
    let repairCalls2 = 0;
    let saveCalls2 = 0;
    const svc2 = new RenderService({
      repairTex: async () => {
        repairCalls2++;
        return gate2.promise;
      },
      createTexRunner: () => ({
        async render(src: string) {
          if (src === broken2) throw compileFailure("BOTH_ERROR");
          if (src === fixed2) return "<svg>both-ok</svg>";
          throw new Error(`Unexpected source: ${src}`);
        },
        dispose() {},
      }),
      sanitizeOutput: () => {
        admitCalls++;
        return new StubElement(`svg-${admitCalls}`) as unknown as Node;
      },
      saveRepair: async () => { saveCalls2++; },
    });
    const cb1 = new StubElement("div") as unknown as HTMLElement;
    const cb2 = new StubElement("div") as unknown as HTMLElement;
    const pb1 = svc2.mount(cb1, { language: "tikz", source: broken2, meta: "", incomplete: false, signal: new AbortController().signal });
    const pb2 = svc2.mount(cb2, { language: "tikz", source: broken2, meta: "", incomplete: false, signal: new AbortController().signal });
    for (let i = 0; i < 10 && repairCalls2 === 0; i++) await flush();
    assert.equal(repairCalls2, 1);
    gate2.resolve({ source: fixed2 });
    const [db1, db2] = await Promise.all([pb1, pb2]);
    assert.equal(saveCalls2, 1);
    const node1 = (cb1 as unknown as StubElement).children[0]!.children[0]!;
    const node2 = (cb2 as unknown as StubElement).children[0]!.children[0]!;
    assert.notEqual(node1, node2);
    db1(); db2();
    svc.dispose();
    svc2.dispose();
  });
});
