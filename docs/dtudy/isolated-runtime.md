# Isolated test/check runtime and inert production builds

This document describes the server-side isolation boundary used by isolated
tests, smoke wrappers and production-build checks. Normal development,
production and standalone launches keep their existing behavior.

## Isolated runtime contract

`scripts/lib/isolated-runtime.mjs` exports `createIsolatedRuntime(prefix)` which
creates a private temporary root and returns `{ root, env, cleanup }`. The root
is created under a short real scratch base (such as `/tmp` on POSIX) rather than
inheriting arbitrary-depth ambient `TMPDIR`, so private Unix-socket paths stay
within the kernel `sun_path` limit; the root itself is still owner-only `0700`.
Its `env` is a minimal child-process environment: private `HOME`, `TMPDIR`, `XDG_*`
directories, `LH_DATA_DIR`, `LH_AUTH_FILE`, `LH_IGNORE_ENV_KEYS=1`,
`LH_ISOLATED_RUNTIME=1`, `LH_ISOLATED_RUNTIME_ROOT` (the private root) and
`NODE_ENV=test`. Callers spread that env and add only intentional test
overrides (for example a synthetic loopback endpoint). Ambient proxies, API
keys and production paths are not copied. `cleanup()` is idempotent and
synchronous and also runs from a parent exit hook.

The helper also re-exports `installIsolatedNetworkGuard()` from the Node-only
`scripts/lib/isolated-network-guard.mjs`: it refuses external fetch/socket/DNS
destinations while allowing loopback and Unix-socket fixtures. The normal test
preload installs it automatically; intentional fetch mocks or explicit loopback
synthetic endpoints remain authoritative. The server runtime wrapper
(`src/server/isolated-runtime.ts`) imports that guard module directly and adds
only the production-build inert gate, so tests and directly spawned isolated
server processes share one guard while the server bundle never traces the
scratch-filesystem runtime helper.

The scratch helper still marks its private path joins with `turbopackIgnore`
defensively, and the guard module imports only Node networking modules (no
filesystem or path resolution), so server tracing cannot widen to the repository.

Under `LH_ISOLATED_RUNTIME=1`, a missing `XDG_RUNTIME_DIR` disables the learning
channel instead of falling back to `/run/user/<uid>`. A missing
`XDG_DATA_HOME` uses the helper's private `LH_ISOLATED_RUNTIME_ROOT` scratch
path when that marker is a real owner-only directory, and otherwise refuses the
summary path rather than falling back to a real home directory. Explicit test
overrides still supply their own synthetic paths.

## Production builds are inert

A Next production build is recognized by either
`NEXT_PHASE=phase-production-build` (set by direct `next build`) or
`LH_BUILD_ISOLATED=1` (set by wrappers). In that mode:

- `instrumentation.register()` returns before importing server services,
  starting plugins, opening learning sockets or scheduling timers.
- `src/server/stores.ts` does not start harness hooks, configure admission from
  settings, sync custom providers or install runtime network guards.
- `src/server/keys.ts` does not read `auth.json` or install the custom provider
  source at import time.
- Startup entry points (`startHarnessStartup`, `startLearningSummaryExport`,
  `startLearningChannel`, `startMaintenanceScheduler`, `initializePlugins`,
  `initializeModelCatalog`, stale-job recovery and the local-project watcher)
  stay inert, and the local project singleton does not auto-watch.
- Agent prompt composition is lazy instead of reading prompt source files at
  module import.

Outside a build phase, the normal production/dev/standalone startup, v1
migration, epistemic reconciliation, summary publication, maintenance scheduler
and learning channel remain unchanged. In an isolated runtime those hooks use
only the private fixture paths.

## Build isolation regression

`node scripts/verify-build-isolation.mjs` is the opt-in end-to-end build check. It copies the checkout into a private runtime, seeds synthetic data/auth/summary/maintenance-v1 fixtures and a live `$XDG_RUNTIME_DIR/dtudy/learning.sock` listener, then runs the real `npm run build` and `node scripts/build-server.mjs` in that outer isolated env. It polls fixture inodes/content/directories and socket connectivity through page collection (proving no migration, summary/data/auth change or socket contact), checks production config and standalone output contain no test distDir/build flags/fixture paths or sentinels, validates nested lock inheritance and direct-build conflict refusal, and boots the staged standalone server in a separate scratch runtime. Add `--smoke` to also run the real `node scripts/smoke-server.mjs --electron` in the copied checkout while the same fixtures/listener stay watched; the check verifies they remain unchanged, the synthetic socket still answers, no inner runtime directories remain, and on POSIX the smoke process group exits without surviving children. Its cleanup audit only counts inner runtime roots carrying that invocation's private audit marker (plus authoring staging in its own TMPDIR), so unrelated concurrent test runtimes in shared `/tmp` are never false positives. It requires prepared dependencies and roughly 5 GiB of temporary space; it installs and publishes nothing.

## Learning channel ownership

The Linux Unix-domain learning channel is owner-safe under concurrent or stale
processes:

- The runtime directory and `dtudy` directory must be real owner-only (0700)
  directories; symlinks and wrong-owner/non-private paths disable the channel.
  The Unix socket path must fit Linux's 108-byte `sun_path` limit (no silent
  truncation); an overlong path disables the channel.
- One process at a time owns a path through an exclusive kernel abstract Unix
  socket lock (no stale lock file to reclaim); a second contender fails safe
  without touching the socket.
- Existing socket paths are accepted only when they are owner-owned sockets.
  A single link is the normal case; two links are accepted for a crashed
  channel only when the sibling is exactly one private `.lh<10 hex>` link in the
  owner-only runtime base with the same device/inode. Other multiple links are
  refused. Liveness/alias checks read `/proc/net/unix` and filesystem metadata
  only (never connect to, probe or signal another socket, and never scan
  `/proc/<pid>/fd` or process cwd tables); if the kernel view is unavailable
  the channel fails safe. Only listening kernel entries can own a listening
  socket, so non-listening client entries are ignored. A live listener is never
  unlinked.
- Exact path matches, existing bound paths whose socket alias has the target
  device/inode, relative bind names, and missing bound paths inside the private
  runtime roots or on the same filesystem under an ancestor writable by this
  user are treated as active or ambiguous and refused. Ambiguous entries are
  rechecked against a fresh kernel view, so a listener that closed between the
  initial scan and its filesystem metadata check does not block stale
  recovery; entries still present remain fail-closed. Only a stale socket with
  no matching or ambiguous kernel binding is removed, and the path is
  re-checked by device/inode/owner/type before unlink.
- The listener binds to a short private temporary name in the owner-only
  runtime base, chmods it 0600, and publishes it by a non-overwriting hard link
  at the documented socket path. The private temp link is retained while active
  so `/proc/net/unix` always references an existing socket inode;
  parallel isolated channel listeners therefore do not create deleted-path
  ambiguity for each other. libuv keeps the temp path as its bound name, so
  cleanup removes that exact link before close; if a replacement is present at
  either path it is preserved and close is not allowed to unlink it.
- `stopLearningChannel`, listener-error cleanup and startup rollback unlink only
  the exact socket identity (device/inode, owner, socket type) they created, so
  a replacement at either path is preserved. A killed channel leaves both
  links; proven-stale restart validates and removes both by identity.

## Local model discovery

Under `LH_ISOLATED_RUNTIME=1` (and inert production builds) implicit host
llama.cpp discovery is disabled: `detectLocalLlamaEnvironment()` no longer scans
`/data/models`, `/data/llama.cpp/models` or `/data/llama.cpp` binary paths.
Explicit caller-supplied candidate paths, private fixture paths and a synthetic
`LH_LLAMA_EMBED_URL`/`LH_LLAMA_SERVER_BIN` override still work, so isolated
maintenance tests exercise model logic without touching real host binaries,
models or services. Normal development/production keeps the `/data` discovery
fallback.

## Personal System and external integrations

In `LH_ISOLATED_RUNTIME=1` the default loopback Personal System endpoint is
blocked (unavailable without fetching). Tests that need a service intentionally
set `PERSONAL_SYSTEM_PORT` to their synthetic loopback server before importing
or calling the adapter; the helper network guard permits that loopback call and
still blocks real external destinations. Existing internal integrations keep
their normal behavior outside isolated tests; isolated checks rely on the
helper's process network boundary.

## Limits

- The learning channel and its `/proc/net/unix` liveness proof are Linux-only;
  other platforms stay disabled as before.
- The abstract lock is scoped to the network namespace of the process; separate
  network namespaces/containers do not share runtime directories anyway.
- A non-cooperating same-user process racing between the final stale-socket
  verification and unlink is bounded by the kernel-visible stale check and the
  non-overwriting publish link, but POSIX has no inode-conditional unlink
  syscall exposed by Node.
- Linux exposes no kernel mapping from a filesystem socket inode to a socket's
  pathname or `/proc/net/unix` inode. Alias checks therefore fail closed for
  the private runtime area and same-filesystem missing/renamed bound paths
  whose nearest existing ancestor is writable by this user; relative bind names
  are always ambiguous because the holder's cwd is not inspected. Another
  process's unlinked Unix socket on the same filesystem can still make stale
  recovery refuse rather than risk unlinking an active listener.
