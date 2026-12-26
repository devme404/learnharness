/**
 * smoke-sqlite-runtime.mjs — verify built-in `node:sqlite`, `DatabaseSync`,
 * WAL journal mode, and `FTS5` virtual table support on host Node and (when
 * downloaded) Electron's bundled Node (`ELECTRON_RUN_AS_NODE=1`).
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createIsolatedRuntime } from "./lib/isolated-runtime.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const REQUIRE_ELECTRON = process.argv.includes("--require-electron");
const PROBE_ONLY = process.env.DTUDY_SQLITE_PROBE_ONLY === "1";

async function runProbe(label, isolated) {
	const dbPath = path.join(isolated.root, "smoke.sqlite");
	let db = null;
	try {
		const sqlite = await import("node:sqlite");
		if (typeof sqlite.DatabaseSync !== "function") {
			throw new Error("node:sqlite loaded without DatabaseSync export");
		}
		db = new sqlite.DatabaseSync(dbPath);
		const walRow = db.prepare("PRAGMA journal_mode=WAL").get();
		const journalMode = String(walRow?.journal_mode ?? "").toLowerCase();
		if (journalMode !== "wal") {
			throw new Error(`Expected journal_mode=wal, got "${journalMode}"`);
		}

		db.exec(`
			CREATE VIRTUAL TABLE smoke_fts USING fts5(id UNINDEXED, tokens);
			INSERT INTO smoke_fts (id, tokens) VALUES ('n_1', '梯度 下降 gradient descent');
			INSERT INTO smoke_fts (id, tokens) VALUES ('n_2', '拉格朗日 乘子 lagrange multiplier');
		`);

		const zhHits = db
			.prepare("SELECT id, -bm25(smoke_fts) AS score FROM smoke_fts WHERE smoke_fts MATCH ?")
			.all('"梯度"');
		const enHits = db
			.prepare("SELECT id, -bm25(smoke_fts) AS score FROM smoke_fts WHERE smoke_fts MATCH ?")
			.all('"lagrange"');

		if (zhHits.length !== 1 || zhHits[0]?.id !== "n_1") {
			throw new Error(`Unexpected CJK FTS5 query result: ${JSON.stringify(zhHits)}`);
		}
		if (enHits.length !== 1 || enHits[0]?.id !== "n_2") {
			throw new Error(`Unexpected ASCII FTS5 query result: ${JSON.stringify(enHits)}`);
		}

		console.log(
			`[smoke-sqlite-runtime] PASS (${label}, node ${process.version}): node:sqlite + DatabaseSync + WAL + FTS5 verified`,
		);
	} finally {
		try {
			db?.close();
		} catch {
			// Ignore close errors during cleanup.
		}
	}
}

function findInstalledElectronBinary() {
	const electronPkgDir = path.join(ROOT, "node_modules", "electron");
	const pathTxt = path.join(electronPkgDir, "path.txt");
	let relExecutable = null;
	if (fs.existsSync(pathTxt)) {
		const content = fs.readFileSync(pathTxt, "utf-8").trim();
		if (content.length > 0) relExecutable = content;
	}

	if (process.env.ELECTRON_OVERRIDE_DIST_PATH) {
		const candidate = path.join(
			process.env.ELECTRON_OVERRIDE_DIST_PATH,
			relExecutable || "electron",
		);
		if (fs.existsSync(candidate)) return candidate;
	}

	if (relExecutable) {
		const candidate = path.join(electronPkgDir, "dist", relExecutable);
		if (fs.existsSync(candidate)) return candidate;
	}

	return null;
}

async function main() {
	const isolated = createIsolatedRuntime("dtudy-sqlite-runtime");
	try {
		if (PROBE_ONLY) {
			await runProbe("Electron ELECTRON_RUN_AS_NODE=1", isolated);
			return;
		}

		await runProbe("host Node", isolated);

		const electronBin = findInstalledElectronBinary();
		if (!electronBin) {
			const msg =
				"[smoke-sqlite-runtime] SKIP (Electron binary not downloaded in node_modules/electron/dist)";
			if (REQUIRE_ELECTRON) {
				console.error(`${msg} — failing due to --require-electron`);
				process.exit(1);
			}
			console.log(msg);
			return;
		}

		const res = spawnSync(electronBin, [import.meta.filename], {
			env: {
				...isolated.env,
				NODE_ENV: "production",
				ELECTRON_RUN_AS_NODE: "1",
				DTUDY_SQLITE_PROBE_ONLY: "1",
			},
			encoding: "utf-8",
			timeout: 30_000,
		});

		if (res.stdout) process.stdout.write(res.stdout);
		if (res.stderr) process.stderr.write(res.stderr);

		if (res.status !== 0) {
			console.error(
				`[smoke-sqlite-runtime] FAIL (Electron ELECTRON_RUN_AS_NODE=1 exited with ${res.status})`,
			);
			process.exit(res.status ?? 1);
		}
	} finally {
		isolated.cleanup();
	}
}

main().catch((error) => {
	console.error("[smoke-sqlite-runtime] ERROR:", error);
	process.exit(1);
});
