import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runRemediation } from "../scripts/remediate-historical-data.ts";

test("runRemediation dry-run reports counts without mutating, and --apply cleans ledgers, creates backup, and is idempotent", async () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dtudy-remediate-test-"));
	const dataDir = path.join(tmp, "data");
	fs.mkdirSync(path.join(dataDir, "curriculum"), { recursive: true });
	fs.mkdirSync(path.join(dataDir, "graph"), { recursive: true });
	fs.mkdirSync(path.join(dataDir, "epistemic"), { recursive: true });
	fs.mkdirSync(path.join(dataDir, "chats"), { recursive: true });
	fs.mkdirSync(path.join(dataDir, "practice-timing"), { recursive: true });

	fs.writeFileSync(
		path.join(dataDir, "curriculum", "terms.json"),
		JSON.stringify({ terms: [{ termId: "t1", name: "Fall", startDate: "2026-12-01", endDate: "2027-01-15", active: true }] }),
	);
	fs.writeFileSync(
		path.join(dataDir, "curriculum", "constraints.json"),
		JSON.stringify({ constraints: [], patches: [] }),
	);
	fs.writeFileSync(
		path.join(dataDir, "curriculum", "courses.json"),
		JSON.stringify({
			courses: [{ courseId: "EE2303", termId: "t1", title: "Math Methods", memoryPoolId: "formal_derivation", lifecycle: "active", prerequisiteCourseIds: [], assessmentProfile: { formats: ["exam"] }, targetRetentionBand: [0.8, 0.9], currentChapterId: "ch1" }],
			chapters: [
				{ chapterId: "ch1", courseId: "EE2303", order: 1, title: "Ch 1", targetDate: "2026-12-15", materializationStatus: "materialized", nodeIds: ["n1"] },
				{ chapterId: "ch2", courseId: "EE2303", order: 2, title: "Ch 2", targetDate: "2026-12-20", materializationStatus: "materialized", nodeIds: ["n2"] },
			],
			milestones: [],
			deferredNodeIdsByCourse: { EE2303: ["n2"] },
		}),
	);
	fs.writeFileSync(
		path.join(dataDir, "graph", "nodes.jsonl"),
		[
			JSON.stringify({
				id: "n1",
				canonicalKey: "complex_conj",
				name: "Complex Conjugate",
				statement: "Flip imaginary sign.",
				courseIds: ["EE2303"],
				nodeRole: "concept",
				bearer: { kind: "abstract_formal", entity: "complex_number" },
				regime: ["complex_plane"],
				corePolarity: "neutral",
				kliType: "principle",
				repTags: ["symbolic"],
				surfaceTerms: [],
				aliases: ["共轭", "对一个由实数和 i 通过四则运算构成的表达式取共轭，等价于把其中每一个 i 替换成 -i，保持运算结构不变。"],
				provenance: [],
				createdAt: "2026-12-15T00:00:00.000Z",
				enrichmentStatus: "complete",
			}),
			JSON.stringify({
				id: "n2",
				canonicalKey: "analytic_fn",
				name: "Analytic Function",
				statement: "Holomorphic in an open disk.",
				courseIds: ["EE2303"],
				nodeRole: "concept",
				bearer: { kind: "abstract_formal", entity: "complex_function" },
				regime: ["open_domain"],
				corePolarity: "positive",
				kliType: "principle",
				repTags: ["symbolic"],
				surfaceTerms: [],
				aliases: [],
				provenance: [],
				createdAt: "2026-12-15T00:00:00.000Z",
				enrichmentStatus: "complete",
			}),
		].join("\n") + "\n",
	);
	fs.writeFileSync(path.join(dataDir, "graph", "chains.jsonl"), "");
	fs.writeFileSync(path.join(dataDir, "graph", "cross-edges.jsonl"), "");
	fs.writeFileSync(path.join(dataDir, "graph", "tombstones.jsonl"), "");
	fs.writeFileSync(
		path.join(dataDir, "graph", "positions.json"),
		JSON.stringify({ positions: { n1: { x: 1, y: 2 }, n_ghost: { x: 9, y: 9 } }, updatedAt: "2026-12-20T00:00:00.000Z" }),
	);
	fs.writeFileSync(
		path.join(dataDir, "epistemic", "events.jsonl"),
		[
			JSON.stringify({ eventId: "ss:bad", timestamp: "2026-12-20T00:00:00.000Z", courseId: "EE2303", sourceKind: "section_summary", nodeId: "n1", status: "failed", errorKind: "cue_miss", tierEvaluated: 1, directAttempt: true, hintRung: 0 }),
			JSON.stringify({ eventId: "v1_flashcard_seed:n1", timestamp: "2026-12-21T00:00:00.000Z", sourceKind: "flashcard", nodeId: "n1", status: "demonstrated", tierEvaluated: 1, directAttempt: true, hintRung: 0 }),
			JSON.stringify({ eventId: "c1:call_conclude:n1", timestamp: "2026-12-22T00:00:00.000Z", courseId: "EE2303", sourceKind: "practice", nodeId: "n1", status: "demonstrated", errorKind: "structural", tierEvaluated: 1, directAttempt: true, hintRung: 0 }),
		].join("\n") + "\n",
	);
	fs.writeFileSync(
		path.join(dataDir, "chats", "c1.json"),
		JSON.stringify({
			id: "c1",
			title: "Practice",
			completedAt: "2026-12-22T00:10:00.000Z",
			messages: [
				{ role: "assistant", content: [{ type: "toolCall", id: "p1", name: "problem" }] },
				{ role: "assistant", content: [{ type: "toolCall", id: "call_conclude", name: "conclude" }] },
			],
		}),
	);
	fs.writeFileSync(
		path.join(dataDir, "practice-timing", "c1.json"),
		JSON.stringify({ version: 1, chatId: "c1", timings: [{ problemCallId: "p1", activeMs: 88_000, submitted: true }] }),
	);
	fs.writeFileSync(
		path.join(dataDir, "diagnostics.json"),
		JSON.stringify({ version: 1, courses: { EE2303: { runs: [], delayedRetestSession: { chatId: "c1", createdAt: "2026-12-21T00:00:00.000Z", nodeIds: ["n1"], chapterIds: ["ch1"], hiddenMethods: { n1: "recall" } } } } }),
	);
	fs.writeFileSync(path.join(dataDir, "maintenance-state.json.maintenance-migrate-test.bak"), "{}");

	try {
		// Dry-run does not mutate files.
		const dry = await runRemediation({ dataDir, apply: false, now: new Date("2026-12-29T09:00:00.000Z") });
		assert.equal(dry.unDeferredNodes, 1);
		assert.equal(dry.droppedFalseNegativeSummaries, 1);
		assert.equal(dry.backfilledEventCourseIds, 1);
		assert.equal(dry.strippedContradictoryErrorKinds, 1);
		assert.equal(dry.backfilledPracticeLatencyMs, 1);
		assert.equal(dry.cleanedAliasNodes, 1);
		assert.equal(dry.prunedPositionEntries, 1);
		assert.equal(dry.archivedBackupFiles, 1);
		assert.deepEqual(dry.clearedDelayedRetestCourses, ["EE2303"]);
		assert.equal(dry.backupDir, null);

		// Apply mutates cleanly and backs up externally.
		const applied = await runRemediation({ dataDir, apply: true, now: new Date("2026-12-29T09:00:01.000Z") });
		assert.ok(applied.backupDir && fs.existsSync(applied.backupDir));
		assert.ok(applied.autoCompletedChapters.some((s) => s.includes("ch1 -> ch2")));
		assert.equal(fs.existsSync(path.join(dataDir, "maintenance-state.json.maintenance-migrate-test.bak")), false);

		const coursesAfter = JSON.parse(fs.readFileSync(path.join(dataDir, "curriculum", "courses.json"), "utf-8"));
		assert.deepEqual(coursesAfter.deferredNodeIdsByCourse.EE2303, []);
		assert.equal(coursesAfter.courses[0].currentChapterId, "ch2");

		const eventsAfter = fs
			.readFileSync(path.join(dataDir, "epistemic", "events.jsonl"), "utf-8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		assert.equal(eventsAfter.length, 2);
		assert.equal(eventsAfter[0].courseId, "EE2303");
		assert.equal(eventsAfter[1].errorKind, undefined);
		assert.equal(eventsAfter[1].latencyMs, 88_000);

		const nodesAfter = fs
			.readFileSync(path.join(dataDir, "graph", "nodes.jsonl"), "utf-8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		assert.deepEqual(nodesAfter[0].aliases, ["共轭"]);

		const posAfter = JSON.parse(fs.readFileSync(path.join(dataDir, "graph", "positions.json"), "utf-8"));
		assert.deepEqual(Object.keys(posAfter.positions), ["n1"]);

		// Second run is a clean no-op.
		const second = await runRemediation({ dataDir, apply: false, now: new Date("2026-12-29T09:00:02.000Z") });
		assert.equal(second.unDeferredNodes, 0);
		assert.equal(second.droppedFalseNegativeSummaries, 0);
		assert.equal(second.backfilledEventCourseIds, 0);
		assert.equal(second.strippedContradictoryErrorKinds, 0);
		assert.equal(second.cleanedAliasNodes, 0);
		assert.equal(second.prunedPositionEntries, 0);
		assert.equal(second.archivedBackupFiles, 0);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
