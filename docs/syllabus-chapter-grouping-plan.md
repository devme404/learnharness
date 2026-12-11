# Syllabus chapter grouping (L0 module → natural chapter)

Status: **implemented** (see the phase log at the end). Owner decisions were taken
in session on 2026-12-10; this file is the persisted plan and its verification
record.

## Problem

A syllabus with two heading levels (`##` module/chapter labels, `###` numbered
topics with bullet sub-points) was imported as one flat list: the deterministic
parser in `app/api/curriculum/import-syllabus/route.ts` matched
`/^#{1,3}\s+(.+?)\s*#*$/` and kept only the title text, so

- module headings (`前置模块 …`, `第十一章 · 真空中的静电场`) became schedulable
  chapters with no content,
- the numbered topic headings became siblings of those module headings,
- the bullet outline under every topic was dropped,
- target dates were spread evenly across the *module* headings too.

`NaturalChapter` (`src/core/contracts/curriculum.ts`) is flat by design: it has no
parent id, and `sourceRange.sectionPath` is only a search seed for L1
materialization. Both chapter lists (`components/workspace/courses-workspace.tsx`,
`components/harness/curriculum-manager-drawer.tsx`) therefore render a flat list.

## Decisions (owner)

1. **Option B** — add module grouping to the chapter model and render two levels;
   the module label is *not* a schedulable unit.
2. **Re-import** the existing course instead of migrating the flat record.
3. **Store the bullet outline** on each chapter so L1 materialization can be
   seeded from the syllabus.

## Design

- `NaturalChapter.groupTitle?: string` — module label; `NaturalChapter.keyPoints?:
  string[]` — the syllabus bullets, in order.
- `src/core/curriculum/syllabus-outline.ts` — pure `parseSyllabusOutline()`:
  - Collect headings (levels 1–6), non-heading structural markers
    (`Chapter N`, `第N章`, `N.`) and bullets in document order.
  - **Shallowest heading level becomes the module level** when a document has two
    or more heading levels; every other structural entry is a natural chapter.
    A module heading with no chapter under it is demoted back to a chapter, so
    single-line documents keep the old flat behavior.
  - Bullets attach to the most recent chapter as `keyPoints` (deduped).
  - Single-level documents (existing tests, simple outlines) stay flat: no
    `groupTitle`, exactly as before.
  - Duplicate titles are dropped per `(groupTitle, title)` key, merging key
    points into the first occurrence.
- Import route keeps date distribution/milestone/term handling unchanged; it only
  consumes the parser and copies `groupTitle` / `keyPoints` onto the chapters.
- `src/core/curriculum/model.ts` — `groupChapters()` groups an ordered chapter
  list by `groupTitle` (ungrouped chapters stay in place as their own group) and
  `buildChapterTimeline()` flattens groups into render entries with a collapse
  predicate, so both UIs share one ordering rule. Only **adjacent** chapters
  sharing a label merge: a label that returns after another module opens a new
  group (keyed `group:<title>#<occurrence>`), so the timeline never reorders
  `order`. (Fixed 2026-12-11 — the first cut merged non-adjacent runs, see
  `review-fixes-2026-12-11-plan.md` F2.)
- Both chapter lists render a collapsible module header (expanded by default,
  `aria-expanded`) and keep the existing per-chapter rows untouched.
- Expanding "Materialize" prefills the source textarea with the stored
  `keyPoints` bullets, and labels the prefill.
- L1 materialization search seeds include `groupTitle` (module vocabulary helps
  "search before create").
- `sourceRange.sectionPath` is deliberately **not** written: it requires a real
  `sourceId`, and a synthetic id would pollute node/chain provenance.

## Out of scope / open

- Date policy: the re-import reused the existing term window
  (`2026-12-10 → 2027-03-10`) and the existing `Final-term Exam (2027-01-08)`
  milestone. Owner decisions on 2026-12-10: **back-planning chapters from the
  exam date is deferred** (chapter `targetDate`s keep the imported even spread),
  and the term `endDate` was moved to the exam date (`2027-01-08`) — so chapters
  scheduled after the term end are expected until a back-plan or re-import
  happens.
- PDF syllabi lose their markdown heading markers during text extraction, so the
  two-level parse applies to Markdown/plain-text uploads and pasted outlines.
- The rebuilt AppImage (`dist/LearnHarness-0.8.0-x86_64.AppImage`, installed to
  `~/Applications`) carries the grouped UI; a running instance keeps the old
  build until it is quit and relaunched.

## Phases

- [x] **P1 — Core model + pure parser**: contract fields, `syllabus-outline.ts`,
      `groupChapters`/`buildChapterTimeline`, core barrel exports, parser and
      grouping unit tests, groupTitle search seed in chapter materialization.
- [x] **P2 — Import route**: use the parser; persist `groupTitle`/`keyPoints`;
      route tests for the two-level document and for single-level back-compat.
- [x] **P3 — UI**: collapsible module groups + key-point prefill in Courses
      workspace and Curriculum drawer; render/interaction tests.
- [x] **P4 — Re-import** `PHY1262` in the desktop data dir (backup first,
      script-driven through the real route).
- [x] **P5 — Docs + final verification** (`npm test`, `typecheck`, `lint`,
      `build`).

## Phase log

- **P1** — `src/core/contracts/curriculum.ts` (+`groupTitle`, `keyPoints`);
  new `src/core/curriculum/syllabus-outline.ts`; `groupChapters` /
  `buildChapterTimeline` in `src/core/curriculum/model.ts`; barrel exports;
  `buildSearchQueries` seeds `groupTitle`. Tests:
  `tests/syllabus-outline.test.ts`.
- **P2** — `app/api/curriculum/import-syllabus/route.ts` delegates to the parser;
  `tests/syllabus-outline.test.ts` covers the route end-to-end for a two-level
  document; `tests/wave5-apis.test.ts` and
  `tests/wave6-reading-syllabus-projects.test.ts` keep the single-level
  expectations green.
- **P3** — `components/workspace/courses-workspace.tsx` and
  `components/harness/curriculum-manager-drawer.tsx` render collapsible module
  groups and prefill the materialize source from `keyPoints`;
  `tests/render-editorial-overhaul.test.tsx` and
  `tests/render-curriculum-maintenance.test.tsx` assert grouping and prefill.
- **P4** — backed up `~/.config/LearnHarness/data/curriculum/courses.json` to
  `courses.json.bak-2026-12-10` and re-imported `PHY1262` through the route with
  the pasted outline: **66 chapters in 11 modules**, 275 key points (no chapter
  without one), module headings gone from the schedulable list, `order` 1–66
  sequential, dates `2026-12-10 → 2027-03-10`, the `Final-term Exam`
  (2027-01-08) milestone preserved, and nothing materialized yet.
- **P5** — docs: `docs/getting-started.md` (syllabus import section) and the
  local fork progress log; verification results in the section below.
- **P6 (data only)** — owner set the `PHY1262` term `endDate` to the exam date
  (`2027-01-08`) in the desktop profile (`terms.json.bak-2026-12-10` kept);
  chapter target dates were left untouched because back-planning is deferred.
- **P7 (packaging)** — rebuilt the desktop payload: `npm run build`,
  `node scripts/build-server.mjs`, `node scripts/smoke-server.mjs --electron`
  (boot + API smoke passed), `npx electron-builder --linux --x64 --publish never`.
  AppImage/deb regenerated and the AppImage installed to
  `~/Applications/LearnHarness-0.8.0-x86_64.AppImage` (sha256 `3b3da7b…`); the
  payload was checked for `groupTitle` / `keyPoints` / the new prefill string.

## Verification

| Check | Result |
| --- | --- |
| `npx tsx --test tests/syllabus-outline.test.ts` | 10/10 pass |
| `tests/wave5-apis.test.ts` (syllabus case) | pass |
| `tests/wave6-reading-syllabus-projects.test.ts` | 3/3 pass |
| `tests/render-editorial-overhaul.test.tsx` | 10/10 pass |
| `tests/render-curriculum-maintenance.test.tsx` | 7/7 pass |
| `npm test` (full suite) | see the note below |
| `npm run typecheck` | pass |
| `npm run lint` | pass |
| Re-imported desktop data | 66 chapters / 11 modules / 275 key points, none empty |

`npm test` note: the only failing case is the pre-existing
`wave5-apis.test.ts` night-tick assertion — it starts a managed `llama-server`
with `-ngl all` while the desktop llama.cpp server already holds the GPU
(`cudaMalloc failed: out of memory`), so the test times out waiting for health.
It fails the same way on the untouched tree and is unrelated to this change.
