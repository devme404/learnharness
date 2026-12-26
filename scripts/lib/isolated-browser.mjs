/** Shared Chromium launch defaults for isolated synthetic browser checks.
 *
 * Browser processes get only the isolated runtime environment, a private
 * profile and deterministic no-network flags. DNS resolution is disabled for
 * non-loopback names and proxies are not consulted; tests that need to prove
 * request interception should still intercept/abort off-origin requests.
 * `--no-sandbox` is never injected implicitly: callers that already relied on
 * that explicit opt-in keep passing it only in their intended environments.
 */
export const ISOLATED_BROWSER_BASE_ARGS = [
	"--disable-background-networking",
	"--disable-component-update",
	"--disable-sync",
	"--no-first-run",
	"--disable-default-apps",
	"--disable-features=Translate,OptimizationHints",
	"--no-proxy-server",
	"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
];

/** Merge default isolation flags into a caller's Chromium args. */
export function isolatedBrowserArgs(args = []) {
	const result = [...args];
	for (const flag of ISOLATED_BROWSER_BASE_ARGS) {
		const name = flag.split("=")[0];
		if (!result.some((arg) => arg === name || arg.startsWith(`${name}=`))) result.push(flag);
	}
	return result;
}

/** Child env for a browser launched from an isolated runtime (no ambient env). */
export function isolatedBrowserEnv(runtime, overrides = {}) {
	if (!runtime || typeof runtime.env !== "object" || !runtime.env) {
		throw new TypeError("isolatedBrowserEnv requires an isolated runtime");
	}
	return { ...runtime.env, ...overrides };
}
