# Architecture

LearnHarness is a Next.js application with an Electron desktop host. The server owns agent runs, conversation records, background work, and filesystem persistence; the browser projects those records into a lesson/practice UI and knowledge graph.

This reference describes the [repository source](README.md#about-these-docs). See [Development](development.md) for commands and [the teaching theory](teaching-methodology.md) for pedagogical intent.

## Code boundaries

| Area          | Responsibility / starting points                                                                                      |
| ------------- | --------------------------------------------------------------------------------------------------------------------- |
| `app/`        | Pages and HTTP transport; `api/chat/route.ts`, `api/chats/`                                                           |
| `components/` | Browser state and presentation; `session-core.ts`, `chat.tsx`, `graph-view.tsx`                                       |
| `src/server/` | Composition, admission, liveness, HTTP-facing services; `chat-handler.ts`, `jobs.ts`, `stores.ts`                     |
| `src/agent/`  | Agent construction, tools, provider streams, workers; `teacher-agent.ts`, `models.ts`, `tools.ts`, `subagents/`       |
| `src/core/`   | Contracts, record/view projections, domain algorithms; `input-events.ts`, `native-messages.ts`, `view.ts`, `graph.ts` |
| `src/store/`  | Filesystem adapters for chats, jobs, graph, settings, and credentials                                                 |
| `electron/`   | Desktop launch, navigation/permission guards, credential transport, browser helper, updater                           |

[`eslint.config.mjs`](../eslint.config.mjs) restricts shell imports into `src/` to the core/server barrels, prevents core imports from IO layers, and prevents agents importing server/store adapters. Dependencies arrive through injected contexts/ports. These rules are not a proof of pure core, one composition root, or one writer per store: some core modules are Node-bound and excluded from the browser barrel; server modules can import adapters. Scripts, Electron, and tests are outside these zones.

## Page shell and scroll ownership

`AppShell` pins the app to the viewport (`components/sidebar.tsx` renders `flex h-dvh`) and each page owns its own scroll surface. Page roots declare `h-dvh` and keep the shared `TopBar` outside the scrolling region, so only the content scrolls and the window drag band plus course/module context never scroll away. The page host (`components/file-path-drop-zone.tsx`) is a block-level `<main>`, not a flex column: a root that relies on `flex-1` alone grows the document instead of establishing a scroller (the 2026-12-11 long-syllabus fix; `courses`, `drills` and `code` all had it). Long grouped lists render per module with a sticky header scoped to its group, and the course rail sticks at `lg` with its own bounded, overscroll-contained scroll.

## Conversations and turns

A **conversation** is a durable `ChatRecord` with native `LhMessage[]`, settings, optional plan, and usage logs. Missing `kind` means teaching; `practice` selects the practitioner. An **engine** is the resolved Pi model, stream function, and thinking level. An application **turn** constructs a fresh native Pi `Agent` from saved history; it can make several model calls and execute tools. It is not an HTTP connection or a single generation.

```mermaid
flowchart LR
    INPUT[Browser input] --> POST[POST /api/chat]
    POST --> SAVE[Validate and save input]
    SAVE --> RUN[Server-owned Agent run]
    RECORD[ChatRecord] --> RUN
    RUN --> ENGINE[PiEngine]
    RUN --> TOOLS[Tools and background dispatch]
    RUN --> SETTLE[Save output and usage]
    SETTLE --> RECORD
    RUN --> STREAM[Replay and live event stream]
    STREAM --> VIEW[SessionModel → projectView → UI]
```

[`chat-handler.ts`](../src/server/chat-handler.ts) resolves readiness, waits for compaction, re-reads durable truth, and claims per-chat liveness. A competing turn gets **409**. Accepted input is saved before inference; subscription automatic inputs can instead remain staged until dispatch admission. The HTTP response acknowledges admission, while `GET /api/chats/:id/stream` carries replay/live events and a terminal state.

Revoking a saved session binding fences host-initiated background work at dispatch and reply consumption; user-initiated teacher, probe, practice and side-question turns keep their existing admission and in-flight behavior, and each automatic continuation must pass saved-binding admission again. On Antigravity, a learner steer written into a running automatic turn makes the joined native turn foreground; [untagged output can overlap](antigravity-acp.md#2-exact-runtime-behavior).

The stored record has two projections:

- [`toLlmMessages`](../src/core/native-messages.ts) strips app metadata, flattens model-facing markers, applies the active compaction cut, and repairs eligible interrupted tool pairs at the provider boundary.
- [`projectView`](../src/core/view.ts) derives UI messages, question/problem docks, and artifacts. It is not the stored format or provider wire.

Pi seeds the system prompt/tools at construction; that synthetic system message is not persisted. New turns therefore get current instructions. The app does not use the AI SDK's client-transcript replacement or `addToolOutput` loop.

Settlement persists new native messages, plan snapshots, and usage, including partial output on abort. Failed input writes refuse inference; failed reply writes are surfaced before the terminal and do not masquerade as successful empty turns. Cleanup releases liveness. A memory-only failure notice can inform reattaching views without fabricating saved transcript content.

### Session scope

Every scoped conversation has one immutable upper bound derived by the pure
[`core/session-scope.ts`](../src/core/session-scope.ts) module and composed by
[`server/session-scope.ts`](../src/server/session-scope.ts). New records persist
`learningContext.source` (`material` | `chapter` | `nodes` | `course`),
canonical tombstone-resolved `targetNodeIds`, a short `goal`, and the verified
material snapshot when applicable. Client names/statements are never trusted:
the creation route canonicalizes from the live graph, rejects unknown,
out-of-range, oversized or mutually incompatible material + node picks before
creating a record, and seeds chapter sessions from chapter nodes while material
sessions carry only the selected passage (never chapter key points).

The per-turn dynamic prompt states the goal, allowed material/nodes, current
step and return condition; compaction receives the same scope block. The
binding cannot be edited by model output. A direct same-course, one-hop,
unmastered, non-supporting prerequisite may appear as a read-only aid (at most
one; never for material sessions), and cross-subject comparison is limited to
content the learner supplied in that turn with a visible **另开会话** entry.
Legacy records recover only from their explicit course/chapter binding or the
original `graph-context` marker; a legacy course-only record without either is
readable but graph reads/writes are closed and it asks the learner to restart
from the current course. A deleted course/chapter or a changed/unavailable
material snapshot keeps the old transcript and passage readable without
attaching the session to a new range or writing new graph evidence.

Graph tools, practice targets/chains, file reads, job/subagent dispatch and
plugin tools all receive the same server-assembled scope. Material and
restricted sessions lose generic file/search/subagent/plugin/graph tools
entirely; bound sessions filter prober/teacher candidates, anchors,
misconception history, pagination and page output before model serialization.
Practice `target` and `targetChainId` outside the scoped node/chain set are
rejected; the DAG-CAT hint has no pickless whole-graph fallback, and the
practice allocator never defaults to `activeNodes[0]`. Continue (`findResumableSession`)
only resumes the newest unfinished chapter-scoped teach session; material and
focused-node sessions are not taken over by chapter Continue.

### Reading summaries and course-scoped replay

`POST /api/reading/summarize` accepts either a standalone target or a `chatId`.
With a `chatId` the service first loads the persisted record and resolves its
immutable scope: an unknown chat is `404`, a restricted/stale legacy scope or a
scope changed while the summary was evaluated is `409`, and course/chapter
parameters can only confirm or narrow the persisted binding. Explicit node ids
are canonicalized together, resolve tombstones before deduplication, and must
all exist and remain inside the session/chapter; one invalid id rejects the
whole batch. A chapter without explicit targets contributes only the
intersection with the session's targets. Without a chat, a chapter contributes
its effective nodes, a course requires explicit member nodes, and a bare node
batch writes course-less evidence.

The evaluator receives only the approved propositions, with other courses
stripped from shared nodes. Only its per-target events are written, inside the
ledger lock after re-reading the chat, scope and proposition definitions; a
missing per-target result writes nothing and emits no success notification.
Model-supplied course ids are never used.

Today Queue, the direct-prerequisite helper and external-sync coverage replay
each course's own events through its bound/chapter node set and filtered
cross-scope edges. A shared node never lends one course's mastery to another;
a missing per-course state is unseen, never a fallback to the global map.

### Streaming and recovery

[`pi/ui-stream.ts`](../src/server/pi/ui-stream.ts) emits native agent events. Partial-message updates replace a slot; they are not accumulated text deltas. Replay retains settled events and the latest in-flight updates, with coalesced live fan-out. Tool IDs are uniquified against history so persistence, answer routing, and provider context agree.

Disconnecting a browser detaches a view, not the agent. Explicit abort is separate. [`session-core.ts`](../components/session-core.ts) owns reattachment, bounded 409 recovery, and adoption of canonical state. A `session-kind-unavailable` refusal is not turn contention: the page shows the server's read-only reason rather than retrying. An availability read cannot overwrite a newer applied read. If a read that started after the POST has already been applied, the page reads again to resolve the conflicting statuses. Otherwise the refusal makes the page read-only and fences earlier reads: if one is still pending and could otherwise apply, one fresh read decides whether to restore the page. A failed refresh leaves the read-only notice in place. When a saved plugin kind is unavailable, the transcript and side history stay readable, drafts stay in place, and already-running work can still be stopped. New model work, including retries and side questions, is blocked. Any submission still being prepared is canceled and needs a fresh learner action. When the matching kind returns, the page checks the current saved transcript for a continuation it already owes. The chat page sends the projected transcript, job statuses, and model display seed as JSON text and the client decodes it before mounting the session. That gives append reads and settlement the same transcript prefix as GET JSON, even for long tool output with unpaired surrogates, without a refetch before attaching to a running turn. One recovery attachment is allowed after premature EOF/read failure; repeated transport failure shows an error.

Question drafts survive optimistic unmount in memory. Uncertain submissions reconcile the saved record and running state before resending, scoped to the same question occurrence. Provider-response retry is explicit: it preserves failed attempts on disk while omitting the eligible failed tail from temporary model context. It is not mount-time replay or automatic retry of arbitrary failures. A teacher, prober, or practice model response that stops at the output limit with neither nonblank text nor tool calls is treated as a failed response, preserving its content and usage while exposing the existing error and Retry behavior. Partial text and truncated tool-call recovery retain their existing behavior.

The transcript decides spacing at each seam, inside and between message groups; cards own their internal padding. Space between entries is half a reading line within a run and a full line when changing kind. Saved thoughts from while reading are their own learner entry before the question card, not part of its padding. A plain rule ends a run of tutor prose before the next visible non-prose entry, including learner passages. Nothing draws a rule into prose or after the last entry. Planning, Teaching, and History compacted supply their own seams: both rule styles occupy three reading lines, including the space above and below. Source anchors contribute no spacing. Overwide formulas scroll inside their own display or inline math box (including attached punctuation) rather than widening the transcript. When the chat pane is narrow, the composer and transcript share their left and right insets, including the symmetric native scrollbar allowance. The side rail centers its 24px controls in the right margin (within the column padding if capped), stopping short of the native scrollbar when necessary. The full-height rail stacks actions upward from the bottom of the segment's last visible tutor prose, or its card if there is no prose. A dock-only question keeps a zero-height anchor. A lone action is direct; when multiple buttons no longer fit the entry's height, one action menu replaces the stack without changing the layout. Optimistic and empty live Thinking, Evaluating, and Compacting context get the same spacing as reasoning with text and share the animated working label. Blank Markdown, these temporary working cues, and live-only traces that disappear on acknowledgement cannot commit a rule. If a lasting sibling does commit one, it sits above the temporary traces so their removal cannot move it. Consecutive visible reasoning shares one disclosure across provider step markers; visible tool calls, prose, cards, and native side-segment or phase boundaries end the run. The same disclosure stays mounted as the next thought streams and when the matching saved reply replaces the live transcript. Mid-turn record reads can absorb write-ahead input, including a practice dismissal’s host-generated conclude and acknowledgement even after preflight compaction, and leading steers. They leave the first saved generated assistant step and the rest of that turn to full settlement. An open Thinking disclosure stays open when streaming ends. Keeping the disclosure mounted does not carry over live plugin action IDs. Only the active Markdown part gets incomplete-syntax repair.

Transcript disclosures share a right-to-down chevron and a muted trigger that brightens on hover or keyboard focus. Expanded agent thinking, ordinary tool payloads, and centered retry and compaction notes use the same quieter ink. Tool arguments remain visible in the collapsed row. Default tool calls show their existing input and output in separate, accessibly named code wells. Both wells fit the wider payload up to the tool row's width cap and scroll independently with the sidebar's overlay scrollbar. Errors stay visibly labeled. Thinking and tool disclosures keep their own open state and keyboard behavior. Workers use a quiet left-aligned line with their current progress inline; available briefs open in place. Research and PDF failure briefs use full-card spacing, while the compact completion lines stay in the work run. Planning, Teaching, and History compacted use the same dotted cut.

Dismissed questions use the same question card but start collapsed. The posed prompt, details and choices open in place without an answer, confidence or verdict; a quiz can still show its tucked explanation. For native free-form answers, the learner rail marks the answer as the learner's own words, with no quote marks or thinking toggle. Answered Recall and Explain questions tuck the committed reference under Answer, using the same presentation, **Why explanations** starting state, and Mod+Y toggle as multiple-choice Why.

### Side questions

Each explanation and its associated question share one durable side conversation in teaching and practice sessions. A quiet speech-bubble entry in message history or **Ask** on selected text opens that conversation in a movable floating window, with an optional side dock ([`side-thread.tsx`](../components/side-thread.tsx), [`use-side-thread.ts`](../components/use-side-thread.ts)). Closing detaches the conversation view; saved exchanges remain reopenable. The companion never silently changes conversations as the session advances; **Go to current step →** optionally opens that step's separate history, preserving docking and per-thread drafts. Older conversations remain usable and receive the latest visible lesson on each request. Pin/Unpin switches between floating and docked presentation. Both use the theme background: opaque when docked, 50% opaque with 18px backdrop blur when floating. The input uses the main composer's opaque card surface. All four edges and all four corners resize the floating panel; opposite edges stay anchored, with the default 416px width as the preferred minimum and smaller viewports taking precedence. Chosen dimensions survive conversation switches while floating; the dock shares the full-height, learner-resizable right panel with plugins, beside the whole main column including its chrome. Hide/Show keeps mounted dock entries and drafts. The session's layout remembers the Side Question's exact thread and segment, whether docked or floating, and its preferred frame when floating. On return or restart, the host reconstructs the companion from the session's own side-conversation records (or its exact valid blank thread). Restoration does not take focus, claim the main composer's Escape, revive a text selection, or change the last explicit Pin/Unpin preference. A restored floating frame is clamped to the viewport without overwriting its saved geometry. A confirmed missing reference is forgotten; a failed read does not prove absence. Pin/Unpin moves the saved opening between placements, and X forgets the opening without deleting saved exchanges. Desktop frames that cannot fit both ordinary column minima (including any native window-controls clearance) temporarily hide the companion without changing the learner's visibility choice; it restores when room returns, and revealing while cramped requests a wider desktop window. Width is remembered per view as a host layout preference; temporary frame clamping does not replace it. Views without their own width use the previous shared width if available, otherwise the existing 22rem default. The floating panel clears only the macOS traffic-light corner, sharing the native gutter dimensions and zoom truth; ordinary browser placement is unchanged. Learner messages are right-aligned bubbles capped at 70% width; helper replies remain unboxed. The inline microphone uses the existing recorder with an explicit side-draft destination: the shortcut follows side-composer focus, a recording keeps its starting destination, and closing finishes it into that saved draft. Three compact bars sample the recorder's existing RMS signal locally while recording; they do not animate in silence or rerender the main chat. Enter on side controls stays inside the companion, including while docked. Main dictation retains its separate input claim and main submission never waits for side recording. Selected passages retain their original native message and exact-text selector as canonical citation metadata, independently of the thread's segment head. **Cite** is separate: it inserts an atomic quotation chip into the last-focused main composer or thinking field, and expands that quotation when the input is sent to the model.

A side answer is **not an application turn**. [`server/side-chat.ts`](../src/server/side-chat.ts) owns one tool-less streamed call per conversation on the session's selected model, with model/key readiness checks but no main-turn liveness, so a check, active problem, or running main turn does not block it. The helper receives a text reconstruction of the learner-visible lesson as a quoted document, not internal tool traffic or a compaction summary ([`core/side-chat.ts`](../src/core/side-chat.ts)). Open checks and active problems omit answer keys, explanations and committed solutions; question options use the learner's deterministic shuffled order. The helper receives its own thread once, separately from the lesson. Its fixed side-only brevity fragment follows the shared voice/accuracy/formatting appendix, favoring the smallest useful answer—normally one or two short sentences—rather than a mini-lesson. Closing detaches the view; Stop keeps the partial reply. Accepted usage is recorded in `turns` under the side answer's id. Changes announce on `side-chats-changed`; routes live under `app/api/chats/[id]/side-chats/`.

`ChatRecord.sideChats` holds live UI history. At main-turn start and before each subsequent internal model call, the server gathers new raw exchanges from **all** conversations, including older steps, and appends attributed custom `side-question` entries without changing earlier native history. Internal updates use the SDK's next-turn preparation hook, with normal message lifecycle events after tool results. The first call and admission-recovery calls get fresh cargo through the SDK's initial steering poll. Neither path interrupts an active call or schedules an extra teacher response. They persist with that running turn, using its existing settlement/failure contract. The pre-turn compaction trigger includes prospective side exchanges, but summarizes only already-saved history—not those new exchanges. The final SDK request hook checks the actual context after prepared references and queued steering have joined, on initial and internal calls, against the selected model's input budget (with the output reserve bounded by its maximum output; an unknown window uses the configured budget). Oversized new exchanges stay pending, with no delivery watermark: an actionable local failed response preserves the main input and completed tools for Retry or a larger model. No internal compaction, automatic extra teacher call, silent dropping, or summarization of the new exchanges occurs. A local refusal restores unadmitted automatic input without authorization recovery; its error remains visible. Its settle-time compaction kick is skipped so Retry remains available, and that Retry may cross only compaction performed by its own preflight gate—not earlier compaction or intervening input. Silent idle/parked dismissals record only the dismissal; they cannot pre-publish unchecked side exchanges into compaction history. Live replies contribute only their currently available text; a later request appends the remaining suffix and terminal status, never the already-recorded prefix. Non-prefix corrections are explicitly attributed as updated wording rather than silently replacing earlier text. The main input remains write-ahead; raw side exchanges are already durable in `sideChats`. Tentative reference entries pass final request validation and, for subscriptions, the existing dispatch admission gate. Only admitted entries publish with the running turn's settlement; refusal withdraws only unadmitted transient references, not learner steers, completed tools, earlier admitted entries, or raw history. Those immutable entries hold the delivery watermarks, which survive restart and compaction; unadmitted requests and failed saves cannot consume new exchanges. An interrupted ephemeral run is reported once if its published partial has no surviving reply. Sibling questions defer delivery until all native results are adjacent. Main requests never wait for a helper, and helper settlement never writes main-context entries on its own. Native model projection renders updates as user-role reference, not tutor replies; the shared fragment explains provenance and continuations. Updates are available to teacher/practice context and compaction, but not treated as new learner submissions by extraction or continuation logic. Chat-record version 3 adds persisted session-scope metadata while remaining readable from unstamped/v1/v2 records; legacy development snapshot entries remain unchanged and seed the new delivery ledger.

## Teaching and practice

[`teacher-agent.ts`](../src/agent/teacher-agent.ts) and the [tool registry](../src/agent/tools.ts) compose different agents over the same teaching history:

| Agent        | Interaction                                            | Other tools                                                      |
| ------------ | ------------------------------------------------------ | ---------------------------------------------------------------- |
| Prober       | `probe` or `recall`, `ask_user_question`, `probe_done` | Read-only files, research/PDF dispatch; gated graph readers      |
| Teacher      | `quiz` or `explain`, `ask_user_question`, `plan_init`  | Read-only files, research/PDF/demo/visual dispatch; `show_image` |
| Practitioner | `problem`, `conclude`                                  | Read-only files, research/PDF dispatch; `show_image`; gated graph readers |

Mechanic choices, settings toggles, and readiness affect availability. Practice side tools are composed separately from teaching toggles. Claude-family agents can receive `send_to_user`. Argument healing precedes semantic validation; invalid calls return errors the model can correct.

Question tools validate and execute server-side, returning a synthetic terminating placeholder. It stops a clean question pose, including mixed tool batches, but is not saved. The actual learner answer becomes the call's result later. The browser shuffles options and grades select questions; free recall exposes the committed answer for model judgment. Sibling pending questions are answered without inference until the last is resolved.

A matching successful `probe_done` result ends the prober's turn, selects the teacher and queues a fresh-agent handoff (subject to the existing wake gates). This holds even when another tool call in the same batch fails. A bare/refused call does not. The concluded tool batch is not an owed client continuation: the queued handoff owns the next planning turn. If a restart loses that queue, the chat's jobs read or an already-owed idle wake restores a missing handoff from the trailing concluded batch (no later learner answer or handoff), using the same marker ID and wake gates. Other pending deliveries share that wake after the recovered handoff. Planning begins at that seam; displayed teaching begins at the first node-tagged `quiz`/`explain`, not `plan_init`. The plan is a validated Mermaid DAG, replaceable through `plan_init`. Current/visited positions derive from tagged calls, not grades. Waiting for the learner's natural reply to the plan is prompt doctrine, not an acceptance transaction.

A Plan pinned in the right panel is remembered for its session. The host restores it directly into a tab from that session's current Plan source, without opening a cover, taking focus, or changing the saved tab selection or visibility. Layout stores the pin, not a second copy of the diagram. A confirmed missing Plan source removes the pin. Unpin returns the live diagram to a page cover; neither that cover nor a closed Plan is restored on the next visit. When the learner explicitly opens a Plan with no saved placement in the session, it uses their last Pin/Unpin choice, even from another session. The Plan and dockable registered plugin windows remember those choices the same way, separately from saved page layouts. When docking is unavailable, the Plan opens as a cover without changing the remembered choice.

**Session structure** is a teaching-session tab in the right panel. It reads the same transcript, with the same phase cuts and learner-answer seams, rather than introducing a stored outline. Headings, question poses, learner messages, and playable demos link to their exact transcript occurrences. Only an explicit built-in grade shows right or wrong; arbitrary plugin grading and judgments written into later prose are not interpreted as verdicts. The opening learner message appears above Probing, which otherwise shows only question cards. In Teaching, entries keep transcript order under each recorded visit to a Plan node. Each Plan box jumps to that visit’s first teaching passage, or its question if no passage has arrived yet. The outline draws an arrow only for a direct, forward Plan edge between adjacent visits. Untaught nodes remain in Plan, and entries without a known node remain visible without a Plan box. The footer independently filters headings, subheadings, learner messages, tutor prose, questions, and demos, with main headings, learner messages, and questions enabled initially. The per-session right-panel layout remembers whether the tab is open or hidden; Structure’s content and filters aren’t written to session files.

Practice uses the same turn/persistence/recovery path, not a separate problem-set service. [`tools/practice.ts`](../src/agent/tools/practice.ts) commits a statement and solution with `problem`; `conclude` records the outcome and reveals that solution. A turn-scoped gate enforces one active problem. The post-conclusion pause is doctrine, not a terminating `conclude` result. Next adds an explicit marker. Practice outcomes are session evidence, not graph mastery; ordinary practice settlement skips extraction. New Q4 Parsons poses are validated at admission: `parsonsItems` must have unique non-empty ids/texts, at least two non-distractor steps, an explicit unique non-negative integer `orderIndex` on every required step, and the required steps supplied in shuffled order rather than solution order; malformed poses return corrective guidance to the agent. Saved legacy problems without explicit indices still display and evaluate safely using authored order. The native practice dock places the Parsons editor inside the same measured statement scroll/fold region: primary submit/Enter sends the order, exclusions, optional thinking and attachments through the existing thinking preparation pipeline, while a secondary thinking-only action preserves the ordering draft. Busy, stale and duplicate submissions are guarded, drafts survive rerenders/folding/failure/Skip-Undo and reset across problem changes, practice grading appears only after acceptance, closed-book exams hide it, and the learner/model message never contains a grading verdict.

All three conversation agents receive a bounded, course-scoped **recent evidence** note built from the same saved-session evidence projection as `query_sessions` (current transcript for free sessions; same-course teaching/practice sessions for course-bound sessions). It keeps recent attempts, reasoning excerpts, hint/outcome metadata and high-confidence misses, never raw unrelated transcripts or other courses, and tells the agent to diagnose first, skip redundant explanations and reskinned exercises after an independent solution, test assumptions/transfer/method selection instead of merely harder math, stop once evidence is sufficient, and challenge a confident claim once. The next-problem marker carries the same requirements; no new store or scheduler state is introduced by this note.

### Session completion, probing fast lane, and pace

A finished session carries `ChatRecord.completedAt`; absent means in progress. `POST /api/chats/:id/complete` silently settles a dangling question or problem, stamps the timestamp without reordering the sidebar, and hands a Teach session's tail to extraction. When the learner supplies a recall summary, the existing evaluator records `section_summary` evidence only for the session's scoped targets; clicking Finish without one writes no synthetic `session_complete` demonstration. Manual chapter completion remains a separate learner action. Evidence writes from questions/practice require an actually evaluated target inside the fixed scope; out-of-scope attributions and chains are skipped, FIRe propagation stays inside scope, and duplicate sync is idempotent by event key. `DELETE` on the same route reopens by clearing the stamp; the transcript and ledgers stay. A running turn refuses either direction with 409. A new learner submission clears the stamp, and a completed session shows no pending docks.

`POST /api/chats/:id/skip-probe` is the learner's lane out of probing. It applies only to Teach sessions and never while a turn runs (400/409), and is idempotent once `probe_done` exists. It silently answers a dangling probe or plugin question, writes the schema-valid synthetic `probe_done` pair, ensures provider history starts from a user turn, clears a completion stamp, and queues the same probe→teach handoff a real `probe_done` fires. The prober budget is one or two questions, with handoff available immediately.

Teaching pace is `agent.teachingPace` (`concise` | `standard` | `deep`, factory default `standard`) with an optional per-session `ChatSettings.teachingPace` override. The Teacher turn gets a `[Teaching Pace: …]` dynamic note; it changes explanation chunking and check frequency, not the method or question standards.

**Session memory.** Settings → Agent → Tools → **Session tools** controls both `query_sessions` (one read-only SQLite `SELECT` per call) and `grep_sessions` (regex or literal excerpts) through `agent.tools.query_sessions`, on when unset. The tools are defaults for main prober, teacher and practice turns, including plugin session kinds; neither is a plugin API. A plugin kind can remove either tool through its phase tool delta but cannot override the learner's Off setting. The shared prompt guidance requires both tools; an ordered plugin prompt must also name the segment explicitly. Only saved native teaching and practice sessions are searchable. Retrieved excerpts can be saved as ordinary tool results; switching off stops new searches and queries, not replay of already-saved results.

[`session-evidence.ts`](../src/core/session-evidence.ts) projects saved records in original order into `sessions`, `events` and `side_messages`; pose links use native positions within a session. It reads through compaction without replaying summaries, raw tool results, private commitments or duplicated side deliveries. [`session-query/`](../src/server/session-query/) rebuilds an in-memory SQLite projection for a query or scans the same projected text and displayed labels for a grep. Both use a disposable, time- and memory-bounded child. Grep is in source order, not relevance order, and returns SQL row coordinates. There is no output spill, index file, background backfill or graph write. Results distinguish skipped records from output truncation; neither an absent row nor a past outcome establishes current mastery.

[Prompt composition](../src/agent/prompts/README.md) and [tool-content display recovery](tool-content-recovery.md) have separate references. Plugins can add bounded question/problem types without replacing builtins; see [Trusted local plugins](#trusted-local-plugins-api-v1).

## Background work

Research, PDF, demo, and visual tools persist jobs, acknowledge dispatch, and start independent workers through [`subagents/runner.ts`](../src/agent/subagents/runner.ts). Demos are checked using the browser helper; visuals use render-and-inspect loops. PDF/SVG rendering is native; demo execution uses Electron's browser service with system Chrome fallback. Ordinary figure SVGs receive the same two render-only repairs as their display (a missing root namespace and HTML `&nbsp;`), then rasterize only with resvg. Annotation inputs remain strict. Saved SVGs/downloads are not rewritten. Native SVG parsing/rendering failures go to the visual-maker's existing revision/failure handling, never a browser fallback; unsupported content silently ignored by resvg is not rescued by another engine.

Opening a demo's transcript card runs the demo in its own right-panel tab without replacing other tabs. **Show inline** moves it into the transcript; **Pin to side** moves it back. The panel gives the demo a scrollable viewport above the invert and download footer, while inline demos size to their content and leave scrolling to the transcript. With state-preserving DOM moves (including desktop), simulation state survives the move; other browsers may restart the iframe. Hiding the panel or switching tabs keeps demos mounted. During delivery replay, an already-running demo can remain mounted briefly without supplying a transcript row or row action to plugins.

The session remembers open demo tabs with the other right-panel layout preferences. On return, a tab is restored only from its saved demo steer and starts a fresh iframe; no simulation state is saved. Closing a tab forgets it. A demo left inline returns as a transcript card. A confirmed missing demo source drops its saved tab intent.

Worker completion and session delivery are separate. The worker saves its outcome and pending-delivery metadata before queueing a marker. [`server/jobs.ts`](../src/server/jobs.ts) delivers by steering a live agent at a native boundary or waking an idle, eligible session. Pending questions, pause, consent, or admission races can hold delivery. Only computing workers are abortable.

A marker in the **saved conversation** acknowledges delivery—not HTTP acceptance or visibility in a stream. A bound plugin session can receive a job result or END notice only under the worker's original session registration. With no valid original authority, the app discards the pending notice without changing the saved outcome or a marker already in the conversation. END still stops the worker locally. Restart restores known pending notices for native sessions and can admit fresh computation for unfinished builtin workers. Plugin jobs recover their canonical task outcomes without replaying plugin code or reacquiring authority for bound delivery. Legacy terminal jobs without delivery metadata are not guessed into replay. Deleting a session discards its obligations.

A dispatch card shows the outcome from its exact tool call’s saved return first, including failed results, learner aborts, and recovery/delivery failures. Without a saved return it uses the job record: only a known running job spins. When neither source knows, the card shows “Status unavailable.” The session page reads job statuses for the first paint without running recovery, and the jobs feed refreshes them on mount and job events. The saved return line itself renders independently.

This is single-process coordination over JSON files, not a transactional queue or exactly-once provider execution. In-memory composer steers do not have the same durability as job delivery.

### Derived index worker

[`store/derived-index/index.ts`](../src/store/derived-index/index.ts) runs every index query in a `node:worker_threads` worker loaded from its TypeScript source on disk. The worker has to live in a `"type": "module"` scope: the bundler's `new URL(..., import.meta.url)` asset lands under `.next/`, whose generated package.json is CommonJS, and that asset copy carries none of the worker's imports — Node then rejects it with `Cannot use import statement outside a module` (2026-12-11). The resolver prefers `<cwd>/src/store/derived-index/worker.ts`; `outputFileTracingIncludes` in next.config.ts ships the worker's source closure into the standalone payload, `build-server.mjs` refuses a payload without it, and `smoke-server.mjs` imports a syllabus and materializes a chapter over HTTP so a dead worker fails the packaging gate.

### Shared worker-request admission

One process-global FIFO gate limits background **model request streams**, releasing each permit when the request ends, before tools or child waits—not after a whole agent finishes. Settings → Agent → Models → **Concurrent worker requests** (`agent.workerRequestConcurrency`) defaults to **8**, including when unset. Any positive safely representable whole integer is accepted without an arbitrary cap; invalid values are rejected, not clamped. A live increase drains queued requests immediately up to the limit; a decrease lets active requests finish and admits another only when the active count is below the new limit. Queued cancellation prevents provider dispatch.

Core extractor/auditor/research/demo/visual/PDF requests and all detached `ctx.workers` tasks share the pool, even user-initiated tasks. Direct teacher/prober/practice requests and their compaction, interactive plugin-managed conversations and standalone raw plugin inference are excluded. `purpose` governs subscription consent, not worker classification. Routes and windows share a pool within one app-server process, never across independent server processes. Source-serial extraction chunks, the audit-through-merge consistency lock and the frontend three-file upload queue remain independent of this gate. See the [plugin host work/recovery map](plugin-architecture.md#inference-persistent-work-and-recovery).

### Learner-image snapshots

`show_image` displays a local raster picture; `visual` with an image path annotates it. Both use the file-access policy and shared processing: input bounds of 25 MiB, 16 megapixels, and 8192px per side; off-thread orientation/metadata cleanup; stored PNG/JPEG bounded to 1600px per side and below 1 MiB of base64.

`visual` with `pdf: { path, page }` annotates a figure on one page of a learner's PDF. Dispatch checks file access, the 64 MiB local PDF limit for this visual tool, and that pdfjs can open the file and the page exists. At job start [`pdf-figure.ts`](../src/agent/tools/pdf-figure.ts) checks again and opens one bounded copy of the PDF for the job. It renders the page natively (pdfjs + Skia, about 1600px on the long side). The maker finds the figure and calls `crop_page` with a box in page-image pixels. The crop is re-rendered from the same opened PDF (at most 300 dpi), not from the page bitmap or a fresh file read. The job releases the PDF before delivering the result. Recropping replaces the picture and discards the SVG. Both renders go through the same snapshot processing; only the picture finally annotated is stored, and the result records its page and crop.

[`learner-image.ts`](../src/agent/tools/learner-image.ts) stores processed bytes under SHA-256 identities in `ChatRecord.imageSnapshots`, deduplicated per session. Cards and annotation SVGs reference snapshots, so moving the original does not break saved results. Session-scoped image reads resolve references; SVG downloads embed their image. The annotator edits a placeholder href, not base64, and uses static native rendering. Ordinary visual SVGs retain their existing behavior. Offline regression tests exercise snapshot storage, display, and payload delivery, not model-driven annotation quality.

## Knowledge graph and imports

The graph records objective propositions and jointly-entailing reasoning chains, not learner understanding levels. Construction is post-hoc and independent of the lesson plan:

```mermaid
flowchart LR
    SOURCE[Teacher prose or imported notes] --> EXTRACT[Extractor]
    EXTRACT --> AUDIT[Identity auditor]
    AUDIT --> MERGE[Deterministic merge and simplification]
    MERGE --> LEDGERS[Graph and coverage ledgers]
    LEDGERS --> VIEW[Canvas and chains view]
```

[`coverage.ts`](../src/core/coverage.ts) fingerprints teacher prose, including successful `send_to_user` text, by actual message ID. Learner text, thinking, questions, other tool results, and markers do not count. Automatic extraction is gated by `graph.enabled` and an uncovered-token threshold (default **4096**, minimum **500**). Rendering is a separate switch. Manual extraction/import routes do not themselves check the automatic-extraction switch.

The pipeline batches oldest uncovered messages without splitting one message. The automatic trigger and batch budget both use the effective `graph.extractionChunkTokens` setting. Each source's batches run serially; cross-source work can overlap under the shared request-level admission gate. A process-wide FIFO lock serializes audit through merge. These registries survive module entries through `globalThis`, not separate server processes.

Manual session extraction validates the session, holds a single-flight claim through subscription catalog preparation and model/key readiness, then returns `202` only after admitting work. Already-running sessions return `409`; readiness refusals return `503`; no uncovered prose returns `200` without a job. Catalog preparation has an abortable queued row; cancellation prevents admission even if the catalog request itself is still winding down. Coverage exposes the latest sanitized extraction failure in process memory (not saved); partial failures leave failed batches uncovered, and a later run clears the previous error. The sidebar menu and coverage ring refresh against this derived status, including fast failures that never appear as active rows in a client activity read. Overlapping reads coalesce into one trailing refresh without dropping slow responses.

The [extractor](../src/agent/subagents/extraction.ts) reads source text and proposes anchored propositions/chains. The auditor sees propositions and the current graph, not source passages or chains, and submits identity links. The deterministic merger resolves identities/endpoints, unions provenance, deduplicates arguments, simplifies redundant chains, and checkpoints coverage after graph writes. Failed stages leave material uncovered; completed chunks and usage survive later failure/abort. Ordered ledger operations are not an atomic multi-file transaction. Coverage is host-owned bookkeeping rather than graph content: one `CoverageLedger` per record kind ([`record-kinds.ts`](../src/core/record-kinds.ts), adapter [`store/coverage.ts`](../src/store/coverage.ts)); native teach uses the graph, native practice uses no record, and a plugin chat uses the record ID saved at creation. Coverage rows carry no record field and the graph's ledger stays at `graph/coverage.jsonl`.

Plugin session and record kinds are registered at backend activation ([`plugin-session-kinds.ts`](../src/core/plugin-session-kinds.ts) validates and freezes definitions; the [plugin host](../src/server/plugin-host.ts) resolves them live by full `<pluginId>:<localId>` id). A plugin session kind runs the teaching shape, or the practice shape when it declares `shape: "practice"`: [`composeSessionKindInstructions`](../src/agent/teacher-agent.ts) uses either phase text between the shared base (none for practice) and appendix or an explicit ordered recipe of plugin text and named host segments (resolved with enabled learner overrides), and its tool delta narrows the native phase tools through the same `false`-wins rule as the learner's toggles, keeping `probe_done`/`plan_init`/`conclude`. [`server/session-kinds.ts`](../src/server/session-kinds.ts) gates turns and side questions on the saved kind, shape and record ID matching the live session declaration. An unavailable or incompatible session kind, or legacy plugin chat without a binding, remains readable but refuses work with `409 session-kind-unavailable`. Recovered builtin jobs and compaction check that same session authority at model dispatch, without checking record availability or the extraction switch. A plugin chat's extraction also checks its record and switch on each new graph extractor and auditor request and before publishing. An already-admitted Bedrock request may still finish signing or retry inside the SDK after Graph Off; it cannot publish after Off, and revoking the session registration prevents new Bedrock sends. Guarded raw Pi Codex calls use SSE, which resends the full request instead of using WebSocket continuation; app ChatGPT sign-in and unguarded model calls keep their existing transports. [`server/record-kinds.ts`](../src/server/record-kinds.ts) resolves a chat to `none | graph | plugin | unavailable`.

[`record-extraction.ts`](../src/server/record-extraction.ts) captures one immutable saved transcript and uses the [record planner](../src/core/record-extraction-plan.ts) to deliver uncovered semantic revisions under the record's `chunkTokens`. Context alone earns no coverage. It shares the extraction run registry with the graph pipeline and serializes extraction batches and purge hooks per record kind through a shared [process-wide FIFO](../src/server/record-lock.ts). The strict host ledger at `<plugin dataDirectory>/records/<localId>/coverage.jsonl` atomically checkpoints one batch at a time after the hook succeeds; unreadable coverage is not treated as empty. A live-only chat writer observer revokes the run on a captured-prefix change but permits suffix appends and metadata writes. The latch is synchronous, not persisted; the abort notification runs after the writer unwinds. Scoped storage and the ledger both check the same authority at publication, without reading the chat per file operation. These guarantees cover host writes in one process, not external filesystem changes. Deletion of a source uses its exact saved record binding for coverage bookkeeping, even if the owning plugin is unavailable. The saved ID alone confers no authority to run plugin code. Only a genuinely unbound experimental plugin chat uses a best-effort sweep of strictly checked host ledgers; malformed or ambiguous bindings never trigger a sweep.

The post-turn trigger, manual HTTP route and `ctx.records.extractNow` all use the same plugin-record admission: claim the chat, capture the transcript and its lease, read strict coverage, then plan the batches. The route returns `202` only for an admitted run (without waiting for a hook), `200` with `started: false` for no uncovered work, or a sanitized error for failed admission. No-work and failure release the claim and lease without creating activity.

Records share the graph's host-owned lifecycle. A plugin record's extraction switch lives in the settings record's `records` section ([`recordExtractionEnabled`](../src/core/settings-resolution.ts), absent = on) and gates the post-turn trigger and the manual extract route alike; `sessionCoverage` reports the record's `chunkTokens`, availability and switch so the coverage ring measures against the record itself.

Single-session and folder deletion take `preserve | purge` ([`ChatDeleteMode`](../src/core/graph-deletion.ts)). They reserve the full chat set before any wait or plugin resolution, excluding competing turn, side-question, extraction and deletion admissions. In-flight extraction is canceled and drained before waiting for record locks, taken in stable record-ID order. Native Graph chat extraction holds one cancellation claim from readiness through its final batch, including gaps with no activity row. Single and folder deletion latch that cancellation after the synchronous selection and work checks, before awaiting the plugin host; a later refusal can still stop the current extraction, but does not undo committed batches or delete sources. `preserve` retains graph contributions and plugin data; skipped host bookkeeping is returned and logged, never repaired. A legitimate plugin `purge` requires the live saved binding and a registered hook. It strictly preflights and invalidates the affected plugin coverage before any hook and holds the record locks through the hooks; plugin storage still uses the scoped-write queue. Sources are removed only after all requested hooks succeed. Failure leaves the sources intact until host deletion starts and reports completed, possibly partial and not-attempted effects, including which source unlinks succeeded. There is no rollback or persisted purge intent: retry reauthorizes the saved sources from scratch.

Folder membership is optimistic through wind-down. A synchronous recheck of the reviewed parent and folder/chat/note membership starts the plugin folder's destructive window. Until it ends, organization edits, import placement and other source/folder deletions that would change that scope refuse before writing, while renames and unrelated moves remain available. Native-only deletion keeps the synchronous final write. Graph Sources with session deletion reserves the selected chats and checks their in-flight claims and saved bindings before any effects. It refuses busy chats without cancelling their extraction, only purges selected graph traces, and does preserve-style plugin bookkeeping without running plugin purge hooks. Graph-only trace removal does not need session authority and is not blocked by a scope guard if it preserves that scope.

On the client, [`session-kind-catalog.ts`](../components/session-kind-catalog.ts) derives one catalog from the plugin snapshot (active kinds, records, and records with a registered view) that the sidebar doors and filter, the `/chat/new?kind=` draft, the home record dropdown and mode switch, and the delete dialog all read.

### Extraction scope and node roles

Session extraction takes its single course from the persisted, verified `learningContext.courseId` (one course per session); it never infers courses from picked nodes or shared-node bindings. A bound session with no picks is still course-bound and creates only `supporting` nodes for that course. Plain sessions and notes imports keep their independent `concept` scope. Before merging, the pipeline re-resolves the current session scope and material validator; a deleted chat, changed binding/targets or changed material snapshot aborts the write without a checkpoint or graph mutation. Extraction scope filters the auditor's candidate graph and rejects links/chains whose endpoints fall outside the allowed node set; equal names, canonical keys or vectors do not merge across course scopes, and Graph CI rejects `merge_into` across disjoint course sets.

A session started from the map carries one `graph-context` marker with canonical proposition ids, names, and statements rebuilt from the server graph (client text is ignored). Chapter sessions seed the marker from the chapter's current nodes; course-only sessions carry no automatic chapter expansion. The marker plus `learningContext.targetNodeIds`/`source`/`goal` is the target list for probing, teaching, Finish, and extraction scoping.

A course-bound session puts its one course id on every node it creates and may create only `nodeRole: "supporting"` nodes; a link to an existing node enriches it: the first ledger row keeps `name`, `statement`, `nodeRole`, and a valid `corePolarity`, while the session's phrasings and localized terms join `aliases` and `surfaceTerms`. `corePolarity` is a short token, never a pasted statement. Each session batch is asked for at most 3–5 enduring propositions, and not for metaphors, transitions, restatements, single-example numbers, or applicability conditions that belong in `regime`.

`supporting` nodes help a derivation but never own study work: `computeOuterFringe()` drops them and their edges, and `solveDailyQueue()` never schedules them. Any non-supporting row for the same id wins, so a linked concept cannot be downgraded; a dropped supporting premise leaves its conclusion ready instead of blocked, and creates no warmup review. The derived search index receives every touched node's merged ledger rows — aliases, terms, courses, regimes, and an upgraded bearer — not just the first row.

With a strong model, chapter materialization asks for 4–7 cohesive concept nodes aligned with the chapter's key points and a non-empty acyclic prerequisite chain set. The deterministic fallback used without a strong model emits one node per syllabus line with a polarity token.

Epistemic replay clears generic error-kind tags (`structural`, `cue_miss`, `execution_slip`, `careless`) after a clean unassisted demonstration; named misconceptions and `confusable:*` tags remain until their own evidence clears them. Raw ledger history stays lossless, but mastery projections (replay, incremental refresh, calibration, derived chapter progress, cached derived node states and scheduling) ignore all `section_summary` events (diagnostic only) and legacy `eventId: "drill:..."` events; new `verified_drill:` attempts count as mastery evidence. Spaced automatic `micro_repair` opens on the earliest next business date after an error, then spaces failed repairs at 1/3/7 day intervals, exits on an independent clean pass, and prioritizes high-confidence errors for the delayed retest. The shared `microRepairCapMinutes(availableMinutes, { deadlineRisk })` helper caps auto-repair minutes at 20% of available minutes (10% when an active milestone is overdue or due within 7 days); both the daily queue and MPC forecasts enforce it while normal learning and voluntary practice remain outside the cap. Cached derived node states carry a projection version and are invalidated when mastery-evidence rules change. The prober's DAG-CAT hint starts from the session's scoped picks/targets and may add only direct unmastered (`< 0.75`), non-supporting same-scope prerequisites — never downstream nodes, external nodes or mastered neighbours; with no legal candidates it emits no hint rather than a whole-graph fallback. Teacher/practice graph tools and the practice allocator apply the same scope before candidate generation, ranking, pagination and serialization.

### Notes and source organization

`POST /api/graph/import` feeds text or locally converted PDF Markdown into the same pipeline, without chat-message anchors. Before source registration or extraction, the route enforces the shared filename-extension list, recognizes PDFs by their `%PDF-` header, and refuses other files containing a zero byte in the first 8 KiB. Non-PDF files are decoded as UTF-8; the zero-byte rule is a limited binary-file heuristic, not complete text or encoding validation. The [import UI](../components/notes-import.tsx) queues one request per supported file, up to three in flight. Files are capped at 25 MiB; server aggregate file bytes per request are also capped at 25 MiB, with a 26 MiB multipart/proxy bound. PDF conversion has no OCR; skipped image-only pages and scanner caveats are reported.

Source identity hashes the original path/name; safe folder-relative paths can be supplied alongside matching filenames. Renaming or reorganizing a displayed source does not change its identity. Every explicit import processes the whole file, even unchanged text; retry is not exactly-once processing. Same-source overlap is refused as busy. The source exclusion covers subscription catalog preparation and model/key readiness, before both organization registration and source metadata writes. Asynchronous preparation is visible as a queued notes extraction to the existing graph mutation/deletion and abort guards; cancellation or readiness refusal before admission leaves placement and source metadata unchanged. Admitted files register placement before source upsert and inference, retaining that placement even if later extraction fails or is aborted. Per-file outcomes distinguish completed, partial, failed, aborted, and busy; zero findings can still be a completed import.

`graph/source-organization.json` holds display overrides and folder placement, not original file contents. Folder imports reconstruct directories containing supported files. The chains browser and session sidebar share folder placement. Both the chains browser and practice’s node picker hide practice-session source rows; this is a read projection, not deletion of conversations, graph contributions or placements. Folder selection excludes those hidden sources. Empty source names are muted in place, using full contents rather than search-filtered counts. Ordinary chains-view selection selects sources/folders, including descendants hidden by search; practice can select finer-grained graph material.

Deleting sources removes their graph contributions while preserving knowledge supported elsewhere. Deleting conversations too is an explicit, unchecked-by-default option. Extraction/live-work preflights prevent conflicting deletion; filesystem failures can leave reported partial progress. Source organization uses validated operation-based updates. These guarantees are not a transaction across all graph/session files.

### Read model and other writers

[`graphSnapshot`](../src/core/graph.ts) derives the presentation without starting extraction. Single-premise arguments draw direct arrows; joint premises produce geometry junctions, not extra stored propositions. Clusters derive from birth-source provenance, not embeddings, Louvain, or LLM naming. Layout/render settings are server-persisted; camera state is device-local.

`GET /api/graph` attaches per-node telemetry on read (retrievability, stability, grounding, course id, and an outer-fringe "ready to learn" flag). The readiness flag comes from `computeOuterFringe()`, the same solver the Today queue uses — never from a second local predicate — so deferred/dormant nodes, OR-arguments and course lifecycle cannot disagree between the graph and the queue (2026-12-11).

`GET /api/graph/counts` is the size facet beside it: stored propositions and the birth-session clusters they form, read from the graph store under the same `MIN_CLUSTER_SIZE` hull rule, with no view derivation and no telemetry replay. Chrome that only prints the graph's size (the sidebar's Graph panel) must read this, never a second `GET /api/graph` — the full read is the heaviest in the app, and mounting it twice on one page (and again per `lh:graph-revision`) doubled that work for two integers (2026-12-12).

Prober/practice graph tools require both graph and graph-tool switches; the teacher has no graph-reader registry. Explicit graph selections at session creation are a separate context path, not automatic semantic top-K injection.

Extraction is the construction writer, not the only mutation: source/session/node deletion, simplification, and position commits also write graph files. Deleting a proposition removes chains using it; preserving graph on session deletion retains provenance while removing extraction bookkeeping.

## Courses, progress and outline writes

A course is an L0 outline plus its own identity. `courses.json` holds courses,
natural chapters and milestones; `terms.json` holds terms; `constraints.json`
holds schedule constraints and applied patches. A missing file is an empty
curriculum, but a corrupt or unreadable one is an error: no writer replaces it.

Three facts never collapse into one another. **Personal progress** is the
chapters carrying `completedAt`. **Lecture coverage** is `externallyCoveredAt`,
written the first time the learner confirms a lecture covered a chapter.
Following a lecture (`lectureFollowAt`) records classroom attendance while the
chapter is still studied normally: it writes no `external_sync` events and
never grounds nodes. Changing a confirmed chapter to follow or not-covered
clears the stored coverage choice and projects that chapter's old
`external_sync` events out of effective planning without deleting raw ledger
history; other chapters, courses and shared-node evidence stay valid.
**Mastery** stays in the epistemic ledger, and `materializationStatus` only says
whether concepts were extracted. A course keeps one `currentChapterId` pointer,
which must name an uncompleted chapter of that same course. Chapters may carry
no `targetDate` at all; undated chapters are never overdue, never enter the lazy
materialization window on their own and never prompt for external confirmation.
`deriveChapterProgress` (pure core) and the read-only
`GET /api/curriculum/progress` project the same course-scoped replay as Today
into per-chapter evidence counts. `readyToMarkDone` requires every chapter node
to be personally demonstrated (`derived_once`/`multiply_grounded`) with no
active misconception; `externally_covered` is counted separately and never
counts as personal demonstration. The projection never writes completion,
`currentChapterId`, graph ledgers, or events.

Every browser mutation is one named action (`createTerm`, `createCourse`,
`updateCourse`, `addChapter`, `editChapter`, `reorderChapters`,
`setCurrentChapter`, `completeChapter`, `completeAndAdvance`, `deleteChapter`,
`reviseOutline`) posted to `POST /api/curriculum`. The browser never posts the
whole curriculum back, so a stale tab cannot overwrite another writer. Each
action is re-read from disk, reduced by a pure function, validated and written
inside the ledger write lock; `curriculum-changed` and `queue-changed` are
emitted after the lock is released. A single-file atomic write is not a
cross-file transaction: `createTerm` and an import that creates a term write
`terms.json` before `courses.json`.

`reviseOutline` carries a baseline digest of the target course, its ordered
chapters and its milestones. The server recomputes it inside the lock and
returns `409` for a stale preview. Append only adds chapters at the end. Replace
retains a chapter when the caller names it or when both sides have exactly one
chapter with the same trimmed title; retained chapters keep progress, target
date, source range, nodes, and prerequisite relations while order, title, group
and key points follow the new outline. Removed chapters lose the current pointer,
milestone membership and cross-course prerequisites, but their graph nodes,
epistemic events and conversations remain.

The replace preview exports module headings (`##`) and chapter headings (`###`)
with their key points. A standalone `<!-- dtudy:ungrouped -->` line resets the
module for subsequent ungrouped chapters. Editing the outline clears manual
chapter associations and asks the learner to review them again. Unique exact
title matches are recalculated automatically.

Import (`POST /api/curriculum/import-syllabus`) parses outside the lock and
merges inside it. An explicit existing `termId` is required to reuse a term and
its dates are never rewritten; `termTitle` creates a new term. With no term and
no explicit window the course is self-paced and its chapters stay undated.
Importing an existing `courseId` is `409`; revision is the previewed operation.

Chapter materialization re-reads the chapter inside the write lock and compares
the extraction basis (course, title, group, key points, source range and source
text). A chapter edited or deleted during extraction discards the whole result
and reports `stale` instead of writing nodes or resurrecting the chapter. When a
chapter was already confirmed as lectured, those extracted nodes receive the
missing `external_sync` events at the chapter's original coverage timestamp.
The Courses outline can select a contiguous range (checkbox plus Shift-click)
and materialize chapters strictly serially in `order` through the existing
`POST /api/maintenance` route. Each selected chapter uses its own key points as
source text and the LLM extractor; any failure stops the batch immediately and
leaves later chapters pending for retry. Already materialized chapters with
concepts are selectable again when their revised outline has unextracted points.

### Evolving courses and research

`CourseScope.learningMode` is optional. An absent value represents a fixed
course, as does an explicit `fixed` value. The Research tab enables `evolving`
study and initializes a stable foundation from the existing chapter identities.
The learner can revise the foundation selection, switch back to fixed mode,
and later resume the same research profile.

The independent `dtudy-course-research` core, store, server and workspace
modules own research topics, open questions, the materials inbox and stage
goals. `GET /api/curriculum/research` returns the selected course's research
view. Named `POST` actions carry `expectedRevision` and run under the ledger
write lock. The optional `researchProfiles` collection in `courses.json` has
its own format version. Ordinary course writers preserve the collection, and
a mode change or outline integration updates its profile in the same atomic
file replacement as the curriculum and outline history. Invalid research
records prevent a write that could lose them. Research-only edits do not
create outline versions.

The inbox keeps manually entered source references and local notes. It does
not fetch a URL, read a file, invoke a model or upload materials. Research
profiles are omitted from ordinary curriculum overview and outline-improvement
contexts. The learner can organize key points and explicitly preview an
integration into a new chapter or an existing non-foundation chapter. Preview
tokens cover the curriculum baseline, profile revision, item and exact target.
The confirmed write reuses the existing curriculum action reducer and outline
history, retains chapter identities and leaves unrelated chapters untouched.
An exact retry returns the saved integration without repeating the write.
Existing learned chapters retain their graph nodes, completion and evidence;
new key points use the same pending concept-extraction mechanism as any outline
revision. The graph is updated by an explicit extraction from the outline.
Version restore protects research-linked chapters even before study begins.

`researchWorkCandidates` and `listResearchWorkCandidates` expose stable research
work identities, course/topic association, title and optional target date for
the research scheduler. Only active evolving courses, active
topics and actionable entries are returned. Pausing a topic also pauses its
associated candidates. Raw source and notes are excluded from the projection.

`dtudy-research-plan.ts` combines these work identities with weak chapter
concept evidence and pending outline content. It excludes deferred concepts,
normal queue/continuation targets, work already started today, and unfinished
research from earlier learning days. A course profile's optional
`dailyLimitMinutes` defaults to 20 minutes, and zero disables new research.
The standard daily queue and its conditional continuation are reserved first.
Research uses remaining authorized time, respects course caps and freezes,
and is held when an upcoming fixed-course deadline within 14 learning days
has an infeasible or unconfirmed forecast. Past deadlines still have normal
queue priority according to the existing scheduler. In confirmed-slot mode
only remaining general slot capacity is eligible. Each recommendation is a
5–10 minute block, distributed within the course limit. As a consequence,
a consistently full regular plan can leave no research time available.

The Today response includes research reservations and per-course reasons when
no recommendation fits. `/api/curriculum/research/start` revalidates the exact
activity and planned minutes under the ledger lock. Sessions use the existing
Free Explore path with a stable, date-scoped `research:` activity identity.
Normal activity settlement accounts for the session once on its launch learning
day. A previous day's unfinished activity remains available to continue in the
research workspace and is excluded from new suggestions. The cap bounds new
planned starts each day; Free Explore sessions do not force an elapsed-time
cutoff. Research activity alone does not exclude a concept from normal study.
Opening a new activity supplies a reviewable draft without raw inbox contents.

The Research workspace shows open and finished activities alongside continuing
topic, question, stage and integration counts. Feedback is explicitly recorded
by the learner against a finished research session. Successful findings seed
editable candidate key points when none are supplied. Preparing the suggestion
creates a ready inbox record, which follows the existing preview and apply
path. The suggestion and its source feedback remain local, and only confirmed
outline integration changes the curriculum. Feedback suggestions themselves do
not produce another research recommendation.

### The Courses surface

`app/courses/page.tsx` reads `?course=<id>` and `?tab=new`, so selection survives
refresh, and forward/back keeps the address bar and the visible course in step.
An explicit unknown id renders a not-found panel instead of silently opening a
different course; without an id the first active course wins, then the first
course in the file. The rail groups courses by lifecycle, shows personal
completion, the current chapter and the next exam, and collapses on wide
screens; narrow screens keep the header selector. The detail view is one course
with tabs: Outline (default), Materials, Sessions and Knowledge.

Only server actions change the outline. Chapter edits, moves (including across
groups), completion, pointer changes, deletion and revision previews all post
their named action; the always-visible current-chapter band offers the single
`Complete & Next` step and never writes progress just by locating a chapter.
Completed chapters are hidden until the learner asks for them. Deletion lists
the milestones, prerequisites and pointer it will clear before the second
confirm click. The create form starts from an empty course, a pasted outline or
an uploaded PDF/Markdown/text syllabus; a text file fills the outline field,
while a PDF is posted as multipart through the existing extraction pipeline.
Both preview modes of an outline revision share one panel that shows how many
chapters are kept, added, renamed and removed.

The replacement preview contains **Improve Outline**. A learner supplies an
improvement intent and previews the exact external-AI context before copying.
`POST /api/curriculum/improve-outline/context` is read-only and requires the
course baseline. It includes the full current module outline, course goal,
chapter progress and uncovered concept names. The learner can explicitly choose
individual course materials and recent main-session excerpts; without those
selections no material or session bodies are read. Optional excerpts are bounded
and visible in the preview. The context is generated locally, copied on request,
or sent to the configured Strong model only when the learner chooses Improve
with AI. The AI action revalidates the exact preview before inference, includes
the current editable candidate for refinement, and rejects malformed or stale
results without changing the outline. The learner can refine the candidate
repeatedly or use the external copy-and-paste path.

The returned candidate may include `<!-- dtudy:keep:<chapterId> -->` on the end
of a chapter heading. The shared parser validates these comments against the
current course, rejects duplicate or unknown identities and supports renaming
or moving a retained chapter. Ordinary text still uses unique-title matching.
The preview highlights changed module, order and key points and lists removals
before the learner confirms application. The existing `reviseOutline` action
revalidates identities and baseline under its write lock.
The replacement editor and baseline endpoint use one authoritative chapter
snapshot, so a newly added chapter cannot be lost because a browser's course
view is stale when the editor opens.

**Outline versions** lists saved course title, goal, and ordered chapter content.
Every structural course/outline edit records an immutable version in the same
atomic `courses.json` replacement as the edit. Learning-only writes do not
create versions. Older files need no migration write: the first structural edit
captures the previous outline, then records the new revision. A removed chapter's
last live record is retained locally so its identity can be revived. Unknown or
invalid version-history formats fail reads and prevent overwriting the file.

Two saved versions (or the current outline) can be compared by chapter identity.
To restore, the server computes a separate preview from the selected historical
version and the live curriculum. It keeps current learning progress, concept
links, source and schedule fields for retained chapters. Later chapters with
learning, conversations, a current pointer, materialization or active references
are preserved in the restored outline. Historical chapters can reappear under
their original IDs with their latest retired learning fields and still-existing
graph links. Untouched unreferenced later chapters appear as explicit removals.
Confirmation re-computes the plan under the ledger lock and rejects a stale
preview token. Restores are new versions. Neither the graph ledger nor saved
conversations nor epistemic events are rolled back.

A revision that introduces key points on an already studied or materialized
chapter records `outlineUnmappedKeyPoints`. The chapter keeps prior completion
and evidence, but readiness cannot auto-complete based on that evidence alone
while new points await extraction. The outline shows the gap and allows
targeted materialization using the new points. Successful extraction clears
the explicitly supplied points it processed if concepts were produced or
linked. It does not fabricate mastery, and a prior lecture confirmation does
not automatically extend to newly extracted revision content. Equivalent or
renamed points may be conservatively flagged for review because a text diff
cannot prove semantic equivalence to existing graph nodes.

### Courses → sessions

Today and Courses start Chapter Sprint sessions through `POST /api/queue/sprint`.
The server validates the chapter and canonical target nodes and persists
`learningContext.mode: "chapter-sprint"`. Both Chapter Sprint buttons target the
entire chapter, while Review remaining concepts uses just the uncovered nodes.
The same learning day, chapter and
target set resume an unfinished sprint. Starting again after finishing creates
a new session. Each newly started sprint carries its own activity reference and
a 25-minute estimate, included once in Today's progress for that start day.
Submitted timings replace the estimate through the existing progress projection.
The original scheduled item remains independent; the evidence ledger still
determines mastery. Legacy sprint goals keep their prompt behavior without
retroactive activity accounting.

A session started from a course saves `learningContext: {courseId, chapterId?}`
on its record at creation, and `listChats` returns it, so a course finds its own
sessions without matching titles. Both fields are validated before the chat is
created: an unknown course or a chapter from another course returns `400` and
leaves no empty session. Old records without the field stay usable; nothing
infers an owner from a title.

`SessionStarter` carries `learningContext` instead of a bare chapter id, and
the courses surface, the today queue and the graph share it. A queue item from
a course passes its course and chapter. A chapter's **Study** button first looks
for the one session Continue may resume: same course and chapter, not finished,
teaching kind, newest `updatedAt` then lowest id. Continuing opens
`/chat/<id>` and posts no message; only when none exists is a session created.
**Practice** always starts a practice session with the same context.

The creation marker gives the teacher the course title, the goal, the chapter
title and its key points even when no concepts were extracted — it never
invents propositions. Explicit graph picks win; otherwise the chapter's own
nodes seed the marker through the existing canonical/tombstone de-duplication
with the existing 64-node cap. The session's **Sessions** tab lists every
session saved for the course, including ones whose chapter was removed (they
are marked as such). **Knowledge** opens `/graph?course=<id>`, a view-only
filter over the nodes linked to that course's chapters; shared nodes remain
because membership, not ownership, is the filter.

Finishing a chapter session keeps the original settlement and never completes
the chapter by itself. When the course pointer still names that chapter the
dialog offers **Continue practicing** (a new practice session with the same
context), **Complete and advance** (the `completeAndAdvance` action plus the
course page), and **Later**; once the pointer moved, advancing is not offered
and the course page is the place to sort it out.

## Desktop deep links

The packaged shell owns the `dtudy:` scheme. A development build never
registers it, so it cannot steal the owner's handler. `electron/deep-link.cjs`
is the whole security boundary: it accepts only `dtudy://today`,
`dtudy://today?budgetMinutes=<0–1440>`, `dtudy://continue`, `dtudy://course/<id>`,
`dtudy://course/<id>/resume`, `dtudy://course/<id>/chapter/<id>` and
`dtudy://activity/<opaque-ref>`. Everything else — another scheme, credentials,
a port, a fragment, unknown paths, extra or repeated parameters, a second decode
layer, a separator smuggled into an id — is rejected and logged. Ids stay
case-sensitive and are decoded exactly once.

The URI arrives from a cold start's argv, a second instance's argv or macOS
`open-url`, waits for the window to load, and is delivered as one parsed object
to the renderer. Opening `today` with a budget stores it as the explicit budget
for the local day; `/courses?course=…` selects the course, including a warm
link while the Courses workspace is already mounted; `…/resume` opens the
newest unfinished teaching session for the current chapter when one exists and
otherwise just opens the course; `…/chapter/…` opens and locates the chapter,
and a chapter from another course says so. `continue` carries no id or content:
the renderer reads the current chat summaries and applies the same
`findTodayContinueSession` pending-question/problem rule Today uses, opens the
valid candidate through the existing `/chat/<id>` resume flow, or returns to
Today when the candidate has disappeared. It never creates a session. No
top-level link starts a session, calls a model or writes progress by itself
except an explicit activity link.

### Exact activity starts (A2)

Queue responses attach one `activityRef` per item: an opaque single-segment
`a1_` token carrying only the Shanghai learning date, course id (optional) and
queue item id. The learning summary copies the same reference for fresh queue
items. `dtudy://activity/<ref>` carries nothing else — no paths, model
instructions, teaching context or arbitrary routes. `POST /api/queue/start` and
`GET /api/queue/activity` resolve the ref against the latest learning day,
curriculum lifecycle and queue (without consuming the inbox hook), and reuse a
passing chat record or queue item only when course, item id and date match.
Completed, stale-day, archived, expired, invalid and unavailable refs return
explicit states and create nothing. Active/started requests serialize per
reference so a double click creates at most one chat, and the resulting chat
stores `activityRef` for concise auditability. The queue item start payload
(`queueItemLaunchPayload`) is shared with Home's `onStartItem` chain, so a
started activity produces the same session kind, title, graph context and
learning context as clicking the item, including the course's chapter identity.
Legacy `course/…/resume` keeps its existing semantics.

### Assignment associations and change echo (B3)

Personal System exposes a minimal read-only assignment projection at
`GET /api/courses/<canvasId>/learning-work`: stable assignment id, course id,
title, official due/submission/availability/action state, source version
(hash), last successful observation and coverage gap; bodies, links and
attachments are excluded. Dtudy discovers candidates from that endpoint and
only links after an explicit confirmation whose request names the Dtudy course
(with matching bound `canvasCourseId`), assignment id, expected source version,
target scope (existing milestone or new title/kind/date/chapters/nodes). The
accepted baseline lives in `Milestone.sourceLink` (optional, old curriculum
files need no migration). Exact source course + assignment id dedupes repeated
imports; cross-course scopes, stale versions, incomplete sources and ambiguous
targets are rejected without writing.

Refresh compares the current source to the accepted baseline and pauses only
that target with a `pendingChange` (`due_changed`, `submitted`, `resubmitted`,
`withdrawn`, `source_unavailable`, `source_incomplete`); other goals stay
independent and the personal milestone date is never auto-edited. Content-only
source revisions advance the accepted version without pausing when due,
submission and coverage are unchanged. Pending changes stay bound to the
authoritative source version and old/new values; source recovery does not
auto-confirm them, and a decision against an obsolete pending version is
rejected while the new difference remains visible. The learner resolves the
change by keeping the plan, aligning it to the official date, or unlinking
(which keeps the milestone and study history). Opening the Courses Assignments
tab checks the source once before showing the list, so pending changes appear
without a separate manual refresh; the explicit button remains available.
The learning summary exports an optional minimal `associations` array with both
dates and source version/state for Personal System's assignment detail; an
absent summary is unknown, never "unlinked". Personal System independently
compares those associations with its own authoritative assignment records before
automatic planning and in its course detail projection, so a source change
cannot be bypassed by a stale summary or goal version.

The Courses workspace exposes these operations in its Assignments tab, which
follows the discovery page's `nextOffset` so later assignments remain reachable.
It separates unbound, empty, incomplete and unavailable sources, shows both
linked goals and pending source changes (old/new dates and submission state),
and offers explicit keep/align/unlink decisions using the pending source version.
Confirmation requires choosing an existing goal or a new goal's title, kind,
course chapter(s) and date; unlinking keeps the milestone and its history.

R6 scope recommendation only runs on an explicit request using the configured
model and input limited to the learner's selected materials and existing
course chapters. Returned candidates are validated against course membership
(chapter/node ids); cross-course or malformed candidates are reported and
discarded, nothing is persisted until the same explicit confirmation creates the
milestone, and missing/failed/invalid models fall back to manual selection. The
Assignments form only loads/reads selected course materials when the learner
opens that section and clicks the recommendation action; a candidate fills the
editable form and can be cancelled without creating anything.

## Learning summary export

Dtudy publishes one read-only file, `learning-summary.json`, under
`$XDG_DATA_HOME/dtudy/` (or `~/.local/share/dtudy/`). It is the only thing
Personal System reads from this app: it never reads chats, curriculum files,
Electron's data directory or a random port. The file carries a version, a
zone-aware timestamp, the local (`Asia/Shanghai`) day, the day's budget, every
course with its personal completion, readable term name when bound, and current
chapter, and today's plan in solver order — no paths, conversations, answers,
graph state or model settings.

`src/server/learning-summary.ts` writes it from the same curriculum and queue
the app shows, without the inbox hook (an export is a read, never a second
consumer of inbox work) and without overwriting the explicit budget. New
exports separate the raw resolved budget (`budgetMinutes`) from the budget
actually available after confirmed-slot and authorization clipping
(`availableMinutes`) and retain the source in `budgetAssumption`; readers still
accept older summaries that omit the two new fields as unknown availability.
The optional `nextAction` uses the same `findTodayContinueSession` rule and real
pending-question/problem flags as Today for `{kind:"continue",title,courseId?}`
(no session id or chat content), otherwise `{kind:"activity",title,courseId?,activityRef}`
for the first current queue item with a valid opaque activity reference;
validation binds an activity action to a matching current `today` item, date
and course. Refreshes coalesce per event batch (curriculum, queue, epistemic,
conversation record and chat-list changes, so lesson and practice Finish/reopen
both republish results) and never emit queue events, so the export cannot loop.
When a refresh establishes or changes the course mapping Personal System uses to
scope follow slots (or the previous summary was not current/fresh) and the
queue used follow slots, it publishes the summary, re-reads Personal System
follow input once with the new mapping visible, and publishes the corrected
result before the refresh and cold-start readiness settle; an unchanged mapping
does not re-read. `POST /api/chats/:id/complete` flushes and awaits the summary
before responding, so a completed activity is already published when the
learner sees Finish succeed and switches back to Personal System for the first
time.
Writes are atomic in the same directory; a failure keeps the last complete file
and is surfaced by both routes. Readers classify the file as current, stale (an
earlier day), missing or invalid. Any date mismatch (including a future date
from an app clock that is ahead) keeps the readable course list while hiding the
other day's plan and budget; unknown versions and duplicate identities are
invalid rather than empty. The contract is version 1 with required zone-aware
`generatedAt`, Shanghai `date`, integer `budgetMinutes` (0 is a real value),
`courses[]` and `today[]`; optional compatible extensions such as a single-
segment `activityRef`, `availableMinutes`, `budgetAssumption` and `nextAction`
do not bump the version and older readers ignore unknown fields. Breaking
changes require a new reader, joint verification and a coordinated writer switch
before removing the transition. Export generation time
is distinct from the source observation time, and a same-day summary older than
30 minutes is only historical, never a basis for automatic writes.

### Learning collaboration boundaries (R3/R4/R4+)

Dtudy is the authority for chapters, milestones, knowledge, evidence, forecasts
and queue decisions; Personal System is the authority for tasks, courses,
calendar availability and user preauthorization. The two repos keep separate
processes, stores and offline behavior.

- **Realtime channel**: only on Linux, Dtudy runs a Unix Domain Socket listener
  inside the existing app process under the owner's private runtime directory
  (no TCP port, no random probing, no waking Dtudy). Fixed operations validate
  parameters, same-user peer identity, request/response size and timeouts;
  unsupported platforms and unavailable/private-directory failures disable the
  affected realtime checks without affecting summaries or manual work.
- **Freshness**: business date crossing wins over timestamps; automatic task
  creation or adjustment always performs a fresh realtime version check even
  when the summary is young. Any stale version, source anomaly or failed check
  abandons the batch write; a new summary is reevaluated from new inputs and old
  decisions are never retried blindly.
- **Authorization boundary**: Dtudy only expresses needs through read-only
  summaries and comparisons. Personal System owns user preauthorization,
  ownership markers, task versions, batch boundaries, revocation, dedupe and
  audit. Dtudy never calls Personal System write APIs.
- **Migration order**: optional summary extensions are reader-compatible first;
  PS authorization/batch tables arrive through forward migration without
  granting ownership to existing study-tagged tasks; the realtime channel is
  verified read-only before L2 writes and extended for L3 only after M6.

Implementation status (M4): normal app startup starts the listener in the existing process (tests isolate `XDG_RUNTIME_DIR`; process exit cleans up on the next bind). The channel listens on `$XDG_RUNTIME_DIR/dtudy/learning.sock`
(or `/run/user/<uid>` when unset) with a 0700 directory and 0600 socket; non-Linux,
non-private or non-owned paths disable it. Requests are newline-delimited JSON
(`protocol: 1`, `hello` and `compare`) bounded at 256 KiB request / 1 MiB response
with a 1.5s timeout; errors are explicit codes (`invalid_params`,
`unsupported_protocol`, `timezone_mismatch`, `version_changed`,
`unsupported_operation`). `hello` exposes current Shanghai learning date and
goal/plan digests; the digests cover course goals and weights, milestones,
chapters, curriculum constraints/terms, epistemic events, graph inputs and
today's explicit budget. `compare` requires matching digests and the
Asia/Shanghai timezone, simulates baseline versus candidate added slots over the
same pure M1 math (bounded to 128 candidates) and writes nothing.

Segmented scheduling accepts per-day confirmed slots, each optionally carrying
a Dtudy `courseId`: omitted means a general slot, same-course windows merge by
union, a course-specific window overrides a general window in their overlap,
and overlaps between different course-specific windows are excluded from every
course. An invalid or unknown course designation is never downgraded to a
general slot; its interval is reserved as a conflict, so overlapping general
and other-course windows lose that overlap instead of opening it to another
course. The effective available budget is the raw resolved daily budget capped
by effective slot minutes and hard ceilings, while the raw budget is retained
separately (`rawBudgetMinutes` in queue/day plans, summary `budgetMinutes`, and
clipped `availableMinutes`); each continuous activity must fit whole inside one
matching-course or general slot (warmups stay contiguous before encoding, short
slots favor review, unplaced items keep their reason). The same slot input
feeds today's queue, the horizon simulation and preview. When Personal System
exposes an effective `followConfirmed` authorization, Dtudy reads its read-only
`/api/learning/planner-input` endpoint and uses those clipped confirmed slots
and daily cap; a same-day manual budget (including zero) still wins, an
unavailable PS service or disabled follow falls back to autonomous Dtudy
scheduling without caching old permission, and an enabled follow containing an
invalid or unknown course designation stays in follow mode with that interval
reserved as a conflict rather than disabling follow into unlimited autonomous
scheduling. In the day input contract an omitted `slots` key means no
confirmed-slot override (normal budget resolution applies); an explicit
`slots: []` means confirmed zero slots for that day and caps capacity to zero.
Personal System's planner baseline omits the property on days without study
intervals, while follow input keeps explicit per-day confirmed slots; when
following has a confirmed calendar projection, baseline days sent to `compare`
and `scenarios` also keep explicit slots (including `slots: []` for
zero-capacity days), while non-follow snapshots send explicit empty slots only
when scheduled study existed but was clipped away.

The explicit daily budget lives in `data/learning-budget.json` and applies to
every queue read for that local day — `0` is a real budget. Reads never write
it; only a deliberate learner action (a deep link or Today) does. Today can
also edit or clear the selected term's persistent `dailyBudgetMinutes`
independently of today's override; when neither exists the fallback default is
180 minutes. Saving either control validates integers 0–1440, emits queue
(and curriculum, for the term) events, and republishes the learning summary.

### Results, risks, time source and activity settlement (B5/C8)

The read-only summary also carries optional `timeSource` (`ps-follow-slots` or
`dtudy-autonomous`), `goalRisks` (status/risk status, evidence/scope/time
assumptions, reasons and target retention — never displayed as a mastery score
by Personal System), `forecastAssumptions` (each date's budget resolution and
hard-block state), `durationCalibration`, and `inProgressActivities` /
`completedActivities`. Activities come from real session records with their
exact course/chapter/activity reference; when no trusted measured duration
exists, `durationMinutes` and `durationSource` stay null and neither the
session timestamps nor model wait time are converted into study minutes. No
keyboard/mouse or new timing collection exists. Replaying a refresh never
duplicates an activity. The Calibration helper (`src/core/scheduler/calibration.ts`)
compares estimated and actual minutes only for trusted samples, grouped by
course and activity type; too few samples stay `insufficient_data` with sample
and missing counts rather than inventing a bias.

### L3 move candidates, scenarios and consultation boundaries (M6/M7/C8)

`compare` accepts optional candidate `removedSlots` alongside `addedSlots`, so
a moved confirmed slot is simulated as removing the old slot and adding the new
one over the same snapshot. `scenarios` is a pure read-only operation over the
same curriculum, clocks and time input: it applies explicit budget adjustments,
added/removed slots, full-day blackouts, course weights and goal-scope
reductions to isolated in-memory copies only. It never mutates stores, consumes
inbox work, publishes summaries or changes budgets; repeated fixed-clock calls
and shuffled scenario order produce identical per-scenario results. Personal
System owns Agent intent/time selection and L2/L3 write policy; Dtudy only
returns the deterministic comparison, forecast assumptions and evidence/scope
gaps for explanation. Each scenario keeps its own slot-presence set so one
scenario's added/removed dates never affect another. Duration calibration reports
insufficient data for the current synthetic/no-trusted-record state without
adding capture.

Association discovery and refresh read Personal System assignment pages by
following `nextOffset` with a bounded local page limit (up to 20 pages), so a
complete source with more than 100 assignments does not look withdrawn or fail
confirmation. Refresh builds updates from a network snapshot but re-checks each
live milestone's baseline `sourceLink` inside the ledger write lock; a concurrent
unlink, resolution or confirmation is preserved rather than overwritten.

### Daily budget and milestone forecast semantics

Each simulated business day (Asia/Shanghai) resolves its own budget from that
date's adopted override, active constraints, or the term default; today's
explicit budget (including `0`) never copies into future days. Blackout dates,
an explicit zero and hard availability-window ceilings are applied after minimum
floors in an order-independent way, so a minimum constraint can never re-open a
blocked day. Each day plan keeps the raw resolved budget separate from the
effective available budget after slot/hard-ceiling clipping (and scenario budget
adjustments use the raw amount, never the slot-clipped remainder). Queue
responses expose both the day plan and the assumption used (`manual_today`,
`adopted`, `term_default`, `fallback_default`); the channel
accepts the caller's per-day `budgetAssumption` provenance alongside
`budgetMinutes`, and scenario simulations keep every unadjusted day's source
while explicitly marking only adjusted dates `scenario_override` instead of
backfilling resolved defaults as adopted overrides. A real explicit manual
budget for today still takes precedence over a possibly older supplied summary
source label.

Milestone forecasts evaluate the simulated state at the deadline, using only
activities completed on business days before the deadline day. When a deadline
falls during a simulated day and that day has activities but no confirmed clock
slots, the result keeps that day out of the before-deadline state and marks the
time assumption unconfirmed. Past deadlines, zero-target scope, all-skipped or
all-deferred targets, insufficient evidence, confirmed feasible, confirmed
at-risk and beyond-horizon forecasts are separate states; an empty target set
never reports 100% readiness. Course-scoped milestone readiness uses that
course's own simulated state, so shared nodes never borrow another course's
evidence.

### Course sources and material

Dtudy reads Personal System's course sources through four fixed GET endpoints on
`http://127.0.0.1:$PERSONAL_SYSTEM_PORT` (default `3456`): the catalogue, one
course, its lecture insights and the course-file catalogue. The adapter in
`src/server/personal-system.ts` is server-only, has a 2s timeout, copies no
token, proxies no arbitrary URL and projects the minimum a course page needs. An
unreachable or failing service reports `status: "unavailable"` — never an empty
list pretending there are no courses — and saved bindings plus manual study keep
working.

### Materials, MinerU and selected passages (F1)

The Materials tab uses the per-course `GET /api/courses/{canvasId}/local-files`
route, not the old global catalogue: its `items` map names manifest-verified
copies, `files` is the remaining local inventory, and `inventory_truncated` is
shown rather than hidden. Dtudy submits only its own course id; the server reads
the latest `canvasCourseId` and `materialDirectory` from the curriculum record.
The local directory is enumerated read-only under the existing file-access
policy, skipping hidden entries, symlinks and non-regular files; the list is
paged 20 at a time. An unbound course still lists its local directory.

Personal System owns a derived cache at
`<database parent>/mineru-cache/v1/`. Only an explicit, successful whole-document
MinerU parse of a regular file inside the current course binding is written;
partial pages, `latex_only` runs and failures do not. A record carries the source
SHA-256, parse tier/time, page count and the full pre-truncation Markdown with
its own digest. A source that changes before or after the parse discards the
record. `local-files` exposes only metadata, and
`GET /api/courses/{courseId}/mineru/{path}` re-hashes the source before returning
the Markdown; missing is 404, changed/corrupt is 409. Old files without a cache
stay readable as originals and are never re-parsed automatically.

D reads one source only after the learner selects it. `POST
/api/materials/<courseId>/read` resolves the opaque id against the current list,
reads through the fixed loopback adapter or the selected local directory, and
returns normalized LF text plus a revision (raw-byte hash for files, Markdown or
insight text hash otherwise). PDF pages are extracted with pdfjs without the
syllabus page cap; the response carries actual page ranges, and a PDF without a
text layer says so. HTML and unknown formats never render as text.

A selection is `{kind, sourceId, revision, start, end}` in UTF-16 offsets of that
normalized text, with the page when it lies inside one page. The server re-reads
the source, rejects a changed revision with 409, rejects empty selections and
more than 12000 code points, rejects cross-page selections (asking the learner
to select per page), and recomputes the slice instead of trusting the client.
Teaching posts the selection as `learningContext.material`; the server persists
the verified snapshot in the new session's graph-context marker, so the teacher
sees a quoted reference (not learner instructions) and history keeps the
passage it started with. A material session injects no chapter key points, and
its model/tool registry has no generic file, search, subagent, plugin or graph
tools; its target set is empty, so reading the passage never writes mastery.

`POST /api/materials/<courseId>/original` serves controlled PDF bytes for the
selected opaque source using the same course binding, source id, revision and
binding-key verification; it rejects stale revisions with 409, content-type
mismatch with 415 and path/URL injection with 400. The content viewer renders
one page at a time with the bundled local pdfjs worker, cmaps and standard
fonts (no CDN), supports page input, prev/next, zoom, fit width and keyboard
navigation, and destroys the document/canvas on page/material/close/unmount.
At pane widths ≥1000px the original and a text sidebar (PDF text / valid MinerU)
sit side by side; narrower panes use Original / Text / MinerU tabs. Scanned
PDFs still show the page image; corrupt or encrypted files show an explicit
error. MinerU is shown only when the valid cache matches the original source
digest, is labelled full-document parsing (no guessed page mapping), and a
changed/invalid cache leaves the original available. Page/source switches clear
the old selection so stale ranges cannot be submitted. The pre-submit summary
shows source, page/page range, target course/chapter, selected text and code
point count.

Extraction posts the same reference to `/api/maintenance`; the server resolves
it before dispatch, rejects manual source text combined with a material
selection with 400, builds an immutable source reference (`version`, course/
chapter ids, binding key, source SHA-256, body revision, MinerU Markdown digest
when relevant, selection offsets/digest/page) and records provenance under the
`material:` namespace (never a fabricated chat id). Before any graph, chapter,
epistemic or index write, `materializeNaturalChapter` runs inside the write lock:
it re-reads the latest chapter/source through the same controlled resolver,
compares binding/version/digests/selection/page, and rejects changed, deleted,
revoked or unavailable sources with a `material_changed` / `material_unavailable`
stale result (no partial write); the UI keeps the draft and disables the old
submit until reselected. Old in-flight material jobs without an immutable
reference are refused with a reselect hint. Ordinary manual extraction adds no
remote dependency, and unchanged/reordered chapters merge with the latest
chapter record. Closing, reading, a failed request or an empty selection creates
no session and writes no progress.

### Learning day, midnight and resume (F3)

`src/server/learning-date.ts` (shared pure `core/learning-date.ts`) is the single
Shanghai-day calculation used by the summary, explicit budget and Home rollover.
The export registers one timer for the next local midnight (not a fixed 24-hour
interval); when it fires, the same coalesced export recomputes, and a compute
that crossed midnight discards its old date before publishing. `0` remains a
real budget, `budgetMinutes` accepts only integers from 0 through 1440, and
queue previews never write the day file. Changing a task's study tag, date or
period invalidates the suggestion query on both ends.

The real `Home` owns the queue and mounts one `useLearningRollover` hook (the
uncontrolled standalone `TodayQueueHome` reuses the same hook, never both on one
page). It watches the visible midnight boundary and visibility/focus/desktop
wake through one coalesced path: request one coalesced export with `POST
/api/learning/summary` (even for a same-day return, so Personal System picks up
same-day confirmed-slot changes, with no prior GET probe) and then fetch the
queue. Summary failure does not block independently fetching today's queue.
Concurrent events and repeated focus/visibility in one batch share the single
in-flight run; a late response for an older day is neither committed nor
reported as loaded and triggers one fresh run for the new day. While a crossed
day is recomputing, or when today's queue read fails, the old queue is hidden
and the page shows refreshing/error with a manual Retry instead of yesterday's
suggestions; a failed same-day refresh keeps the already-valid queue. No
polling is added. Unmount clears timers/listeners and aborts in-flight requests;
no teaching messages are resent or pending questions dropped.

### Courses layout and window floor (F2)

The Electron window floor is 640×600 again. Courses measures the width left
after the shell: ≥1200 keeps the course rail beside the detail, 800–1199 uses a
compact rail that opens as an overlay and closes with Escape, 600–799 is a single
column with the header selector, and below 600 the surface is compact. The shell
sidebar temporarily collapses on the same narrow widths; the course rail never
resizes the window. Chapter action rows wrap instead of clipping, long
current-chapter buttons wrap, and the switcher/new-course controls shrink within
the header. Only tables, formulas, code and PDF canvases scroll horizontally.

Binding is explicit. The learner searches the catalogue, selects a course, sees
its exact name, code and numeric id, and confirms; only then is `canvasCourseId`
saved. Nothing is matched by name or code, so `ECE201` and `EST2303` stay
distinct. Unlinking only clears Dtudy's field. The Materials tab groups the
bound course's file metadata (verified local copy versus source index only), its
already-extracted lecture summaries and the learner's local directory. These are
read-only lists: Dtudy does not copy a directory, parse on its own or upload
source files, and a lecture summary is never written back over progress.

## Storage and notifications

[`config.ts`](../config.ts) anchors immutable prompt assets to the application root and mutable state to `LH_DATA_DIR` (default repo `data/`). Storage ports are semantic interfaces in [`ports.ts`](../src/core/ports.ts).

| Data | Files |
| --- | --- |
| Conversations, plans, usage, image snapshots, side questions | `chats/*.json` (Dtudy writes v3; new bound plugin chats v3) |
| Worker computation and delivery obligations | `jobs/*.json` |
| Propositions, chains, checkpoints, coverage | `graph/{nodes,chains,sessions,coverage}.jsonl` |
| Sources, organization, positions, render preferences | JSON maps under `graph/` |
| Preferences and prompt overrides | `settings.json`, `prompts/` |
| Core plugin writable records | `core-plugin-data/<id>/` |
| Community plugin code and writable records | `plugins/<id>/{dist,data}/` |
| Pending community plugin update (host-owned) | `plugin-updates/<id>.pending` |
| Terminal community plugin update result (host-owned) | `plugin-updates/<id>.failed` |
| Keys and custom-endpoint binding | Separate `auth.json`, selected by `LH_AUTH_FILE` |

Adapters use synchronous filesystem operations. JSONL reads skip corrupt/invalid lines; graph derivation merges repeated assertions. Some replacements use temp-file rename, but ordinary whole-file writes are not database transactions. Same-event-loop serialization is not cross-process locking or crash atomicity. Use **one server owner per data/auth profile**.

Chats and graph-family files have separate version guards; absent stamps read as v1, and newer versions are refused. Chat reads also refuse non-object JSON and malformed side-thread or side-message collections without rewriting the file. The sidebar skips refused chats and summaries with a non-string update timestamp without hiding healthy sessions. Positions are rebuildable and unstamped. Settings have their own version/sanitization policy. Format counters are not app versions. Golden fixtures exercise compatibility. Graph-store initialization removes retired ledgers, so importing stores is not a universally read-only inspection method.

`/api/chats/:id/stream` is a turn/view stream. `/api/events` is a separate window-level notification stream: an ephemeral, process-local signal to fetch canonical data. [`SERVER_EVENT_TYPES`](../src/core/events.ts) is the event vocabulary. Consumers debounce and refetch on reconnect; notifications have no durable replay. A live turn's terminal controls settlement adoption so a notification fetch does not overwrite partial state. Settlement signals the end of work, not proof of a successful disk write.

## Host and providers

Packaged Electron launches a private standalone Next child on loopback, sets data/auth paths, and loads a sandboxed renderer. Its navigation/permission and credential transport guards are desktop boundaries, not web multi-user authentication. [Desktop releases](desktop-release.md) covers tracing/packaging checks.

[`models.ts`](../src/agent/models.ts) composes Pi providers and app bridges. Strong/Cheap/Vision slots have no factory model pins. Optional teacher and examiner model/reasoning pins layer over Strong for new teaching and native practice sessions respectively (diagnostic, retest and recovered exercises included); sessions retain explicit choices from birth, historical sessions are never rerouted, and background roles resolve independently. Missing configuration/readiness refuses rather than silently choosing another provider.

API environment values override saved keys. Packaged subscription refresh credentials stay in Electron main; web/dev uses server-owned connection files. Subscription routes do not fall back to API billing. ChatGPT replays stateless history; its request adapter keeps at most 30 MiB of base64 image data, newest images first, replacing an over-budget image and older images with omission notes for that request only. Text, tool pairs and saved history remain intact. This is an image-data budget, not a total HTTP request limit. The PDF reader caps its render canvas long side at the model's resize envelope (2000 px by default, at most 2048 px) before applying the existing image processing limits. [Claude Code](claude-code.md) retains native CLI authentication/routing but bridges LearnHarness tools; [custom endpoints](custom-providers.md) bind authorization to URL/mode and resolve settings per operation. Neither route has inferred zero-dollar pricing. [Accounting](compaction-accounting.md) owns context/cache/cost semantics.

### File access and external services

Read-only file tools default to the server user's home, not a selected project or app data root. Walk exclusions reduce noise; they are not access authority. Session attachments carry local paths rather than uploads.

The **sensitive-path guard** refuses known private home locations, `.env` files, configured auth/subscription files, recognized credential temporary files, and plugin credential files following the [plugin authoring convention](plugin-authoring.md#backend-and-data). It checks named/canonical paths; walks skip protected locations. It is path-based defense in depth, not a content scanner, sandbox, metadata-hiding guarantee, or allowed-folders setting. Other sensitive files and learning records can remain readable. See [`fs-shared.ts`](../src/agent/tools/fs-shared.ts).

File/PDF/visual images share image postprocessing. Search supports Tavily, Brave, Exa, Firecrawl, hosted Ollama, and DeepSeek Search. The DeepSeek adapter uses `DEEPSEEK_SEARCH_API_KEY` independently of the model key. It sends the query and result count to DeepSeek’s standalone Search API with `need_content: false`. DeepSeek bills the account for successful nonempty searches. Page fetching is independent and does not need a search key. Dictation uses one browser recorder and a fixed per-recording engine and destination, reconfirming the selected engine against live server settings before mic capture. Deepgram mints short-lived tokens server-side and streams audio browser → Deepgram; other engines buffer bounded PCM and send it to the selected server route on Stop. OpenAI, Groq, and custom transcription servers receive WAV audio; managed Parakeet runs on the LearnHarness machine in an isolated native worker using an explicitly downloaded model. The batch route checks the confirmed settings snapshot before processing; there is no cross-engine fallback. On terminal Deepgram transport failure, finalized words are delivered to the original draft before Finish rejects; pending submit/navigation continuations stop rather than submit incomplete input. These external effects are not isolated by a scratch data directory alone.

## Trusted local plugins (API v1)

Home remembers the selected record in the browser. On a hard load, the server renders the usual shell but defers the record body and composer until hydration reads that preference. Native Graph does not wait for the plugin catalog; a saved plugin view waits for its own registration to resolve. If that view is unavailable, Home falls back to Graph without rewriting the preference. Client-only navigation reads the preference on the first render.

The [plugin architecture](plugin-architecture.md) specifies the runtime and [authoring guide](plugin-authoring.md) documents its public contract. Plugins are optional, disabled by default, and trusted like other local programs: no sandbox or permission fiction. Core and community packages use the same context API. The app loads its Core packages directly from app `core-plugins/<id>/`; writable core records live in `<learning data>/core-plugin-data/<id>/`. Community workspaces under `<learning data>/plugins/<id>/` load their manifest, browser module, Node backend and CSS/assets from fixed `dist/`, with optional source and persistent sibling `data/`. Core IDs are reserved: conflicting community copies are skipped with a visible diagnostic, not loaded or deleted. Existing explicit enable/disable choices survive app updates; startup never copies core code into user data or migrates old development records. The backend runs inside the existing Next Node server; disable is cooperative.

`instrumentation.ts` starts the server singleton in `src/server/plugins.ts`. Its `globalThis` anchor survives Next's separately compiled route modules. The native `scripts/plugin-loader.cjs` sidecar loads external CommonJS backends without asking Next to bundle user-installed code. The HTTP adapter exposes list/enable/call and allowlisted frontend assets; private plugin data and backend modules are never asset responses. LearnHarness's existing desktop-API origin protection still covers those routes. Branded host errors retain their HTTP meaning across separately compiled module instances.

`PluginsProvider` owns one frontend lifecycle per window. The external loader uses native dynamic import, not eval. Explicitly placed actions open plugin views in the main content area; Settings → Core plugins / Community plugins controls enablement and links to individual plugin settings. Registrations, subscriptions, mounts, CSS, and async teardown follow plugin lifetime. Re-enabling awaits that plugin's previous frontend cleanup; other plugins are independent. `plugins-changed` announces host availability changes; `plugin-message` carries plugin-scoped, non-durable JSON notifications. Reconnect/resync rereads host availability and lets plugin views reread their authoritative backend state.

Supported services include read-only learning records, configured/authenticated model calls, plugin-local managed agent sessions, detached workers, bounded document conversion, host-owned UI widgets, and fenced-block/tool-result renderers. Backend contributions append per-turn instructions and native Pi tools without replacing builtin prompts/tools. Builtin presentations retain precedence; missing/failing renderers leave readable fallbacks. These are trusted presentation and lifecycle boundaries, not a sandbox.

The [bounded question contract](plugin-question-contract.md) and [practice problem contract](plugin-problem-contract.md) preserve saved-schema/version and exact occurrence authority. Renderers own controlled editors and optional presentation, not routing identity or host chrome. Optional backend grading/processing runs before genuine accepted results are saved and ordinary continuation proceeds. Unknown or failed canonical sync retains readable saved content and Retry, rather than fabricating unavailability. Host Thinking, native keyboard ownership, pending siblings and stale/duplicate rejection remain authoritative.

The [session-extension contract](plugin-session-extension-contract.md) specifies frontend submission interception, explicit learner images, whole-view snapshots and surfaces. Preparation reserves the original target before awaits, finalizes dictation only for that target, and rechecks ownership without retargeting. Cancellation/failure retains drafts and pending plugin material. Acknowledgment callbacks are live best-effort API acceptance, not durable delivery or model success. Surfaces cover the whole page body including inputs, not top bar/sidebar; covered bodies remain mounted. The nonmodal right panel is a separate sibling split. For ordinary companions, `registerSidePanel` registers a factory with stable plugin-local identity, not an opening; the plugin explicitly opens it in an exact live view. Returning to that view can invoke a fresh mount for remembered entries. Explicit close forgets the opening; ad hoc `ui.openSidePanel` is still available for temporary content. [`right-panel-state.ts`](../components/right-panel-state.ts) keeps live DOM/interaction state separate from the bounded layout-only preference in [`right-panel-layout.ts`](../components/right-panel-layout.ts), and [`right-panel-restoration.ts`](../components/right-panel-restoration.ts) resolves actual activated registrations. Home, teaching and practice drafts, each session, and each plugin view have independent layout keys. Remembered entries, tab order, active/recent selection, requested visibility and preferred width survive view departure and, when storage is available, same-origin browser reload or desktop app restart on the same profile; mounts, opaque view targets, content, drafts and callbacks do not. Confirmed disabled/missing registrations are purged; transient loading or mount/read failures do not imply that an intent should be deleted. On the web the preference uses localStorage. Electron uses a bounded `ui-preferences.json` in its stable device profile through allowlisted, trusted-window IPC, independent of the renderer's changing loopback port. Each session's Session Structure filters are kept the same way ([`session-structure-filters.ts`](../components/session-structure-filters.ts)), in their own `ui-preferences-structure-filters.json` on desktop, so a build that doesn't know them, or a damaged value, can't cost the panel layout. Changed keyboard shortcuts, app and plugin, are in `ui-preferences-shortcuts.json` ([`saved-shortcuts.ts`](../components/saved-shortcuts.ts)); there localStorage stays the working copy, filled from the file at startup. Other existing preferences are not migrated. This is not a plugin data service. See the [host input/source map](plugin-architecture.md#submission-preparation-images-and-view-snapshots) and [right-panel contract](plugin-session-extension-contract.md#9-public-right-panel-contract).

## Shared dialog and interaction foundation

Native and plugin dialogs, anchored popups and page surfaces share [`interaction-layers.tsx`](../components/interaction-layers.tsx). Escape belongs to one eligible topmost owner; covered scopes cannot submit, dictate, or steal focus. Dialogs use the shared host frame, while plugins mount content through controlled HTMLElement/cleanup contracts. Settings has a single host-owned instance. Focus entry/return respects newer owners; visual stacking alone does not make one plugin the lifetime owner of another plugin's surface. See [plugin UI contracts](plugin-authoring.md#controlled-host-ui) and [plugin architecture](plugin-architecture.md).

## Verification starting points

Tests use injected engines/ports, fake transports, and renderer seams. Start with `chat-flow`, `session-core`, `turn-recovery`, `job-delivery-recovery`, `extraction`, `notes-import-route`, `practice-flow`, `prompt-overrides`, `golden-fixtures`, and `plugin-*` under `tests/`. Fixture checks establish their exercised contracts, not live account entitlements, teaching quality, or cross-process durability. Commands and runtime prerequisites belong in [Development](development.md#checks).
