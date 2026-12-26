import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
	MAINTENANCE_ERROR_MAX_BYTES,
	MAINTENANCE_SUMMARY_MAX_BYTES,
	MAINTENANCE_TASK_KINDS,
	MaintenanceStateMigrationError,
	migrateMaintenanceStateFile,
	normalizeMaintenanceState,
	sanitizeLastRuns,
	summarizeMaintenanceResult,
	truncateUtf8Bytes,
	type MaintenanceTaskKind,
} from "../src/server/maintenance-state.ts";
import { main as cliMain } from "../scripts/migrate-maintenance-state.ts";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-maint-migrate-"));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function tempFile(name: string, text: string): string {
	const dir = fs.mkdtempSync(path.join(ROOT, "case-"));
	const file = path.join(dir, name);
	fs.writeFileSync(file, text);
	return file;
}

function byteLen(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function legacyStateFile(): string {
	const hugeArray = Array.from({ length: 1500 }, (_, i) => ({
		id: `n_${i}`,
		reason: "synthetic ".repeat(8),
	}));
	const state = {
		config: {
			nightWindowEnabled: true,
			startHour: 1,
			endHour: 5,
			llamaEmbed: {
				mode: "endpoint",
				endpointUrl: "http://127.0.0.1:18080",
				extraArgs: ["-ngl", "all"],
				batchSize: 16,
			},
			unknownConfigField: "drop-me",
		},
		lastRuns: {
			llama_embed_batch: {
				at: "2027-01-10T01:00:00.000Z",
				ok: true,
				summary: {
					model: "x".repeat(5000),
					targetsFound: 12,
					embeddedCount: 12,
					upsertedCount: 12,
					skippedReason: "no_missing_targets",
					disposed: true,
					nested: hugeArray,
				},
			},
			consolidation_batch: {
				at: "2027-01-10T01:10:00.000Z",
				ok: true,
				summary: {
					sccCliqueCount: 3,
					cliques: hugeArray,
					crossCourseCandidateCount: 4,
					crossCourseCandidates: hugeArray,
					appliedCrossEdges: hugeArray,
					appliedTombstones: hugeArray,
					appliedEnrichedNodeIds: hugeArray,
					rejectedProposals: hugeArray,
					skippedLockedTombstones: hugeArray,
					indexStatus: { ready: true, nodeCount: 99, passageCount: 7 },
					extra: "drop-me",
				},
			},
			chapter_materialize: {
				at: "2027-01-10T01:20:00.000Z",
				ok: false,
				error: "prefix " + "错".repeat(4000) + " SYNTHETIC_SECRET",
				summary: {
					materialized: true,
					chapterId: "ch_" + "x".repeat(4000),
					addedNodeIds: hugeArray,
				},
			},
			unknown_task: {
				at: "2027-01-10T01:30:00.000Z",
				ok: true,
				summary: { secret: "SYNTHETIC_SECRET_2" },
			},
		},
		lastNightRunDate: "2027-01-10",
		rootExtra: "drop-me-too",
	};
	return tempFile("maintenance-state.json", `${JSON.stringify(state, null, "\t")}\n`);
}

function summariesWithHugePayloads(): Array<{ kind: MaintenanceTaskKind; result: Record<string, unknown>; expect: Record<string, number | boolean | string> }> {
	const huge = Array.from({ length: 400 }, (_, i) => ({
		id: `synthetic_${i}`,
		text: "内容".repeat(20),
	}));
	return [
		{
			kind: "llama_embed_batch",
			result: {
				model: "模".repeat(3000),
				targetsFound: 5,
				embeddedCount: 4,
				upsertedCount: 4,
				skippedReason: "embedding_unavailable",
				disposed: true,
				extra: huge,
			},
			expect: { targetsFound: 5, embeddedCount: 4, disposed: true },
		},
		{
			kind: "consolidation_batch",
			result: {
				sccCliqueCount: 2,
				cliques: huge,
				crossCourseCandidateCount: 3,
				crossCourseCandidates: huge,
				crossCourseCandidateDiscoverySkipped: true,
				appliedCrossEdges: huge,
				appliedTombstones: huge,
				appliedEnrichedNodeIds: huge,
				rejectedProposals: huge,
				skippedLockedTombstones: huge,
				indexStatus: { ready: true, nodeCount: 10, passageCount: 4 },
				extra: huge,
			},
			expect: {
				sccCliqueCount: 2,
				crossCourseCandidateDiscoverySkipped: true,
				appliedCrossEdgeCount: 400,
				appliedTombstoneCount: 400,
				indexNodeCount: 10,
				indexReady: true,
			},
		},
		{
			kind: "chapter_materialize",
			result: {
				materialized: false,
				stale: true,
				staleCode: "material_changed",
				staleReason: "理".repeat(3000),
				chapterId: "ch_1",
				status: "skeleton",
				candidateHitCount: 3,
				addedNodeIds: huge,
				linkedNodeIds: huge.slice(0, 2),
				addedChainIds: huge.slice(0, 1),
				addedCrossEdgeIds: [],
				violations: huge,
				extra: huge,
			},
			expect: {
				materialized: false,
				addedNodeCount: 400,
				linkedNodeCount: 2,
				addedChainCount: 1,
				violationCount: 400,
			},
		},
		{
			kind: "drill_precompile",
			result: {
				attempted: 12,
				accepted: huge,
				rejected: huge.slice(0, 5),
				appendedCount: 3,
				extra: huge,
			},
			expect: { attempted: 12, acceptedCount: 400, rejectedCount: 5, appendedCount: 3 },
		},
		{
			kind: "reconcile_epistemic",
			result: {
				chatsScanned: 6,
				appendedEvents: 9,
				appendedErrors: 1,
				updatedNodeIds: huge,
				extra: huge,
			},
			expect: { chatsScanned: 6, appendedEvents: 9, appendedErrors: 1 },
		},
		{
			kind: "migrate_v1",
			result: {
				totalNodeLines: 20,
				upgradedNodeLines: 5,
				pendingEnrichmentNodeIds: huge,
				flashcardCandidatesFound: 7,
				importedFlashcardEvents: 2,
				importedNodeIds: huge.slice(0, 3),
				extra: huge,
			},
			expect: {
				totalNodeLines: 20,
				upgradedNodeLines: 5,
				pendingEnrichmentNodeCount: 400,
				importedNodeCount: 3,
			},
		},
	];
}

describe("maintenance summary bounds & whitelist", () => {
	it("whitelists fixed scalar fields for all six tasks and enforces <= 2 KiB UTF-8", () => {
		for (const { kind, result, expect } of summariesWithHugePayloads()) {
			const summary = summarizeMaintenanceResult(kind, result);
			assert.ok(byteLen(summary) <= MAINTENANCE_SUMMARY_MAX_BYTES, `${kind} summary budget`);
			assert.equal("extra" in summary, false);
			for (const [key, expected] of Object.entries(expect)) {
				assert.deepEqual(summary[key], expected, `${kind}.${key}`);
			}
			for (const value of Object.values(summary)) {
				assert.ok(
					typeof value === "string" || typeof value === "number" || typeof value === "boolean",
					`${kind} summary values are scalars`,
				);
			}
			// Repeated normalization is idempotent.
			assert.deepEqual(summarizeMaintenanceResult(kind, summary), summary);
		}
	});

	it("truncates errors to <= 1 KiB UTF-8 without splitting code points", () => {
		const raw = "错".repeat(2000) + "😀".repeat(500);
		const cut = truncateUtf8Bytes(raw, MAINTENANCE_ERROR_MAX_BYTES);
		assert.ok(Buffer.byteLength(cut, "utf8") <= MAINTENANCE_ERROR_MAX_BYTES);
		assert.equal(cut.includes("\uFFFD"), false);
		assert.equal(Buffer.from(cut, "utf8").toString("utf8"), cut);
		assert.ok(cut.endsWith("..."));
	});

	it("sanitizes lastRuns to known keys, compact summaries, bounded errors, preserving times/status/config/night date", () => {
		const huge = Array.from({ length: 500 }, (_, i) => ({ i }));
		const raw = {
			version: 2,
			config: {
				nightWindowEnabled: false,
				startHour: 2,
				endHour: 4,
				llamaEmbed: { mode: "managed", serverBinaryPath: "/tmp/synthetic-bin" },
			},
			lastRuns: {
				consolidation_batch: {
					at: "2027-02-03T04:05:06.000Z",
					ok: true,
					summary: {
						sccCliqueCount: 1,
						cliques: huge,
						crossCourseCandidates: huge,
						indexStatus: { ready: true, nodeCount: 8 },
						evil: "drop-me",
					},
				},
				not_a_task: { at: "2027-02-03T04:05:06.000Z", ok: true, summary: { x: 1 } },
				migrate_v1: {
					at: "2027-02-03T04:05:07.000Z",
					ok: false,
					error: "e".repeat(5000),
				},
			},
			lastNightRunDate: "2027-02-03",
		};
		const state = normalizeMaintenanceState(raw);
		assert.equal(state.version, 2);
		assert.deepEqual(state.config, {
			nightWindowEnabled: false,
			startHour: 2,
			endHour: 4,
			llamaEmbed: {
				mode: "managed",
				endpointUrl: "",
				serverBinaryPath: "/tmp/synthetic-bin",
				modelPath: "",
				extraArgs: ["-ngl", "all"],
			},
		});
		assert.equal(state.lastNightRunDate, "2027-02-03");
		assert.deepEqual(Object.keys(state.lastRuns).sort(), ["consolidation_batch", "migrate_v1"]);
		assert.equal(state.lastRuns.consolidation_batch?.at, "2027-02-03T04:05:06.000Z");
		assert.equal(state.lastRuns.consolidation_batch?.ok, true);
		assert.deepEqual(state.lastRuns.consolidation_batch?.summary, {
			sccCliqueCount: 1,
			crossCourseCandidateCount: 500,
			indexReady: true,
			indexNodeCount: 8,
		});
		assert.ok(
			byteLen(state.lastRuns.consolidation_batch?.summary) <= MAINTENANCE_SUMMARY_MAX_BYTES,
		);
		assert.ok(
			Buffer.byteLength(state.lastRuns.migrate_v1!.error!, "utf8") <=
				MAINTENANCE_ERROR_MAX_BYTES,
		);
		assert.deepEqual(sanitizeLastRuns(state.lastRuns), state.lastRuns);
		for (const kind of Object.keys(state.lastRuns)) {
			assert.ok((MAINTENANCE_TASK_KINDS as readonly string[]).includes(kind));
		}
	});
});

describe("maintenance-state file migration", () => {
	it("dry-runs by default and migrates atomically with verified byte-exact backup and idempotence", () => {
		const file = legacyStateFile();
		const original = fs.readFileSync(file);
		const originalMode = fs.statSync(file).mode & 0o777;

		const dry = migrateMaintenanceStateFile(file, { apply: false });
		assert.equal(dry.status, "would-migrate");
		assert.equal(dry.migrated, false);
		assert.deepEqual(fs.readFileSync(file), original);
		assert.equal(
			fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith(".bak")).length,
			0,
		);

		const applied = migrateMaintenanceStateFile(file, { apply: true });
		assert.equal(applied.status, "migrated");
		assert.equal(applied.migrated, true);
		assert.ok(applied.backupPath);
		assert.ok(applied.backupPath!.endsWith(".bak"));
		assert.equal((fs.statSync(applied.backupPath!).mode & 0o777), 0o600);
		assert.deepEqual(fs.readFileSync(applied.backupPath!), original);
		assert.ok(applied.migratedBytes < applied.originalBytes);
		assert.equal(fs.statSync(file).mode & 0o777, originalMode);

		const nextBytes = fs.readFileSync(file);
		const next = JSON.parse(nextBytes.toString("utf8")) as {
			version: number;
			config: Record<string, unknown>;
			lastRuns: Record<string, {
				at: string;
				ok: boolean;
				summary?: Record<string, unknown>;
				error?: string;
			}>;
			lastNightRunDate?: string;
		};
		assert.equal(next.version, 2);
		assert.deepEqual(next.config, {
			nightWindowEnabled: true,
			startHour: 1,
			endHour: 5,
			llamaEmbed: {
				mode: "endpoint",
				endpointUrl: "http://127.0.0.1:18080",
				serverBinaryPath: "",
				modelPath: "",
				extraArgs: ["-ngl", "all"],
				batchSize: 16,
			},
		});
		assert.equal(next.lastNightRunDate, "2027-01-10");
		assert.deepEqual(Object.keys(next.lastRuns).sort(), [
			"chapter_materialize",
			"consolidation_batch",
			"llama_embed_batch",
		]);
		assert.equal(next.lastRuns.llama_embed_batch?.at, "2027-01-10T01:00:00.000Z");
		assert.equal(next.lastRuns.llama_embed_batch?.ok, true);
		assert.equal(next.lastRuns.llama_embed_batch?.summary?.targetsFound, 12);
		assert.equal("nested" in (next.lastRuns.llama_embed_batch?.summary ?? {}), false);
		assert.ok(byteLen(next.lastRuns.llama_embed_batch?.summary) <= MAINTENANCE_SUMMARY_MAX_BYTES);

		assert.equal(next.lastRuns.consolidation_batch?.summary?.crossCourseCandidateCount, 4);
		assert.equal(
			"crossCourseCandidates" in (next.lastRuns.consolidation_batch?.summary ?? {}),
			false,
		);
		assert.ok(byteLen(next.lastRuns.consolidation_batch?.summary) <= MAINTENANCE_SUMMARY_MAX_BYTES);

		assert.equal(next.lastRuns.chapter_materialize?.ok, false);
		assert.ok(
			Buffer.byteLength(next.lastRuns.chapter_materialize?.error ?? "", "utf8") <=
				MAINTENANCE_ERROR_MAX_BYTES,
		);
		assert.equal(
			(next.lastRuns.chapter_materialize?.error ?? "").includes("SYNTHETIC_SECRET"),
			false,
		);
		assert.ok(byteLen(next.lastRuns.chapter_materialize?.summary) <= MAINTENANCE_SUMMARY_MAX_BYTES);
		assert.equal(nextBytes.toString("utf8").includes("unknown_task"), false);
		assert.equal(nextBytes.toString("utf8").includes("SYNTHETIC_SECRET_2"), false);
		assert.equal(nextBytes.toString("utf8").includes("drop-me"), false);
		assert.equal(
			fs.readdirSync(path.dirname(file)).filter((name) => name.includes(".tmp-")).length,
			0,
		);

		const backupsAfterFirst = fs
			.readdirSync(path.dirname(file))
			.filter((n) => n.endsWith(".bak")).length;
		const second = migrateMaintenanceStateFile(file, { apply: true });
		assert.equal(second.status, "noop");
		assert.equal(second.migrated, false);
		assert.equal(second.backupPath, undefined);
		assert.deepEqual(fs.readFileSync(file), nextBytes);
		assert.equal(
			fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith(".bak")).length,
			backupsAfterFirst,
		);
	});

	it("refuses missing, invalid, or newer files and preserves originals on concurrent change or failed write", (t) => {
		const missing = path.join(ROOT, "missing.json");
		assert.throws(
			() => migrateMaintenanceStateFile(missing, { apply: true }),
			MaintenanceStateMigrationError,
		);
		assert.equal(fs.existsSync(missing), false);

		const invalid = tempFile("maintenance-state.json", "{not json");
		const invalidBefore = fs.readFileSync(invalid);
		assert.throws(
			() => migrateMaintenanceStateFile(invalid, { apply: true }),
			MaintenanceStateMigrationError,
		);
		assert.deepEqual(fs.readFileSync(invalid), invalidBefore);
		assert.equal(fs.readdirSync(path.dirname(invalid)).some((n) => n.endsWith(".bak")), false);

		const newer = tempFile("maintenance-state.json", '{"version":3,"config":{},"lastRuns":{}}');
		const newerBefore = fs.readFileSync(newer);
		assert.throws(
			() => migrateMaintenanceStateFile(newer, { apply: true }),
			/maintenance state version 3 is newer/,
		);
		assert.deepEqual(fs.readFileSync(newer), newerBefore);

		const concurrentBeforeBackup = legacyStateFile();
		const concurrentBytes = fs.readFileSync(concurrentBeforeBackup);
		assert.throws(
			() =>
				migrateMaintenanceStateFile(concurrentBeforeBackup, {
					apply: true,
					beforeBackup: () => {
						fs.writeFileSync(concurrentBeforeBackup, '{"version":2,"config":{},"lastRuns":{}}\n');
					},
				}),
			/changed before backup/,
		);
		assert.notDeepEqual(fs.readFileSync(concurrentBeforeBackup), concurrentBytes);
		assert.equal(
			fs.readdirSync(path.dirname(concurrentBeforeBackup)).some((n) => n.endsWith(".bak")),
			false,
		);

		const concurrentBeforeWrite = legacyStateFile();
		assert.throws(
			() =>
				migrateMaintenanceStateFile(concurrentBeforeWrite, {
					apply: true,
					beforeWrite: () => {
						fs.writeFileSync(concurrentBeforeWrite, '{"version":2,"config":{"nightWindowEnabled":false},"lastRuns":{}}\n');
					},
				}),
			/changed before replacement/,
		);
		assert.equal(
			JSON.parse(fs.readFileSync(concurrentBeforeWrite, "utf8")).config.nightWindowEnabled,
			false,
			"concurrent replacement is not overwritten or rolled back to stale original",
		);
		assert.equal(
			fs.readdirSync(path.dirname(concurrentBeforeWrite)).some((n) => n.endsWith(".bak")),
			false,
		);

		const failedWrite = legacyStateFile();
		const failedWriteBytes = fs.readFileSync(failedWrite);
		t.mock.method(fs, "renameSync", () => {
			throw Object.assign(new Error("EIO synthetic"), { code: "EIO" });
		});
		assert.throws(
			() => migrateMaintenanceStateFile(failedWrite, { apply: true }),
			/failed to replace maintenance state/,
		);
		assert.deepEqual(fs.readFileSync(failedWrite), failedWriteBytes);
		assert.equal(
			fs.readdirSync(path.dirname(failedWrite)).some((n) => n.endsWith(".bak")),
			false,
		);
	});

	it("accepts explicit version-1 files and leaves already-bounded version-2 files byte-identical", () => {
		const v1 = tempFile(
			"maintenance-state.json",
			`${JSON.stringify(
				{
					version: 1,
					config: {
						nightWindowEnabled: false,
						startHour: 2,
						endHour: 4,
					},
					lastRuns: {
						drill_precompile: {
							at: "2027-02-03T04:05:06.000Z",
							ok: true,
							summary: {
								attempted: 5,
								accepted: [{ id: "synthetic" }],
								rejected: [],
								appendedCount: 1,
							},
						},
					},
				},
				null,
				"\t",
			)}\n`,
		);
		const dryV1 = migrateMaintenanceStateFile(v1);
		assert.equal(dryV1.status, "would-migrate");
		assert.equal(dryV1.originalVersion, 1);
		const appliedV1 = migrateMaintenanceStateFile(v1, { apply: true });
		assert.equal(appliedV1.status, "migrated");
		const migratedV1 = JSON.parse(fs.readFileSync(v1, "utf8")) as {
			version: number;
			lastRuns: { drill_precompile?: { summary?: Record<string, unknown> } };
		};
		assert.equal(migratedV1.version, 2);
		assert.deepEqual(migratedV1.lastRuns.drill_precompile?.summary, {
			attempted: 5,
			acceptedCount: 1,
			rejectedCount: 0,
			appendedCount: 1,
		});

		const v2File = tempFile(
			"maintenance-state.json",
			`{\n  "lastRuns": {},\n  "version": 2,\n  "config": {\n    "endHour": 6,\n    "startHour": 0,\n    "nightWindowEnabled": true\n  }\n}\n`,
		);
		const v2Before = fs.readFileSync(v2File);
		const v2 = migrateMaintenanceStateFile(v2File, { apply: true });
		assert.equal(v2.status, "noop");
		assert.equal(v2.migrated, false);
		assert.equal(v2.backupPath, undefined);
		assert.deepEqual(fs.readFileSync(v2File), v2Before);
		assert.equal(
			fs.readdirSync(path.dirname(v2File)).some((name) => name.endsWith(".bak")),
			false,
		);
	});

	it("refuses an unreadable existing file without replacing it or writing a backup", (t) => {
		const file = legacyStateFile();
		const original = fs.readFileSync(file);
		const realReadFileSync = fs.readFileSync.bind(fs);
		let blockedReads = 0;
		const mock = t.mock.method(fs, "readFileSync", (...args: unknown[]) => {
			if (typeof args[0] === "string" && path.resolve(args[0]) === path.resolve(file)) {
				blockedReads += 1;
				throw Object.assign(new Error("EACCES synthetic"), { code: "EACCES" });
			}
			return (realReadFileSync as (...a: unknown[]) => unknown)(...args);
		});
		try {
			assert.throws(
				() => migrateMaintenanceStateFile(file, { apply: true }),
				/cannot be read/,
			);
		} finally {
			mock.mock.restore();
		}
		assert.equal(blockedReads, 1);
		assert.deepEqual(fs.readFileSync(file), original);
		assert.equal(
			fs.readdirSync(path.dirname(file)).some((name) => name.endsWith(".bak")),
			false,
		);
	});

	it("provides an offline CLI that prints only counts/backup and never state content", () => {
		const file = legacyStateFile();
		const original = fs.readFileSync(file);
		const out: string[] = [];
		const err: string[] = [];
		const io = {
			out: (line: string) => out.push(line),
			err: (line: string) => err.push(line),
		};

		assert.equal(cliMain(["--file", file], io), 0);
		assert.deepEqual(fs.readFileSync(file), original);
		assert.ok(out.some((line) => line.includes("would migrate")));
		assert.ok(out.some((line) => line.includes("dry run")));
		assert.equal(out.join("\n").includes("SYNTHETIC_SECRET"), false);

		out.length = 0;
		assert.equal(cliMain(["--file", file, "--apply"], io), 0);
		assert.ok(out.some((line) => line.includes("migrated:")));
		const backupLine = out.find((line) => line.startsWith("backup: "));
		assert.ok(backupLine);
		assert.equal(out.join("\n").includes("SYNTHETIC_SECRET"), false);
		const backupPath = backupLine!.slice("backup: ".length);
		assert.deepEqual(fs.readFileSync(backupPath), original);

		out.length = 0;
		assert.equal(cliMain([`--file=${file}`, "--apply"], io), 0);
		assert.ok(out.some((line) => line.includes("already current")));
		assert.equal(err.length, 0);

		assert.equal(cliMain([], io), 1);
		assert.ok(err.some((line) => line.includes("--file is required")));
		assert.equal(cliMain(["--file", file, "--bogus"], io), 1);
		assert.ok(err.some((line) => line.includes("unknown argument")));
	});

	it("standalone CLI runs in a fresh process without loading settings or scheduler", () => {
		const file = legacyStateFile();
		const result = spawnCli(["--file", file, "--apply"]);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /migrated: version 1 -> 2/);
		assert.doesNotMatch(result.stdout + result.stderr, /SYNTHETIC_SECRET/);
		assert.equal(fs.existsSync(path.join(ROOT, "must-not-be-created")), false);
		assert.equal(
			fs.existsSync(path.join(ROOT, "must-not-be-created-auth.json")),
			false,
		);
	});
});

import { spawnSync } from "node:child_process";
function spawnCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
	const res = spawnSync(
		process.execPath,
		["--import", "tsx", "scripts/migrate-maintenance-state.ts", ...args],
		{
			cwd: process.cwd(),
			encoding: "utf8",
			env: {
				...process.env,
				LH_DATA_DIR: path.join(ROOT, "must-not-be-created"),
				LH_AUTH_FILE: path.join(ROOT, "must-not-be-created-auth.json"),
				LH_TEST_ISOLATED_DATA: "1",
			},
			timeout: 30000,
		},
	);
	return {
		status: res.status,
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? "",
	};
}
