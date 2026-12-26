/**
 * Process-level network boundary for `LH_ISOLATED_RUNTIME=1` server processes.
 *
 * The shared Node-only implementation lives in
 * `scripts/lib/isolated-network-guard.mjs` so a directly spawned isolated
 * server child and the test preload install the exact same boundary. The
 * scratch-filesystem runtime helper re-exports it for existing callers, but
 * the server imports the guard module directly so Next's trace never pulls
 * temporary-root filesystem paths into the production bundle. This wrapper
 * adds the production-build inert gate and only activates inside an
 * explicitly isolated runtime. Loopback and Unix-socket synthetic fixtures
 * remain usable; intentional test overrides applied afterwards stay
 * authoritative.
 */
import { isBuildInert, isIsolatedRuntime } from "../../config.ts";
import {
	installIsolatedNetworkGuard,
	type IsolatedNetworkGuard,
} from "../../scripts/lib/isolated-network-guard.mjs";

export function installIsolatedRuntimeNetworkGuard(): IsolatedNetworkGuard | undefined {
	if (!isIsolatedRuntime() || isBuildInert()) return undefined;
	return installIsolatedNetworkGuard();
}
