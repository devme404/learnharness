import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { unavailableLlamaConfig } from "./helpers/llama-fixture.ts";

// Set LH_DATA_DIR before importing server/store/route modules (birth-stamp discipline).
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-wave5-apis-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_DATA, "auth.json");

const { subscribe } = await import("../src/core/events.ts");
const { replayEpistemicState } = await import("../src/core/epistemic/replay.ts");
const { activeLockRegistry, stores } = await import("../src/server/stores.ts");
const {
	getMaintenanceStatus,
	stopMaintenanceScheduler,
	tickNightMaintenance,
} = await import("../src/server/maintenance-scheduler.ts");

const promoteRoute = await import("../app/api/graph/promote/route.ts");
const maintenanceRoute = await import("../app/api/maintenance/route.ts");
const drillsRoute = await import("../app/api/drills/route.ts");
const importSyllabusRoute = await import("../app/api/curriculum/import-syllabus/route.ts");

after(async () => {
	stopMaintenanceScheduler();
	await stores.derivedIndex.close();
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("Wave 5A APIs: Graph Promote, Maintenance, Drills, Syllabus Import", () => {
	it("POST /api/graph/promote validates payloads, creates ScopedGraphNodes, skips duplicates, and emits events", async () => {
		const badRes = await promoteRoute.POST(
			new Request("http://localhost/api/graph/promote", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					chatId: "",
					sessionKind: "invalid",
					candidates: [],
				}),
			}),
		);
		assert.equal(badRes.status, 400);

		const tooMany = Array.from({ length: 11 }, (_, idx) => ({
			canonicalKey: `k_${idx}`,
			name: `Node ${idx}`,
			statement: `Statement ${idx}`,
		}));
		const overLimitRes = await promoteRoute.POST(
			new Request("http://localhost/api/graph/promote", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					chatId: "chat_1",
					sessionKind: "free_explore",
					candidates: tooMany,
				}),
			}),
		);
		assert.equal(overLimitRes.status, 400);

		const eventsSeen: string[] = [];
		const unsub = subscribe((ev) => eventsSeen.push(ev.type));

		const firstRes = await promoteRoute.POST(
			new Request("http://localhost/api/graph/promote", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					chatId: "chat_exp_1",
					sessionKind: "code_defense",
					candidates: [
						{
							canonicalKey: "Mutex Ordering Invariant",
							name: "Mutex Ordering Invariant",
							statement: "Acquire locks in a strict global total order to prevent deadlock.",
							bearerEntity: "posix_mutex",
							regime: ["multi_threaded", "blocking_locks"],
							kliType: "principle",
							courseId: "os_101",
						},
						{
							canonicalKey: "spinlock_busy_wait",
							name: "Spinlock Busy Wait",
							statement: "Spinlocks poll an atomic flag until acquired.",
							kliType: "procedure",
						},
					],
				}),
			}),
		);
		assert.equal(firstRes.status, 200);
		const firstBody = (await firstRes.json()) as {
			ok: boolean;
			promotedIds: string[];
			skippedKeys: string[];
		};
		assert.equal(firstBody.ok, true);
		assert.equal(firstBody.promotedIds.length, 2);
		assert.deepEqual(firstBody.skippedKeys, []);
		assert.ok(eventsSeen.includes("sources-changed"));
		assert.ok(eventsSeen.includes("queue-changed"));

		const nodes = stores.graphStore.readScopedNodes();
		const mutexNode = nodes.find((n) => n.id === firstBody.promotedIds[0]);
		assert.ok(mutexNode);
		assert.equal(mutexNode.canonicalKey, "mutex_ordering_invariant");
		assert.equal(mutexNode.bearer.entity, "posix_mutex");
		assert.equal(mutexNode.bearer.kind, "software_system");
		assert.deepEqual(mutexNode.regime, ["multi_threaded", "blocking_locks"]);
		assert.deepEqual(mutexNode.courseIds, ["os_101"]);
		assert.deepEqual(mutexNode.provenance, [{ chatId: "chat_exp_1", messageId: "code_defense" }]);

		// Duplicate canonicalKey and duplicate trimmed lowercase name should be skipped.
		const dupRes = await promoteRoute.POST(
			new Request("http://localhost/api/graph/promote", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					chatId: "chat_exp_2",
					sessionKind: "free_explore",
					candidates: [
						{
							canonicalKey: "mutex_ordering_invariant",
							name: "Different Title",
							statement: "Duplicate by canonicalKey",
						},
						{
							canonicalKey: "fresh_key_for_dup_name",
							name: "  spinlock busy wait ",
							statement: "Duplicate by trimmed lowercase name",
						},
						{
							canonicalKey: "memory_barrier",
							name: "Memory Barrier",
							statement: "Enforces ordering constraints on memory operations.",
						},
					],
				}),
			}),
		);
		assert.equal(dupRes.status, 200);
		const dupBody = (await dupRes.json()) as {
			ok: boolean;
			promotedIds: string[];
			skippedKeys: string[];
		};
		assert.equal(dupBody.ok, true);
		assert.equal(dupBody.promotedIds.length, 1);
		assert.deepEqual(dupBody.skippedKeys, ["mutex_ordering_invariant", "fresh_key_for_dup_name"]);
		unsub();
	});

	it("POST /api/curriculum/import-syllabus parses chapters, distributes dates, creates term/course/milestones", async () => {
		const res = await importSyllabusRoute.POST(
			new Request("http://localhost/api/curriculum/import-syllabus", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					termTitle: "Spring 2027",
					courseId: "cs_sys",
					courseTitle: "Operating Systems",
					startDate: "2027-01-01",
					endDate: "2027-01-31",
					syllabusText: [
						"# Processes and Threads",
						"Chapter 2: CPU Scheduling",
						"Week 3 - Synchronization and Locks",
						"第4章：内存管理",
						"5. Virtual Memory and Paging",
					].join("\n"),
					milestones: [
						{ title: "Lab 1", dueDate: "2027-01-12", kind: "homework" },
						{ title: "Midterm", dueDate: "2027-01-25", kind: "exam" },
					],
				}),
			}),
		);
		assert.equal(res.status, 200);
		const body = (await res.json()) as {
			ok: boolean;
			term: { termId: string; name: string; active: boolean };
			course: { courseId: string; termId: string; title: string };
			chapters: Array<{
				chapterId: string;
				order: number;
				title: string;
				targetDate: string;
				materializationStatus: string;
			}>;
			milestones: Array<{ title: string; kind: string; dueDate: string }>;
		};

		assert.equal(body.ok, true);
		assert.equal(body.term.name, "Spring 2027");
		assert.equal(body.term.active, true);
		assert.equal(body.course.courseId, "cs_sys");
		assert.equal(body.chapters.length, 5);
		assert.deepEqual(
			body.chapters.map((c) => c.order),
			[1, 2, 3, 4, 5],
		);
		assert.equal(body.chapters[0]!.title, "Processes and Threads");
		assert.equal(body.chapters[0]!.targetDate, "2027-01-01");
		assert.equal(body.chapters[4]!.targetDate, "2027-01-31");
		assert.ok(body.chapters.every((c) => c.materializationStatus === "skeleton"));
		assert.equal(body.milestones.length, 2);
		assert.equal(body.milestones[0]!.kind, "assignment");
		assert.equal(body.milestones[1]!.kind, "exam");

		const overview = stores.curriculumStore.readState();
		assert.ok(overview.courses.some((c) => c.courseId === "cs_sys"));
		assert.equal(overview.chapters.filter((ch) => ch.courseId === "cs_sys").length, 5);
	});

	it("GET/POST /api/maintenance handles config, deterministic chapter_materialize, drill_precompile, reconcile, migrate, and night tick", async () => {
		const initialGet = await maintenanceRoute.GET();
		assert.equal(initialGet.status, 200);
		const initialStatus = (await initialGet.json()) as {
			config: { nightWindowEnabled: boolean; startHour: number; endHour: number };
			unmaterializedChapters: number;
			drillCount: number;
		};
		assert.deepEqual(initialStatus.config, {
			nightWindowEnabled: true,
			startHour: 0,
			endHour: 6,
		});
		assert.equal(initialStatus.unmaterializedChapters, 5);

		// Update config and verify persistence on disk
		const cfgRes = await maintenanceRoute.POST(
			new Request("http://localhost/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "update_config",
					config: { nightWindowEnabled: true, startHour: 1, endHour: 5 },
				}),
			}),
		);
		assert.equal(cfgRes.status, 200);
		assert.ok(fs.existsSync(path.join(TMP_DATA, "maintenance-state.json")));

		const chapters = stores.curriculumStore.readCourses().chapters;
		const targetChapter = chapters[0]!;

		// Non-deterministic chapter_materialize without strong model must return 503
		const noModelRes = await maintenanceRoute.POST(
			new Request("http://localhost/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "run",
					kind: "chapter_materialize",
					chapterId: targetChapter.chapterId,
					sourceText: "Threads share an address space within a process.",
					deterministic: false,
				}),
			}),
		);
		assert.equal(noModelRes.status, 503);

		// Deterministic chapter_materialize succeeds with zero network calls
		const matRes = await maintenanceRoute.POST(
			new Request("http://localhost/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "run",
					kind: "chapter_materialize",
					chapterId: targetChapter.chapterId,
					sourceText: [
						"Process Isolation: Each process has an isolated virtual address space.",
						"Thread Shared Heap: Threads within the same process share heap and file descriptors.",
					].join("\n"),
					deterministic: true,
				}),
			}),
		);
		assert.equal(matRes.status, 200);
		const matBody = (await matRes.json()) as {
			ok: boolean;
			result: { materialized: boolean; addedNodeIds: string[] };
		};
		assert.equal(matBody.ok, true);
		assert.equal(matBody.result.materialized, true);
		assert.equal(matBody.result.addedNodeIds.length, 2);

		// Deterministic drill_precompile creates Q6 drills in DrillBankStore
		const drillGenRes = await maintenanceRoute.POST(
			new Request("http://localhost/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "run",
					kind: "drill_precompile",
					courseId: "cs_sys",
					deterministic: true,
				}),
			}),
		);
		assert.equal(drillGenRes.status, 200);
		const drillGenBody = (await drillGenRes.json()) as {
			ok: boolean;
			result: { appendedCount: number };
		};
		assert.equal(drillGenBody.ok, true);
		// 2 materialized concepts × recall/discrimination/application/transfer.
		assert.equal(drillGenBody.result.appendedCount, 8);
		const generatedKinds = new Set(
			stores.drillBankStore.readDrills({ courseId: "cs_sys" }).map((d) => d.drillKind),
		);
		assert.deepEqual(
			[...generatedKinds].sort(),
			["application", "discrimination", "recall", "transfer"],
		);

		// Re-running precompile deduplicates cleanly (no duplicate ids/prompts).
		const drillGenAgain = await maintenanceRoute.POST(
			new Request("http://localhost/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "run",
					kind: "drill_precompile",
					courseId: "cs_sys",
					deterministic: true,
				}),
			}),
		);
		assert.equal(drillGenAgain.status, 200);
		const drillGenAgainBody = (await drillGenAgain.json()) as {
			ok: boolean;
			result: { appendedCount: number; rejected: Array<{ reason: string }> };
		};
		assert.equal(drillGenAgainBody.result.appendedCount, 0);
		assert.ok(drillGenAgainBody.result.rejected.every((r) => r.reason === "duplicate_drill"));

		// Reconcile epistemic + migrate_v1
		const recRes = await maintenanceRoute.POST(
			new Request("http://localhost/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "run", kind: "reconcile_epistemic" }),
			}),
		);
		assert.equal(recRes.status, 200);

		const migRes = await maintenanceRoute.POST(
			new Request("http://localhost/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "run", kind: "migrate_v1" }),
			}),
		);
		assert.equal(migRes.status, 200);

		// Point llama embedding discovery at missing synthetic fixtures so night
		// ticks never probe host /data binaries or models.
		const llamaCfgRes = await maintenanceRoute.POST(
			new Request("http://localhost/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "update_config",
					config: { llamaEmbed: unavailableLlamaConfig(TMP_DATA) },
				}),
			}),
		);
		assert.equal(llamaCfgRes.status, 200);

		// tickNightMaintenance deterministic gating:
		// 1. Outside window (hour 10) -> skipped
		const outsideTick = await tickNightMaintenance(new Date(2027, 0, 10, 10, 0, 0));
		assert.equal(outsideTick.ran, false);
		assert.equal(outsideTick.reason, "outside_window");

		// 2. Active lock present -> skipped
		activeLockRegistry.registerTurn("chat_live_lock");
		const lockedTick = await tickNightMaintenance(new Date(2027, 0, 10, 2, 0, 0));
		assert.equal(lockedTick.ran, false);
		assert.equal(lockedTick.reason, "active_locks_present");
		activeLockRegistry.unregisterTurn("chat_live_lock");

		// 3. Inside window [1, 5) with no active locks -> runs embed + consolidation
		const runTick = await tickNightMaintenance(new Date(2027, 0, 10, 2, 0, 0));
		assert.equal(runTick.ran, true);

		// 4. Same day second tick -> skipped
		const secondTick = await tickNightMaintenance(new Date(2027, 0, 10, 3, 0, 0));
		assert.equal(secondTick.ran, false);
		assert.equal(secondTick.reason, "already_ran_today");

		const statusAfter = await getMaintenanceStatus();
		assert.equal(statusAfter.drillCount, 8);
		assert.equal(statusAfter.unmaterializedChapters, 4);
		assert.ok(statusAfter.lastRuns.consolidation_batch?.ok);
		assert.ok(statusAfter.lastRuns.llama_embed_batch?.ok);
	});

	it("GET/POST /api/drills lists drills, enforces fixed option ids, and grades into EpistemicStore", async () => {
		stores.drillBankStore.appendDrills([
			{
				drillId: "q6_mc_1",
				nodeId: "n_mc_target",
				courseId: "cs_sys",
				questionType: "Q6",
				prompt: "Which invariant prevents circular wait?",
				options: [
					{ id: "a", label: "Global lock ordering" },
					{ id: "b", label: "Random backoff" },
				],
				correctAnswer: "a",
				expectedTimeLimitMs: 12_000,
				tier: 2,
				verifiedBy: "manual",
				createdAt: "2027-01-01T00:00:00.000Z",
			},
		]);

		const listRes = await drillsRoute.GET(
			new Request("http://localhost/api/drills?courseId=cs_sys&limit=10"),
		);
		assert.equal(listRes.status, 200);
		const listBody = (await listRes.json()) as {
			drills: Array<{ drillId: string }>;
			total: number;
		};
		assert.equal(listBody.total, 9);
		assert.equal(listBody.drills.length, 9);

		const eventsSeen: string[] = [];
		const unsub = subscribe((ev) => eventsSeen.push(ev.type));

		// Correct answer must be the exact fixed option id.
		const okRes = await drillsRoute.POST(
			new Request("http://localhost/api/drills", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					drillId: "q6_mc_1",
					answer: " a ",
					latencyMs: 3200,
					confidence: 0.9,
				}),
			}),
		);
		assert.equal(okRes.status, 200);
		const okBody = (await okRes.json()) as {
			ok: boolean;
			drillId: string;
			graded: boolean;
			ungraded: boolean;
			correct: boolean;
			expectedAnswer: string;
			latencyMs: number;
		};
		assert.equal(okBody.ok, true);
		assert.equal(okBody.drillId, "q6_mc_1");
		assert.equal(okBody.graded, true);
		assert.equal(okBody.ungraded, false);
		assert.equal(okBody.correct, true);
		assert.equal(okBody.expectedAnswer, "a");
		assert.equal(okBody.latencyMs, 3200);
		assert.ok(eventsSeen.includes("epistemic-changed"));
		assert.ok(eventsSeen.includes("queue-changed"));

		// Option label is NOT a valid answer: fixed-option drills use ids only.
		const labelRes = await drillsRoute.POST(
			new Request("http://localhost/api/drills", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					drillId: "q6_mc_1",
					answer: "Global lock ordering",
					latencyMs: 4100,
				}),
			}),
		);
		assert.equal(labelRes.status, 200);
		const wrongBody = (await labelRes.json()) as {
			graded: boolean;
			correct: boolean;
			expectedAnswer: string;
		};
		assert.equal(wrongBody.graded, true);
		assert.equal(wrongBody.correct, false);
		assert.equal(wrongBody.expectedAnswer, "a");

		// Missing drill -> 404
		const missingRes = await drillsRoute.POST(
			new Request("http://localhost/api/drills", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					drillId: "missing_drill",
					answer: "a",
					latencyMs: 1000,
				}),
			}),
		);
		assert.equal(missingRes.status, 404);

		const recorded = stores.epistemicStore
			.readEvents()
			.filter((e) => e.nodeId === "n_mc_target");
		assert.equal(recorded.length, 2);
		assert.equal(recorded[0]!.status, "demonstrated");
		assert.equal(recorded[0]!.latencyMs, 3200);
		assert.equal(recorded[0]!.confidence, 0.9);
		assert.ok(recorded[0]!.eventId.startsWith("verified_drill:"));
		assert.equal(recorded[1]!.status, "failed");
		assert.ok(recorded[1]!.eventId.startsWith("verified_drill:"));

		const replayed = replayEpistemicState(stores.epistemicStore.readEvents());
		assert.ok(replayed.has("n_mc_target"));
		unsub();
	});
});
