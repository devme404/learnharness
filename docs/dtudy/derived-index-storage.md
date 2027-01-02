# Derived index storage and contention (Phase 5)

`src/store/derived-index/*` maintains a rebuildable derived index. It is never
authoritative: graph/epistemic ledgers, chats, and maintenance state remain the
source of truth and are not modified by index maintenance or cleanup.

## SQLite settings and retention

Levels 1 and 2 keep `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL` and set
the following bounded settings in [`sqlite-driver.ts`](../src/store/derived-index/sqlite-driver.ts):

| Setting | Value | Purpose |
| --- | --- | --- |
| `busyTimeoutMs` | 250 ms | Lets short lock contention resolve inside the worker. |
| `walAutoCheckpointPages` | 1000 pages | SQLite's existing default, made explicit. |
| `journalSizeLimitBytes` | 4 MiB (4,194,304) | Caps retained WAL/journal bytes after checkpoint/write. |
| `checkpointWriteThreshold` | 256 mutations | Triggers a non-blocking checkpoint for bulk incremental writes. |

`rebuildAll` always attempts a checkpoint after its transaction, including when
the rebuild is a no-op, so a previously pinned WAL is reclaimed on the next
nightly rebuild. Other write paths attempt a checkpoint when they reach the
threshold or observe a WAL larger than `journalSizeLimitBytes`.

Checkpoints are intentionally non-blocking: the driver temporarily sets
`PRAGMA busy_timeout=0`, runs `PRAGMA wal_checkpoint(TRUNCATE)`, and restores the
normal timeout. With no competing reader/writer the WAL truncates immediately;
under contention SQLite returns `busy=1` immediately and the operation
continues. `journal_size_limit` bounds retained bytes on a later successful
checkpoint/write. No checkpoint adds a blocking wait to the UI thread.

## Contention and cleanup

- Opening or initializing an existing index only deletes `derived.sqlite`,
  `-wal`, and `-shm` when SQLite proves corruption (`SQLITE_CORRUPT` or
  `SQLITE_NOTADB`) and the connection has been closed. `SQLITE_BUSY`,
  `SQLITE_LOCKED`, permission, I/O, and other failures propagate without
  unlinking any file.
- The FTS5 capability probe creates a virtual table in SQLite's `temp` schema,
  so opening an existing index does not take a main-database write lock just to
  probe FTS5.
- The worker surfaces SQLite contention errors instead of falling back to a
  possibly stale/empty Level 3 index. The next request retries opening SQLite.
  Non-contention SQLite failures keep the existing Level 3 fallback behavior.
- Concurrent readers are normal in WAL mode. They remain on their snapshot and
  are never blocked by index writes; a pinned reader can prevent physical WAL
  truncation until its snapshot closes.

## Reduced write amplification

- SQLite `rebuildAll` reconciles desired rows against existing rows inside one
  transaction: unchanged nodes, passages, FTS rows, node states, watermarks, and
  vectors produce no writes; changed rows are upserted; rows absent from the
  desired rebuild are deleted; derived course states are cleared when present.
  This replaces unconditional table wipes and full reinsertion on every nightly
  rebuild while preserving final state and counts.
- `syncIncremental`, `upsertNodeStateDelta`, and `upsertVectors` compare
  persisted values before updating. Unchanged inputs still return the same
  input/processed counts, but do not append WAL frames. In-memory BM25/vector
  cache invalidation happens only when a persisted value actually changed.
- Level 3 (`fallback-driver.ts`) skips unchanged `fallback-index.json` writes,
  returns without rewriting the state file for no-op syncs/state deltas, and
  skips generational vector-bin rewrites when every supplied vector already
  matches the current bin bytes and metadata. A no-op `rebuildAll` leaves both
  the state file and current `vectors.<gen>.bin` untouched.

## Synthetic WAL measurements

Measured on isolated temporary fixtures (synthetic text only, no live data or
model calls; Node v26.14.0, default `node:sqlite` WAL):

Small fixture: 24 synthetic nodes, 24 passages, 48 vectors; SQLite DB 155,648
bytes.

| Operation | WAL size after operation |
| --- | --- |
| Initial rebuild, then 5 identical rebuilds | 0 bytes each (5/5) |
| 4 successive single-record changed rebuilds | 0 bytes each (4/4) |
| Unchanged `syncIncremental` | 0 bytes |
| One changed incremental node | 20,632 bytes |
| Repeating that same changed sync | 20,632 bytes (no growth) |
| Changed rebuild under an open reader snapshot #1 / #2 | 41,232 / 74,192 bytes |
| Next rebuild after reader commits/closes | 0 bytes |

Large fixture: 900 synthetic passages, SQLite DB 8,589,312 bytes. Changing all
900 passages while a reader holds a snapshot produced an 8,520,192-byte WAL
(above the 4 MiB retention limit), as expected while the reader pins frames.
After the reader released, the next small write ran the non-blocking checkpoint
and left a 0-byte WAL inside the retention limit.

Normal WAL reuse is a steady/bounded file across repeated uncontended rebuilds
and zero growth for unchanged inputs. Frames may legitimately append while a
reader pins a snapshot; the defect this phase removes is destructive busy
cleanup, unbounded growth across uncontended nightly rebuilds, and unnecessary
rewrites of unchanged derived rows.

## Documented limits

- WAL can exceed `journalSizeLimitBytes` while a reader holds an old snapshot or
  while a write transaction is active. The limit applies at checkpoint/write,
  not as a hard transaction-size cap. Reclamation happens on the next qualifying
  checkpoint/write or normal close of the last connection.
- A lock held beyond the 250 ms busy timeout rejects that operation. The worker
  retries opening on a later request, and writes can be retried by existing
  callers; no lock timeout causes file deletion.
- Rebuild reconciliation reads current derived rows and compares vector BLOBs,
  so its comparison cost is proportional to the existing derived index. Changed
  rows still write normally; unchanged rows do not.
- Level 3 changed rebuilds remain generational and rewrite the vector file; only
  provably identical no-op rebuilds/vector upserts avoid that rewrite.
- `synchronous=NORMAL` and SQLite WAL semantics are unchanged; this is derived
  index storage, not durable authoritative history.

## Regression coverage

- `tests/derived-index-storage.test.ts` covers repeated rebuild WAL reuse and
  no-op write suppression, reader contention and WAL reclamation, large bulk
  journal retention, persistent/transient busy without unlinking DB/WAL, worker
  contention retry, corruption recovery, Level 3 no-op writes, and cross-level
  rebuild/removal/incremental parity.
- `tests/derived-index.test.ts` continues to cover the three driver levels,
  corruption recovery, lock-free reads, Stage-1 cap, packaged worker layout,
  and `LlamaEmbedClient`.
