import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-maint-safety-"));
const DATA = path.join(TMP_ROOT, "data");
fs.mkdirSync(DATA, { recursive: true });
process.env.LH_DATA_DIR = DATA;
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const stateFile = path.join(DATA, "maintenance-state.json");

const { stores } = await import("../src/server/stores.ts");
const { stopMaintenanceScheduler } = await import(
	"../src/server/maintenance-scheduler.ts"
);
const maintenanceRoute = await import("../app/api/maintenance/route.ts");

after(async () => {
	stopMaintenanceScheduler();
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("maintenance runtime load/write failure safety", () => {
	it("does not replace corrupt or unreadable existing state with defaults on GET or config update", async () => {
		const corrupt = Buffer.from('{"version":2,"config":', "utf8");
		fs.writeFileSync(stateFile, corrupt);

		const getRes = await maintenanceRoute.GET();
		assert.equal(getRes.status, 500);
		assert.deepEqual(fs.readFileSync(stateFile), corrupt);
		assert.equal(
			fs.readdirSync(DATA).some((name) => name.endsWith(".bak")),
			false,
		);

		const updateRes = await maintenanceRoute.POST(
			new Request("http://localhost/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "update_config",
					nightWindowEnabled: false,
				}),
			}),
		);
		assert.equal(updateRes.status, 500);
		assert.deepEqual(fs.readFileSync(stateFile), corrupt);
		assert.equal(
			fs.readdirSync(DATA).some((name) => name.endsWith(".bak")),
			false,
		);
	});

	it("does not replace an existing unreadable state file with defaults on GET", async (t) => {
		const legacy = Buffer.from(
			`${JSON.stringify({
				config: { nightWindowEnabled: true, startHour: 1, endHour: 5 },
				lastRuns: {},
			})}\n`,
			"utf8",
		);
		fs.writeFileSync(stateFile, legacy);
		const realReadFileSync = fs.readFileSync.bind(fs);
		let blockedReads = 0;
		const mock = t.mock.method(fs, "readFileSync", (...args: unknown[]) => {
			if (typeof args[0] === "string" && path.resolve(args[0]) === path.resolve(stateFile)) {
				blockedReads += 1;
				throw Object.assign(new Error("EACCES synthetic"), { code: "EACCES" });
			}
			return (realReadFileSync as (...a: unknown[]) => unknown)(...args);
		});
		let res: Response;
		try {
			res = await maintenanceRoute.GET();
		} finally {
			mock.mock.restore();
		}
		assert.equal(res.status, 500);
		assert.ok(blockedReads >= 1);
		assert.deepEqual(fs.readFileSync(stateFile), legacy);
		assert.equal(
			fs.readdirSync(DATA).some(
				(name) => name.endsWith(".bak") || name.includes(".tmp-"),
			),
			false,
		);
	});

	it("preserves the original file if first-load migration cannot replace it", async (t) => {
		const legacy = Buffer.from(
			`${JSON.stringify({
				config: { nightWindowEnabled: true, startHour: 0, endHour: 6 },
				lastRuns: {
					migrate_v1: {
						at: "2027-01-01T00:00:00.000Z",
						ok: false,
						error: "x".repeat(5000),
					},
				},
			})}\n`,
			"utf8",
		);
		fs.writeFileSync(stateFile, legacy);
		t.mock.method(fs, "renameSync", () => {
			throw Object.assign(new Error("EIO synthetic"), { code: "EIO" });
		});

		const res = await maintenanceRoute.GET();
		assert.equal(res.status, 500);
		assert.deepEqual(fs.readFileSync(stateFile), legacy);
		assert.equal(
			fs.readdirSync(DATA).some((name) => name.endsWith(".tmp-")),
			false,
		);
		assert.equal(
			fs.readdirSync(DATA).some((name) => name.endsWith(".bak")),
			false,
		);
	});
});
