# Courses long-list scrolling (2026-12-11)

Status: **implemented** (P1–P5) — see the phase log.

Owner confirmation: the ugly scrolling is in **Courses** (`/courses`). The rest
follows the recommended design from the investigation.

## Problem (measured, not guessed)

The Courses/drills/code workspaces assumed a flex parent, but `AppShell`'s page
host is a block (`components/file-path-drop-zone.tsx:42-46` renders
`<main class="relative isolate min-w-0 flex-1">` with `display:block`). Their
roots (`courses-workspace.tsx:613`, `drills-workspace.tsx:388`,
`code-workspace.tsx:312`) use `flex min-h-0 flex-1 flex-col`, so `flex-1` is
inert and the **document** grows instead of the inner content region:

| Measured on the desktop profile (88 chapters / 22 modules) | Value |
| --- | --- |
| viewport | 1440×900 |
| `documentElement.scrollHeight` | 7,120px |
| inner `overflow-y-auto` | client 7,060 = scroll 7,060 (inert) |
| TopBar `top` after 2,400px scroll | −2,400px (scrolled away) |
| left `aside` | 6,819px (203px of content, grid stretch) |

Injecting `height:100dvh; overflow:hidden` on the workspace root (no file edit)
produced: document 900, inner scroller 840/7,060, TopBar `top: 0` after
scrolling — the fix direction is proven.

Secondary findings: flat module headers carry no position context; a flat
`position:sticky` on them pins every header for the whole `<ol>` and overlaps
(two headers measured at the same offset), so grouping needs a per-module
wrapper; expanding Materialize opens the editor below the fold and the success
notice lands at the top of the page.

## Decisions

- **P1** — restore the viewport-height scroll contract on all three workspaces
  with `h-dvh` (the pattern `home`, `chat`, `graph` and plugin views already
  use). Rejected the shell-level `flex` fix: it changes the flex context of
  every page and contradicts per-page scroll ownership.
- **P2** — render chapters per module (`groupChapters`) with a sticky module
  header constrained to its own group. Keep every group expanded by default (no
  collapse-all), keep the existing test ids and collapse state.
- **P3** — sticky course rail at `lg` (`self-start` + capped height + its own
  scroll with `overscroll-contain`), and reset the chapter scroller to the top
  when the selected course changes (otherwise a switch lands mid-list).
- **P4** — expansion anchors itself (`scrollIntoView({block:"nearest"})` + focus
  the textarea) and materialization feedback is rendered in the chapter row
  (`role="status"` / `role="alert"`), not in the off-screen top banner.
- **Out of scope** — `components/harness/curriculum-manager-drawer.tsx` is not
  mounted in production (only tests render it); leave it untouched. No
  virtualization at 88–200 rows; no new dependencies; no data/API changes.

## Phases

- [x] **P1 — viewport scroll contract**: `h-dvh` on the three workspace roots;
      structural test; architecture note.
- [x] **P2 — sticky module headers**: per-group render, sticky header, scroll
      margins, collapse-state cleanup; tests.
- [x] **P3 — sticky course rail + switch reset**: rail sticky at `lg`, scroller
      ref + reset, test.
- [x] **P4 — expansion anchor + row feedback**: scroll/focus, inline result
      feedback, tests.
- [x] **P5 — final verification + docs**.

## Phase log

- **P1** — `courses-workspace.tsx`, `drills-workspace.tsx`, `code-workspace.tsx`
  roots now `flex h-dvh min-h-0 flex-col` (the `home`/`chat`/`graph` pattern).
  `tests/render-editorial-overhaul.test.tsx` pins root height, the `TopBar` as
  first child, and the sibling `overflow-y-auto` scroller for all three.
  `docs/architecture.md` gains "Page shell and scroll ownership".
- **P2** — `courses-workspace.tsx` renders `groupChapters()` per module
  (`renderChapterRow` extracted), sticky header scoped to its `<section>`,
  `scroll-mt-16` on rows; collapsing a module clears a hidden expanded editor.
  The scroller's vertical padding moved onto the inner content so the header
  pins at the scrollport edge. Tests pin the sticky header and its group scope.
- **P3** — `selectCourse()` resets the content scroller to the top; the rail is
  `lg:sticky lg:top-6 lg:self-start` with a bounded, `overscroll-contain`
  scroll. Test pins the rail classes and the reset call.
- **P4** — expanding Materialize scrolls the editor into view and focuses its
  textarea (`block:"nearest"`); success (`role="status"`) and failure
  (`role="alert"`) render in the chapter row, and failure keeps the editor open
  for a retry. The now-dead top notice banner was removed. Collapsing a module
  clears a hidden editor and its feedback. Tests cover success and failure.
- **P5** — `npm run build` passed; full suite 6036 tests (6032 pass, 4
  skipped, 0 fail); typecheck and lint clean. Manual DOM verification against the
  built app with a copy of the desktop profile (88 chapters / 22 modules):
  document 900px at 1440×900, content scroller 840/7,060, TopBar `top: 0` after
  scrolling, exactly one module header pinned per scroll position, rail stuck at
  `top: 24px` (height 219) and returned to the top on a course click (3000 → 0),
  the last chapter's materialize editor fully in view (659–840) with its
  textarea focused, and 390×844 still one document-height (844) scroller.

## Local install (2026-12-11)

Rebuilt and replaced the installed AppImage through the documented flow
(`docs/local-linux-install.md`): `npm run build`, `node scripts/build-server.mjs`,
`node scripts/smoke-server.mjs --electron` (passed, including the derived-index
materialize), `npx electron-builder --linux --x64 --publish never`. Copied
`dist/LearnHarness-0.8.0-x86_64.AppImage` to
`~/Applications/LearnHarness-0.8.0-x86_64.AppImage` (sha256 `77a77f7d…`); the
extracted payload carries `ws-materialize-feedback-` and `lg:sticky` and no
longer carries the removed `courses-notice` banner. The desktop entry at the
same path needs no change; a running instance must be quit and relaunched.

## Verification

| Check | Result |
| --- | --- |
| `npx tsx --test tests/render-editorial-overhaul.test.tsx` | 14/14 pass |
| `npm run typecheck` | pass (exit 0) |
| `npm run lint` | pass (exit 0) |
| `npm run build` | pass (exit 0) |
| full suite (`tsx --test tests/*.test.ts tests/*.test.tsx`) | 6036 tests, 6032 pass, 4 skipped, 0 fail |
| manual 1440×900 | document 900; scroller 840/7,060; TopBar 0; one pinned module header; rail `top 24`, height 219 |
| manual 390×844 | document 844; scroller 774/32,063; rail not sticky (static) as designed |
| manual materialize (last chapter) | editor 659–840 inside the 840px scrollport; textarea focused |
| manual course switch | content scroller 3000 → 0 |
