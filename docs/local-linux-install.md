# Local Linux build and install

Self-built Linux desktop package, for installs that do not consume upstream
releases. It produces an AppImage with a menu entry and a fresh, separate
profile. Packaging runs on the target OS; this guide is Linux x64 only.

## Build and package

From a prepared checkout (`npm ci` and `npm run plugins:setup` already run):

```sh
node node_modules/electron/install.js   # skip if node_modules/electron/dist exists
npm run build                            # core plugins + Next production/standalone
node scripts/build-server.mjs            # static assets + payload curation guards
node scripts/smoke-server.mjs --electron # boot the packaged server under Electron's Node
npx electron-builder --linux --x64 --publish never
```

Outputs:

- `dist/Dtudy-<version>-x86_64.AppImage` — the install used below.
- `dist/Dtudy-<version>-amd64.deb` — Debian/Ubuntu only; Arch does not
  install it directly.
- `dist/latest-linux.yml` — feed metadata; unused while the updater is disabled.

## Install the AppImage

The AppImage has no system installer. Place it at a stable path and add a
desktop entry:

```sh
mkdir -p "$HOME/applications" \
  "$HOME/.local/share/icons/hicolor/512x512/apps" \
  "$HOME/.local/share/applications"
cp dist/Dtudy-<version>-x86_64.AppImage "$HOME/applications/"
chmod +x "$HOME/applications/Dtudy-<version>-x86_64.AppImage"
cp build/icon.png "$HOME/.local/share/icons/hicolor/512x512/apps/learnharness.png"
```

Descriptor (`$HOME/.local/share/applications/learnharness.desktop`); use the
absolute AppImage path and keep the filename stable across reinstalls:

```ini
[Desktop Entry]
Name=Dtudy
Exec=/absolute/path/to/Dtudy-<version>-x86_64.AppImage --no-sandbox %U
MimeType=x-scheme-handler/dtudy;
Terminal=false
Type=Application
Icon=learnharness
StartupWMClass=learnharness
Comment=An agent harness for learning: adaptive teaching, practice, and a persistent knowledge graph.
Categories=Education;
```

`%U` passes a `dtudy://` link to the app, and the `MimeType` line is what lets
the desktop associate that scheme with this entry; the packaged build writes
both itself. `latest-linux.yml` stays unused while the updater is disabled.

Then refresh caches if they exist:

```sh
update-desktop-database "$HOME/.local/share/applications"
gtk-update-icon-cache -f -t "$HOME/.local/share/icons/hicolor"
```

## Profile and data

A packaged app keeps mutable state outside the checkout, under
`$XDG_CONFIG_HOME/LearnHarness` (normally `$HOME/.config/LearnHarness`); the
profile directory keeps its historical `LearnHarness` name so existing local
state survives the Dtudy desktop rename:

- `data/` — chats, graph, settings, plugin data (the server's `LH_DATA_DIR`).
- `auth.json` — saved provider keys, beside `data/`, not inside it.
- `chatgpt-credentials.json`, `github-copilot-credentials.json`, `xai-credentials.json`.
- `logs/main.log` — shell and server startup log.

It does not read the checkout's `data/` or `auth.json`; development and packaged
profiles are separate. A new install starts with no models or keys, so configure
Settings → Providers before the first model-driven session.

## Update policy

Packaged fork builds ship `electron/update-policy.json` (packaged as
`resources/update-policy.json`). When it contains `"updates": false`, the shell
never loads `electron-updater`: no startup check, no 24-hour timer, no menu
entry, and the Settings controls stay hidden. Nothing is downloaded from the
upstream release feed. `electron/update-policy.json` is the only switch; removing
the marker (or setting `updates` to `true`) restores the stock behavior.

Upgrades are manual: rebuild, replace the AppImage at the same path, restart.
The desktop entry keeps working because the filename does not change.

## Build notes

### Turbopack traces the whole repository without opt-outs

Runtime paths such as `src/agent/subagents/headless.ts` (Electron binary),
`src/agent/tools/pdf-read.ts` (download directory), `src/store/llama-embed.ts`
(user-configured llama.cpp binary) and `src/server/course-materials.ts`
(course-bound material path) use dynamically resolved filesystem locations.
Keep their `/*turbopackIgnore: true*/` comments. Without them,
Turbopack traces the entire project into `.next/standalone` — including `data/`
and credential files — and `scripts/build-server.mjs` refuses to package the
result. A `--webpack` build is not an alternative here: the client bundle
reaches `node:crypto` through `components/server-events.tsx`.

### Restricted networks

When GitHub release assets are unreachable (TLS resets on
`release-assets.githubusercontent.com`), seed the caches instead of retrying.
Every artifact still passes the checksums committed in the dependency:

- Electron binary: `$HOME/.cache/electron/<sha256-of-release-directory>/electron-v<version>-linux-x64.zip`,
  where the hash is `sha256("https://github.com/electron/electron/releases/download/v<version>")`.
  Compare it with `node_modules/electron/checksums.json`.
- Checksum file so `@electron/get` validates offline:
  `$HOME/.cache/electron/SHASUMS256.txt-<version>` containing the released
  `SHASUMS256.txt` entry for that zip.
- AppImage toolset:
  `$HOME/.cache/electron-builder/appimage-12.0.1/appimage-12.0.1.7z`, checked
  against `dist` expectations in `node_modules/app-builder-lib/out/toolsets/linux.js`.

Mirrors such as `https://cdn.npmmirror.com/binaries/...` provide the same files.
Seed the cache and verify hashes; do not disable checksum validation.
