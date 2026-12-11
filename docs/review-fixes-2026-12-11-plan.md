# Review fixes (2026-12-11)

Status: **implemented** (P1–P4) — see the phase log.

Source: the independent code review of this session's work (worker packaging +
syllabus grouping + Editorial Instrument redesign). The whole-project sample
confirmed four findings; this plan is the fix record for them. Nothing here
changes a product decision taken earlier — each fix either restores a documented
invariant or removes a second, divergent implementation of an existing rule.

## F1 — `/api/graph` readiness must come from the scheduler, not a local copy

**Problem.** `graphView()` (`src/server/graph.ts`) computed `isOuterFringe` with
a local predicate (unseen **and** every premise of the union grounded, else the
node is in an active course). The queue uses `computeOuterFringe()`
(`src/core/scheduler/outer-fringe.ts`), which skips deferred nodes
(`triage_defer_nodes`), `dormant`/`shadow_retired` policies, applies the course
lifecycle gate, chapter eligibility, tombstone chains and SCC folding, and admits
a node when **any** incoming argument chain is satisfied (OR). The two disagreed,
so the graph's "Ready to learn" / "Ready" badges could contradict Today's Queue.

**Decision.** Extract a pure `buildNodeTelemetry()` in `src/server/graph.ts` and
derive `isOuterFringe` from `computeOuterFringe()` with the same inputs the queue
passes (`scopedNodes`, stored `chains`, replayed `states`, curriculum
`courses`/`chapters`/`deferredNodeIdsByCourse`, tombstones). Keep the existing
ledger replay as the state source — that is already the queue's source, and the
derived index is async while `graphView()` is sync; switching sources is a
separate change. `courseId` stays a display attribute (first chapter/course that
mentions the node).

**Acceptance.** A deferred, dormant, retired or archived-course node is never
reported ready; a node with one satisfied OR-chain is ready; a node whose
premises are all unseen is not; grounded nodes keep retrievability telemetry.

## F2 — `groupChapters()` must preserve `order`

**Problem.** `byTitle` merged a later same-labelled module run into the earlier
group and appended its chapters there, so `Module A → Module B → Module A`
rendered `A1, A3, B2` while `order` (and target dates) said `A1, B2, A3` —
contradicting the function's own docstring and the grouping plan's "timeline
matches `order`" claim.

**Decision.** Merge only **adjacent** chapters that share a label; a label that
returns after a different module opens a new group at its own document position.

**Acceptance.** Non-contiguous module labels produce separate groups in document
order; the flattened timeline equals the `order` sequence; adjacent runs still
group and ungrouped chapters stay in place.

## F3 — graph telemetry must not fail silently

**Problem.** A blanket `catch` returned the snapshot without telemetry and
without any signal. Any real failure (corrupt curriculum record, replay bug,
contract change) silently disabled the memory/frontier lenses.

**Decision.** Keep the snapshot fallback (the graph is still usable) but log one
`console.warn` naming the error message. Narrowing to mock-only behaviour is not
possible because the same module serves the real store.

**Acceptance.** A throwing store still returns the snapshot, and the failure is
visible in the server log.

## F4 — reusing a term must apply the supplied window

**Problem.** With a matching `termId`, `startDate`/`endDate` from the body drove
chapter target-date distribution, but `const term = existingTerm ?? …` left the
stored term window untouched: chapters could fall outside the term, and the term
card disagreed with the chapter dates. `docs/getting-started.md` already tells
the learner a re-import "keeps the term … you pass in".

**Decision.** When the request supplies dates and the term exists, write them
onto that term (and replace it in `terms`), so the term and its chapters are
derived from the same window. Also reject unparseable `startDate`/`endDate` with
400 instead of silently falling back to "now". New-term behaviour is unchanged.

**Acceptance.** Re-import with `termId` + dates updates the term and spreads
chapter dates across the new window; invalid dates are rejected; the no-`termId`
path is unchanged.

## Constraints

- No schema changes; `nodeTelemetry` remains optional on `GraphSnapshot`.
- Keep commits atomic per finding area; do not touch unrelated working-tree
  changes (tree was clean at start).
- Docs stay accurate: this plan + `docs/architecture.md` (graph read) and
  `docs/getting-started.md` only if their statements change.

## Phases

- [x] **P1 — Graph readiness parity (F1 + F3)**: pure `buildNodeTelemetry()`,
      scheduler-derived `isOuterFringe`, logged fallback, unit tests.
- [x] **P2 — Module grouping order (F2)**: adjacent-run grouping, parser/model
      tests.
- [x] **P3 — Import term window (F4)**: term update + date validation, route
      tests.
- [x] **P4 — Final verification**: full suite, typecheck, lint, docs.

## Phase log

- **P1** — `src/server/graph.ts`: `buildNodeTelemetry()` (pure, exported) calls
  `computeOuterFringe()` with the queue's inputs; `graphView()` delegates to it
  and warns on fallback. Tests: `tests/graph-telemetry.test.ts` (7 cases:
  root, OR-chain, AND-blocked, deferred, dormant/retired, archived course,
  grounded-node memory).
- **P2** — `src/core/curriculum/model.ts`: adjacency-only merging; keys gain a
  `#<occurrence>` suffix. Tests: repeated-label document order in the parser
  and in `groupChapters`/`buildChapterTimeline`.
- **P3** — `app/api/curriculum/import-syllabus/route.ts`: a reused term takes
  the effective window (and is replaced in `terms`), and unparseable
  `startDate`/`endDate` return 400. Tests: reused-term window + persistence and
  the 400 case.
- **P4** — `docs/architecture.md` records that graph readiness comes from the
  queue's solver; final suite/typecheck/lint recorded below. The one suite
  failure is the documented environmental night-tick (llama.cpp `cudaMalloc
  failed: out of memory`, GPU already held); every other test passes.

## Verification

| Check | Result |
| --- | --- |
| `npx tsx --test tests/graph-telemetry.test.ts` | 7/7 pass |
| `npx tsx --test tests/graph.test.ts` | 31/31 pass |
| `npx tsx --test tests/syllabus-outline.test.ts` | 14/14 pass |
| `npx tsx --test tests/render-editorial-overhaul.test.tsx tests/render-curriculum-maintenance.test.tsx` | 17/17 pass |
| `npm run typecheck` | pass (exit 0) |
| `npm run lint` | pass (exit 0) |
| full suite (`tsx --test tests/*.test.ts tests/*.test.tsx`) | 6032 tests, 6027 pass, 1 pre-existing environmental failure, 4 skipped |
| failing case | `wave5-apis.test.ts` night tick: llama.cpp `cudaMalloc failed: out of memory` (documented in `syllabus-chapter-grouping-plan.md`); passes when the GPU is free |
