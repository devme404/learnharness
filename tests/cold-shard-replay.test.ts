/**
 * Tests for lossless cold sharding (`archiveClosedTermEvents`), post-shard
 * tombstone replay equivalence, and >90-day `lab-cache` cleanup.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import type { EpistemicEvent } from "../src/core/contracts/epistemic.ts";
import type {
	CrossScopeEdge,
	TombstoneEntry,
} from "../src/core/contracts/hypergraph.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-cold-shard-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_DATA, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const config = await import("../config.ts");
const { createEpistemicStore } = await import("../src/store/epistemic.ts");
const { createDerivedIndex } = await import("../src/store/derived-index/index.ts");
const { replayEpistemicState } = await import("../src/core/epistemic/replay.ts");
const { archiveClosedTermEvents } = await import("../src/server/migration-v1.ts");
const { stores } = await import("../src/server/stores.ts");

const derivedIndex = createDerivedIndex({
	indexDir: path.join(TMP_DATA, "test-index"),
	derivedSqlite: path.join(TMP_DATA, "test-index", "derived.sqlite"),
	forceLevel: 3,
});

after(async () => {
	await derivedIndex.close();
	await stores.derivedIndex.close();
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

function makeEvent(
	eventId: string,
	nodeId: string,
	courseId: string,
	timestamp: string,
	overrides: Partial<EpistemicEvent> = {},
): EpistemicEvent {
	return {
		eventId,
		timestamp,
		courseId,
		sourceKind: "practice",
		nodeId,
		status: "demonstrated",
		tierEvaluated: 2,
		directAttempt: true,
		hintRung: 0,
		...overrides,
	};
}

describe("archiveClosedTermEvents (lossless cold sharding & replay equivalence)", () => {
	it("moves archived-term events to events-archive-<termId>.jsonl with exact replayEpistemicState equivalence before & after new tombstones", async () => {
		const epistemicStore = createEpistemicStore(config.EPISTEMIC_FILES);
		const nowMs = Date.parse("2026-12-01T00:00:00.000Z");

		const originalEvents: EpistemicEvent[] = [
			makeEvent("e_1", "n_math_1", "math101", "2026-03-01T10:00:00.000Z"),
			makeEvent("e_2", "n_math_1", "math101", "2026-03-10T10:00:00.000Z", {
				tierEvaluated: 3,
				regimeTag: "real_inner_product",
			}),
			makeEvent("e_3", "n_phys_1", "phys101", "2026-04-02T10:00:00.000Z", {
				status: "failed",
				errorKind: "discrimination_error",
			}),
			makeEvent("e_4", "n_math_merge", "math101", "2026-04-15T10:00:00.000Z"),
			makeEvent("e_5", "n_cs_active", "cs201", "2026-10-05T10:00:00.000Z"),
			makeEvent("e_6", "n_cs_active", "cs201", "2026-11-01T10:00:00.000Z", {
				tierEvaluated: 3,
			}),
		];

		assert.equal(epistemicStore.appendEvents(originalEvents), 6);

		const initialTombstones: TombstoneEntry[] = [
			{
				id: "tb_split_1",
				kind: "split_into",
				fromId: "n_math_1",
				coreId: "n_math_1_core",
				deltaId: "n_math_1_edge",
				reason: "Separate general inner product core from complex conjugate edge case",
				createdAt: "2026-03-15T00:00:00.000Z",
			},
		];
		const crossEdges: CrossScopeEdge[] = [
			{
				id: "ce_conf_1",
				kind: "confusable_with",
				fromNodeId: "n_phys_1",
				toNodeId: "n_cs_active",
				separatingFeature: "Conservative vector field vs discrete state transition",
				createdAt: "2026-04-01T00:00:00.000Z",
			},
		];

		const baselineState = replayEpistemicState(
			epistemicStore.readEvents(true),
			initialTombstones,
			crossEdges,
			nowMs,
		);

		// Create lab-cache entries: one > 90 days old, one fresh (10 days old)
		const staleCacheDir = path.join(config.LAB_CACHE_DIR, "lab_old-deadbeef");
		const freshCacheDir = path.join(config.LAB_CACHE_DIR, "lab_recent-cafebabe");
		fs.mkdirSync(staleCacheDir, { recursive: true });
		fs.mkdirSync(freshCacheDir, { recursive: true });
		fs.writeFileSync(path.join(staleCacheDir, "artifact.o"), "old");
		fs.writeFileSync(path.join(freshCacheDir, "artifact.o"), "fresh");
		const staleDate = new Date(nowMs - 91 * 86_400_000);
		const freshDate = new Date(nowMs - 10 * 86_400_000);
		fs.utimesSync(staleCacheDir, staleDate, staleDate);
		fs.utimesSync(freshCacheDir, freshDate, freshDate);

		const archiveRes = await archiveClosedTermEvents({
			termId: "2026-spring",
			courseIds: ["math101", "phys101"],
			epistemicStore,
			derivedIndex,
			archiveDir: config.EPISTEMIC_FILES.archiveDir,
			tombstones: initialTombstones,
			crossEdges,
			labCacheDir: config.LAB_CACHE_DIR,
			nowMs,
		});

		assert.equal(archiveRes.archivedEventCount, 4);
		assert.equal(archiveRes.totalShardEventCount, 4);
		assert.equal(archiveRes.remainingActiveEventCount, 2);
		assert.ok(fs.existsSync(archiveRes.archiveFile));
		assert.deepEqual(archiveRes.cleanedLabCacheDirs, [staleCacheDir]);
		assert.equal(fs.existsSync(staleCacheDir), false);
		assert.equal(fs.existsSync(freshCacheDir), true);

		// Active readEvents(false) omits archived term events; readEvents(true) recovers all 6 losslessly
		const activeOnly = epistemicStore.readEvents(false);
		assert.equal(activeOnly.length, 2);
		assert.ok(activeOnly.every((e) => e.courseId === "cs201"));

		const allShardedEvents = epistemicStore.readEvents(true);
		assert.equal(allShardedEvents.length, 6);

		const replayedAfterShard = replayEpistemicState(
			allShardedEvents,
			initialTombstones,
			crossEdges,
			nowMs,
		);
		assert.deepEqual(
			Object.fromEntries(replayedAfterShard),
			Object.fromEntries(baselineState),
		);

		// Overlay NEW tombstones after cold sharding (touching an archived cold node)
		const postShardTombstones: TombstoneEntry[] = [
			...initialTombstones,
			{
				id: "tb_narrow_cold",
				kind: "regime_narrowed",
				nodeId: "n_math_1_core",
				addedRegimes: ["finite_dimensional_hilbert_space"],
				createdAt: "2026-12-01T00:00:00.000Z",
			},
			{
				id: "tb_merge_cold_to_active",
				kind: "merge_into",
				fromIds: ["n_math_merge"],
				toId: "n_cs_active",
				reason: "Unified recurrence principle across math101 and cs201",
				createdAt: "2026-12-01T00:01:00.000Z",
			},
		];

		const expectedWithNewTombstones = replayEpistemicState(
			originalEvents,
			postShardTombstones,
			crossEdges,
			nowMs,
		);
		const actualWithNewTombstones = replayEpistemicState(
			epistemicStore.readEvents(true),
			postShardTombstones,
			crossEdges,
			nowMs,
		);

		assert.deepEqual(
			Object.fromEntries(actualWithNewTombstones),
			Object.fromEntries(expectedWithNewTombstones),
		);
		assert.equal(actualWithNewTombstones.get("n_math_1_core")?.tier, 1);
		assert.equal(actualWithNewTombstones.get("n_math_1_core")?.regimeVerified, false);

		// DerivedIndex cached node states reflect replayed state
		const cached = await derivedIndex.getCachedNodeStates(["n_cs_active"]);
		assert.equal(cached["n_cs_active"]?.grounding, "multiply_grounded");

		// Re-running archiveClosedTermEvents is idempotent
		const secondPass = await archiveClosedTermEvents({
			termId: "2026-spring",
			courseIds: ["math101", "phys101"],
			epistemicStore,
			archiveDir: config.EPISTEMIC_FILES.archiveDir,
			labCacheDir: config.LAB_CACHE_DIR,
			nowMs,
		});
		assert.equal(secondPass.archivedEventCount, 0);
		assert.equal(secondPass.totalShardEventCount, 4);
	});
});
