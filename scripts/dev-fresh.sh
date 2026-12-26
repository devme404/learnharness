#!/usr/bin/env bash
#
# THE EXACT NEW-USER SIMULATOR (owner, interlude 2026-09-22): one command,
# a fresh instance with zero keys and zero data — setup stage 1, every
# launch. The owner's repeatable first-run BYOK test bed.
#
#   bash scripts/dev-fresh.sh            # http://localhost:3005
#   npm run dev:fresh                    # the same, via package.json
#   scripts/dev-fresh.sh --port 3006    # any port OUTSIDE 3000-3004
#   scripts/dev-fresh.sh --keep         # don't wipe between runs
#                                        (multi-session testing)
#
# WHY A SWITCH, NOT AN ENV SCRUB: a script cannot merely unset shell
# *_API_KEY vars — Next injects .env.local (the dev secrets) into the
# server env at boot, so a "fresh" instance would silently federate the
# real keys. LH_IGNORE_ENV_KEYS=1 (the keys seam, src/server/keys.ts)
# deletes every managed key var from the process after Next's env load:
# pi-ai reads provider keys from process.env NATIVELY at every request,
# so deletion hides keys from the whole app, model engines included.
#
#   LH_DATA_DIR     → .fresh-data/ (wiped each launch unless --keep)
#   LH_AUTH_FILE    → .fresh-data/auth.json (NEVER the repo-root auth.json
#                     — that file may symlink the real keys)
#   LH_IGNORE_ENV_KEYS=1
#   HOME/XDG/TMPDIR → private throwaway isolated runtime (scripts/lib/isolated-runtime.mjs)
#   Next dev workspace → private copy of the app inside that runtime; the
#                     checkout's .next, tsconfig.json, next-env.d.ts and
#                     AGENTS.md are never touched by this launch
#   Personal System → default loopback endpoint stays blocked by the isolated
#                     runtime (no ambient port override is set)
#
# Safe to rerun. The data dir is disposable scratch — never copy it back.
# Run `npm run plugins:build-core` and `npm run plugins:build-authoring`
# separately when those shared assets are absent; this launcher never rebuilds
# shared plugins or invokes `npm run dev`.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="3005"
DATA_DIR="$ROOT/.fresh-data"
KEEP=false

usage() {
	sed -n '2,/^[^#]/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
	case "$1" in
	--port)
		[ $# -ge 2 ] || { echo "error: --port needs a value" >&2; exit 1; }
		PORT="$2"
		shift 2
		;;
	--port=*)
		PORT="${1#--port=}"
		shift
		;;
	--keep)
		KEEP=true
		shift
		;;
	-h | --help)
		usage
		exit 0
		;;
	*)
		echo "error: unknown flag: $1" >&2
		usage >&2
		exit 1
		;;
	esac
done

if ! [[ "$PORT" =~ ^[0-9]+$ ]]; then
	echo "error: --port must be a number, got \"$PORT\"" >&2
	exit 1
fi
case "$PORT" in
3000 | 3001 | 3002 | 3003 | 3004)
	echo "error: port $PORT is a standing assignment (3000 master, 3001 UI, 3002 graph, 3003 teacher, 3004 platform)" >&2
	echo "       — the fresh instance runs on a dedicated port (default 3005)" >&2
	exit 1
	;;
esac

if [ ! -d "$ROOT/core-plugins" ] || [ ! -d "$ROOT/public/plugin-authoring" ]; then
	echo "error: prebuilt core plugins/authoring assets are missing; run npm run plugins:build-core and npm run plugins:build-authoring separately" >&2
	exit 1
fi

if [ "$KEEP" != "true" ]; then
	# Only the dedicated disposable scratch directory is ever removed here;
	# its literal path is fixed and it is never reached through the runtime.
	if [ "$DATA_DIR" != "$ROOT/.fresh-data" ] || [ -z "$ROOT" ]; then
		echo "error: refusing to clear unexpected data directory: $DATA_DIR" >&2
		exit 1
	fi
	rm -rf -- "$DATA_DIR"
else
	# --keep preserves prior sessions (multi-session testing); the dir is
	# still created if this is the first run.
	:
fi
mkdir -p "$DATA_DIR"

export LH_DATA_DIR="$DATA_DIR"
export LH_AUTH_FILE="$DATA_DIR/auth.json"
export LH_IGNORE_ENV_KEYS=1
export PORT

echo "── fresh-user instance ─────────────────────────────────"
echo "  URL      : http://localhost:$PORT"
echo "  data dir : $DATA_DIR ($( [ "$KEEP" = "true" ] && echo 'kept across runs' || echo 'wiped next launch unless --keep' ))"
echo "  keys     : env keys hidden (LH_IGNORE_ENV_KEYS=1), auth.json empty"
echo "  runtime  : private throwaway HOME/XDG/TMPDIR and isolated Next workspace"
echo "─────────────────────────────────────────────────────────"

cd "$ROOT"
set +e
node --input-type=module <<'NODE'
import { spawn } from "node:child_process";
import { createIsolatedRuntime } from "./scripts/lib/isolated-runtime.mjs";
import { createIsolatedNextWorkspace } from "./scripts/smoke-next-runtime.mjs";

const runtime = createIsolatedRuntime("dtudy-dev-fresh");
const cleanup = () => runtime.cleanup();
process.once("exit", cleanup);
try {
	const workspace = createIsolatedNextWorkspace(runtime, { label: "dev-workspace" });
	const env = {
		...runtime.env,
		LH_DATA_DIR: process.env.LH_DATA_DIR,
		LH_AUTH_FILE: process.env.LH_AUTH_FILE,
		LH_IGNORE_ENV_KEYS: "1",
		NODE_ENV: "development",
		NEXT_TELEMETRY_DISABLED: "1",
		PORT: process.env.PORT,
	};
	const child = spawn(process.execPath, [
		workspace.nextBin, "dev", "--hostname", "localhost", "--port", process.env.PORT,
	], { cwd: workspace.dir, env, stdio: "inherit" });
	let stopping = false;
	const stop = signal => {
		if (stopping || child.exitCode !== null || child.signalCode !== null) return;
		stopping = true;
		child.kill(signal);
		const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already exited */ } }, 5000);
		timer.unref();
	};
	for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop(signal));
	child.on("error", error => {
		console.error(`dev-fresh: failed to start Next dev: ${error.message}`);
		process.exitCode = 1;
		cleanup();
	});
	child.on("exit", (code, signal) => {
		cleanup();
		process.exit(code ?? (signal ? 1 : 0));
	});
} catch (error) {
	console.error(`dev-fresh: failed to prepare isolated dev workspace: ${error instanceof Error ? error.message : error}`);
	process.exitCode = 1;
	cleanup();
}
NODE
STATUS=$?
set -e
exit "$STATUS"
