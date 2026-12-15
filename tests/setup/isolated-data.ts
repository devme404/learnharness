/**
 * Test data isolation (frontend-redesign P0, 2026-12-11).
 *
 * `npm test` preloads this module with `--import`, BEFORE any test file's
 * static imports are evaluated. That ordering is the whole point: config.ts
 * resolves PATHS once at module evaluation, so a test that sets LH_DATA_DIR
 * in its own body (after its static imports of app modules) has already
 * pinned the repo's data/ directory. Preloading here means every suite —
 * including the ones that later replace LH_DATA_DIR with their own
 * mkdtemp fixture — starts inside a throwaway directory, and `npm test`
 * never writes a chat, job, ledger or graph record into the checkout.
 *
 * Node's test runner isolates files in child processes, so each file gets
 * its own temp root, removed on process exit.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (!process.env.LH_TEST_ISOLATED_DATA) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-test-data-"));
	const authFile = path.join(root, "auth.json");
	fs.writeFileSync(authFile, "{}");
	process.env.LH_DATA_DIR = path.join(root, "data");
	process.env.LH_AUTH_FILE = authFile;
	// Dtudy publishes its learning summary under XDG_DATA_HOME; tests must never
	// touch the machine's real ~/.local/share/dtudy file.
	process.env.XDG_DATA_HOME = path.join(root, "xdg-data");
	const runtimeDir = path.join(root, "xdg-runtime");
	fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
	fs.chmodSync(runtimeDir, 0o700);
	process.env.XDG_RUNTIME_DIR = runtimeDir;
	process.env.LH_TEST_ISOLATED_DATA = "1";
	const cleanup = () => {
		fs.rmSync(root, { recursive: true, force: true });
	};
	process.on("exit", cleanup);
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		process.on(signal, () => {
			cleanup();
			process.exit(1);
		});
	}
}
