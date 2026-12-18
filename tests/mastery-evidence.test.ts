/**
 * Mastery evidence boundary: raw history stays lossless, while diagnostic
 * section summaries and legacy `drill:` events never count toward mastery,
 * chapter progress, index caches or scheduling. New `verified_drill:` attempts
 * count normally.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
	applyIncrementalEvent,
	createInitialDerivedNodeState,
	deriveChapterProgress,
	isMasteryEvidenceEvent,
	replayEpistemicState,
	solveDailyQueue,
	type CourseScope,
	type DerivedNodeState,
	type EpistemicEvent,
	type ScopedGraphNode,
} from "../src/core/index.ts";
import { createDerivedIndex } from "../src/store/derived-index/index.ts";

const MS_PER_DAY = 86_400_000;
const NOW_MS = Date.parse("2026-12-07T04:00:00.000Z"); // Monday 12:00 Shanghai
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-mastery-evidence-"));

after(() => {
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function ev(
	overrides: Partial<EpistemicEvent> & { eventId: string; nodeId: string },
): EpistemicEvent {
	return {
		timestamp: new Date(NOW_MS - MS_PER_DAY).toISOString(),
		sourceKind: "practice",
		status: "demonstrated",
		tierEvaluated: 2,
		directAttempt: true,
		hintRung: 0,
		...overrides,
	};
}

function makeNode(id: string, courseIds = ["c1"]): ScopedGraphNode {
	return {
		id,
		canonicalKey: id,
		name: id,
		statement: `Proposition ${id}`,
		courseIds,
		nodeRole: "concept",
		bearer: { kind: "abstract_formal", entity: "test" },
		regime: ["standard"],
		corePolarity: "positive",
		kliType: "principle",
		repTags: ["symbolic"],
		surfaceTerms: [],
		aliases: [],
		provenance: [],
		createdAt: "2026-12-01T00:00:00.000Z",
	};
}

function makeCourse(courseId = "c1"): CourseScope {
	return {
		courseId,
		termId: "t1",
		title: courseId,
		memoryPoolId: "formal_derivation",
		lifecycle: "active",
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: ["exam"] },
		targetRetentionBand: [0.82, 0.92],
	};
}

describe("mastery evidence filtering", () => {
	it("excludes section_summary and legacy drill: ids everywhere while keeping verified_drill", () => {
		const sectionSummary = ev({
			eventId: "section_summary:chat1:n1:2026-12-06",
			nodeId: "n1",
			sourceKind: "section_summary",
			status: "demonstrated",
			tierEvaluated: 3,
		});
		const legacyDrill = ev({
			eventId: "drill:q6_old:2026-12-06:n1",
			nodeId: "n1",
			sourceKind: "practice",
			status: "demonstrated",
			tierEvaluated: 3,
		});
		const verifiedDrill = ev({
			eventId: "verified_drill:q6_new:2026-12-06:n2",
			nodeId: "n2",
			sourceKind: "practice",
			status: "demonstrated",
			tierEvaluated: 2,
		});
		const raw = [sectionSummary, legacyDrill, verifiedDrill];

		assert.equal(isMasteryEvidenceEvent(sectionSummary), false);
		assert.equal(isMasteryEvidenceEvent(legacyDrill), false);
		assert.equal(isMasteryEvidenceEvent(verifiedDrill), true);

		const states = replayEpistemicState(raw, [], [], NOW_MS);
		assert.equal(states.has("n1"), false, "diagnostic/legacy events never ground n1");
		assert.equal(states.get("n2")?.grounding, "derived_once");
		assert.deepEqual(raw, [sectionSummary, legacyDrill, verifiedDrill], "raw history untouched");

		const incremental = new Map<string, DerivedNodeState>();
		applyIncrementalEvent(incremental, sectionSummary, { nowMs: NOW_MS });
		applyIncrementalEvent(incremental, legacyDrill, { nowMs: NOW_MS });
		assert.equal(incremental.has("n1"), false, "incremental refresh ignores non-mastery events");
		applyIncrementalEvent(incremental, verifiedDrill, { nowMs: NOW_MS });
		assert.equal(incremental.get("n2")?.grounding, "derived_once");
	});

	it("keeps chapter progress unseen for excluded evidence and demonstrated for verified drills", () => {
		const excluded = replayEpistemicState(
			[
				ev({
					eventId: "section_summary:ch:n_diag:2026-12-06",
					nodeId: "n_diag",
					sourceKind: "section_summary",
					status: "demonstrated",
				}),
				ev({
					eventId: "drill:legacy:n_diag:2026-12-06",
					nodeId: "n_diag",
					sourceKind: "practice",
					status: "failed",
					errorKind: "structural",
				}),
			],
			[],
			[],
			NOW_MS,
		);
		const progressExcluded = deriveChapterProgress({
			chapter: { chapterId: "ch", nodeIds: ["n_diag"] },
			states: excluded,
		});
		assert.equal(progressExcluded.demonstratedNodes, 0);
		assert.equal(progressExcluded.unseenNodes, 1);
		assert.equal(progressExcluded.readyToMarkDone, false);

		const included = replayEpistemicState(
			[
				ev({
					eventId: "verified_drill:new:n_ok:2026-12-06",
					nodeId: "n_ok",
					sourceKind: "practice",
					status: "demonstrated",
				}),
			],
			[],
			[],
			NOW_MS,
		);
		const progressIncluded = deriveChapterProgress({
			chapter: { chapterId: "ch2", nodeIds: ["n_ok"] },
			states: included,
		});
		assert.equal(progressIncluded.demonstratedNodes, 1);
		assert.equal(progressIncluded.readyToMarkDone, true);
	});

	it("does not let diagnostic summaries satisfy or repair scheduling", () => {
		const nodes = [makeNode("n1")];
		const courses = [makeCourse()];
		const states = replayEpistemicState(
			[
				ev({
					eventId: "section_summary:chat:n1:2026-12-06",
					nodeId: "n1",
					sourceKind: "section_summary",
					status: "failed",
					errorKind: "structural",
					misconceptionTag: "confused",
					confidence: 0.95,
				}),
			],
			[],
			[],
			NOW_MS,
		);
		const queue = solveDailyQueue({
			nodes,
			chains: [],
			states,
			courses,
			budgetMinutes: 60,
			nowMs: NOW_MS,
		});
		assert.equal(queue.items.some((item) => item.actionKind === "micro_repair"), false);
		assert.equal(queue.items[0]?.actionKind, "new_encode");
	});

	it("invalidates stale cached derived node states when the projection version changes", async () => {
		const indexDir = path.join(TMP_ROOT, "stale-index");
		fs.mkdirSync(indexDir, { recursive: true });
		const staleState: DerivedNodeState = {
			...createInitialDerivedNodeState("n_cached"),
			grounding: "derived_once",
			tier: 2,
		};
		fs.writeFileSync(
			path.join(indexDir, "fallback-index.json"),
			JSON.stringify({
				version: 1,
				generation: 0,
				nodes: {},
				passages: {},
				derivedNodeStates: { n_cached: staleState },
				derivedCourseNodeStates: {},
				watermarks: {},
				nodeVectors: {},
				passageVectors: {},
			}),
		);
		const idx = createDerivedIndex({ indexDir, forceLevel: 3 });
		try {
			const before = await idx.getCachedNodeStates(["n_cached"]);
			assert.deepEqual(before, {}, "legacy cached mastery state is invalidated");
			await idx.upsertNodeStateDelta([staleState]);
			const after = await idx.getCachedNodeStates(["n_cached"]);
			assert.equal(after.n_cached?.grounding, "derived_once");
		} finally {
			await idx.close();
		}
	});
});
