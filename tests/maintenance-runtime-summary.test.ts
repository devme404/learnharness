import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { unavailableLlamaConfig } from "./helpers/llama-fixture.ts";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-maint-runtime-"));
const DATA = path.join(TMP_ROOT, "data");
fs.mkdirSync(DATA, { recursive: true });
process.env.LH_DATA_DIR = DATA;
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const stateFile = path.join(DATA, "maintenance-state.json");
const huge = Array.from({ length: 300 }, (_, i) => ({
	id: `synthetic_${i}`,
	text: "内容".repeat(20),
}));
const legacyBytes = Buffer.from(
	`${JSON.stringify(
		{
			config: {
				nightWindowEnabled: true,
				startHour: 1,
				endHour: 5,
				llamaEmbed: { mode: "auto" },
			},
			lastRuns: {
				consolidation_batch: {
					at: "2027-01-10T01:00:00.000Z",
					ok: true,
					summary: {
						sccCliqueCount: 1,
						cliques: huge,
						crossCourseCandidateCount: 2,
						crossCourseCandidates: huge,
						indexStatus: { ready: true, nodeCount: 9, passageCount: 2 },
					},
				},
				chapter_materialize: {
					at: "2027-01-10T01:05:00.000Z",
					ok: true,
					summary: {
						materialized: true,
						chapterId: "ch_synthetic",
						addedNodeIds: huge,
					},
				},
				unknown_task: {
					at: "2027-01-10T01:06:00.000Z",
					ok: true,
					summary: { secret: "SYNTHETIC_SECRET" },
				},
			},
			lastNightRunDate: "2027-01-10",
		},
		null,
		"\t",
	)}\n`,
	"utf8",
);
fs.writeFileSync(stateFile, legacyBytes);

const { stores, activeLockRegistry, withLedgerWriteLock } = await import(
	"../src/server/stores.ts"
);
const {
	getMaintenanceStatus,
	runMaintenanceTask,
	stopMaintenanceScheduler,
	tickNightMaintenance,
} = await import("../src/server/maintenance-scheduler.ts");
const maintenanceRoute = await import("../app/api/maintenance/route.ts");
const { runNightConsolidationBatch } = await import(
	"../src/agent/consolidation/night-consolidate.ts"
);
const { admitWorkerRequest } = await import("../src/server/jobs.ts");
const { configureWorkerRequestAdmission } = await import(
	"../src/agent/worker-request-admission.ts"
);
const { createDerivedIndex } = await import("../src/store/derived-index/index.ts");
const { createInitialDerivedNodeState } = await import("../src/core/epistemic/replay.ts");
import type { DerivedNodeState, EpistemicEvent } from "../src/core/contracts/epistemic.ts";
import type { ScopedGraphNode } from "../src/core/contracts/hypergraph.ts";

function jsonByteLength(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function requestPost(body: unknown): Request {
	return new Request("http://localhost/api/maintenance", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

function seedNodes(): void {
	const nodes = [];
	for (let i = 0; i < 20; i++) {
		for (const [courseId, entity] of [
			["course_math", "math_kernel"],
			["course_os", "os_kernel"],
		] as const) {
			const id = `n_${courseId}_${i}`;
			nodes.push({
				id,
				canonicalKey: "kernel_synthetic",
				name: "Kernel",
				statement: `Synthetic kernel statement ${i}.`,
				courseIds: [courseId],
				nodeRole: "concept" as const,
				bearer: { kind: "abstract_formal" as const, entity },
				regime: ["synthetic_regime"],
				corePolarity: "positive",
				kliType: "principle" as const,
				repTags: [],
				surfaceTerms: [{ term: "Kernel", lang: "en", courseId }],
				aliases: [],
				provenance: [{ chatId: "chat_synthetic", messageId: "m1" }],
				createdAt: "2027-01-01T00:00:00.000Z",
				enrichmentStatus: "complete" as const,
			});
		}
	}
	stores.graphStore.rewriteHypergraphLedgers({
		nodes,
		chains: [],
		coverage: [],
		checkpoints: [],
		crossEdges: [],
		tombstones: [],
	});
}

after(async () => {
	stopMaintenanceScheduler();
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("maintenance runtime bounds, migration, compact GET/POST and candidate skip", () => {
	it("migrates legacy state on first GET with backup, preserves config/time/night-dedupe, and returns compact summaries", async () => {
		const res = await maintenanceRoute.GET();
		assert.equal(res.status, 200);
		const body = (await res.json()) as {
			config: { nightWindowEnabled: boolean; startHour: number; endHour: number };
			lastRuns: Record<
				string,
				{
					at: string;
					ok: boolean;
					summary?: Record<string, unknown>;
					error?: string;
				}
			>;
		};
		assert.deepEqual(body.config, {
			nightWindowEnabled: true,
			startHour: 1,
			endHour: 5,
			llamaEmbed: {
				mode: "auto",
				endpointUrl: "",
				serverBinaryPath: "",
				modelPath: "",
				extraArgs: ["-ngl", "all"],
			},
		});
		assert.deepEqual(Object.keys(body.lastRuns).sort(), [
			"chapter_materialize",
			"consolidation_batch",
		]);
		assert.equal(body.lastRuns.consolidation_batch?.at, "2027-01-10T01:00:00.000Z");
		assert.equal(body.lastRuns.consolidation_batch?.ok, true);
		assert.deepEqual(body.lastRuns.consolidation_batch?.summary, {
			sccCliqueCount: 1,
			crossCourseCandidateCount: 2,
			indexReady: true,
			indexNodeCount: 9,
			indexPassageCount: 2,
		});
		assert.ok(
			jsonByteLength(body.lastRuns.consolidation_batch?.summary) <= 2048,
		);
		assert.ok(
			jsonByteLength(body.lastRuns.chapter_materialize?.summary) <= 2048,
		);
		assert.equal(
			JSON.stringify(body).includes("SYNTHETIC_SECRET"),
			false,
		);
		// GET payload is compact, not the migrated megabyte fixture.
		assert.ok(Buffer.byteLength(JSON.stringify(body), "utf8") < 32 * 1024);

		const migrated = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
			version: number;
			lastNightRunDate?: string;
		};
		assert.equal(migrated.version, 2);
		assert.equal(migrated.lastNightRunDate, "2027-01-10");
		const backups = fs
			.readdirSync(DATA)
			.filter((name) => name.endsWith(".bak"));
		assert.equal(backups.length, 1);
		assert.deepEqual(fs.readFileSync(path.join(DATA, backups[0]!)), legacyBytes);

		// Preserved same-day night dedupe.
		const duplicateDay = await tickNightMaintenance(new Date(2027, 0, 10, 2, 0, 0));
		assert.equal(duplicateDay.ran, false);
		assert.equal(duplicateDay.reason, "already_ran_today");
	});

	it("bounds persisted and GET errors to <= 1 KiB UTF-8", async () => {
		const hugeId = `missing_${"x".repeat(5000)}_TAIL_SENTINEL`;
		await assert.rejects(
			() =>
				runMaintenanceTask({
					kind: "chapter_materialize",
					chapterId: hugeId,
					sourceText: "Synthetic source text.",
					deterministic: true,
				}),
			/Chapter not found/,
		);
		const status = await getMaintenanceStatus();
		const entry = status.lastRuns.chapter_materialize;
		assert.equal(entry?.ok, false);
		assert.ok(Buffer.byteLength(entry?.error ?? "", "utf8") <= 1024);
		assert.equal((entry?.error ?? "").includes("TAIL_SENTINEL"), false);

		const res = await maintenanceRoute.GET();
		const body = (await res.json()) as {
			lastRuns: { chapter_materialize?: { error?: string } };
		};
		const getError = body.lastRuns.chapter_materialize?.error ?? "";
		assert.ok(Buffer.byteLength(getError, "utf8") <= 1024);
		assert.equal(getError.includes("TAIL_SENTINEL"), false);
	});

	it("keeps full direct POST defaults but returns bounded summaries in explicit summary mode, and skips candidates in summary/night runs", async () => {
		seedNodes();
		const llamaConfigRes = await maintenanceRoute.POST(
			requestPost({
				action: "update_config",
				config: { llamaEmbed: unavailableLlamaConfig(TMP_ROOT) },
			}),
		);
		assert.equal(llamaConfigRes.status, 200);

		// Default/direct POST stays full and enumerates cross-course candidates.
		const fullRes = await maintenanceRoute.POST(
			requestPost({ action: "run", kind: "consolidation_batch" }),
		);
		assert.equal(fullRes.status, 200);
		const fullBody = (await fullRes.json()) as {
			ok: boolean;
			kind: string;
			result: {
				crossCourseCandidates: unknown[];
				crossCourseCandidateCount: number;
				crossCourseCandidateDiscoverySkipped: boolean;
				appliedCrossEdges: unknown[];
			};
		};
		assert.equal(fullBody.ok, true);
		assert.equal(fullBody.kind, "consolidation_batch");
		assert.ok(
			fullBody.result.crossCourseCandidates.length > 100,
			"direct API default preserves full candidate enumeration",
		);
		assert.equal(
			fullBody.result.crossCourseCandidateCount,
			fullBody.result.crossCourseCandidates.length,
		);
		assert.equal(fullBody.result.crossCourseCandidateDiscoverySkipped, false);
		const afterFull = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
			lastRuns: {
				consolidation_batch: { summary: Record<string, unknown> };
			};
		};
		assert.equal(
			afterFull.lastRuns.consolidation_batch.summary.crossCourseCandidateCount,
			fullBody.result.crossCourseCandidates.length,
		);
		assert.equal(
			"crossCourseCandidates" in afterFull.lastRuns.consolidation_batch.summary,
			false,
		);
		assert.equal(
			afterFull.lastRuns.consolidation_batch.summary
				.crossCourseCandidateDiscoverySkipped,
			false,
		);
		assert.ok(jsonByteLength(afterFull.lastRuns.consolidation_batch.summary) <= 2048);

		// Explicit summary mode returns compact scalars and skips candidate discovery.
		const summaryRes = await maintenanceRoute.POST(
			requestPost({
				action: "run",
				kind: "consolidation_batch",
				summary: true,
			}),
		);
		assert.equal(summaryRes.status, 200);
		const summaryBody = (await summaryRes.json()) as {
			result: Record<string, unknown>;
		};
		assert.equal(summaryBody.result.crossCourseCandidateCount, 0);
		assert.equal(summaryBody.result.crossCourseCandidateDiscoverySkipped, true);
		assert.equal("crossCourseCandidates" in summaryBody.result, false);
		assert.ok(jsonByteLength(summaryBody.result) <= 2048);
		for (const value of Object.values(summaryBody.result)) {
			assert.ok(
				typeof value === "string" ||
					typeof value === "number" ||
					typeof value === "boolean",
			);
		}

		// Proposal consumer still receives enumerated candidates even with skip flag.
		let receivedCandidates = 0;
		let proposeCalled = false;
		const proposalResult = await runNightConsolidationBatch({
			hypergraphStore: stores.graphStore,
			epistemicStore: stores.epistemicStore,
			derivedIndex: stores.derivedIndex,
			activeLockRegistry,
			writeLock: withLedgerWriteLock,
			skipCandidateDiscovery: true,
			proposeFn: (input) => {
				proposeCalled = true;
				receivedCandidates = input.crossCourseCandidates.length;
				return {};
			},
		});
		assert.equal(proposeCalled, true);
		assert.ok(receivedCandidates > 0);
		assert.equal(proposalResult.crossCourseCandidateCount, receivedCandidates);
		assert.equal(proposalResult.crossCourseCandidateDiscoverySkipped, false);

		// Nightly tick runs in summary mode and skips candidate enumeration.
		const runTick = await tickNightMaintenance(new Date(2027, 0, 11, 2, 0, 0));
		assert.equal(runTick.ran, true);
		const consolidationSummary = runTick.consolidationResult as Record<
			string,
			unknown
		>;
		assert.equal(consolidationSummary.crossCourseCandidateCount, 0);
		assert.equal(consolidationSummary.crossCourseCandidateDiscoverySkipped, true);
		assert.equal("crossCourseCandidates" in consolidationSummary, false);
		assert.ok(jsonByteLength(consolidationSummary) <= 2048);
		const embedSummary = runTick.embedResult as Record<string, unknown>;
		assert.ok(jsonByteLength(embedSummary) <= 2048);
		assert.equal(
			Object.values(embedSummary).some((v) => typeof v === "object" && v !== null),
			false,
		);
		const secondTick = await tickNightMaintenance(new Date(2027, 0, 11, 3, 0, 0));
		assert.equal(secondTick.ran, false);
		assert.equal(secondTick.reason, "already_ran_today");
		const stateAfterTick = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
			lastNightRunDate?: string;
		};
		assert.equal(stateAfterTick.lastNightRunDate, "2027-01-11");
	});

	it("keeps summary consolidation on the shared worker admission pool", async () => {
		configureWorkerRequestAdmission(() => 1);
		let releaseBlocker: (() => void) | undefined;
		const blockerGate = new Promise<void>((resolve) => {
			releaseBlocker = resolve;
		});
		let blockerStarted = false;
		const blocker = admitWorkerRequest(async () => {
			blockerStarted = true;
			await blockerGate;
		});
		try {
			while (!blockerStarted) {
				await new Promise((resolve) => setImmediate(resolve));
			}
			let settled = false;
			const summaryPromise = runMaintenanceTask({
				kind: "consolidation_batch",
				summary: true,
			}).then((result) => {
				settled = true;
				return result;
			});
			await new Promise((resolve) => setTimeout(resolve, 25));
			assert.equal(settled, false, "summary run waits for shared worker admission");
			releaseBlocker?.();
			await blocker;
			const result = (await summaryPromise) as Record<string, unknown>;
			assert.equal(result.crossCourseCandidateDiscoverySkipped, true);
			assert.equal(result.crossCourseCandidateCount, 0);
		} finally {
			releaseBlocker?.();
			await blocker;
			configureWorkerRequestAdmission(() => 8);
		}
	});

	it("createDerivedIndex forwards courseId across worker RPC for per-course state isolation", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-course-rpc-"));
		const index = createDerivedIndex({ indexDir: dir });
		try {
			const base = createInitialDerivedNodeState("n_shared");
			const globalState: DerivedNodeState = { ...base, tier: 3, fsrs: { ...base.fsrs, reps: 5 } };
			const eeState: DerivedNodeState = { ...base, tier: 2, fsrs: { ...base.fsrs, reps: 2 } };
			const phyState: DerivedNodeState = { ...base, tier: 1, fsrs: { ...base.fsrs, reps: 1 } };
			await index.rebuildAll({
				nodes: [{
					id: "n_shared",
					name: "Shared",
					statement: "Shared concept",
					aliases: [],
					courseIds: ["ECE201", "PHYS101"],
					canonicalKey: "shared",
					bearerEntity: "shared",
					regime: ["general"],
				}],
				nodeStates: [globalState],
			});
			await index.upsertNodeStateDelta([eeState], "ECE201");
			await index.upsertNodeStateDelta([phyState], "PHYS101");

			assert.equal((await index.getCachedNodeStates(["n_shared"])).n_shared?.fsrs.reps, 5);
			assert.equal((await index.getCachedNodeStates(["n_shared"], "ECE201")).n_shared?.fsrs.reps, 2);
			assert.equal((await index.getCachedNodeStates(["n_shared"], "PHYS101")).n_shared?.fsrs.reps, 1);
		} finally {
			await index.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("runNightConsolidationBatch repopulates per-course derived states after rebuildAll", async () => {
		const node: ScopedGraphNode = {
			id: "n_ee_a",
			canonicalKey: "analytic_function",
			name: "Analytic Function",
			statement: "Analytic Function statement.",
			courseIds: ["ECE201"],
			nodeRole: "concept",
			bearer: { kind: "abstract_formal", entity: "n_ee_a" },
			regime: ["general"],
			corePolarity: "positive",
			kliType: "principle",
			repTags: ["symbolic"],
			surfaceTerms: [],
			aliases: [],
			provenance: [],
			createdAt: "2026-12-20T00:00:00.000Z",
			enrichmentStatus: "complete",
		};
		const events: EpistemicEvent[] = [
			{ eventId: "ev_ee_1", timestamp: "2026-12-20T10:00:00.000Z", courseId: "ECE201", sourceKind: "practice", nodeId: "n_ee_a", status: "demonstrated", directAttempt: true, hintRung: 0, tierEvaluated: 2 },
			{ eventId: "ev_phy_1", timestamp: "2026-12-20T11:00:00.000Z", courseId: "PHYS101", sourceKind: "practice", nodeId: "n_ee_a", status: "demonstrated", directAttempt: true, hintRung: 0, tierEvaluated: 1 },
		];
		const calls: Array<{ courseId?: string; count: number }> = [];
		const status = { level: 1 as const, ready: true, nodeCount: 1, passageCount: 0, nodeVectorCount: 0, passageVectorCount: 0, watermarks: {} };
		await runNightConsolidationBatch({
			hypergraphStore: {
				readScopedNodes: () => [node],
				readChains: () => [],
				readCrossEdges: () => [],
				readTombstones: () => [],
				appendCrossEdge: () => {},
				appendTombstone: () => {},
				rewriteHypergraphLedgers: () => {},
			} as never,
			epistemicStore: { readEvents: () => events } as never,
			derivedIndex: {
				getStatus: async () => status,
				syncIncremental: async () => ({ nodesIndexed: 0, passagesIndexed: 0, statesUpdated: 0, status }),
				searchNodeCandidates: async () => [],
				searchPassageCandidates: async () => [],
				getCachedNodeStates: async () => ({}),
				upsertNodeStateDelta: async (states: ReadonlyArray<DerivedNodeState>, courseId?: string) => {
					calls.push({ courseId, count: states.length });
					return states.length;
				},
				upsertVectors: async () => 0,
				getMissingVectorTargets: async () => [],
				rebuildAll: async () => status,
				close: async () => {},
			},
			activeLockRegistry: { isNodeLocked: () => false },
			writeLock: async <T>(fn: () => Promise<T> | T) => await fn(),
			skipCandidateDiscovery: true,
		});
		assert.deepEqual(calls, [
			{ courseId: "ECE201", count: 1 },
			{ courseId: "PHYS101", count: 1 },
		]);
	});
});
