# Development

For product setup, see [Getting started](getting-started.md). For runtime flows, see [Architecture](architecture.md). These guides follow [the repository source](README.md#about-these-docs).

## Setup

CI and release builds use **Node 26**. Use the lockfile and a compatible native build environment:

```sh
npm ci
npm run plugins:setup  # generate local SDKs and install locked source-plugin dependencies
npm run dev            # normally http://localhost:3000
npm run desktop:dev    # Next dev + Electron on localhost:3000
```

`plugins:setup` prepares each source package under `plugins/`: it generates its ignored `.sdk/` when needed, then runs `npm ci`. Run it after a fresh checkout and again after public API or plugin lockfile changes. Root typecheck/build includes plugin sources, so CI uses the same preparation. It does not build plugin bundles, install/enable plugins in your learning-data directory, or populate `core-plugins/`.

`npm run plugins:build-core` builds the IDs in `core-plugins.json` and stages complete app-owned packages in generated `core-plugins/<id>/`. `dev` and `build` run it automatically; `desktop:dev`, `desktop:dist` and `dev:fresh` use those entry points. Core code loads directly from this directory; restart the server after source edits/rebuilding (there is no plugin hot reload). Do not use raw `next dev`/`next build` without first staging core packages. Fresh checkouts need `plugins:setup` before these commands.

`desktop:dev` waits for the development server to answer HTTP before opening its Electron window, including core-package staging and first-route compilation. Startup has a 30-second total budget; an unavailable server produces a terminal/log error and unsuccessful exit, while Next's development error pages remain visible normally.

For a community/developer plugin, build in its source directory and follow the [installation guide](plugin-authoring.md#package-and-installation). Generated `core-plugins/`, plugin `dist/`, `.sdk/` and `node_modules/` stay out of Git. UI Showcase remains a developer example, not a shipped core package. Never install a community package using a reserved core ID.

Core data lives in `<learning data>/core-plugin-data/<id>/`; community code/data remains `<learning data>/plugins/<id>/{dist,data}/`. All newly discovered plugins start disabled. Core code is never copied into the learning-data directory, and switching to this layout does not migrate old development data.

No key is needed to open the UI. Configure connections and the Strong/Cheap/Vision slots before model-driven use; there are no factory model selections. OpenRouter is supported, not mandatory.

```sh
npm run build          # stage core plugins, then Next production/standalone build
npm start              # serve the production build with Next
```

`npm run build` runs the core-plugin, authoring and Next stages inside one isolated runtime: private temporary home, data, auth and XDG directories with `LH_BUILD_ISOLATED=1`, ambient provider credentials omitted, and repository `.env*` values kept out of the build environment. The coordinator holds an exclusive build lock and fails closed before touching shared outputs while a checkout dev server or private test Next runtime is active (`.next/dev/lock`, `.next/dtudy-test-*/dev/lock`, or a live staged test bundle). Direct `next build` is checked by `next.config.ts` as well and refuses while dev, a staged test runtime, or another build owns the checkout. `build-server.mjs` also refuses in those conflicts; staging commands share the build lock.

`npm run desktop:dist` is the local **signed macOS** packaging path, not a portable unsigned shortcut. It preserves its dedicated packaging/notary arguments, checks the dev/build lock before clearing `dist` or `.next/standalone`, and passes signing credentials only to electron-builder. Prerequisites and Windows/Linux instructions are in [Desktop builds and releases](desktop-release.md).

### Other devices on your network

`npm run dev`, `npm start`, and `desktop:dev` listen on `localhost` only. Browser-only mode has **no login**: anyone who can reach the port can read every chat and setting, change saved keys, and start agent turns. To open it from another device on a network you trust, pass a later host flag:

```sh
npm run dev -- -H 0.0.0.0     # then browse to http://<this machine's IP>:3000
```

The API accepts `localhost` and IP addresses as the host name. To use any other name (`mymac.local`, a reverse-proxy domain), list it in `LH_ALLOWED_HOSTS`. Browser writes must come from the same origin as the page.

## Configuration

Nonsecret settings are deltas in `<data root>/settings.json`; absent values resolve through `src/core/settings.ts` and `settings-resolution.ts`. Models and role overrides are settings, not environment variables. [Prompt overrides](../src/agent/prompts/README.md) live under `<data root>/prompts/` and require explicit enable switches.

| Variable | Purpose |
| --- | --- |
| `LH_DATA_DIR` | Mutable chats/jobs/graph/settings/prompts; default repo `data/`. |
| `LH_AUTH_FILE` | Keys/custom-endpoint binding; default repo-root `auth.json`, outside `data/`. |
| `LH_TEST_DIST_DIR` | Staged `next start` smoke/test runs: private repository-contained output directory (for example `.next/dtudy-test-<unique>` or `.test-dist/<unique>`). Production builds and standalone output ignore it and keep using `.next`; direct `next build` config contains no test path or build flag. Development smokes instead use a private working copy of the app. |
| Provider API-key variables | Optional, selected-provider dependent; UI names are in `src/core/auth-keys.ts`. |
| `TAVILY_API_KEY`, `BRAVE_API_KEY`, `EXA_API_KEY`, `FIRECRAWL_API_KEY`, `OLLAMA_API_KEY`, `DEEPSEEK_SEARCH_API_KEY` | Optional search adapters. Without a Settings pin, the first keyed engine wins: Tavily → Brave → Exa → Firecrawl → Ollama → DeepSeek Search. DeepSeek Search sends queries to the standalone DeepSeek API and bills the configured account. It never reads the model credential `DEEPSEEK_API_KEY`. A pinned engine requires its own key; no silent fallback. Ollama search is hosted at ollama.com, not a local model server. Page fetching is independent; research can fetch known URLs without a search key. |
| `DEEPGRAM_API_KEY` | Optional dictation token minting. |
| `CHROME_PATH` | Chrome/Chromium executable fallback for demo verification; Electron's browser helper is primary. No extra Chromium is downloaded. |
| `LH_ALLOWED_HOSTS` | Browser-only mode: extra host names the API accepts besides `localhost` and IP addresses. Comma-separated, case-insensitive, port ignored, no wildcards. |

Ordinary Next development can read `.env.local`. Real environment keys take precedence over saved keys. Saved auth is restrictive-permission plaintext, not an encrypted vault. Packaged Electron sets separate data/auth locations under `userData`; it does not use the repo development profile.

Ordinary key inventory reads treat an unreadable or malformed `auth.json` as having no saved keys. Saving or deleting a key refuses such a file without changing it or the live reflected keys; repair the file and retry. Only a missing file can initialize empty. Updates to valid JSON objects preserve unrelated entries, including unknown values and the custom endpoint credential binding.

Provider-specific setup and limitations: [Claude Code](claude-code.md), [custom endpoints](custom-providers.md), [context/cost accounting](compaction-accounting.md).

### Subscription connections in web/dev

`npm run dev` and `npm start` support ChatGPT, GitHub Copilot, and Grok sign-in. `desktop:dev` uses those same dev-server connections; packaged desktop has a separate main-process credential owner/private transport. Subscription routes do not fall back to API-key billing.

Web/dev writes `chatgpt-credentials.json`, `github-copilot-credentials.json`, and `xai-credentials.json` **beside `LH_AUTH_FILE`**, in the repo by default—not under `data/` or a global Pi profile. Git/build exclusions cover these files and their write temporaries. Refresh serialization is process-local: use one server per credential directory.

ChatGPT's callback listener is `127.0.0.1` on the **server's machine**; complete sign-in in a browser there. Copilot/Grok use device codes. Allow the initiating browser's sign-in tab if blocked; Electron dev opens provider pages in the system browser. Connected browsers share server credentials, background-use consent, keys, and learning data.

This is **trusted local/shared development**, not multi-user hosting. The API's host-name and same-origin checks block DNS rebinding and cross-site writes from other websites, but they are not user authentication; nor are the short-lived, origin-bound, one-use browser-opening actions. Do not expose the server to untrusted users/public Internet without an independent access gate. Per-user isolation, remote ChatGPT callback routing, and credential import are not implemented.

## Safe local work

Use a disposable data root and a separate empty `{}` auth file:

```sh
LH_DATA_DIR=/absolute/path/to/scratch/data \
LH_AUTH_FILE=/absolute/path/to/scratch/auth.json \
npm run dev -- --port 3001
```

These variables isolate app records/saved keys, **not every external effect**. Ambient keys still win; subscription files follow the auth directory; Claude Code can use its native profile. File tools have broad read access under the server's user, subject to the [path guard](architecture.md#file-access-and-external-services). A scratch data root is not a filesystem or credential sandbox. Use synthetic fixtures/fake providers for automated reproduction and avoid personal files or ambient credentials.

Do not commit `.env.local`, credentials, or learning records. Do not copy a personal profile into a fixture. Avoid separate writers against live profiles; store initialization and maintenance scripts can mutate data or invoke model stages. Inspect scripts before using them. See [storage and compatibility](architecture.md#storage-and-notifications) before changing formats.

Read the relevant installed Next guide under `node_modules/next/dist/docs/` before framework-facing changes. The import restrictions live in `eslint.config.mjs`; they do not enforce every architectural convention. [Architecture's code map](architecture.md#code-boundaries) and [prompt composition](../src/agent/prompts/README.md) identify the main entry points. For plugins, start with the [authoring/capability map](plugin-authoring.md), [host source map and verification](plugin-architecture.md), [`examples/plugins/`](../examples/plugins/) templates and [`plugins/`](../plugins/) feature sources.

## Debugging

- `LH_PROVIDER_EVENTS=1` saves raw provider events under the selected data root. They may contain private lesson/provider content.
- `LH_BACKGROUND_CAPTURE=auditor` (or comma-separated roles, or `all`) captures background requests/results. Roles are `researcher`, `demoBuilder`, `extractor`, `auditor`, `visualMaker`, and `pdfReader`; foreground teaching/probing is excluded.

For example:

```sh
LH_BACKGROUND_CAPTURE=auditor npm run desktop:dev
```

The flag must reach the **Next server**; restart an existing server to change it. Captures are off by default and written to `<data root>/debug/background-captures/<role>-<run ID>.json`. Each file retains the last request and response/error/tool results, with prior conversation in that request and compact per-turn timings—not every request body.

`request.format: provider` means adapter-exposed outgoing payload after app transport restrictions; `context` means model-facing conversation, not HTTP wire (for example, CLI). Captures do not enable thinking or recover reasoning a provider did not return. Request options/auth headers are not recorded, recognized nested credential/header fields are redacted, and POSIX files are owner-only. They still contain private source/graph content, have **no automatic expiry**, and require review before sharing and manual deletion when no longer needed. Capture/serialization errors do not fail workers.

For frontend failures, inspect the actual UI, requests, console, and state. A static render alone does not establish that an interaction works.

## Checks

```sh
npm test               # node:test via tsx; injected engines, fixtures, fake transports
npm run typecheck      # tsc --noEmit, with a 4 GB heap limit
npm run lint           # ESLint (import restrictions) + the design-token guard
npm run build          # Next production build
npx tsx scripts/ui-snapshots.mjs   # 1440×900 screenshots per route × theme
```

Type checking needs more than the 2 GB heap limit Node picks on smaller machines, so `typecheck` raises it to 4 GB (and upstream's `build-next.mjs` documents the same limit). Running `npx tsc` directly skips the higher limit.

Cross-repository learning contracts run from the Personal System checkout with
`DTUDY_REPO=/absolute/path/to/Dtudy` explicitly set; the Dtudy path is never
hard-coded. The suite requires no paid models or real sign-in. Some tests use temporary files, native processes, or local fake endpoints: deterministic does not mean every test is pure or cannot bind a loopback port. Inspect focused-suite setup before running beside a live app.

`npm test` preloads [`tests/setup/isolated-data.ts`](../tests/setup/isolated-data.ts) with `tsx --import`, so **every** test file runs against a throwaway `LH_DATA_DIR` (removed on exit) before its first app module is evaluated. Tests that already build their own `mkdtemp` fixture keep doing so; tests that used to treat the checkout's `data/` as scratch no longer write there. A suite that needs to prove a write is real should create its own data root explicitly instead of relying on the repository's.

The preload is built on [`scripts/lib/isolated-runtime.mjs`](../scripts/lib/isolated-runtime.mjs)'s synchronous `createIsolatedRuntime(prefix?)`: one private `0700` root per run under a short real scratch base (so Unix-socket paths fit `sun_path` even with a deep ambient `TMPDIR`), with `0600` `{}` auth file, private `HOME`/`TMPDIR`/`XDG_DATA_HOME`/`XDG_CONFIG_HOME`/`XDG_CACHE_HOME`/`XDG_RUNTIME_DIR`/`LH_DATA_DIR`, and a minimal allowlisted child env (`LH_ISOLATED_RUNTIME=1`; ambient proxies, provider/model keys, cloud credentials, `NODE_OPTIONS` and production paths are not copied; `PATH` is carried over for read-only binary lookup). Callers spread `runtime.env` and add intentional overrides afterwards. `cleanup()` is synchronous and idempotent, also registered on parent exit. The preload strips ambient env from each test worker, preserves Node's `NODE_TEST_CONTEXT`/`NODE_TEST_WORKER_ID` and npm's `npm_execpath`, leaves the fresh-user `LH_IGNORE_ENV_KEYS` switch off after stripping ambient keys (so suites can deliberately test synthetic env keys), and installs a network guard: external fetch/socket/DNS destinations are refused while loopback and Unix-socket fixtures, custom loopback lookups, and test fetch overrides remain usable. Plugin package `npm test` scripts use the same preload; `test:browser`/`test:native` runners keep their own explicit profile isolation.

### Local maintenance scripts

`scripts/consolidate-fall-2026.ts` is a one-off tool for one known dataset: four Fall 2026 term records that describe the same window, and three courses (`PHY1262`, `MATH1207`, `EE2303`) pointing at the stale copies. It requires an explicit `--data-dir`, refuses anything outside the recorded baseline (unknown same-name terms, extra references, budget conflicts), and stays a dry run until `--apply`. The apply writes `courses.json` first and `terms.json` second, keeps a `.bak` of each, verifies that only the three `termId` fields and the active term window changed, and restores both originals if either write fails. Run it against a copy, never against live learning data, unless a release procedure says otherwise.

`scripts/migrate-maintenance-state.ts` is the standalone offline migration for one explicit `<LH_DATA_DIR>/maintenance-state.json`. It does not import the scheduler, composition root or settings and reads only the named file. Dry run is the default; `--apply` verifies the original bytes, writes a unique 0600 byte-exact backup beside the file, verifies the backup and unchanged original again, atomically replaces the file with bounded version-2 state, and verifies the written fields. Concurrent changes, invalid/newer JSON and write failures leave the original untouched. Repeating after success is a no-op. The server also migrates an existing legacy file on first load using the same backup-first path. See [maintenance state](maintenance-state.md) for bounds, task summaries and CLI output details.

### Development-only surfaces

`/dev/preview` renders the frontend redesign's Today, Courses and session prototypes plus a live component gallery with real Tailwind v4 and the semantic tokens, under Warm Paper / Warm Charcoal switching. It exists only when `NODE_ENV !== "production"` (the route calls `notFound()` in a production build) and is linked from nowhere; open `http://localhost:3000/dev/preview` directly.

`scripts/check-ui-tokens.mjs` (run by `npm run lint`) fails on arbitrary font sizes, off-ladder radii, deep page shadows, `backdrop-blur`, misnested `border-border-*` tokens, `editorial-*` leftovers and hardcoded hex colors, and freezes the remaining `font-mono`/`uppercase`/alpha-mixing counts in `scripts/ui-token-baseline.json`. The baseline only shrinks; refresh it intentionally with `node scripts/check-ui-tokens.mjs --update-baseline` when a surface loses noise. `scripts/ui-snapshots.mjs` writes `<out>/<theme>/<route>.png` for the core routes and injects the theme's variables instead of writing your settings record. By default it stages a private copy of the existing production build, starts its own loopback server with a synthetic scratch fixture in a throwaway isolated runtime, and never uses localhost:3000 or an external target. An explicit `--base-url` accepts only a plain loopback origin; unsupported targets fail with exit code 2 before launching a runtime or browser. Smoke/test runners reuse `createIsolatedRuntime`; `next start` harnesses stage private bundles under `.next/dtudy-test-*`, while `next dev` harnesses and `dev-fresh.sh` run in a private working copy inside the runtime so Next cannot rewrite checkout `tsconfig.json`, `next-env.d.ts`, `AGENTS.md` or `.next`, and dependencies are exposed through a read-only `node_modules` symlink. No checkout `.env*`, auth/credentials or learner data are copied into that workspace. `dev-fresh.sh` keeps its documented `.fresh-data` fixture and port checks, verifies prebuilt plugin assets before clearing its dedicated scratch directory, and never removes the workspace left to runtime exit cleanup. Browser launches use only the isolated runtime env with private profiles plus no-proxy/loopback-only DNS defaults. The shared browser helper never adds `--no-sandbox`; checks that already had an explicit platform opt-in keep passing it themselves.

[Golden fixtures](../tests/fixtures/golden-data/README.md) exercise saved records through production paths. Keep compatibility expectations with intentional format changes; do not hand-edit fixture content to make tests pass. [Standalone skill-reader tests](../tests/skills/README.md) run separately with Python and no app runtime.

Additional runtime gates have prerequisites:

| Check | Prerequisite / purpose |
| --- | --- |
| `node scripts/smoke-provider-runtime.mjs` | Fresh build; traced provider payload/runtime paths with fixtures. Also used during packaging. |
| `node scripts/smoke-web-subscriptions.mjs` | Build, no dev server running; isolated synthetic connection checks, external traffic blocked. The dev-reload case changes a source mtime only in its private workspace copy. |
| `node scripts/build-plugin-types.mjs` | Builds the portable type-only plugin SDK under `dist/plugin-sdk`. |
| `node scripts/verify-build-isolation.mjs [--smoke]` | Opt-in real `npm run build` then `node scripts/build-server.mjs` in a private copied checkout with synthetic data/auth/summary/maintenance fixtures and a live runtime socket. Polls inode/connectivity/no-migration invariants through page collection, checks production output has no test distDir/build flags/fixture paths, validates nested and conflicting direct build locks, and boots the standalone server in separate scratch. With `--smoke`, also runs the real `node scripts/smoke-server.mjs --electron` in that copied checkout under the watched fixtures/listener and verifies unchanged fixtures, live socket, cleaned inner runtimes and (on POSIX) no surviving child processes. Requires prepared dependencies and roughly 5 GiB temporary space; installs/publishes nothing. |
| `node scripts/build-server.mjs` then `node scripts/smoke-server.mjs --isolated --browser` | Fresh build; assemble/verify a source-free standalone copy, installed plugin backends and browser UI. Add `--electron` for Electron's bundled Node; browser checks require local Chrome/Chromium. |
| `node --test scripts/smoke-selection-boundaries.mjs` | Local Chrome/Chromium (`CHROME_PATH` if not the default macOS path); checks the selection projection with real DOM ranges, without a dev server. |
| `node scripts/smoke-right-panel.mjs` | POSIX, local Chrome/Chromium (`CHROME_PATH` if not the default macOS path), installed unchanged-lockfile dependencies and regenerated SDKs; run `npm run plugins:build-core` and `npm --prefix plugins/ui-showcase run build` first. Starts its own loopback dev server with synthetic home/data/auth and browser profile, tests right-panel layout, tab/portal focus and navigation with no model or microphone calls, and cleans up owned processes/scratch on exit. Renderer chord checks are not proof of browser-chrome or Electron physical shortcut delivery. |
| `node scripts/smoke-keyboard.mjs` | POSIX, `CHROME_PATH` set to Chrome for Testing or Chromium, installed unchanged-lockfile dependencies; run `npm run plugins:build-core` first. Starts its own loopback dev server with synthetic data and checks that Enter runs the page's main action from wherever focus is, that the panel focus and scroll shortcuts work and flash where they land, and that digits answer from the Drawing Pad, which needs a real browser's focus, layout and scrolling. Sends are cut off in the browser, so no model is called. |
| `node scripts/smoke-desktop-ui-preferences.mjs` | Installed unchanged-lockfile Electron and a graphical session (including Windows/Linux). Starts the real development shell with a fresh scratch profile, a minimal loopback page using the real panel state, and two different renderer origins. Verifies that a cold first open, hide and close survive immediate normal quit and relaunch without waiting for a preference acknowledgment, while an unrelated saved view stays unchanged. No learning data, external requests or packaged update checks; removes the scratch profile on exit. |
| `node --test scripts/smoke-session-scroll.mjs` | POSIX, local Chrome/Chromium (`CHROME_PATH` if needed), installed dependencies, no other dev server in the checkout. Starts its own scratch dev app and a keyless loopback fixture to check transcript scroll stability and layout, plus plan marginalia resizing without horizontal overflow. Set `LH_SCROLL_SMOKE_PORTS=FIRST-LAST` to use a loopback port range other than `3140-3149`. Set `LH_TRANSCRIPT_SURFACE_SHOTS` to an existing scratch directory to save the transcript's real-font Dark and Ivory screenshots, or `LH_NARROW_COMPOSER_SHOTS` to capture the composer stages in Dark. Set `LH_SCROLL_SMOKE_CASE=narrow-composer` to run only the composer check. It sweeps dock widths pixel by pixel and covers panel combinations and desktop CSS viewport floors; recording uses a synthetic audio source, not a microphone or speech-to-text provider. |
| Other `scripts/smoke-*.mjs` | Standalone/native renderers, image workers, demo helper, compression, file paths, opening. Read each script and the [release guide](desktop-release.md) before running. |

Run checks proportionate to the change. Offline gates prove exercised contracts, not live entitlements or model-authored lesson quality.
