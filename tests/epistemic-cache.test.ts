/**
 * Regression coverage for the bounded epistemic read/replay caches.
 *
 * Synthetic temp-directory fixtures only: no live data, no model calls.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { EpistemicEvent } from "../src/core/contracts/epistemic.ts";
import type { CrossScopeEdge, TombstoneEntry } from "../src/core/contracts/hypergraph.ts";
import {
	getEpistemicEventsMeta,
	getEpistemicReplayCacheStats,
	readEpistemicEventsSnapshot,
	resetEpistemicReplayCache,
	replayEpistemicStateCached,
} from "../src/core/epistemic/replay-cache.ts";
import { replayEpistemicState } from "../src/core/epistemic/replay.ts";
import { projectEffectiveEpistemicEvents } from "../src/core/curriculum/external-coverage.ts";
import {
	createEpistemicStore,
	getEpistemicStoreCacheStats,
	resetEpistemicStoreCacheStats,
	type EpistemicStorePaths,
} from "../src/store/epistemic.ts";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-epistemic-cache-"));
const SYNC_DATA = path.join(ROOT, "sync-data");
process.env.LH_DATA_DIR = SYNC_DATA;

const { syncChatEpistemicEvents } = await import("../src/server/epistemic-sync.ts");

after(() => {
	fs.rmSync(ROOT, { recursive: true, force: true });
});

beforeEach(() => {
	resetEpistemicReplayCache();
});

let fixtureSeq = 0;
function fixturePaths(): EpistemicStorePaths {
	const dir = path.join(ROOT, `fixture-${fixtureSeq++}`);
	return {
		events: path.join(dir, "events.jsonl"),
		errorLog: path.join(dir, "error-log.jsonl"),
		archiveDir: dir,
		archivePrefix: "events-archive-",
	};
}

function ev(
	eventId: string,
	overrides: Partial<EpistemicEvent> & { nodeId?: string; timestamp?: string } = {},
): EpistemicEvent {
	return {
		eventId,
		timestamp: "2026-10-01T00:00:00.000Z",
		courseId: "cs101",
		sourceKind: "practice",
		nodeId: "n_1",
		status: "demonstrated",
		tierEvaluated: 2,
		directAttempt: true,
		hintRung: 0,
		...overrides,
	};
}

describe("EpistemicStore JSONL cache", () => {
	it("reuses parsed files on repeated reads and returns caller-safe copies", () => {
		const paths = fixturePaths();
		const store = createEpistemicStore(paths);
		assert.equal(store.appendEvents([ev("e1"), ev("e2", { nodeId: "n_2" })]), 2);

		// First read parses the file; the second read is a pure cache hit.
		const first = store.readEvents();
		assert.equal(first.length, 2);
		resetEpistemicStoreCacheStats(store);
		const second = store.readEvents();
		assert.equal(second.length, 2);
		const warm = getEpistemicStoreCacheStats(store);
		assert.equal(warm.fileReads, 0);
		assert.equal(warm.linesParsed, 0);
		assert.ok(warm.cacheHits >= 1);

		// Mutating the returned array/objects must not poison the cache.
		second.pop();
		second[0]!.status = "failed";
		if (second[0]!.repUsed) second[0]!.repUsed.input = "mutated";
		const third = store.readEvents();
		assert.equal(third.length, 2);
		assert.equal(third[0]!.status, "demonstrated");
		assert.notEqual(third[0]!.eventId, "mutated");
	});

	it("caller mutation of append inputs cannot poison cached reads", () => {
		const paths = fixturePaths();
		const store = createEpistemicStore(paths);
		store.appendEvents([ev("base")]);
		store.readEvents(); // warm the active-file cache
		const mutable = ev("mutable_append", { nodeId: "n_mutable" });
		assert.equal(store.appendEvents([mutable]), 1);
		mutable.eventId = "mutated_id";
		mutable.nodeId = "n_mutated";
		mutable.status = "failed";
		const readBack = store.readEvents();
		const persisted = readBack.find((event) => event.eventId === "mutable_append");
		assert.ok(persisted, "cached append keeps the persisted event identity");
		assert.equal(persisted!.nodeId, "n_mutable");
		assert.equal(persisted!.status, "demonstrated");
		assert.equal(readBack.some((event) => event.eventId === "mutated_id"), false);

		const errorPaths = fixturePaths();
		const errorStore = createEpistemicStore(errorPaths);
		const baseError = {
			id: "err_base",
			nodeId: "n_1",
			courseId: "cs101",
			errorKind: "structural" as const,
			pattern: "original",
			count: 1,
			firstSeenAt: "2026-10-01T00:00:00.000Z",
			lastSeenAt: "2026-10-01T00:00:00.000Z",
		};
		errorStore.appendRecurringError(baseError);
		errorStore.readRecurringErrors(); // warm the error-log cache
		const mutableError = { ...baseError, id: "err_mutable" };
		errorStore.appendRecurringError(mutableError);
		mutableError.pattern = "MUTATED_PATTERN";
		assert.equal(
			errorStore.readRecurringErrors().find((entry) => entry.id === "err_mutable")?.pattern,
			"original",
		);
	});

	it("revision tokens include resolved file paths for cross-directory isolation", () => {
		const first = fixturePaths();
		const second = fixturePaths();
		for (const paths of [first, second]) {
			fs.mkdirSync(path.dirname(paths.events), { recursive: true });
			fs.writeFileSync(paths.events, `${JSON.stringify(ev("same_event"))}\n`, "utf-8");
		}
		const a = readEpistemicEventsSnapshot(createEpistemicStore(first));
		const b = readEpistemicEventsSnapshot(createEpistemicStore(second));
		assert.deepEqual(a.events, b.events);
		assert.notEqual(a.revision, b.revision);
	});

	it("records own appends without disk reads and tail-parses verified external appends", () => {
		const paths = fixturePaths();
		const store = createEpistemicStore(paths);
		store.appendEvents([ev("e1")]);
		assert.equal(store.readEvents().length, 1);

		// Own append updates the cached snapshot directly.
		resetEpistemicStoreCacheStats(store);
		assert.equal(store.appendEvents([ev("e2", { nodeId: "n_2" })]), 1);
		assert.equal(store.readEvents().length, 2);
		const ownStats = getEpistemicStoreCacheStats(store);
		assert.equal(ownStats.fileReads, 0);
		assert.equal(ownStats.linesParsed, 0);

		// External append after a trusted own append safely falls back to a full
		// reparse once (no stored full digest), then later verified appends tail-parse.
		resetEpistemicStoreCacheStats(store);
		fs.appendFileSync(paths.events, `${JSON.stringify(ev("e3", { nodeId: "n_3" }))}\n`, "utf-8");
		const grown = store.readEvents();
		assert.deepEqual(grown.map((event) => event.eventId), ["e1", "e2", "e3"]);
		const fallbackStats = getEpistemicStoreCacheStats(store);
		assert.equal(fallbackStats.fileReads, 1);
		assert.equal(fallbackStats.fullReparses, 1);
		assert.equal(fallbackStats.linesParsed, 3);

		resetEpistemicStoreCacheStats(store);
		fs.appendFileSync(paths.events, `${JSON.stringify(ev("e4", { nodeId: "n_4" }))}\n`, "utf-8");
		const grownAgain = store.readEvents();
		assert.deepEqual(grownAgain.map((event) => event.eventId), ["e1", "e2", "e3", "e4"]);
		const tailStats = getEpistemicStoreCacheStats(store);
		assert.equal(tailStats.fileReads, 1);
		assert.equal(tailStats.tailParses, 1);
		assert.equal(tailStats.fullReparses, 0);
		assert.equal(tailStats.linesParsed, 1);
	});

	it("invalidates on replacement, truncation, corruption and deletion", () => {
		const paths = fixturePaths();
		const store = createEpistemicStore(paths);
		store.appendEvents([ev("e1"), ev("e2")]);
		assert.equal(store.readEvents().length, 2);

		// Larger same-inode replacement: prefix hash mismatch must force a full reparse.
		const replacement = [
			ev("replaced_1", { status: "failed", errorKind: "structural" }),
			ev("replaced_2", { nodeId: "n_2" }),
			ev("replaced_3", { nodeId: "n_3" }),
		];
		fs.writeFileSync(
			paths.events,
			replacement.map((event) => JSON.stringify(event)).join("\n") + "\n",
			"utf-8",
		);
		const afterReplace = store.readEvents();
		assert.deepEqual(afterReplace.map((event) => event.eventId), [
			"replaced_1",
			"replaced_2",
			"replaced_3",
		]);
		assert.equal(afterReplace[0]!.status, "failed");

		// Truncation + corruption: valid lines survive, corrupt/truncated lines are skipped.
		fs.writeFileSync(
			paths.events,
			`${JSON.stringify(ev("only_valid"))}\n{broken\n${JSON.stringify(ev("after_corrupt"))}\n`,
			"utf-8",
		);
		const afterCorrupt = store.readEvents();
		assert.deepEqual(afterCorrupt.map((event) => event.eventId), ["only_valid", "after_corrupt"]);

		// Deletion drops the cached file; recreation is visible immediately.
		fs.rmSync(paths.events);
		assert.deepEqual(store.readEvents(), []);
		fs.writeFileSync(paths.events, `${JSON.stringify(ev("recreated"))}\n`, "utf-8");
		assert.deepEqual(store.readEvents().map((event) => event.eventId), ["recreated"]);
	});

	it("respects archive add/replace/delete/corruption and isolates data directories", () => {
		const paths = fixturePaths();
		const otherPaths = fixturePaths();
		fs.mkdirSync(paths.archiveDir, { recursive: true });
		const archiveA = path.join(paths.archiveDir, "events-archive-2025.jsonl");
		const archiveB = path.join(paths.archiveDir, "events-archive-2026.jsonl");
		fs.writeFileSync(archiveA, `${JSON.stringify(ev("arch_a"))}\n`, "utf-8");
		fs.writeFileSync(archiveB, `${JSON.stringify(ev("arch_b"))}\n`, "utf-8");
		fs.writeFileSync(paths.events, `${JSON.stringify(ev("active"))}\n`, "utf-8");

		const store = createEpistemicStore(paths);
		const other = createEpistemicStore(otherPaths);
		other.appendEvents([ev("other_only")]);

		assert.deepEqual(store.readEvents(false).map((event) => event.eventId), ["active"]);
		assert.deepEqual(store.readEvents(true).map((event) => event.eventId), [
			"arch_a",
			"arch_b",
			"active",
		]);
		assert.deepEqual(other.readEvents().map((event) => event.eventId), ["other_only"]);

		// Warm archive read parses nothing.
		resetEpistemicStoreCacheStats(store);
		store.readEvents(true);
		assert.equal(getEpistemicStoreCacheStats(store).linesParsed, 0);

		// Replace one archive, corrupt another, delete the first, add a new shard.
		fs.writeFileSync(
			archiveA,
			`${JSON.stringify(ev("arch_a_replaced"))}\n{corrupt\n`,
			"utf-8",
		);
		fs.rmSync(archiveB);
		const archiveC = path.join(paths.archiveDir, "events-archive-2027.jsonl");
		fs.writeFileSync(archiveC, `${JSON.stringify(ev("arch_c"))}\n`, "utf-8");
		assert.deepEqual(store.readEvents(true).map((event) => event.eventId), [
			"arch_a_replaced",
			"arch_c",
			"active",
		]);
		// Dedup still sees replacement/archived IDs.
		assert.equal(store.appendEvents([ev("arch_a_replaced")]), 0);
	});

	it("caches recurring error reads and exposes appended errors", () => {
		const paths = fixturePaths();
		const store = createEpistemicStore(paths);
		const entry = {
			id: "err_1",
			nodeId: "n_1",
			courseId: "cs101",
			errorKind: "structural" as const,
			pattern: "p",
			count: 1,
			firstSeenAt: "2026-10-01T00:00:00.000Z",
			lastSeenAt: "2026-10-01T00:00:00.000Z",
		};
		store.appendRecurringError(entry);
		assert.equal(store.readRecurringErrors().length, 1);
		resetEpistemicStoreCacheStats(store);
		const copy = store.readRecurringErrors();
		copy[0]!.count = 99;
		copy.pop();
		assert.equal(store.readRecurringErrors().length, 1);
		assert.equal(store.readRecurringErrors()[0]!.count, 1);
		assert.equal(getEpistemicStoreCacheStats(store).linesParsed, 0);

		store.appendRecurringError({ ...entry, id: "err_2" });
		assert.deepEqual(store.readRecurringErrors().map((item) => item.id), ["err_1", "err_2"]);
	});
});

describe("revision-aware replay cache", () => {
	it("reuses identical replays, matches cold results and keeps cached maps mutation-safe", () => {
		const events = [ev("e1"), ev("e2", { nodeId: "n_2", status: "failed", errorKind: "structural" })];
		const cold = replayEpistemicState(events, [], [], Date.parse("2026-10-05T00:00:00Z"));
		const first = replayEpistemicStateCached(events, [], [], Date.parse("2026-10-05T00:00:00Z"));
		assert.deepEqual(Object.fromEntries(first), Object.fromEntries(cold));
		const statsAfterFirst = getEpistemicReplayCacheStats();
		assert.equal(statsAfterFirst.replays, 1);
		assert.equal(statsAfterFirst.hits, 0);

		// Mutating the returned map/state must not poison subsequent cache hits.
		first.delete("n_1");
		first.get("n_2")!.fsrs.stability = 123456;
		first.get("n_2")!.activeMisconceptions.push("mutated");
		first.get("n_2")!.repCoverage["mutated"] = true;

		const second = replayEpistemicStateCached(events, [], [], Date.parse("2026-10-09T00:00:00Z"));
		const statsAfterSecond = getEpistemicReplayCacheStats();
		assert.equal(statsAfterSecond.replays, 1);
		assert.equal(statsAfterSecond.hits, 1);
		assert.deepEqual(Object.fromEntries(second), Object.fromEntries(cold));

		// Untagged arrays are content-fingerprinted, so mutating them invalidates.
		const mutable = [ev("m1")];
		const before = replayEpistemicStateCached(mutable, [], [], 1000);
		mutable[0]!.status = "failed";
		mutable[0]!.errorKind = "structural";
		const after = replayEpistemicStateCached(mutable, [], [], 1000);
		const afterCold = replayEpistemicState(mutable, [], [], 1000);
		assert.deepEqual(Object.fromEntries(after), Object.fromEntries(afterCold));
		assert.notEqual(getEpistemicReplayCacheStats().hits, 2);
		assert.equal(before.get("n_1")!.fsrs.lapses, 0);
		assert.equal(after.get("n_1")!.fsrs.lapses, 1);
	});

	it("keys on event/projection revision, tombstones, cross edges, course and dynamic allowed ids", () => {
		const paths = fixturePaths();
		const store = createEpistemicStore(paths);
		store.appendEvents([
			ev("a1", { courseId: "course_a", nodeId: "n_a" }),
			ev("b1", { courseId: "course_b", nodeId: "n_b" }),
		]);
		const snapshot = readEpistemicEventsSnapshot(store);
		assert.ok(getEpistemicEventsMeta(snapshot.events));

		const all = replayEpistemicStateCached(snapshot.events, [], [], 1000, {}, { events: snapshot.revision });
		assert.equal(all.size, 2);
		const allAgain = replayEpistemicStateCached(snapshot.events, [], [], 2000, {}, { events: snapshot.revision });
		assert.deepEqual(Object.fromEntries(allAgain), Object.fromEntries(all));
		assert.equal(getEpistemicReplayCacheStats().replays, 1);

		const courseA = replayEpistemicStateCached(
			snapshot.events,
			[],
			[],
			1000,
			{ courseId: "course_a" },
			{ events: snapshot.revision },
		);
		assert.deepEqual(Object.keys(Object.fromEntries(courseA)), ["n_a"]);
		assert.equal(getEpistemicReplayCacheStats().replays, 2);

		const allowed1 = new Set(["n_a", "n_b"]);
		const allowed2 = new Set(["n_b", "n_a"]);
		const allowedOne = new Set(["n_a"]);
		const allowed1States = replayEpistemicStateCached(
			snapshot.events,
			[],
			[],
			1000,
			{ allowedNodeIds: allowed1 },
			{ events: snapshot.revision },
		);
		const allowed2States = replayEpistemicStateCached(
			snapshot.events,
			[],
			[],
			1000,
			{ allowedNodeIds: allowed2 },
			{ events: snapshot.revision },
		);
		assert.deepEqual(Object.fromEntries(allowed2States), Object.fromEntries(allowed1States));
		assert.equal(getEpistemicReplayCacheStats().hits, 2); // allAgain + allowed2
		const allowedOneStates = replayEpistemicStateCached(
			snapshot.events,
			[],
			[],
			1000,
			{ allowedNodeIds: allowedOne },
			{ events: snapshot.revision },
		);
		assert.deepEqual(Object.keys(Object.fromEntries(allowedOneStates)), ["n_a"]);

		const tombstones: TombstoneEntry[] = [
			{
				id: "tb_1",
				kind: "merge_into",
				fromIds: ["n_b"],
				toId: "n_a",
				reason: "same",
				createdAt: "2026-10-02T00:00:00.000Z",
			},
		];
		const merged = replayEpistemicStateCached(
			snapshot.events,
			tombstones,
			[],
			1000,
			{},
			{ events: snapshot.revision },
		);
		assert.ok(merged.has("n_a"));
		assert.equal(merged.has("n_b"), false);

		const crossEdges: CrossScopeEdge[] = [
			{
				id: "ce_1",
				kind: "confusable_with",
				fromNodeId: "n_a",
				toNodeId: "n_b",
				createdAt: "2026-10-02T00:00:00.000Z",
			},
		];
		const withEdge = replayEpistemicStateCached(
			snapshot.events,
			[],
			crossEdges,
			1000,
			{},
			{ events: snapshot.revision },
		);
		assert.deepEqual(Object.fromEntries(withEdge), Object.fromEntries(all));

		// Event changes from disk invalidate both snapshot and replay keys.
		resetEpistemicReplayCache();
		fs.appendFileSync(
			paths.events,
			`${JSON.stringify(ev("a2", { courseId: "course_a", nodeId: "n_a" }))}\n`,
			"utf-8",
		);
		const nextSnapshot = readEpistemicEventsSnapshot(store);
		assert.notEqual(nextSnapshot.revision, snapshot.revision);
		const updated = replayEpistemicStateCached(
			nextSnapshot.events,
			[],
			[],
			1000,
			{},
			{ events: nextSnapshot.revision },
		);
		assert.equal(updated.get("n_a")!.grounding, "multiply_grounded");
	});

	it("projects filtered events under a distinct revision and reuses each projection", () => {
		const paths = fixturePaths();
		const store = createEpistemicStore(paths);
		store.appendEvents([
			ev("external_sync:ch_reverted:n_ext:2026-10-02T00:00:00.000Z", {
				sourceKind: "external_sync",
				status: "slipped",
				nodeId: "n_ext",
			}),
			ev("real_1", { nodeId: "n_real" }),
		]);
		const snapshot = readEpistemicEventsSnapshot(store);
		const chapters = [
			{
				chapterId: "ch_reverted",
				courseId: "cs101",
				lectureFollowAt: "2026-10-02T00:00:00.000Z",
			},
		];
		const projected = projectEffectiveEpistemicEvents(snapshot.events, chapters);
		assert.notEqual(projected, snapshot.events);
		assert.ok(getEpistemicEventsMeta(projected));
		assert.equal(projected.some((event) => event.sourceKind === "external_sync"), false);

		const full = replayEpistemicStateCached(
			snapshot.events,
			[],
			[],
			1000,
			{},
			{ events: snapshot.revision },
		);
		const filtered = replayEpistemicStateCached(
			projected,
			[],
			[],
			1000,
			{},
			{ events: getEpistemicEventsMeta(projected)!.revision },
		);
		assert.equal(full.get("n_ext")!.grounding, "externally_covered");
		assert.equal(filtered.has("n_ext"), false);
		const filteredAgain = replayEpistemicStateCached(
			projected,
			[],
			[],
			9999,
			{},
			{ events: getEpistemicEventsMeta(projected)!.revision },
		);
		assert.deepEqual(Object.fromEntries(filteredAgain), Object.fromEntries(filtered));
		assert.equal(getEpistemicReplayCacheStats().hits, 1);

		// Changing the reverted chapter's course binding changes the filter result
		// and must not reuse the earlier projection revision.
		const reprojected = projectEffectiveEpistemicEvents(snapshot.events, [
			{ ...chapters[0]!, courseId: "course_other" },
		]);
		assert.notEqual(
			getEpistemicEventsMeta(reprojected)!.revision,
			getEpistemicEventsMeta(projected)!.revision,
		);
		assert.equal(reprojected.some((event) => event.sourceKind === "external_sync"), true);
	});

	it("treats nowMs as a cache input only when a timestamp is invalid", () => {
		const validEvents = [ev("v1")];
		const coldValid = replayEpistemicState(validEvents, [], [], 111);
		const firstValid = replayEpistemicStateCached(validEvents, [], [], 111);
		const secondValid = replayEpistemicStateCached(validEvents, [], [], 999999);
		assert.deepEqual(Object.fromEntries(firstValid), Object.fromEntries(coldValid));
		assert.deepEqual(Object.fromEntries(secondValid), Object.fromEntries(coldValid));
		assert.equal(getEpistemicReplayCacheStats().replays, 1);
		assert.equal(getEpistemicReplayCacheStats().hits, 1);

		resetEpistemicReplayCache();
		const invalidEvents = [ev("bad_ts", { timestamp: "not-a-timestamp" })];
		const early = replayEpistemicStateCached(invalidEvents, [], [], 1_000);
		const earlyCold = replayEpistemicState(invalidEvents, [], [], 1_000);
		const late = replayEpistemicStateCached(invalidEvents, [], [], 2_000);
		const lateCold = replayEpistemicState(invalidEvents, [], [], 2_000);
		assert.deepEqual(Object.fromEntries(early), Object.fromEntries(earlyCold));
		assert.deepEqual(Object.fromEntries(late), Object.fromEntries(lateCold));
		assert.notEqual(early.get("n_1")!.fsrs.lastAnchorMs, late.get("n_1")!.fsrs.lastAnchorMs);
		assert.equal(getEpistemicReplayCacheStats().replays, 2);
		assert.equal(getEpistemicReplayCacheStats().hits, 0);
	});

	it("bounds the replay cache entry count", () => {
		const events = [ev("e1")];
		const maxEntries = getEpistemicReplayCacheStats().maxEntries;
		for (let i = 0; i < maxEntries + 5; i++) {
			replayEpistemicStateCached(
				events,
				[],
				[],
				1000,
				{ courseId: `course_${i}` },
				{ events: "same-revision" },
			);
		}
		const stats = getEpistemicReplayCacheStats();
		assert.equal(stats.size, maxEntries);
		assert.equal(stats.evictions, 5);
	});
});

describe("epistemic sync read/replay reuse", () => {
	function syncRecord(chatId: string, callIds: ReadonlyArray<string>): ChatRecord {
		const messages: unknown[] = [];
		for (const callId of callIds) {
			const nodeId = "n_sync";
			messages.push({
				id: `m_${callId}`,
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: callId,
						name: "conclude",
						arguments: {
							outcome: "solved",
							verdict: "ok",
							rung: null,
							missClass: null,
							retest: false,
							nodeAttributions: [{ nodeId, status: "demonstrated", tierEvaluated: 2 }],
						},
					},
				],
				api: "faux",
				provider: "faux",
				model: "faux",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 1000,
			});
			messages.push({
				id: `m_${callId}_ack`,
				role: "toolResult",
				toolCallId: callId,
				toolName: "conclude",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 1001,
			});
		}
		return { id: chatId, kind: "practice", messages } as unknown as ChatRecord;
	}

	it("avoids repeated file reads/parses when a later turn appends another event", async () => {
		const dir = path.join(ROOT, "epistemic");
		const paths: EpistemicStorePaths = {
			events: path.join(dir, "events.jsonl"),
			errorLog: path.join(dir, "error-log.jsonl"),
			archiveDir: dir,
			archivePrefix: "events-archive-",
		};
		const epistemicStore = createEpistemicStore(paths);
		const chatId = "chat_sync_cache";
		let current = syncRecord(chatId, ["call_1"]);
		const chatStore = {
			getChat(id: string) {
				return id === chatId ? current : null;
			},
		} as unknown as Parameters<typeof syncChatEpistemicEvents>[0]["chatStore"];

		const first = await syncChatEpistemicEvents({ chatStore, epistemicStore }, chatId);
		assert.equal(first.appendedEvents, 1);

		resetEpistemicStoreCacheStats(epistemicStore);
		resetEpistemicReplayCache();
		current = syncRecord(chatId, ["call_1", "call_2"]);
		const second = await syncChatEpistemicEvents({ chatStore, epistemicStore }, chatId);
		assert.equal(second.appendedEvents, 1);
		const storeStats = getEpistemicStoreCacheStats(epistemicStore);
		assert.equal(storeStats.fileReads, 0);
		assert.equal(storeStats.linesParsed, 0);
		assert.equal(storeStats.fullReparses, 0);
		assert.equal(epistemicStore.readEvents().length, 2);
	});
});
