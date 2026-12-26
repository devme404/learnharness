/**
 * Test isolation preload for `npm test` and plugin test runners.
 *
 * `tsx --import` (or node --import) loads this module BEFORE any test file's
 * static imports are evaluated. That ordering is the whole point: config.ts
 * resolves PATHS once at module evaluation, so a test that sets LH_DATA_DIR
 * in its own body (after its static imports of app modules) has already
 * pinned the repository's data/ directory. Preloading here means every suite —
 * including the ones that later replace LH_DATA_DIR with their own mkdtemp
 * fixture — starts inside a throwaway directory, and npm test never reads or
 * writes a real learner, auth, model/profile or XDG path.
 *
 * Node's test runner isolates files in child processes; each child loads this
 * preload and gets its own private runtime root, removed on exit. Common
 * spawned child processes inherit the scrubbed env through process.env.
 * Intentional test overrides still work by setting env/properties after this
 * preload (or spreading the runtime env and applying overrides afterwards).
 */
import { createIsolatedRuntime, installIsolatedNetworkGuard } from "../../scripts/lib/isolated-runtime.mjs";

const INSTALLED = Symbol.for("dtudy.isolatedDataPreload");
const globalState = globalThis as unknown as Record<PropertyKey, unknown>;

if (!globalState[INSTALLED]) {
	Object.defineProperty(globalThis, INSTALLED, { value: true });
	const preserved: Record<string, string> = {};
	// Node's test-runner and npm lifecycle controls are not secrets and are
	// needed by the current npm test invocation (e.g. npm_execpath for npm-run
	// fixture tests). Everything else comes only from the isolated runtime.
	for (const name of ["NODE_TEST_CONTEXT", "NODE_TEST_WORKER_ID", "npm_execpath"]) {
		const value = process.env[name];
		if (value !== undefined) preserved[name] = value;
	}

	const runtime = createIsolatedRuntime();
	const next: Record<string, string> = {
		...runtime.env,
		...preserved,
		LH_TEST_ISOLATED_DATA: "1",
	};
	// Ambient provider keys are gone because the host env is stripped. Leave
	// the fresh-user switch off by default so suites that deliberately set
	// synthetic env keys still exercise the normal production env precedence
	// (the switch has its own focused tests).
	delete next.LH_IGNORE_ENV_KEYS;

	// Mutate the existing env object in place so worker/process references stay
	// valid, while stripping every ambient proxy, key, credential, model env,
	// NODE_OPTIONS, production path and unrelated host variable.
	for (const key of Object.keys(process.env)) {
		if (!(key in next)) delete process.env[key];
	}
	for (const [key, value] of Object.entries(next)) process.env[key] = value;

	installIsolatedNetworkGuard();

	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		process.once(signal, () => {
			runtime.cleanup();
			process.exit(1);
		});
	}
}
