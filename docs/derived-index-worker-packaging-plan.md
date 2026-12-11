# Derived-index worker packaging fix

Status: **implemented** (see the phase log). Root cause verified on 2026-12-11
while investigating the L1 "Materialize" failure.

## Problem (verified)

`Materialize` failed with `Cannot use import statement outside a module` in both
the packaged desktop build and `npm run dev`.

- `createDerivedIndex()` (`src/store/derived-index/index.ts`) spawns the
  `node:worker_threads` entry `src/store/derived-index/worker.ts`.
- Turbopack rewrites `new URL("./worker.ts", import.meta.url)` into an asset:
  `.next/**/server/assets/worker.<hash>.ts`. The nearest `package.json` for that
  directory is Next's generated `.next/package.json`
  (`{"type":"commonjs"}`), so Node parses the `.ts` as CommonJS and the worker's
  `import` statements throw. Reproduced directly against the packaged payload.
- Secondary defect: the asset copy carries only the entry file. Its value
  imports (`./fallback-driver.ts`, `./sqlite-driver.ts`) are absent, so even in a
  module scope the load fails with `ERR_MODULE_NOT_FOUND` (reproduced).
- The same source worker boots correctly under Node 26 and under Electron's Node
  (v24.22.0, `process.features.typescript === "strip"`).
- `materializeNaturalChapter()` queries the derived index (search-before-create)
  before calling the extractor, so the offline-parser/LLM choice is irrelevant to
  this failure; every `derivedIndex` caller was affected (materialize, graph
  promote, nightly consolidation, v1 migration, turn settlement, teacher graph
  tool).

## Decision (owner: fix it)

Ship the worker as its **TypeScript source in a `"type": "module"` scope** and
resolve it from the on-disk tree instead of the bundler asset:

- `resolveWorkerPath()` checks `<cwd>/src/store/derived-index/worker.ts` first
  and only then the `new URL(..., import.meta.url)` asset, and otherwise returns
  the cwd candidate so the failure names the expected path. The asset stays as a
  last-resort fallback on purpose: deleting the `new URL` expression changed
  Turbopack's tracing and pulled the repo's gitignored `data/` into
  `.next/standalone/data` (the `build-server.mjs` guard caught it; keeping the
  expression keeps the previous trace shape).
- `next.config.ts` adds the worker's value-import closure to
  `outputFileTracingIncludes` so `standalone/src/` carries it:
  `src/store/derived-index/*.ts`, `src/store/atomic-write.ts`,
  `src/core/search/*.ts`.
- `scripts/build-server.mjs` refuses to finish the payload when any of those
  files is missing (the sanity-asset list already exists).
- `scripts/smoke-server.mjs` exercises the path **over HTTP** (import a mini
  syllabus, then deterministic `chapter_materialize`), so the packaged server can
  never again ship a dead worker without the gate failing.

Rejected alternatives:

- **Bundle a duplicate `.mjs` worker** (esbuild at build time): a second source
  of truth and a build step for a 142-line entry plus its closure; the existing
  image-processing `.mjs` workers are hand-written, not bundled.
- **Flip `.next/package.json` to `"type": "module"`**: Next writes CommonJS
  server chunks there; flipping it would break its own output and is regenerated
  per build (dev included).
- **Run the index in-process**: loses the off-thread isolation the worker exists
  for and is a larger refactor.

## Constraints

- The worker and its closure must stay Node type-stripping compatible (erasable
  syntax only, explicit `import type`) — the file header already states this.
- Driver behavior (levels 1–3, SQLite/FTS5, BM25 fallback) is unchanged; only
  the load location moves.

## Phases

- [x] **P1 — Resolver, tracing, payload guard**: `src/store/derived-index/index.ts`,
      `next.config.ts`, `scripts/build-server.mjs`.
- [x] **P2 — Tests**: packaged-layout unit test in `tests/derived-index.test.ts`
      and the HTTP end-to-end gate in `scripts/smoke-server.mjs`.
- [x] **P3 — Docs**: this plan and the architecture note on where the worker is
      loaded from.
- [x] **P4 — Rebuild + install**: `npm run build`, `build-server`, `smoke-server`,
      `electron-builder`, AppImage install, packaged end-to-end materialize.

## Phase log

- **P1** — `resolveWorkerPath()` now prefers the source file from cwd; the
  closure is traced into `standalone/src/`; `build-server.mjs` sanity-checks it.
  Note: removing the `new URL` fallback made Turbopack trace the repo `data/`
  into the payload — the guard refused the build, and the asset expression was
  restored (cwd still wins at runtime).
- **P2** — `tests/derived-index.test.ts` builds a temp `type: module` tree from
  the closure and boots the worker from there; `smoke-server.mjs` imports a
  2-chapter syllabus and materializes one chapter deterministically over HTTP.
- **P3** — plan + `docs/architecture.md` note.
- **P4** — rebuilt payload, isolated smoke, AppImage installed, and a
  `chapter_materialize` request against a copy of the desktop profile returned
  `materialized: true`.

## Verification

| Check | Result |
| --- | --- |
| `npx tsx --test tests/derived-index.test.ts` | pass (9 tests incl. packaged layout) |
| `node scripts/smoke-server.mjs --electron` | pass, `materialized "01 · Smoke topic" (2 node(s))` |
| `node scripts/smoke-server.mjs --electron --isolated` | pass outside the checkout |
| `npm test` (full suite) | 6021 tests: 6016 pass, 4 skipped, 1 pre-existing environmental failure |
| `npm run typecheck` / `npm run lint` | pass |
| `tests/desktop-payload.test.ts` / `tests/provider-tracing.test.ts` | pass (payload + include-list expectations updated) |
| `npm run build` | pass (no `standalone/data` leak) |
| Packaged `chapter_materialize` (temp copy of desktop data) | `materialized: true`, 4 nodes |

Full-suite note: the only failure remains the pre-existing
`wave5-apis.test.ts` night-tick assertion, which launches a managed
`llama-server -ngl all` while the desktop llama.cpp server already holds the GPU
(`cudaMalloc failed: out of memory`). It fails identically without this change.
