# Dtudy guide

Dtudy is the local-first fork of LearnHarness focused on long-term course study.
The fork app version is `0.9.3`, aligned with the integrated LearnHarness `0.9.3`
upstream runtime. See [Syncing upstream LearnHarness](upstream-sync.md) for merge
and version policy.

## Today, sessions, and evidence

- The Today desk opens with **Continue** when an unfinished session is waiting
  for you on an unanswered check or an active problem, deduplicating **Continue**
  against **In progress**. Otherwise it shows the first queue item as **Up
  next**, followed by the rest of the agenda. The learning summary exports the
  same choice as `nextAction`: `continue` from the same real
  pending-question/problem signals, otherwise `activity` for the first queue
  item carrying an opaque activity reference.
- Today folds budget, extend, lecture history, next-chapter, and continuation
  controls by default. Automatic chapter preparation runs via the server-side
  event watcher, and Today reads preparation status via
  `GET /api/chapter-preparation`.
- `dtudy://continue` is a revalidation link, not a saved session id. Dtudy
  re-checks its current Today Continue candidate and opens that existing session
  with the normal resume flow; when no candidate remains it returns to Today
  and creates nothing.
- Planned minutes on the agenda, hero, daily budget, and time-allocation bar are
  estimates. They are not measured study time, and Dtudy does not log study
  durations. **Last active** is a timestamp and not a time-on-task total. The
  Today daily budget rail shows planned minutes against available time and
  labels the raw budget separately from clipped availability; the
  time-allocation bar scales against available time. When confirmed slots or
  time limits clip availability, it explains the cap or zero-gap day instead of
  calling a zero plan fully planned, labels an explicit zero budget by its
  source or blackout, and stays visible once the queue loads even
  with no agenda items. The published summary keeps the raw daily budget in
  `budgetMinutes`, the clipped available amount in `availableMinutes`, and the
  budget source in `budgetAssumption`. The rail's budget editor edits the
  persistent term default and today-only override independently, each
  clearable (0 is a real value); clearing returns to the term default or the
  180-minute fallback, and saving refreshes the queue, forecasts and published
  summary.
- **Whole-course diagnostic** lives under **Courses → Knowledge** and works in
  batches. It includes an extra chapter probe (outline-only chapters can be
  probed before their graph exists), **Mixed cross-chapter practice** to choose
  a method without a hint, **Retest delayed errors** for high-confidence misses
  after at least 24 hours, and learning outcome stats. Advancing alone earns no
  assessment credit. The method-choice statistic uses identifiable practice
  outcomes as a proxy. Active diagnostic batches and due delayed retests are
  surfaced lightly on Today, and completed diagnostic session banners offer
  inline next-batch continuation. **Model effectiveness** lives under
  **Settings → Agent → Diagnostics**.
- Recent independent solutions let the teacher skip repeated explanations.
  Reading summaries provide clues for follow-up. Replaying mastery ignores
  those summaries and old mechanical drill scores while keeping the original
  records. Quick drill checks fixed choices by ID. Free answers need the
  configured model. Retry an uncertain or unavailable grade without a penalty.
- Automatic micro repairs start no earlier than the next learning day and
  use 1, 3 and 7 day intervals until an independent pass. Repairs and Today
  cards share up to 20% of available minutes. The cap drops to 10% for a
  forecast at risk or an overdue or upcoming milestone within seven days.
- Enable **Flashcards** in core plugin settings. In session evidence, edit
  and confirm a missed check or key condition to save it. Today offers due
  cards within the remaining time and excludes targets already in repair.
  Open the plugin library for additional voluntary review.
- Confirmed slots keep course ownership on Today: a course-specific slot admits
  only that course, general slots are free for any course, and conflicting or
  invalid/unknown course designations are never opened to another course. When
  Personal System follow is enabled, an invalid or unknown designation stays in
  follow mode and blocks its interval rather than falling back to unlimited
  autonomous scheduling; an unavailable Personal System or disabled follow
  leaves Dtudy's standalone scheduling independent.
- The right rail collects planned budget and energy pacing, milestone forecasts,
  due reviews, dated work due in the next seven days plus overdue items, and
  code-defense status. The dated window is not a calendar week. Schedule triage
  appears for a minute deficit or an at-risk milestone. An incomplete forecast
  links to schedule negotiation.
- In a session, a resume cue points back to a pending question or problem when
  its dock is collapsed, obscured, or scrolled out of view. **Session evidence**
  summarizes submitted graded checks and links directly to confident misses.
- Confidence calibration appears on graded quiz answers and in the finish
  summary. Only native graded quiz submissions count. Ask/explain answers,
  dismissed or ungraded records, plugin questions, and pending calls are ignored.
  "I don't know" counts as a missed check without inventing a confidence value.
- **Finish session** is a streamlined single-step save with an optional recall
  summary; the summary step is skipped when a recall summary was already
  submitted in Studio. Finishing never marks a chapter done.

## Practice rotation, budgets, and skipped answers

- Daily rotation advances each course's earliest uncovered chapter in chapter
  order. Graph prerequisites still gate dependent concepts, and skipped
  chapters or deferred nodes stay retired without starving later chapters.
  Each course's warm-ups, new teaching, probes, and practice/reviews run in one
  continuous block. Extra practice remains optional.
- The Today queue, probes, and repairs share the available daily minutes after
  confirmed slots and limits clip the raw budget. Automatic chapter-level
  external probes group a chapter's eligible gaps into one integrated no-hint
  problem, are ordered by chapter, and share an aggregate cap of 20% of
  available minutes; already-started probes stay reserved. Micro repairs keep
  their own 20% cap, dropping to 10% for deadline risk.
- Whole-course diagnostic also offers a voluntary **Extra chapter probe**:
  pick a chapter and start an independent one-problem check over its existing
  gaps. It is outside the automatic probe cap and is unavailable when the
  chapter has no gaps yet (outline-only chapters included).
- After **Skip problem**, **Undo** restores the problem only before the next
  learner input; it appends a retraction and leaves the original record intact.
  Once ordinary text has been sent after the skip, **Recover skipped answer**
  previews the skipped problem and submitted text (including in completed
  sessions after reload). Confirming creates a linked practice session for
  normal grading without changing the original session.

## Chapters, lecture coverage, and schedules

Chapter state comes from separate stored facts. Sessions do not set it.

- **Done** is personal completion. Chapters automatically mark done
  (`completionSource: "auto"`) and advance `currentChapterId` when all
  non-supporting, non-deferred, active chapter nodes are personally demonstrated
  with no active misconceptions. Manual **Mark done** / **Complete & Next** still
  work. **Undo** reverses chapter completion and restores the chapter to the
  outline, recording `autoCompletionDismissedAt` so background sync pauses
  automatic completion for that chapter.
- **Lecture covered** means a lecture check-in was confirmed. **Confirm covered**
  records coverage and prompts a coverage probe without marking the chapter done
  or proving mastery. **Follow lecture** records classroom attendance only and
  keeps the chapter scheduled and studied normally (no external grounding or
  `external_sync`, including on later materialization). **Not covered** hides
  the prompt for today only and clears an earlier coverage/follow choice.
  **Keep for later** records nothing and leaves the prompt pending. Prior
  confirm/follow choices and today's dismissals remain editable through
  `lectureChoices`, and changing a confirmed chapter to follow or not-covered
  neutralizes its old `external_sync` in effective planning while keeping raw
  history, true answers and personal completion intact.
- **Concepts ready**, **Outline**, and **Skipped** reflect concept materialization
  and outline state. Course filters use these states without changing completion.
- Each materialized chapter row also shows derived evidence progress
  (`demonstrated/total`, lecture-only nodes, active misconceptions) from the
  same course-scoped replay as Today. **Ready to mark done** appears only when
  every chapter node is personally demonstrated and no misconception is active;
  it is advisory and never writes completion. Lecture-only coverage is tracked
  separately and does not count as personal demonstration.
- The Courses outline supports selecting a contiguous chapter range
  (checkbox plus Shift-click) and running LLM chapter materialization serially
  in `order`. Each chapter uses its own key points as source text; batch mode
  never uses the deterministic parser, and any failure stops the batch
  immediately so later chapters wait for a retry. A materialized chapter with
  new outline points can be selected to extract the pending content.
- Open **Revise outline → Improve Outline** to prepare a suggestion from the
  existing goal, outline, progress and weak concepts. Preview the exact
  context, then copy it or explicitly request an AI suggestion with the Strong
  model. Materials and recent course sessions are individually selected and
  excluded by default. Refine the candidate before applying it. Stable chapter
  identity comments keep progress through renames and moves.
- **Outline versions** saves structural changes locally, compares any two
  versions and previews a safe restore. Later chapters with learning or active
  references are kept. Existing completion and knowledge evidence remain in
  place. Changed key points on previously studied chapters can show a new
  content gap. Expand those chapters to extract the pending concepts before
  relying on prior evidence for the updated outline.
- The current chapter pointer is explicit. Advances and pointer writes guard
  against a stale page overwriting a moved pointer. The finish handoff re-reads
  the outline.
- Schedule proposals and deferrals are per course. Triage-only operations use
  stable ids, so applying the same proposal is idempotent. A shared concept
  deferred in one course remains eligible through another active course that has
  not deferred it. It is blocked only where every eligible course defers it.
  Unbound nodes with no course attribution fall back to being blocked when
  deferred anywhere. Deferrals are scheduling choices and do not record
  learning.

## Evolving courses

- Existing and newly created courses start in fixed mode. Open a course's
  **Research** tab and select **Enable evolving course** to manage research
  alongside the outline. The current chapters become the stable foundation.
  Update this selection to determine which chapters can receive incremental
  research findings. **Switch to fixed course** keeps the research profile for
  later resumption.
- Add research topics, edit their scope, and pause or resume them. Collect open
  research questions, record findings when resolving them, and reopen them when
  needed. Set stage goals with optional target dates and mark them achieved as
  your research progresses.
- In **Materials inbox**, add a source reference or paste local notes. Sources
  and notes stay in the local profile. Organize selected findings into one key
  point per line to make a material ready for integration.
- Select **Integrate**, choose a new research chapter or extend a non-foundation
  chapter, and **Preview changes**. The preview lists added key points and
  identifies existing learning. **Apply to outline** saves the incremental
  revision. Open the chapter and use the established concept extraction flow to
  incorporate its new content into the knowledge graph. Prior learning evidence
  remains attached to its original chapter and concepts.
- Set a **Daily research limit** in Research progress (20 minutes by default,
  0 to disable). Today recommends bounded sessions on actionable questions,
  topics, checkpoints, materials and weak or missing knowledge. Ordinary study,
  conditional follow-on work, time constraints and deadline risks take priority.
  The Research section on Today shows the limits, reserved time and reasons
  when research has no eligible time. Edit the budget or review the schedule
  from there to manage available time.
  The Time allocation chart distinguishes reserved research from ordinary ready
  study, and continues to show used minutes when the daily budget is exhausted.
- Select **Start research** when a recommendation fits. The session counts
  against its launch learning day once and can be continued later. Its opening
  draft is ready to review before sending. Planned minutes are a budget for
  recommendations and starts. Use your own stopping point in the conversation.
- Research progress shows continuing work, completed sessions and concrete
  outcomes. After finishing a session, **Record feedback** and review the
  suggested outline points. **Prepare outline suggestion** creates a local
  inbox item for further editing and preview. Apply it explicitly when ready.

## Shell, appearance, and workspace ergonomics

- **Single-purpose sidebar and responsive drawer**: Today, Courses, Code, and
  Chat routes render `SessionsPanel` directly in the main sidebar rather than
  duplicating course or repository lists beside page-local rails, while Graph
  and Drills mount their respective context panels. Sidebar open/collapsed state
  persists across both `localStorage` and the `lh_sidebar_open` cookie so SSR
  first paint matches without layout shift. In plain browsers below `928px`, the
  sidebar collapses to the icon rail and opens as a modal overlay drawer
  (`role="dialog"`, `aria-modal="true"`, Escape-aware via the interaction layer
  stack).
- **Design System v2 and typography**: Warm Paper (light) and Warm Charcoal
  (dark) meet WCAG AA contrast (`>= 4.5:1`) across canvas, surface, and elevated
  cards for all semantic inks (including tertiary ink and Warm Paper `error` /
  `warning`). Transcript width defaults to the `740px` (`46rem`) reading axis
  and scales smoothly via **Settings → Appearance** from `46rem` to `120rem` or
  explicit **Full** (`null`, uncapped). Custom reading fonts retain the OS CJK
  fallback chain. `scripts/check-ui-tokens.mjs` guards Dtudy surfaces,
  `components/ui`, and appearance/theme settings.
- **Workspace navigation and keyboard ergonomics**: `/courses?tab=new` (and
  legacy `?tab=import`) opens course creation directly; `/graph?course=<id>`
  renders a removable course-filter badge in both Canvas and Table views; Drills
  supports `A–Z` multiple-choice selection alongside `1–5` confidence; App
  Router fallback routes (`not-found`, `error`, `global-error`, `loading`) share
  the v2 theme tokens; and Settings sections and the Command Palette dialog load
  lazily on demand.

## Local version, updates, and data

- The fork keeps the LearnHarness desktop `appId` and existing `LearnHarness`
  profile directory while integrating upstream runtime changes. The user-visible
  desktop product name is `Dtudy`, with icons generated from `dtudy.jpeg`.
  Fork builds are local, disable the upstream auto-updater, and add `dtudy://`
  links (including `dtudy://continue`). The README download and release links
  point to upstream LearnHarness. See
  [Local Linux build and install](local-linux-install.md) and
  [Development](development.md).
- The repository ships without real learner, account, or provider data. Chats,
  graphs, and settings live in the local learning-data root, and saved keys live
  in the auth file. Session content sent to a configured model provider reaches
  that provider. Preview and test fixtures are synthetic. For safe local work,
  use throwaway `LH_DATA_DIR` and `LH_AUTH_FILE` paths as described in
  [Safe local work](development.md#safe-local-work). Do not commit credentials,
  `.env` files, or personal learning records.

## Local development, tests, and preview

```sh
npm ci
npm run plugins:setup
npm run dev          # normally http://localhost:3000
npm run desktop:dev  # Next dev + Electron
npm run build        # stage core plugins, then production/standalone build
npm start            # serve the production build
```

Run the documented checks in [Development](development.md). Tests use a preloaded
throwaway data root and injected engines, fixtures, and fake transports. They need
no paid model or real sign-in. Run a focused test file with the same preload:

```sh
NODE_ENV=test node_modules/.bin/tsx --import "$PWD/tests/setup/isolated-data.ts" \
  --test --test-concurrency=1 tests/name.test.ts
```

For a browser preview, first run `npm run build`, then:

```sh
node scripts/preview-dtudy.mjs --interact --out /tmp/dtudy-preview
```

The harness reuses an existing `.next` build and does not build, start a dev
server, attach to a live app, or contact providers or network services. It needs
POSIX process groups and a local Chromium at `/usr/bin/chromium`, `CHROME_PATH`,
or `--chrome <path>`. The script starts its own isolated loopback server with
throwaway `HOME`/XDG/`LH_DATA_DIR`/`LH_AUTH_FILE` profiles and synthetic populated
and empty-first-run fixtures. It writes Today, Courses, in-progress chat, New
Session, and Graph screenshots at 1440x900 and 1024x768 into the `--out`
directory. `--interact` also drives browser clicks and typing on the populated
fixture. Screenshots are written even on failure. The script exits non-zero on
overflow, page or console errors, failed or blocked requests, or fixture or
interaction failures.
