# Jobs, activity and observability performance (Phase 2)

This note records the Phase 2 performance changes for background-job storage,
the global activity feed, the stale-job sweep, plugin task/agent record stores,
and their built-in UI consumers. Retention, deletion semantics, full public API
defaults, and live status behavior are unchanged.

## Single global job scan

`JobStore` now exposes `listAllJobs()` (optional on the port for injected test
stores; implemented by the fs adapter). The fs adapter performs one directory
scan and reuses unchanged per-file records.

- `activityFeed()` reads chats once and jobs once, then filters jobs through
  the chat summary map. Deleted/unlisted chats are still excluded, and
  extraction title/session joins no longer call `getChat` per run.
- `recoverStaleJobs()` reads the chat-id set once and the job list once, instead
  of scanning every chat's job directory and re-reading each chat per job.
- Per-chat `listJobs(chatId)` remains available for chat-scoped consumers.

## Bounded, version-validated record reuse

Jobs (`data/jobs`), plugin task records (`<plugin data>/tasks`), and plugin
agent records (`<plugin data>/agents`) share a bounded LRU file-record cache
(`src/store/bounded-file-cache.ts`):

- Entries are keyed by absolute file path and reused only while the file's
  high-resolution identity matches (`dev:ino:mode:size:mtimeNs:ctimeNs:birthtimeNs`).
  Atomic replacements, in-place same-size/mtime edits, deletion, and symlink
  replacement therefore miss or fail closed.
- Store writes and deletions invalidate the affected path before and after the
  atomic replacement; directory listings prune entries whose files disappeared.
- Returned records are structured clones, so caller mutation cannot poison the
  cache.
- Bounds: jobs 512 entries / 32 MiB; plugin tasks 256 / 16 MiB; plugin agents
  128 / 16 MiB. Cold misses never evict warm entries when full.
- Corrupt or missing files delete their cache entry and preserve existing
  fail-closed store behavior.

## Opt-in lightweight UI projections

Existing HTTP defaults stay full.

### `GET /api/jobs?chatId=…`

- Default (`view` absent/full): full `JobRecord[]` plus `turnInFlight`.
- `view=summary` (query or `x-lh-jobs-view: summary` header): omits top-level
  `input`, `result`, `plugin.input`, and `usage.calls`; preserves identity,
  `status`, `activity`, `error`, `delivery`, timestamps, plugin linkage/labels,
  usage totals, and `lastStep`. Recovery side effects still run.
- `view=turn` (query or header): returns `{ jobs: [], turnInFlight }` without
  listing jobs. Used by the built-in `turnInFlight` wait loop.
- Built-in chat polling uses the header form of `summary`; other real consumers
  that need full records continue to receive them by default.

### `GET /api/activity`

- Default: full feed (jobs, plugin workers, extractions, graph revision).
- `view=summary` (query or `x-lh-activity-view: summary` header): omits job
  `input`, `result`, `plugin.input`, and `usage.calls`; plugin worker
  `usage.calls` is also omitted. Cost (`costUsd`) and `contextLimit` are still
  computed server-side from the full record before projection. Live status,
  titles, activity lines, model/steps/last-step, and graph revision remain.
- Built-in `ActivityProvider` polling uses the header form of `summary`.

## Regression coverage

`tests/jobs-activity-performance.test.ts` covers single-scan activity/sweep
reads, unchanged-read parse counts, write/external-edit/deletion invalidation,
job/activity projection payloads and live status, and plugin task/agent store
reuse across instances.
