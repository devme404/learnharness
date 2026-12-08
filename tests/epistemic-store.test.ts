/**
 * Tests for Wave 1B persistence adapters (`epistemic`, `curriculum`, `drill-bank`,
 * `graph` hypergraph extensions) and `src/server/stores.ts` global locks.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import type { EpistemicEvent, RecurringErrorEntry } from "../src/core/contracts/epistemic.ts";
import type { CompiledDrillItem } from "../src/core/contracts/lab.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-epistemic-store-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_DATA, "auth.json");

const config = await import("../config.ts");
const { createEpistemicStore, epistemicStore } = await import("../src/store/epistemic.ts");
const { curriculumStore } = await import("../src/store/curriculum.ts");
const { drillBankStore } = await import("../src/store/drill-bank.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { replayEpistemicState } = await import("../src/core/epistemic/replay.ts");
const { stores, withLedgerWriteLock, activeLockRegistry } = await import("../src/server/stores.ts");

after(async () => {
	await stores.derivedIndex.close();
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

function makeEvent(eventId: string, nodeId = "n_1", timestamp = "2026-10-01T00:00:00.000Z"): EpistemicEvent {
	return {
		eventId,
		timestamp,
		courseId: "cs101",
		sourceKind: "practice",
		nodeId,
		status: "demonstrated",
		tierEvaluated: 2,
		directAttempt: true,
		hintRung: 0,
	};
}

describe("EpistemicStore", () => {
	it("deduplicates eventId idempotently across batches and restarts", () => {
		const e1 = makeEvent("chat1:tc1:n_1");
		const e2 = makeEvent("chat1:tc2:n_2", "n_2");

		assert.equal(epistemicStore.appendEvents([e1, e1, e2]), 2);
		assert.equal(epistemicStore.appendEvents([e1, e2]), 0);

		// Simulate process restart via a fresh store instance pointed at the same files.
		const restarted = createEpistemicStore(config.EPISTEMIC_FILES);
		assert.equal(restarted.appendEvents([e1]), 0);
		assert.equal(restarted.appendEvents([makeEvent("chat1:tc3:n_1")]), 1);
		assert.equal(restarted.readEvents().length, 3);
	});

	it("skips corrupt JSONL lines and supports lossless cold archive shards", () => {
		fs.mkdirSync(config.EPISTEMIC_FILES.archiveDir, { recursive: true });
		const archiveA = path.join(config.EPISTEMIC_FILES.archiveDir, "events-archive-2025-fall.jsonl");
		const archiveB = path.join(config.EPISTEMIC_FILES.archiveDir, "events-archive-2026-spring.jsonl");

		const archEv1 = makeEvent("arch:1:n_old", "n_old", "2025-11-01T00:00:00.000Z");
		const archEv2 = makeEvent("arch:2:n_old", "n_old", "2026-03-01T00:00:00.000Z");
		fs.writeFileSync(archiveA, `${JSON.stringify(archEv1)}\n{corrupt json line\n`, "utf-8");
		fs.writeFileSync(archiveB, `${JSON.stringify(archEv2)}\n`, "utf-8");
		fs.appendFileSync(config.EPISTEMIC_FILES.events, "{truncated_line\n", "utf-8");

		const isolated = createEpistemicStore(config.EPISTEMIC_FILES);
		const activeOnly = isolated.readEvents(false);
		assert.equal(activeOnly.length, 3);
		assert.equal(activeOnly.some((e) => e.eventId === "arch:1:n_old"), false);

		const withArchives = isolated.readEvents(true);
		assert.equal(withArchives.length, 5);
		assert.equal(withArchives[0]?.eventId, "arch:1:n_old");
		assert.equal(withArchives[1]?.eventId, "arch:2:n_old");

		// Archive events also participate in eventId dedup on appendEvents.
		assert.equal(isolated.appendEvents([archEv1]), 0);

		const replayed = replayEpistemicState(withArchives);
		assert.equal(replayed.get("n_old")?.grounding, "multiply_grounded");
	});

	it("appends and reads recurring errors", () => {
		const err: RecurringErrorEntry = {
			id: "err_1",
			nodeId: "n_1",
			courseId: "cs101",
			errorKind: "discrimination_error",
			pattern: "confused_mutex_and_semaphore",
			count: 2,
			firstSeenAt: "2026-10-01T00:00:00.000Z",
			lastSeenAt: "2026-10-02T00:00:00.000Z",
		};
		epistemicStore.appendRecurringError(err);
		const all = epistemicStore.readRecurringErrors();
		assert.equal(all.length, 1);
		assert.equal(all[0]?.pattern, "confused_mutex_and_semaphore");
	});
});

describe("CurriculumStore & DrillBankStore", () => {
	it("persists curriculum terms, courses, constraints, and patches atomically", () => {
		curriculumStore.writeTerms([
			{
				termId: "2026-fall",
				name: "Fall 2026",
				startDate: "2026-09-01",
				endDate: "2026-12-20",
				dailyBudgetMinutes: 90,
				active: true,
			},
		]);
		curriculumStore.writeCourses({
			courses: [
				{
					courseId: "os101",
					termId: "2026-fall",
					title: "Operating Systems",
					memoryPoolId: "procedural_execution",
					lifecycle: "active",
					prerequisiteCourseIds: [],
					assessmentProfile: { formats: ["code_lab", "oral"] },
					targetRetentionBand: [0.85, 0.92],
				},
			],
			chapters: [
				{
					chapterId: "ch_locks",
					courseId: "os101",
					order: 1,
					title: "Synchronization",
					targetDate: "2026-10-15",
					materializationStatus: "skeleton",
					nodeIds: ["n_1"],
				},
			],
			milestones: [],
			deferredNodeIdsByCourse: {},
		});
		curriculumStore.writeConstraints({
			constraints: [
				{
					id: "con_1",
					kind: "daily_budget",
					maxMinutesPerDay: 120,
					active: true,
					createdAt: "2026-10-01T00:00:00.000Z",
				},
			],
			patches: [
				{
					patchId: "patch_1",
					summary: "Raise cap",
					operations: [],
					createdAt: "2026-10-01T00:00:00.000Z",
				},
			],
		});

		const state = curriculumStore.readState();
		assert.equal(state.terms.length, 1);
		assert.equal(state.courses[0]?.courseId, "os101");
		assert.equal(state.constraints[0]?.id, "con_1");

		// writeState preserves patches in constraints.json.
		curriculumStore.writeState({ ...state, terms: [] });
		assert.equal(curriculumStore.readTerms().length, 0);
		assert.equal(curriculumStore.readConstraints().patches[0]?.patchId, "patch_1");
	});

	it("deduplicates, filters, and rewrites compiled drills", () => {
		const drills: CompiledDrillItem[] = [
			{
				drillId: "d_1",
				nodeId: "n_1",
				courseId: "os101",
				questionType: "Q6",
				prompt: "State mutex invariant",
				verifiedBy: "rubric_adversarial",
				createdAt: "2026-10-01T00:00:00.000Z",
			},
			{
				drillId: "d_2",
				nodeId: "n_2",
				courseId: "math201",
				questionType: "Q10",
				prompt: "Compute gradient",
				verifiedBy: "sympy",
				createdAt: "2026-10-01T00:00:00.000Z",
				retiredAt: "2026-10-05T00:00:00.000Z",
			},
		];
		assert.equal(drillBankStore.appendDrills([drills[0]!, drills[0]!, drills[1]!]), 2);
		assert.equal(drillBankStore.appendDrills([drills[0]!]), 0);
		assert.equal(drillBankStore.readDrills().length, 1);
		assert.equal(drillBankStore.readDrills({ includeRetired: true }).length, 2);
		assert.equal(drillBankStore.readDrills({ courseId: "os101" })[0]?.drillId, "d_1");

		drillBankStore.rewriteDrills([drills[0]!]);
		assert.equal(drillBankStore.readDrills({ includeRetired: true }).length, 1);
	});
});

describe("HypergraphStore extensions & server locks", () => {
	it("reads/appends cross-edges, tombstones, and lazily lifts v1 GraphNodes", () => {
		graphStore.appendNode({
			id: "n_v1",
			name: "Mutex",
			statement: "A mutex provides mutual exclusion.",
			aliases: ["互斥锁"],
			createdAt: "2026-10-01T00:00:00.000Z",
			provenance: [{ chatId: "c1", messageId: "m1" }],
		});
		graphStore.appendScopedNode({
			id: "n_v2",
			canonicalKey: "posix_mutex_non_reentrant",
			name: "POSIX Mutex Non-Reentrant",
			statement: "Default POSIX mutexes deadlock if relocked by the owning thread.",
			courseIds: ["os101"],
			nodeRole: "concept",
			bearer: { kind: "software_system", entity: "posix_mutex" },
			regime: ["default_non_recursive_attr"],
			corePolarity: "self_deadlock_on_relock",
			kliType: "principle",
			repTags: ["code"],
			surfaceTerms: [{ term: "POSIX mutex", lang: "en", courseId: "os101" }],
			aliases: [],
			provenance: [{ chatId: "c1", messageId: "m2" }],
			createdAt: "2026-10-02T00:00:00.000Z",
		});

		const scoped = graphStore.readScopedNodes();
		assert.equal(scoped.length, 2);
		assert.equal(scoped[0]?.enrichmentStatus, "pending_enrichment");
		assert.equal(scoped[1]?.enrichmentStatus, "complete");
		assert.equal(scoped[1]?.bearer.entity, "posix_mutex");

		graphStore.appendCrossEdge({
			id: "ce_1",
			kind: "confusable_with",
			fromNodeId: "n_v1",
			toNodeId: "n_v2",
			separatingFeature: "reentrancy attribute",
			createdAt: "2026-10-02T00:00:00.000Z",
		});
		graphStore.appendTombstone({
			id: "tb_1",
			kind: "regime_narrowed",
			nodeId: "n_v2",
			addedRegimes: ["single_process_pthreads"],
			createdAt: "2026-10-03T00:00:00.000Z",
		});

		assert.equal(graphStore.readCrossEdges().length, 1);
		assert.equal(graphStore.readTombstones().length, 1);
	});

	it("serializes ledger writes in FIFO order via globalThis.__dtudyLedgerMutex and tracks TOCTOU locks", async () => {
		const order: string[] = [];

		const p1 = withLedgerWriteLock(async () => {
			order.push("start-1");
			await new Promise((r) => setTimeout(r, 20));
			order.push("end-1");
			return 1;
		});
		const p2 = withLedgerWriteLock(async () => {
			order.push("start-2");
			throw new Error("boom");
		}).catch(() => -1);
		const p3 = withLedgerWriteLock(async () => {
			order.push("start-3");
			return 3;
		});

		const results = await Promise.all([p1, p2, p3]);
		assert.deepEqual(results, [1, -1, 3]);
		assert.deepEqual(order, ["start-1", "end-1", "start-2", "start-3"]);

		activeLockRegistry.registerTurn("chat_1");
		activeLockRegistry.setActiveProblemNodes("chat_1", ["n_v1", "n_v2"]);
		assert.equal(activeLockRegistry.isTurnActive("chat_1"), true);
		assert.equal(activeLockRegistry.isNodeLocked("n_v2"), true);
		assert.equal(activeLockRegistry.isNodeLocked("n_other"), false);

		activeLockRegistry.clearActiveProblemNodes("chat_1");
		activeLockRegistry.unregisterTurn("chat_1");
		assert.equal(activeLockRegistry.isNodeLocked("n_v2"), false);
		assert.ok(stores.epistemicStore);
		assert.ok(stores.curriculumStore);
		assert.ok(stores.drillBankStore);
	});
});
