# Syncing upstream LearnHarness

Dtudy keeps Dtudy-specific desktop identity and local changes while tracking
upstream LearnHarness, with an explicit app-version policy documented below.
This guide is the repeatable merge procedure for maintainers. It describes the
required checks, not a claim that a particular merge has already passed them.

## Source commit and ancestry

Merge a real upstream commit that exists in the local Git object database. Do
not merge a moving branch name or a hand-copied tree, and do not manufacture
ancestry with grafts, `git replace`, `git commit-tree`, `-s ours`, or a squashed
commit described as a merge.

1. Start from a clean fork tip and create a sync branch.
2. Obtain the exact upstream source commit locally, either by fetching upstream
   or from an existing local fetch. For example, the 0.9.2 sync candidate is
   `99b94760a4719e939d20a8347c38c2bd2e6ccf72` (`release: prepare 0.9.2`).
3. Resolve and inspect that commit before merging:

   ```sh
   UPSTREAM=$(git rev-parse <upstream-commit-or-ref>)
   git show --no-patch --format='%H %s' "$UPSTREAM"
   git merge-base HEAD "$UPSTREAM"
   ```

   A missing merge base means the local history is incomplete; fetch the
   missing ancestry instead of bypassing the failure.
4. Perform a real merge, resolving conflicts on the working tree:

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
the required behavior from each, and stage only the files each change owns.

## Fork versions and dependencies

The fork owns its package version independently from upstream releases. Keep
`package.json`, `package-lock.json` (both the top-level `version` and
`packages[""].version`), and packaging metadata on the same deliberate host
version. The current host version is `0.9.2`: this sync deliberately adopted it
to match the integrated upstream runtime and satisfy Core plugins whose
`minAppVersion` baseline requires `0.9.0`, such as Session Notes. This version
scope applies to the app shell; plugin `package.json`, `package-lock.json` and
`manifest.json` versions remain independent of the app version. Do not copy an
upstream version change without making and recording that decision.

- Keep Dtudy identity and additions: `bin/dtudy`, the `dtudy://` protocol,
  `electron/update-policy.json`, isolated test data preload, and fork scripts.
- Keep new root dependencies only when the merged code genuinely needs them and
  they are compatible with the fork's supported runtime. Update `package.json`
  and `package-lock.json` together; never copy an upstream lockfile version
  change without checking the dependency diff.
- Plugin `package.json`, `package-lock.json` and `manifest.json` versions stay
  independent of the app version. A new upstream Core plugin may declare a
  higher `minAppVersion` than the current host version; Core staging validates
  that baseline. Decide explicitly whether to bump the host version (as this
  sync did, adopting `0.9.2` so Session Notes' `0.9.0` minimum passes) or to
  adjust/omit the plugin before running build gates. Do not silently rewrite a
  plugin or host version just to bypass validation.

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
The preload bridge is the renderer's only Electron surface; channel names must
match between main and preload.

Keep these invariants on both sides of the merge:

- `contextIsolation` and renderer sandbox remain enabled. Expose only explicit
  `window.lh` methods; do not add arbitrary filesystem, shell or DOM File IPC.
  `getPathForFile` resolves only an OS-backed `File`.
- Main-process handlers validate the trusted sender/origin and allowlisted
  payloads. Keep upstream's zoom, `expandWindow(minimumCssWidth)`, appearance,
  startup-message, subscription and `uiPreferences` channels together with
  Dtudy's buffered `onDeepLink`/`dtudy://` handling, ChatGPT login/copy/open
  controls and update-policy off-switch.
- `uiPreferences` stays host-owned: bounded keys/codecs, exact-sender checks,
  and `ui-preferences.json` in the stable userData profile rather than the
  changing loopback origin. Do not turn it into a generic plugin data store.
- Keep packaged subscription refresh credentials in main/private transport and
  web/dev credentials beside `LH_AUTH_FILE`. Subscription routes never fall
  back to API-key billing. Preserve navigation/permission guards and origin
  protection on desktop API and plugin HTTP routes.
- The preload is not a security boundary by itself; main handlers must enforce
  sender and payload rules.

## Preserve learning and plugin invariants

The server owns durable learning records and agent runs; the browser projects
them. Upstream merge resolutions must preserve:

- Accepted input is saved before inference; settlement saves partial output and
  usage; failed writes are surfaced rather than reported as successful turns.
- `toLlmMessages` is the provider projection and `projectView` is the UI
  projection, not stored formats. Chat and graph format guards refuse newer
  versions without rewriting files, and golden fixtures cover compatibility.
- One server owner per learning-data/auth profile. Same-event-loop
  serialization is not cross-process locking or crash atomicity.
- Core and community plugins keep separate code/data locations, reserved Core
  IDs, default-disabled discovery, and trusted-code boundaries. Plugin learning
  APIs remain read-only; host infrastructure contains no feature-domain logic.
- Question and practice renderers own presentation, not host routing identity,
  submission authority, keyboard ownership or saved-record fabrication.
- Tests use synthetic fixtures and injected engines/ports; they are not proof
  of live account access, model teaching quality or cross-process durability.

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

Preserve the import restrictions in [`eslint.config.mjs`](../eslint.config.mjs):
the shell imports `src/` only through core/server barrels, core does not import
IO layers, and agents do not import server/store adapters. Use injected
contexts/ports rather than adding cross-layer imports or compatibility shims to
silence a conflict. Host plugin infrastructure stays separate from individual
plugin behavior.

## Isolated validation

Never validate a sync against real learner data, personal profiles, credentials,
`.env`, the repository's default `data/` or `~/.local/share/dtudy`. Use
throwaway `LH_DATA_DIR` and an empty `LH_AUTH_FILE`; `npm test` preloads
[`tests/setup/isolated-data.ts`](../tests/setup/isolated-data.ts) so each test
file starts in a temporary data root. Plugin browser suites and smoke scripts
must also use disposable profiles, synthetic fixtures, loopback endpoints and
fake providers. Avoid external services and paid models.

Run checks in proportion to the merged change, on the merged tree:

```sh
npm run plugins:setup
npm run typecheck
npm test
npm run lint
npm run plugins:build-core
npm run plugins:build-authoring
npm run build
```

For plugin changes, also run the affected package checks (for example
`npm --prefix plugins/coding-questions test` and `npm run build`, followed by
`npm run test:browser` with a local `CHROME_PATH`). Browser and desktop checks
need local Chrome/Chromium or Electron; if a gate cannot run, report it as
unrun or blocked rather than claiming success. If upstream changed the plugin
SDK or generated API artifacts, regenerate them with the repository scripts and
include the resulting source-controlled files as intended changes.

## Finishing a sync

1. Check `git status --short`, `git diff --cached --check`, and the complete
   diff for conflict markers, generated/ignored artifacts and credential files.
2. Stage only intended source files; leave unrelated changes untouched.
3. Commit the genuine merge commit with both parents. Do not push, deploy,
   sign tags or publish releases unless explicitly approved.
4. Record the upstream source commit, the fork version retained, resolved
   conflicts, commands actually run and any unrun/blocked checks or follow-ups.
