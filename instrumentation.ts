/** Plugins use the documented per-server initialization hook. A plugin failure
 * must not prevent access to existing learning data or teaching/practice. */
export async function register() {
	// Production builds are inert: no server hooks, data reads/writes or sockets.
	if (process.env.NEXT_PHASE === "phase-production-build" || process.env.LH_BUILD_ISOLATED === "1") return;
	if (process.env.NEXT_RUNTIME === "nodejs") {
		const { installIsolatedRuntimeNetworkGuard } = await import("./src/server/isolated-runtime.ts");
		installIsolatedRuntimeNetworkGuard();
		// Node's 250 ms per-address default abandons slow IPv4 connects on DNS64 networks with no IPv6 route.
		(await import("node:net")).setDefaultAutoSelectFamilyAttemptTimeout(2000);
		const { initializeModelCatalog } = await import("./src/server/remote-model-catalog.ts");
		initializeModelCatalog();
		const { initializePlugins } = await import("./src/server/plugins.ts");
		try { await initializePlugins(); }
		catch (error) { console.error("[plugins] Initialization failed; plugin management will report the error:", error); }
		if (process.env.NODE_ENV !== "test") {
			const { startLearningChannel } = await import("./src/server/learning-channel.ts");
			try { startLearningChannel(); }
			catch (error) { console.error("[learning-channel] Startup failed; realtime collaboration stays off:", error); }
		}
	}
}
