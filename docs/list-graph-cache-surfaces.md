# Session-list and graph-read cache surfaces

These bounded, process-local caches avoid re-reading unchanged synthetic chat
records and graph ledgers on hot read paths. They never replace durable
history, never persist derived state, and revalidate on every read.

## Chat list summaries

- `ChatStore.listChats(projectMessages?)` shares a 512-entry summary-only cache
  for both authoritative and projected reads. `getChat` stays a full fresh read.
- A projected callback receives a lazy record view built from the cached
  summary. Returning `record.messages` unchanged (the normal native-pose path)
  needs no transcript read. Touching the transcript or a non-summary field falls
  back to a fresh full read and invokes the callback on the real record, so live
  native pose failures and custom projections remain exact.
- Validation uses path plus high-resolution file identity/timestamps
  (`dev`, `ino`, `size`, `mtimeNs`, `ctimeNs`, `birthtimeNs`). Rename/delete/
  edit/corrupt/data-directory changes invalidate. Existing entries are kept
  during large sequential scans instead of thrashing the cache.
- Cached summaries omit transcripts, plan trees, turns, extraction logs, image
  snapshots, side chats, and native resume references.

## Graph costs

- `listChatCostInputs()` (exported from `src/store/chats.ts` and the server
  barrel) returns validated `{id, title, updatedAt, extractions}` rows for
  `graphCosts()` without calling `getChat` for every session.
- Its compact cost cache is bounded by 512 entries and 8 MiB. It caches empty
  extraction logs as negative entries and rejects oversized entries.

## Graph provenance, counts, and source inventory

- `graphSnapshot(deps, sourceNames?, options?)` accepts an optional
  revision-validated `graph` from server callers. Provenance labels resolve
  through `listChats()` summaries instead of opening full transcripts; fake
  summaries with a missing title retain the old `getChat` fallback.
- `graphDerivationRevision()` and `cachedDerivedGraph()` in
  `src/server/graph.ts` cache one detached derived graph keyed by the node/chain
  ledger and format-stamp identity. `graphView()` and `graphCounts()` share it.
- `sourceDirectory.read()` caches node-line provenance ids and source records by
  node/source/format file revision, and reads nodes only (never chains). Chat
  inventory still comes from validated chat summaries.

## Focused regressions

- `tests/chat-projected-list-cache.test.ts`
- `tests/chat-summary-read-performance.test.ts`
- `tests/graph-summary-cache.test.ts`
