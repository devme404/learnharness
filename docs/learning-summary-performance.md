# Learning summary cache and refresh coalescing (Phase 5)

The read-only learning summary (`src/server/learning-summary.ts`) still derives
every published value from the same curriculum, queue, chat summaries and
separate practice-timing files. The changes below only avoid repeated unchanged
reads and duplicate event-driven computations; they never persist derived state
or replace disk as the source of truth.

## Bounded practice-timing and calibration reuse

`src/server/learning-summary-cache.ts` provides two process-local caches:

- **Practice timing**: per-chat timing records are cached by the timing file's
  high-resolution filesystem revision (`dev`, `ino`, `mode`, `size`, `mtimeNs`,
  `ctimeNs`, `birthtimeNs`). Every use revalidates the revision; missing files
  are cached only after the normal reader returned an empty list, and corrupt
  or unreadable files are never cached and delete any stale entry. Returned
  arrays are clones, so callers cannot poison cached records. Bounds: 512
  entries / 4 MiB; cold misses do not evict warm entries during a large scan.
- **Calibration results**: duration calibration is keyed by a SHA-256 of the
  completed calibration candidates' relevant chat fields, course lifecycles and
  per-candidate timing-file revisions. Results are cloned on hits and must pass
  a stability check after computation (timing revision unchanged and no timing
  read failure) before admission, so errors and mid-read changes are never
  cached. Bounds: 16 entries / 256 KiB, LRU.

Warm refreshes therefore reuse the calibration result without reading timing
JSON, while a changed timing file, deletion/recreation, corruption or relevant
chat summary change invalidates only the affected work. The existing
`listChats` projected summary cache keeps the chat-summary scan itself cheap.

## Refresh burst coalescing and freshness

`refreshLearningSummary()` now feeds a single loader that batches only requests
that are still pending (not yet started) and share the same clock key (no fixed
`nowMs` for direct/scheduled calls, or the same fixed `nowMs`). A request that
arrives while a compute is in flight always waits for a compute that starts
after it.

- Bursts of scheduled event refreshes while a compute is in flight collapse to
  at most one trailing compute instead of enqueueing one per timer tick.
- Concurrent explicit no-arg refreshes that arrive before a compute starts share
  one fresh compute; a later sequential explicit refresh still recomputes even
  when nothing changed.
- `flushLearningSummary()`, budget updates and startup still cancel any pending
  scheduled timer and await a fresh export; the published file continues to be
  read back fresh for the follow-mapping check and bounded recheck.
- Explicit fixed-clock refreshes keep their exact timestamp/date-rollover
  semantics, and failures still keep the last complete published file and set
  the diagnostic error.

## Regressions

- `tests/learning-summary-performance.test.ts`: explicit cold/warm read counts,
  cold parity, mutation isolation, timing update/delete/recreate/corruption and
  chat-summary invalidation, and bounded cache sizes.
- `tests/learning-summary-refresh-burst.test.ts`: scheduled burst during an
  in-flight compute, concurrent explicit burst coalescing, sequential explicit
  freshness, and budget flush cancelling a pending timer without duplicate
  computes.
