# Queue and chapter-preparation performance (Phase 4)

This note records the Phase 4 changes for Today queue reads, chapter
preparation planning, and the Today/Home/NextChapters UI refresh paths.
Behavior, response shapes, persisted history, and model-call rules are
unchanged. No live learning data or model calls are used by the regression
tests.

## Queue reads: single-flight in-process, no retained results

`getTodayQueue(options, deps)` in `src/server/queue-service.ts` now coalesces
concurrent identical reads through a process-local in-flight map:

- The single-flight key includes the request options (`budgetMinutes`,
  `energyLevel`, `nowMs`, `horizonDays`), the pre-read hook identity, and the
  resolved dependency instances (graph, epistemic, curriculum, settings, chat,
  lock, engine, subagent/summary seams, practice-timing reader, and time-input
  loader). Two requests with different scopes, hooks, or injected stores never
  share a result.
- Only the in-flight promise is shared. Completed results are deleted
  immediately, so time, budget (`learning-budget.json`/term default), daily
  extension, and Personal System follow inputs are read fresh on every
  sequential request.
- Queue-relevant events (`queue-changed`, `curriculum-changed`,
  `epistemic-changed`, `chats-changed`, `record-changed`, `turn-settled`,
  `code-defense-changed`, `sources-changed`) bump a process-local generation.
  If the generation changes while a computation is in flight, the same shared
  promise runs one dirty follow-up recomputation before resolving, so an event
  burst or update during a read cannot return stale queue data.
- `GET /api/queue` keeps its payload and validation unchanged and adds
  `Cache-Control: no-store` to prevent HTTP caching of time/budget-sensitive
  plans.
- `onBeforeQueueRead` still runs exactly once per shared computation (and once
  more for a dirty follow-up), preserving inbox/code-defense side effects.

### Interfaces used by learning summary

No public signature or response shape changed. `getTodayQueue` remains:

```ts
getTodayQueue(options?: GetTodayQueueOptions, deps?: QueueServiceDeps): Promise<TodayQueueResponse>
```

`computeLearningSummary()` continues to call
`getTodayQueue({ nowMs, onBeforeQueueRead: () => {} })`. Because hook identity
is part of the coalescing key, the summary's no-op-hook read never shares an
in-flight computation with the inbox-consuming `GET /api/queue` hook. Learning
summary's own event batching and freshness checks remain in its module and were
not edited here. The only observable change is that concurrent identical
`GET /api/queue` requests share computation and responses advertise
`Cache-Control: no-store`.

## Chapter preparation: reuse plan for no-op runs

`src/server/chapter-preparation.ts` now builds status snapshots from an
already-read plan:

- `executeChapterPreparationRun()` reads curriculum, graph, epistemic events,
  and course-scoped states once. When a pass produces only `ready`,
  `insufficient_material`, `backoff`, or `failed` outcomes, no ledger input
  changed, so the final status reuses that same plan/state (with fresh
  persisted failures/opt-out flags). It previously re-read and recomputed the
  whole plan through `getChapterPreparationStatus()`.
- When at least one chapter is materialized, the final status is recomputed
  from the changed curriculum/graph state, so the returned buffer reflects the
  new frontier and ready statuses.
- `POST /api/chapter-preparation` with `action: "toggle"` reads the persisted
  enable flag directly instead of building a full plan just to invert it.
  Explicit `set_enabled` still returns a freshly computed status.

No chapter-preparation exports or persisted state fields changed.

## Today/Home/NextChapters event refresh coalescing

The UI refresh paths now coalesce synchronous event bursts in a microtask and
queue exactly one dirty trailing refresh when an update arrives during an
in-flight read:

- `components/harness/today-queue-home.tsx`: the queue read uses a single
  sequential loop. Concurrent/local requests update the pending scope and
  invalidate the older response sequence; the loop finishes with the latest
  requested energy/day scope. Event subscriptions and resync use the coalesced
  scheduler. Mount/rollover/action calls still await a fresh result. Unmount
  clears scheduled work.
- `components/home.tsx`: the controlled Home queue fetch uses the same
  sequential latest-scope loop, coalesces event/resync bursts into one fetch,
  and preserves day checks, error propagation for rollover, silent energy
  failures, and the SSR `initialQueue` seed guard.
- `components/harness/today/use-today-context.ts`: chat and curriculum
  resources keep one independent microtask-coalesced event refresh each, so an
  event burst does not drop either resource's refresh while `onResync` still
  refreshes both.
- `components/harness/today/NextChapters.tsx`: mount, frontier/outline changes,
  and preparation events share one coalesced run scheduler; a burst triggers
  one `POST /api/chapter-preparation` run, and an event during an in-flight run
  sets a single trailing run. Toggle/manual-retry status handling and stale
  toggle sequencing are unchanged.

## Focused regressions

- `tests/queue-preparation-performance.test.ts` — synthetic call/read counts
  and parity for concurrent queue reads, different scopes/hooks, dirty
  follow-up after an event during an in-flight read, fresh budget/time/Personal
  System inputs without persistent caching, route-level coalescing plus
  `no-store`, chapter-preparation no-op plan reuse, and recomputation after
  materialization.
- `tests/today-refresh-coalescing.test.tsx` — event-burst coalescing and dirty
  in-flight follow-up for TodayQueueHome, Home, and NextChapters, plus
  TodayQueueHome energy-scope isolation for late responses.
