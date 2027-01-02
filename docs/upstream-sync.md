# Syncing upstream LearnHarness

Dtudy tracks upstream LearnHarness while retaining the LearnHarness desktop
`appId` and existing `LearnHarness` profile directory, using `Dtudy` as the
user-visible desktop product name, and keeping Dtudy additions such as
`dtudy://` links and the packaged updater off-switch. This guide gives the
repeatable merge procedure, required checks, and version policy for maintainers.
Run the checks on the merged tree and record anything unrun or blocked.

## Source commit and ancestry

Merge a real upstream commit that exists in the local Git object database. Do
not merge a moving branch name or a hand-copied tree. Do not manufacture
ancestry with grafts, `git replace`, `git commit-tree`, `-s ours`, or a squashed
commit described as a merge.

1. Start from a clean fork tip and create a sync branch.
2. Obtain the exact upstream source commit locally by fetching upstream or from
   an existing local fetch. For example, the 0.9.3 sync source is
   `0f4252e283bce5b37b1f91fe8e6f505287e307d5` (`Preserve chat page seed values across React Flight (#1662)`).
3. Resolve and inspect that commit before merging:

   ```sh
   UPSTREAM=$(git rev-parse <upstream-commit-or-ref>)
   git show --no-patch --format='%H %s' "$UPSTREAM"
   git merge-base HEAD "$UPSTREAM"
   ```

   A missing merge base means the local history is incomplete. Fetch the
   missing ancestry.
4. Perform a real merge and resolve conflicts on the working tree:

   ```sh
   git merge --no-ff --no-commit "$UPSTREAM"
   ```

   After committing the resolved merge, its parent list must contain both the
   previous fork tip and `$UPSTREAM`:

   ```sh
   git show --no-patch --format='%P' HEAD
   git merge-base --is-ancestor "$UPSTREAM" HEAD
   ```

Do not resolve whole trees with `--ours` or `--theirs`. Read both sides, keep
required behavior from each, and stage only the files each change owns.

## Fork versions and dependencies

The fork owns the app shell version independently from upstream releases. Keep
`package.json`, `package-lock.json` (both the top-level `version` and
`packages[""].version`), and packaging metadata on one deliberate app version.
The current app version is `0.9.3`, adopted to match the integrated upstream
runtime and satisfy Core plugins whose `minAppVersion` baseline requires
`0.9.0`, such as Session Notes. Do not copy an upstream version change without
making and recording that decision.

Keep the LearnHarness desktop `appId` (`com.learnharness.LearnHarness`) and
existing profile, with desktop `productName` (`Dtudy`) and its generated icons.
Keep Dtudy additions
including `bin/dtudy`, `dtudy://` protocol handling, the packaged
`electron/update-policy.json` switch that disables upstream updates, the
isolated test data preload, and fork scripts.

Keep new root dependencies only when the merged code needs them and they are
compatible with the fork's supported runtime. Update `package.json` and
`package-lock.json` together and inspect the dependency diff. Plugin
`package.json`, `package-lock.json`, and `manifest.json` versions remain
independent of the app version. A new upstream Core plugin may declare a higher
`minAppVersion` than the current app version, and Core staging validates that
baseline. Decide explicitly whether to raise the app version, as the 0.9.2
sync adopted `0.9.2` and this 0.9.3 sync adopted `0.9.3` to match the
integrated upstream, or to adjust or omit the plugin before running build
gates. Do not silently rewrite a plugin or app
version to bypass validation.

Verify the package files after conflict resolution:

```sh
node -e '
const fs = require("node:fs");
const p = JSON.parse(fs.readFileSync("package.json", "utf8"));
const l = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
if (p.version !== l.version || p.version !== l.packages[""].version) throw new Error("package/lock versions differ");
for (const section of ["dependencies", "devDependencies"]) {
  if (JSON.stringify(p[section] ?? {}) !== JSON.stringify(l.packages[""][section] ?? {})) throw new Error(`${section} differ`);
}
console.log(`package verification ok: ${p.version}`);
'
```

Run `npm ci --dry-run --ignore-scripts` or an offline equivalent when available
to confirm the lockfile still resolves without changing installed packages.

## Preserve IPC and desktop boundaries

Resolve Electron conflicts in [`electron/main.cjs`](../electron/main.cjs),
[`electron/preload.cjs`](../electron/preload.cjs), and the renderer together.
The preload bridge is the renderer's only Electron surface, and channel names
must match between main and preload.

Keep these invariants through the merge:

- `contextIsolation` and renderer sandbox remain enabled. Expose only explicit
  `window.lh` methods. Do not add arbitrary filesystem, shell or DOM File IPC.
  `getPathForFile` resolves only an OS-backed `File`.
- Main-process handlers validate the trusted sender/origin and allowlisted
  payloads. Keep upstream's zoom, `expandWindow(minimumCssWidth)`, appearance,
  startup-message, subscription and `uiPreferences` channels together with
  Dtudy's buffered `onDeepLink`/`dtudy://` handling, ChatGPT login/copy/open
  controls, and update-policy off-switch.
- `uiPreferences` stays host-owned with bounded keys/codecs, exact-sender
  checks, and `ui-preferences.json` in the stable userData profile. Do not turn
  it into a generic plugin data store.
- Keep packaged subscription refresh credentials in main/private transport and
  web/dev credentials beside `LH_AUTH_FILE`. Subscription routes do not fall
  back to API-key billing. Preserve navigation and permission guards plus
  origin protection on desktop API and plugin HTTP routes.
- The preload is not a security boundary by itself. Main handlers must enforce
  sender and payload rules.

## Preserve learning and plugin invariants

The server owns durable learning records and agent runs. The browser projects
them. Merge resolutions must preserve:

- Save accepted input before inference. Settlement saves partial output and
  usage. Surface failed writes.
- Treat `toLlmMessages` as the provider projection and `projectView` as the UI
  projection. Neither is a stored format. Chat and graph format guards refuse
  newer versions without rewriting files, and golden fixtures cover
  compatibility.
- One server owner per learning-data/auth profile. Same-event-loop
  serialization does not provide cross-process locking or crash atomicity.
- Core and community plugins keep separate code/data locations, reserved Core
  IDs, default-disabled discovery, and trusted-code boundaries. Plugin learning
  APIs remain read-only. Host infrastructure contains no feature-domain logic.
- Question and practice renderers own presentation. They do not own host routing
  identity, submission authority, keyboard ownership, or saved-record
  fabrication.
- Tests use synthetic fixtures and injected engines/ports. They do not prove live
  account access, model teaching quality, or cross-process durability.

See [Architecture](architecture.md) and [plugin architecture](plugin-architecture.md)
for the full contracts.

## Preserve module boundaries

Keep dependencies flowing through the documented layers in
[`docs/architecture.md`](architecture.md#code-boundaries):

| Area | Responsibility |
| --- | --- |
| `app/` | Pages and HTTP transport |
| `components/` | Browser state and presentation |
| `src/server/` | Composition, admission, liveness and HTTP services |
| `src/agent/` | Agent construction, tools, providers and workers |
| `src/core/` | Browser-safe contracts, projections and domain algorithms |
| `src/store/` | Filesystem adapters |
| `electron/` | Desktop launch, IPC, guards and updater |
| `plugins/` | Trusted feature packages and their own build/test setup |

Preserve import restrictions in [`eslint.config.mjs`](../eslint.config.mjs).
The shell imports `src/` only through core/server barrels, core does not import
IO layers, and agents do not import server/store adapters. Use injected contexts
or ports for cross-layer needs and avoid compatibility shims to silence a
conflict. Host plugin infrastructure stays separate from individual plugin
behavior.

## Thin-seam maintenance rules

Keep Dtudy-specific behavior in sibling `dtudy-*` modules and leave stock
upstream files as close to upstream as possible. The thin seams established
for the 0.9.2 sync and retained in the 0.9.3 sync are:

- **Styles:** `app/dtudy-theme.css` imported from `app/globals.css` (+4
  lines: comment and import). Keep `scripts/check-ui-tokens.mjs` scoped to
  Dtudy-owned UI directories rather than rewriting stock upstream JSX classes.
- **Barrels and composition root:** `src/core/dtudy-ports.ts` (including
  module augmentation), `src/core/dtudy-index.ts`,
  `src/server/dtudy-index.ts`, and `src/server/dtudy-stores.ts`.
- **Storage and caches:** `src/store/dtudy-chats-cache.ts`,
  `src/store/dtudy-graph-store.ts`, `src/store/dtudy-jobs-store.ts`, and
  `src/store/dtudy-plugin-record-store.ts`.
- **Server engine hooks:** `src/server/dtudy-turn-hooks.ts`,
  `src/server/dtudy-compaction.ts`, `src/server/dtudy-jobs.ts`, and
  `src/server/dtudy-graph.ts`.
- **Agent, tools and extraction:** `src/agent/dtudy-agent-extensions.ts`,
  `src/agent/tools/dtudy-{graph,practice,tools}.ts`, and
  `src/agent/subagents/dtudy-extraction.ts`.
- **Core messages:** `src/core/dtudy-native-messages.ts`.
- **Frontend shell and slots:**
  `components/harness/dtudy-{home,sidebar,chat-slots,practice-dock-ext,question-dock-ext,graph-ext}.tsx`.
- **Core plugins:** `plugins/flashcards/src/dtudy-candidates.cjs` and
  `plugins/rich-code-blocks/src/dtudy-tex-{repair,backend,source}.ts`.

New Dtudy logic goes in a `dtudy-*` sibling module with at most a minimal
1–10 line hook or re-export in the upstream file. Never split or reformat stock
upstream files in place; that turns future upstream merges into large conflicts.

After making fork changes on top of a sync, use the local Git comparison to
review the changed paths and ancestry. For the evolving-course work this is:

```sh
node scripts/check-dtudy-upstream-diff.mjs 07e6d078 upstream/main HEAD
node scripts/check-dtudy-upstream-diff.mjs 07e6d078 upstream/main HEAD --patch
```

Pass the exact upstream commit instead of `upstream/main` when that local ref
has moved. The checker verifies upstream → base → head ancestry, identifies
paths that exist in upstream, displays both the fork change-range delta and
the complete upstream-to-head delta for each shared path, and lists new and
pre-existing fork-only paths separately. The patch output is scoped to shared
paths changed in the selected range. Inspect these patches before submitting
to make sure upstream integration remains thin.

## Isolated validation

Never validate a sync against real learner data, personal profiles, credentials,
`.env`, the default `data/` directory, or `~/.local/share/dtudy`. Use throwaway
`LH_DATA_DIR` and an empty `LH_AUTH_FILE`. `npm test` preloads
[`tests/setup/isolated-data.ts`](../tests/setup/isolated-data.ts) (built on
[`scripts/lib/isolated-runtime.mjs`](../scripts/lib/isolated-runtime.mjs)) so each
test worker gets a private temporary root, stripped ambient env and an offline
network guard (loopback/Unix fixtures allowed). Plugin package `npm test` scripts
use the same preload. Plugin browser/native suites and smoke scripts must also
use disposable profiles, synthetic fixtures, loopback endpoints, and fake
providers. Keep validation local and offline.

Run checks in proportion to the merged change on the merged tree:

```sh
npm run plugins:setup
npm run typecheck
npm test
npm run lint
npm run plugins:build-core
npm run plugins:build-authoring
npm run build
```

For plugin changes, also run the affected package checks. For example, run
`npm --prefix plugins/coding-questions test` and `npm run build` in that package,
followed by `npm run test:browser` with a local `CHROME_PATH`. Browser and desktop
checks need local Chrome/Chromium or Electron. Report a gate that cannot run as
unrun or blocked. If upstream changed the plugin SDK or generated API artifacts,
regenerate them with the repository scripts and include the resulting
source-controlled files as intended changes.

## Finishing a sync

1. Check `git status --short`, `git diff --cached --check`, and the complete
   diff for conflict markers, generated/ignored artifacts and credential files.
2. Stage only intended source files and leave unrelated changes untouched.
3. Commit the genuine merge commit with both parents. Do not push, deploy, sign
   tags or publish releases unless explicitly approved.
4. Record the upstream source commit, the fork version retained, resolved
   conflicts, commands actually run and any unrun/blocked checks or follow-ups.
