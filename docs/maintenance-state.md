# Maintenance state

`<LH_DATA_DIR>/maintenance-state.json` holds the maintenance night window and
`llama.cpp` embedding configuration, the last-run record for each known task
(`llama_embed_batch`, `consolidation_batch`, `chapter_materialize`,
`drill_precompile`, `reconcile_epistemic`, `migrate_v1`) and the last nightly
date used for once-per-day deduplication. The file is not a learning ledger.

## Bounded records (version 2)

- Each task has a fixed scalar summary whitelist, at most 2 KiB of UTF-8 JSON
  per summary. Arrays, nested objects, full task results and unknown summary
  fields are never persisted or returned by GET.
- Task errors are truncated to at most 1 KiB of valid UTF-8.
- Only the six known task keys are retained; unknown persisted task keys are
  dropped. Valid configuration, `at` timestamps, `ok` status and
  `lastNightRunDate` are preserved.
- `GET /api/maintenance` returns these compact summaries. The built-in
  maintenance panel's Run actions send explicit `summary: true` and receive
  compact scalar results.
- Direct `POST /api/maintenance` run calls keep their full result default,
  including cross-course candidate enumeration and proposal semantics. In
  explicit summary mode, and in nightly ticks without a `proposeFn` consumer,
  the O(n²) cross-course candidate discovery is skipped; runs with a proposal
  consumer still enumerate candidates. Summary mode still enters the shared
  maintenance dispatch/worker-admission path, and consolidation results include
  `crossCourseCandidateDiscoverySkipped` so a skipped discovery is distinct
  from a completed scan that found zero candidates. The built-in panel renders
  the scalar summary fields directly instead of stringifying raw summaries.

## Migration and failure safety

The first load of an unversioned or out-of-bounds state file migrates it to
version 2. Before replacing the file, the existing bytes are copied to a unique
`maintenance-state.json.maintenance-migrate-<timestamp>-<pid>-<suffix>.bak`
backup (0600), the backup is verified byte-for-byte, and the original is
checked to be unchanged immediately before the atomic replacement. The written
fields are verified afterwards. Any read, backup, concurrent-change, write or
verification failure leaves the original file in place (or restores it if the
replacement had landed). Unreadable or corrupt existing files are never
overwritten with defaults; newer versions are refused. A version-2 file is a
no-op, so reruns do not create more backups or rewrite bytes.

### Standalone CLI

Use the explicit file path; never point it at live data unless a release
procedure says so (a separate owner action performs that migration):

```sh
# Dry run (default): prints only version/byte/task counts, writes nothing
node --import tsx scripts/migrate-maintenance-state.ts \
  --file /abs/path/to/maintenance-state.json

# Verify backup, atomically migrate and verify written fields
node --import tsx scripts/migrate-maintenance-state.ts \
  --file /abs/path/to/maintenance-state.json --apply
```

The CLI imports only the pure maintenance-state module (plus Node built-ins),
so it does not load settings, stores or the scheduler. It refuses missing,
non-regular, invalid-JSON or newer-version files, guards against concurrent
changes before backup and replacement, and prints no state content—only counts,
byte sizes, status and the backup path. Re-running after success prints
`already current (version 2); no changes written`. Explicit version-1 files
migrate through the same path, and an already-bounded version-2 file with
different key order or whitespace is byte-identical no-op.
