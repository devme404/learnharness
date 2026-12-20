# Context, caching, and costs

Click the context/cost row beneath the composer to open **Session stats**. The context measurement, cache-hit rate, and dollar estimate answer different questions; none is a provider invoice or a guarantee about the next request.

## Conversation meter

The numerator is the latest qualifying completed conversation response's native Pi **input + output + cache read + cache write** tokens. Reasoning is already included in output. Partial updates, errors, aborts, invalid counts, and all-zero usage do not replace the last measurement. Summarizer usage never supplies this meter.

Antigravity is the exception: ACP prompt usage can be cumulative across many tool steps. Its numerator uses the separately reported `usage_update.used` context occupancy, recorded as optional `cliContextUsed` message metadata. Cumulative usage remains intact for accounting. An absent or invalid occupancy report does not supply a new measurement, including on older saved records.

The denominator follows the selected model's catalog limit. Custom models use their pinned/reported/fallback budget. Claude Code and Antigravity instead use a valid CLI-reported effective budget for this session's matching model, which may be lower because of CLI auto-compaction. Missing limits remain unknown, not invented.

Changing models keeps the numerator but does not borrow another model's CLI budget. Successful compaction invalidates earlier measurements: `? / maximum` remains until a new qualifying response; CLI budget metadata is invalidated too.

### Observed cache-hit rate

Expanded Session stats shows **Cache hit rate** only after positive cache reads are recorded and inputs are valid. It is a session-wide, prompt-token-weighted ratio, not an average of per-call percentages:

```text
sum(cache read) / sum(fresh input + cache read + cache write)
```

Output is excluded; one-hour writes are a subset of writes and are not counted twice. Missing cache counts mean no recorded reuse, not proven misses. This describes observed usage, not cache warmth, future hits, savings, or retention duration. See [`sessionCacheHitRate`](../src/core/prices.ts).

## Prompt-cache retention

Under **Settings → Agent → Models → Show advanced settings**, each Strong/Cheap/Vision slot has a **Cache** dropdown. Hiding advanced settings does not reset it.

| Choice | Request behavior |
| --- | --- |
| Pi default | Leave `cacheRetention` unset, preserving Pi behavior, including `PI_CACHE_RETENTION=long` where honored. |
| Don’t request caching | Pass Pi's `none` preference; providers may still cache automatically. |
| Short retention | Pass Pi's `short` preference. |
| Long retention | Pass Pi's `long` preference; cache writes may cost more. |

These are **provider-dependent preferences**, not fixed-duration or cache-hit promises. Some adapters ignore them, subscription transports may omit them, and custom endpoints may reject unsupported parameters. LearnHarness does not retry with a different preference.

Sessions inherit Strong's retention preference while keeping their own model choices. Background roles inherit their assigned slot's preference, even with a model override; summarization uses the conversation preference. Changes apply at the next model request, including an existing loop, without altering an in-flight call or issuing warm-up calls. Explicit choices override Pi's retention environment preference; Pi default removes the explicit choice.

For supported Anthropic routes, Short/Long map to five minutes/one hour, with cache writes costing 1.25×/2× ordinary input; reads use discounted cache-read pricing. Longer retention can help across pauses but cost more for a single call or short job. Other providers differ. Consult [Anthropic caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) and [OpenAI caching](https://developers.openai.com/api/docs/guides/prompt-caching) for current mappings/prices.

## Spending

The server uses Pi AI's catalog and public `calculateCost`; the browser receives derived estimates, not a separate rate table. Catalog updates can reprice history without mutating saved usage.

| Route | Meaning |
| --- | --- |
| API providers | Dollar estimates when catalog model and required usage detail are available. |
| Built-in subscription connections | Labelled plan usage through explicit logical provider IDs, not API dollars. |
| [Claude Code](claude-code.md) | CLI tokens retained; dollar costs unpriced. CLI result-line dollar totals are not imported; routing/billing belongs to the CLI. |
| [Antigravity](antigravity-acp.md) | Native ACP prompt usage retained; dollar costs unpriced. Antigravity manages subscription allowances. |
| [Custom/local endpoints](custom-providers.md) | Tokens retained; unknown/unpriced costs, not $0. No rate editor. |

Mixed sessions sum known API estimates and retain subscription/CLI labels. Unpriced turns remain unpriced, not free. Summarizer spending counts under the same rules but does not populate the conversation meter.

Saved input counts are Pi-normalized **fresh input**, disjoint from cache buckets; do not subtract cached reads again. Old records missing a cache-write retention split, or tier-priced multi-call jobs missing per-call detail, stay unpriced where that detail could change the result. They are not reconstructed from aggregates. Flat-rate historical jobs can remain priceable with sufficient counts.

## Phase 0/1 offline replay, cost accounting, and follow-up

The Phase 0/1 baseline tools are read-only local commands. They print one
sanitized aggregate JSON object (fixed categories/channels/roles, anonymous
provider/model ordinals, fixed error codes) and never emit raw messages, paths,
chat/job/event identifiers, provider/model names, or hashes. They make no
network requests, call no model, and write no learning state.

```bash
# Synthetic regression suite (only synthetic fixtures/records)
NODE_ENV=test node --import tsx --import ./tests/setup/isolated-data.ts --test \
  tests/context-replay.test.ts tests/context-cost.test.ts \
  tests/context-followup.test.ts tests/context-blind-review.test.ts

# Frozen 62-scenario registry summary (synthetic fixture only)
node --import tsx scripts/context-replay.ts scenarios

# Deterministic read-only replay of saved chats at every message boundary
node --import tsx scripts/context-replay.ts replay --source <read-only-chats-dir> \
  [--scenarios <scenarios.json>] [--max-files <n>] [--max-bytes <n>]

# Sanitized cost/token/calibration aggregates; jobs are optional and explicit
node --import tsx scripts/context-cost.ts --source <read-only-chats-dir> \
  [--jobs <read-only-jobs-dir>] [--max-files <n>] [--max-bytes <n>]

# Whole-request old/new estimate calibration from a local shadow requests.jsonl
node --import tsx scripts/context-calibration.ts --source <read-only-requests.jsonl> \
  [--max-bytes <n>]

# Post-hoc 24h/7d observational follow-up from an explicit events ledger
node --import tsx scripts/context-followup.ts --source <read-only-chats-dir> \
  --events <read-only-events.jsonl> [--max-files <n>] [--max-bytes <n>] \
  [--max-event-bytes <n>]
```

**Synthetic vs real.** The 62-scenario fixture and all unit tests use
synthetic, content-free fixtures; they validate structure, isolation,
determinism, and sanitization only. Real historical chats/events must be passed
explicitly as read-only paths, are never committed or printed, and only
sanitized aggregates may leave the local machine. Phase 0 historical fixed
replay and the separate counterfactual blind-review protocol are never mixed or
summed. A baseline report establishes no real teaching-quality conclusion.

**Shadow usage observation (Phase 1).** Local shadow observation is opt-in and
off by default: set `LH_USAGE_OBSERVATION=1` only on the machine you intend to
observe. When enabled, the real main-session/ACP request path appends
numeric-only records to the local file
`PATHS.debug/usage-observation/requests.jsonl` (under the local data
directory's `debug/usage-observation/requests.jsonl`), stops at the configured
local byte cap (20 MiB), ignores duplicate `requestId`s, and records no message
text, tool arguments/results, ids, paths or credentials. Missing provider fields
stay `null`. The switch makes no network call, changes no request or learning
state, and the file is local diagnostic data: never commit it or paste it into
issues/docs. Use the CLI above with an explicit read-only path to get one
sanitized JSON report of numbers and fixed enums (no paths, ids, model/provider
names, hashes or content). It rejects symlinked or oversized source files.

The calibration CLI deduplicates by `requestId`, excludes failed, ACP,
uncalibrated and incomplete-usage samples, and reports old/new whole-request
estimate error per category (`chinese`, `english`, `formula`, `code`, `image`,
`tools` schema). Groups may overlap: one request can contribute to several
groups, while explicit unavailable/missing counts stay separate. It reports only
whole-request total estimates against complete provider prompt usage; it cannot
obtain or claim real per-category token usage (system/tools/history/content
splits are estimates only), publishes no single calibration coefficient, and is
not a provider invoice or billing guarantee.

**Historical projection limits.** Saved chats do not retain the complete
historical wire request: system prompts, tool schemas, scopes, evidence and
image data may be absent or only partially preserved (some chats may contain
partial scope text or image references/payloads, but not the full request
wire), so transcript-only calibration expects systematic error and publishes no
single coefficient; low-sample roles omit percentiles. Missing usage fields stay
`null`/missing, never zero; known USD is an explicit lower bound whenever calls
are unpriced, subscription-billed, or incomplete. ACP/Antigravity prompt usage
accumulates across internal tool steps: it remains in spend/token totals but is
excluded from single-step prompt-window calibration. CPU, I/O, storage, and
latency costs are not observed and are reported as missing. Human
judgement/follow-up metrics are observational and cannot establish real model
quality by themselves.

**Rollback.** Phase 0/1 CLI/report and shadow observation code do not change the
online request, prompt, compaction, or persistence path and have no schema
migration or stored state. Rollback is turning off the local observation switch
(unset `LH_USAGE_OBSERVATION`, restoring the default-off state), stopping the
offline commands, and reverting the relevant offline commit(s) (or restoring
the previous report version); original chat, job, event and local observation
files remain untouched. If source reading or isolation looks anomalous, stop
the run, preserve the read-only raw data, fix the reader, and re-run from a
fresh read-only snapshot instead of using incomplete aggregates.

## Phase 3/4 evidence, scope, and cache accounting

The second-batch Phase 3/4 paths are independent: the Phase 3 evidence read
cache is default-on (`LH_CONTEXT_EVIDENCE_CACHE` unset or `1`; explicit `0` or
any other explicit value disables it and clears entries on the next read),
while `LH_CONTEXT_EVIDENCE=1` and `LH_CONTEXT_SCOPE=1` remain opt-in and
default-off. Unset or non-`1` for those two keeps the previous bounded evidence
projection, prompt, and compaction behavior. No schema migration, long-term
reindex, or new retrieval tool is introduced.

- **Evidence read cache (`LH_CONTEXT_EVIDENCE_CACHE`)**: process-local bounded
  cache for `newestFirst` saved-chat reads only (64 entries or 64 MiB source
  bytes; this source-byte cap is not an actual memory ceiling); validated
  records are cloned on return, invalidated by directory/file identity and
  version, and never store graph projections. Every read, including warm hits,
  still safely opens each file and rechecks identity/version/permissions via
  file-handle stat; a hit skips body reading and parsing. Cold misses do not
  evict warm entries. Disabling the switch (explicit `0` or any other explicit
  non-`1` value) clears memory entries on the next read and returns to the
  original bounded read path.
- **Evidence projection (`LH_CONTEXT_EVIDENCE`)**: keeps structured original
  text, sources, stable evidence id, and parseable `lh-evidence://v1/...`
  locations while model-facing notes render only bounded excerpts. Exact-text
  visibility dedup requires explicit current-model-visible messages (ordinary
  API/custom providers only; CLI/native, ACP, subscription, and unknown
  visibility skip dedup), unique message ids, single-block exact normalized
  text in the effective projection (respecting compaction cut, failed/aborted/
  pending/truncated drops, citation rewrites, and non-visible thinking).
  Similar text, cross-block joins, other-session copies, and uncertain
  visibility retain the text. High-confidence misses and later independent
  same-target successes are paired atomically; fallback timestamps, local plan
  slugs, partial target overlap, hint-assisted work, and choice-only checks do
  not assert repair. Multi-target evidence is retained only when every target
  node is in the allowed set; an empty allow-list is never expanded to all.
- **Scope projection (`LH_CONTEXT_SCOPE`)**: only built-in active unfinished
  practice with a verified single target and real lookup capability (`practice`
  kind, authorized active non-material course scope, readable graph, non-CLI/
  native/subscription selected model, query tools enabled) projects the target,
  authorized direct prerequisites, and confirmed confusions; the permission set
  itself is unchanged. All other cases (planning/teaching/probing/sidecar/free,
  material/chapter/restricted, explicit selection, helper present, no/multiple
  targets, no lookup, mixed-authorization chain, graph error, or no character
  savings) fall back to the full authorized scope prompt and current step with
  an explicit reason. The manifest is emitted only through the existing
  `LH_PROVIDER_EVENTS=1` provider-event debug output as enum/number/boolean
  fields, with no ids, names, text, paths, or content.
- **Read-only sanitized scripts**: `scripts/context-evidence-compare.ts`
  (`--source <chats-dir> [--max-files <n>] [--max-bytes <n>]`, defaults
  500/32 MiB) and `scripts/context-scope-compare.ts` (`--synthetic`, or
  `--source <chats> --graph <graph-dir> --courses <courses.json>` with the same
  defaults) emit aggregate JSON with fixed enums/numbers only: no raw text,
  ids, paths, hashes, network calls, or model calls. The evidence comparison
  runs with empty visible messages, so it does not claim dedup savings; scope
  comparison recomputes the current final session snapshot only, not historical
  graph state. Reported characters are not measured provider tokens, and no
  real token or tool-round-trip claim is made.

Limitations: multi-round teaching blind evaluation and real compaction-recovery
samples are not yet complete; no full graph version index or long-term
migration was added. Rollback is disabling the independent switches (explicitly
disabling the default-on read cache with `LH_CONTEXT_EVIDENCE_CACHE=0` or
another non-`1` value so the next read clears the in-memory cache, and
unsetting/not enabling the opt-in evidence/scope switches to restore legacy
behavior); original chats, evidence archives, graph ledgers, and local
diagnostic data remain untouched.

## Phase 5–10 rules, tool context, side chat, prefix, capacity, and release accounting

The third- and fourth-batch paths are opt-in and independent, all default-off:
`LH_CONTEXT_RULES=1` (with optional per-rule
`LH_CONTEXT_RULES_FALLBACK=<ruleId,...>`), `LH_CONTEXT_TOOL_SCHEMA=1`,
`LH_CONTEXT_TOOL_OUTPUT=1`, `LH_CONTEXT_SIDE_CHAT=1`,
`LH_CONTEXT_SIDE_CHAT_ACP=1`, `LH_CONTEXT_PREFIX=1`, and
`LH_CONTEXT_CAPACITY=1`. Unset or non-`1` keeps the previous prompt, tool,
side-chat, prefix, and compaction paths. Phase 9 modules are still being
finished in the working tree; the report does not treat them as a published
stage. No real teaching-quality equivalence, default enablement, or billing
saving is claimed.

- **Rule ledger (`LH_CONTEXT_RULES`)**: the source prompt fragments remain the
  sole authority. The ledger indexes source lines in the fixed migration order
  with rule id, source file/location, exact quote, stable key, trigger,
  priority, conflict policy, category, residency, injection phase, dependent
  tools, scenarios, and override/fallback versions, and verifies per-file
  source digests. Source drift, missing sources, unresolved conflicts, or an
  invalid ledger fall back to the original composition with a fixed reason.
  Enabled user overrides stay verbatim, unfiltered, and unduplicated. Practice
  gates drop only special capability sections; resident prompt, verification,
  stop, and safety rules stay protected. The rule manifest contains enums,
  counts, ids, and ordering only (no source prose, override text, or chat
  identity) and is emitted only through existing debug events.
- **Tool schema grouping and output recycling (`LH_CONTEXT_TOOL_SCHEMA`,
  `LH_CONTEXT_TOOL_OUTPUT`)**: grouping only reorders the existing tool
  registry into stable groups; tool objects, descriptions, constraints, and
  examples stay byte-identical, with no dynamic discovery or shortening.
  Output recycling is a pure per-request-view transform. Only under verified
  tight capacity pressure, on an ordinary API/custom channel with known
  provider, no duplicate identifiers, a resolved active compaction visibility
  boundary, an earlier still-visible exact single-text raw payload from
  `read`/`ls`/`find`/`grep`, and a shorter reference does it replace a later
  duplicate with a recoverable reference. Proof/verdict/citation/version fields
  and persisted messages are never mutated; errors, images, mixed blocks,
  non-identical text, extension-shadowed builtins, and large outputs (including
  a 50KB `read`) are untouched. Unknown window/estimate, non-tight pressure,
  unverified channel, duplicate ids, uncertain visibility, no redundant
  payload, failed recovery verification, or internal error return the original
  view with a fixed fallback reason. Manifests contain enums, counts, recovery
  handles, and verification status only. The offline tool replay reads only an
  explicit source directory; its recycling figure is a simulated-pressure
  upper bound, not online savings, and historical failure rates are not
  version-quality evidence.
- **Side-chat context (`LH_CONTEXT_SIDE_CHAT`, `LH_CONTEXT_SIDE_CHAT_ACP`)**:
  ordinary and ACP/native side chats have independent switches. Selection uses
  deterministic text classification without an extra model call and only the
  existing spoiler-safe public lesson projection; missing/ambiguous context or
  review/summary intents expand to the original authorized public lesson.
  Private answers, hidden grading, unpublished solutions, internal scores, and
  private summaries stay isolated. Ordinary side chat remains tool-less; ACP
  applies selection only to its native handoff and keeps history isolated and
  the main record unchanged. Main-session entries remain append-only raw
  increments; when either switch is on, shared exchanges carry explicit
  source and public-visibility markers, and private content is never merged
  automatically.
- **Stable prefix and cache accounting (`LH_CONTEXT_PREFIX`)**: the pure
  builder partitions already-composed text and only adopts a layout when its
  output is byte-identical to the existing composed system prompt. Ordinary
  API, subscription, and custom profiles may place identity/tools/resident
  rules ahead of dynamic evidence/overrides/runtime rules; Claude Code and ACP
  preserve original order, while unknown provider, plugin instructions, or
  unknown part kinds fall back to original text and order. Temporary overrides
  remain in the suffix and apply immediately. The manifest reports channel,
  breakpoint policy, layout/reason, part counts, stable-prefix hash/chars, and
  contiguous-prefix status without prompt text or identifiers. Cache usage
  separates uncached input, cache read, cache write, cache-write-1h subset, and
  output; absent fields stay `null` with a missing list, never zero or assumed
  hits/savings. Per-channel real cache behavior is still pending verification.
- **Dynamic capacity and compaction provenance (`LH_CONTEXT_CAPACITY`)**: with
  a known model window W and reserve R (at most 16,384 tokens and the model's
  `maxTokens`), hard input capacity is W−R while the trigger threshold stays
  separate. A small window lowers the trigger to hard capacity; an unknown
  window keeps the configured threshold and records unknown markers rather
  than inventing a hard overload. Anchored usage already includes the system
  prompt and is not charged again; unanchored heuristics count the prompt once
  and mark usage unknown. Dynamic tails follow legal message boundaries and
  structurally protect caller ids, explicit graph selections, pending poses/
  tool calls, the active problem and thinking submission, the current turn,
  latest error/repair pairing, and latest source/citation-bearing message.
  Reclaim-tier decisions are recorded explicitly: earlier projections count
  once; exact-duplicate view, recoverable tool projection, low-relevance
  evidence, and graph background are conservatively retained unless recovery/
  relevance is verified; history summary is selected only when triggered and
  the cut can advance; hard-capacity or protected-content failure reports
  overload with configured/trigger thresholds, window, reserve, hard capacity,
  before/after estimates, protected/tail/summary-reserve/recoverable budgets,
  unknown markers, unresolved reasons, and reclaim outcomes. Overload returns
  an explicit preflight refusal without sending or truncating history;
  non-advancing cuts cannot regenerate the same summary or replace an existing
  marker; post-summary re-estimation rejects oversized summaries, dropped
  protected messages, or bridge failure before commit. Capacity prompts ask
  the summarizer not to duplicate resident/protected facts or unchanged prior
  conclusions and citations. Compaction markers may store this numeric/enum
  provenance only, never learner text. Real compaction/recovery samples and
  protection acceptance remain pending.
- **Offline release gate and follow-up limits**: `scripts/context-release.ts`
  is a fail-closed local aggregator over supplied sanitized aggregates and the
  frozen synthetic scenario registry; it never reads real chats, data/,
  credentials, or the network by itself. The 62 registered scenarios are
  coverage, not evaluated passes: automatic judge, human review, and long-term
  follow-up are reported separately. Quality, per-channel cost, and 24h/7d
  long-term gates require paired baseline/candidate values, confidence
  intervals covering the paired difference, and non-regression structure;
  complete single-version samples or opaque supplied flags do not approve.
  Unknown/unpriced cost, missing or insufficient 24h/7d samples, incomplete
  stage records, all-disabled stages, or any severe regression retain the
  baseline or trigger stop/rollback with fixed reason codes. Even an automatic
  approval does not claim real teaching equivalence, and the report states
  real model quality as not established. The gate supports only supplied
  local aggregates; real candidate billing, seven-day samples, real compaction
  recovery, and per-channel real cache/estimate-error conclusions are not yet
  available, and historical replay may contain no recoverable duplicate tool
  output.

Both scripts accept explicit placeholders and are offline/read-only:
`node --import tsx scripts/context-release.ts --input <sanitized-release-input.json>`
and `node --import tsx scripts/context-tool-replay.ts --source <read-only-chats-dir>`.
Rollback is disabling each independent stage switch to restore the prior path
while keeping manifests, original chats, archives, overrides, and local
observation files untouched; no dual path writes duplicate learning state or
schedules duplicate background work. Full delivery status, transition-path
maintainer roles, enable/removal conditions, structural checks, and release
limits are recorded in
[context-optimization-results.md](./context-optimization-results.md).

## Compaction and maintainer references

Compaction summarizes older context for future requests; original messages remain stored. The next-request estimate is separate from the displayed last-call measurement: it anchors on reported usage, estimates later messages, and falls back to active-transcript/system-prompt heuristics. Antigravity anchors on context occupancy rather than cumulative tool-turn usage; without occupancy the estimator falls back to an earlier valid anchor or the existing transcript heuristic. The trigger is the smaller of the configured threshold and catalog window minus reserve. Unknown catalog windows use the configured threshold alone; CLI display metadata does not change that trigger.

[`src/core/compaction.ts`](../src/core/compaction.ts) ports cutoff selection and default sizing heuristics from **@earendil-works/pi-coding-agent 1.4.0**, without a coding-agent dependency. It walks backward to an approximate **20,000-token retained tail**, selecting a valid user/assistant boundary and preserving preceding calls when trailing results require them. Text/thinking/tool names/arguments use characters ÷ 4; images get a fixed 1,200-token allowance. Whole messages can overshoot; this is not an exact size guarantee, and encrypted signatures are not measured or stripped.

LearnHarness retains its own educational summary prompt, plan continuity, scheduling, authorization, and persistence. A cut dropping no history does not summarize. Requests include the latest summary once, then the retained transcript; later summaries receive the prior summary once plus newly superseded material. Unresolved cutoffs retain the existing full-history fallback. Output-limit (`length`) summaries fail rather than checkpointing incomplete output.

### Optional reasoning-aware estimates (OpenAI Responses only)

Under **Settings → Agent → Context**, immediately below the compaction threshold,
**Include reasoning in token estimates (OpenAI Responses only)** enables a
reasoning-aware extension to the native heuristic. It defaults **off**, including
for existing settings without `compaction.includeReasoning`. Changes apply to
future compaction checks, not a compaction already in progress, and do not recut
existing summaries.

The readable-content heuristic can substantially undercount a retained tail
containing opaque reasoning, even when provider usage correctly triggers
compaction. With the option on, saved response-level output usage supplies a
**floor** on the readable-content estimate for assistant responses that:

- use `openai-responses` and match the selected model's API, provider, and model ID;
- contain at least one thinking block with a nonempty `thinkingSignature`, even
  when readable thinking is empty;
- have valid positive safe-integer output usage and are not errored or aborted.

Output usage already includes reasoning: it is charged **once per response**, not
per thinking block, and is not added to the readable estimate. The estimator
never converts ciphertext length to tokens or uses context-wide input/total
usage as a per-message size. Other models, APIs (including OpenRouter's Chat
Completions route), unsigned messages, and unusable output readings retain the
original heuristic.

The option affects retained-tail cutoff selection and next-request estimates in
both the turn-start gate and background settle check, including the fallback
immediately after compaction invalidates the previous provider-usage anchor.
Provider-reported usage anchors otherwise remain unchanged. Saved output usage
is a replay-size proxy, not an exact measurement of the next request: neither
mode guarantees a measured 20k tail. The threshold, recent-tail budget, and
assistant/tool/question boundary rules are unchanged.

This option does **not** add thinking text to the summarizer's input, strip
signatures, rewrite saved history, or change the conversation meter. Regression
coverage: [reasoning accounting](../tests/compaction-reasoning.test.ts),
[both service entrypoints and an identical-snapshot on/off comparison](../tests/compaction-service.test.ts),
[settings persistence/defaults](../tests/settings-store.test.ts), and
[Settings toggle](../tests/render-settings.test.tsx). The comparison uses a fixed
synthetic summary and saved usage; it does not measure real provider input.

### Implementation references

Implementation: [`server/compaction.ts`](../src/server/compaction.ts), [`context-usage.ts`](../src/core/context-usage.ts), [`server/pricing.ts`](../src/server/pricing.ts). Regressions: `compaction-native-parity`, `context-usage`, `pricing-native-parity`, `subscription-usage`, and `session-cache-hit-rate` under `tests/`, plus CLI/custom-provider suites.

## Upstream attribution

The cutoff/estimator port adapts MIT-licensed code from
`@earendil-works/pi-coding-agent` 1.4.0, author Mario Zechner (published package
metadata). The inspected `dist/core/compaction/compaction.js` SHA-256 is
`f51e78ef1da66b5803fc91e185f07b968f8f989ab9326b7744958416aad3f6f6`.

MIT License

Copyright (c) Mario Zechner

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
