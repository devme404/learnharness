# Courses batch materialization and chapter progress

Status: in progress (owner-approved plan, 2026-12-18)

## Decisions

- **Batch selection (O1):** per-row checkboxes plus Shift-click range selection over the selected course's `order`. Only chapters eligible for materialization (`materializationStatus !== "materialized" || nodeIds.length === 0`) are selectable/run. Already materialized chapters with concepts inside a range are skipped with a visible status. Completed chapters remain hidden by default but are selectable when shown.
- **Source text (O2):** each selected chapter uses its own `keyPoints` rendered as `- point` lines (same prefill as the single-chapter editor). A chapter with no source text fails the batch before any model call.
- **Extraction mode (O3):** the batch command always uses the LLM extractor (no `deterministic: true`). The single-chapter panel keeps its existing checkbox/default. Model setup is checked before the batch starts.
- **Failure policy (O4):** any failure (missing source, HTTP error, stale revalidation, maintenance single-flight conflict) stops the batch immediately. The failing chapter gets an error; remaining chapters stay pending/selected for retry after the issue is fixed. The failed chapter is not silently skipped.
- **Progress semantics (O5):** derived progress only; never auto-write `completedAt` or `currentChapterId`. `readyToMarkDone` means every chapter node has personal demonstration (`derived_once` or `multiply_grounded`), no node has an active misconception, and the chapter has at least one node. `externally_covered` counts as coverage but not personal demonstration. Existing manual Mark done / Complete & Next actions remain the write path.
- **Display scope (O6):** Courses outline chapter rows only; no Today or learning-summary schema change.
- **Batch lifetime (O7):** client-driven strictly sequential calls to the existing `POST /api/maintenance` per chapter; no server batch job.
- **Materials tab (O8):** unchanged; single-chapter passage extraction stays as-is.

## Acceptance criteria

- A selected range runs chapters strictly in ascending `order`, one request in flight at a time.
- Every request body targets `kind: "chapter_materialize"` and omits `deterministic`; each chapter uses its own keyPoints-derived source text.
- Any failure stops the batch immediately and preserves the remaining selection.
- Single-chapter materialization feedback reports the real `addedNodeIds` count.
- Course chapter rows show derived progress for materialized chapters; "Ready to mark done" never writes completion by itself.
- Existing manual completion, lecture coverage, stale materialization, Graph CI and chapter-state contracts remain intact.

## Phases

- [x] Phase 0 — decisions recorded (above).
- [x] Phase 1 — range selection + serial LLM materialization UI; fix `addedNodeIds` feedback count (tests: render-editorial-overhaul batch suite).
- [x] Phase 2 — pure `deriveChapterProgress`, read-only `/api/curriculum/progress`, Courses progress UI (tests: chapter-progress + chapter-progress-api + Courses workspace progress row).
- [ ] Phase 3 — verification, docs update, commit.

## Verification

Focused tests, `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`.
