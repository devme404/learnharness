/**
 * Tests for Wave 4 consolidation pipeline, Graph CI + TOCTOU lock gates,
 * local `/data/llama.cpp` embedding batch disposal, section reading summary,
 * and shared `workerRequestConcurrency` maintenance job admission.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import type { NaturalChapter } from "../src/core/contracts/curriculum.ts";
import type { ScopedGraphNode } from "../src/core/contracts/hypergraph.ts";
import type { EmbeddingClientPort } from "../src/core/ports.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-consolidation-ci-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_DATA, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const config = await import("../config.ts");
const { createDerivedIndex } = await import("../src/store/derived-index/index.ts");
const { stores, withLedgerWriteLock, activeLockRegistry } = await import(
	"../src/server/stores.ts"
);
const {
	materializeNaturalChapter,
	runNightConsolidationBatch,
	runNightLlamaEmbedBatch,
	evaluateSectionReadingSummary,
} = await import("../src/agent/consolidation/index.ts");
const { dispatchMaintenanceJob } = await import("../src/server/jobs.ts");
const {
	CHAPTER_EXTRACTOR_SYSTEM_PROMPT,
	buildChapterExtractionPrompt,
	buildDeterministicChapterExtractor,
} = await import("../src/server/maintenance-scheduler.ts");
const { configureWorkerRequestAdmission } = await import(
	"../src/agent/worker-request-admission.ts"
);

const derivedIndex = createDerivedIndex({
	indexDir: path.join(TMP_DATA, "test-index"),
	derivedSqlite: path.join(TMP_DATA, "test-index", "derived.sqlite"),
	forceLevel: 3,
});

function clearGraphAndCurriculum(): void {
	stores.graphStore.rewriteHypergraphLedgers({
		nodes: [],
		chains: [],
		coverage: [],
		checkpoints: [],
		crossEdges: [],
		tombstones: [],
	});
	stores.curriculumStore.writeCourses({
		courses: [],
		chapters: [],
		milestones: [],
		deferredNodeIdsByCourse: {},
	});
	fs.rmSync(config.EPISTEMIC_FILES.events, { force: true });
	activeLockRegistry.clearActiveProblemNodes("chat_practice_1");
}

beforeEach(() => {
	clearGraphAndCurriculum();
});

after(async () => {
	await derivedIndex.close();
	await stores.derivedIndex.close();
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

function makeNode(
	id: string,
	overrides: Partial<ScopedGraphNode> = {},
): ScopedGraphNode {
	return {
		id,
		canonicalKey: `key_${id}`,
		name: `Node ${id}`,
		statement: `Statement for ${id}`,
		courseIds: ["os101"],
		nodeRole: "concept",
		bearer: { kind: "software_system", entity: "posix_mutex" },
		regime: ["non_recursive_default"],
		corePolarity: "mutual_exclusion",
		kliType: "principle",
		repTags: ["code"],
		surfaceTerms: [{ term: `Node ${id}`, lang: "en", courseId: "os101" }],
		aliases: [],
		provenance: [{ chatId: "chat_1", messageId: "m_1" }],
		createdAt: "2026-11-01T00:00:00.000Z",
		enrichmentStatus: "complete",
		...overrides,
	};
}

describe("materializeNaturalChapter (English-First Search-Before-Create & Graph CI)", () => {
	it("runs searchNodeCandidates before create, persists bilingual ScopedGraphNode + GraphChain, and marks chapter materialized", async () => {
		const existing = makeNode("n_existing_mutex", {
			canonicalKey: "posix_mutex_mutual_exclusion",
			name: "POSIX Mutex Mutual Exclusion",
			statement: "A POSIX mutex guarantees mutually exclusive access to a critical section.",
			surfaceTerms: [{ term: "POSIX 互斥锁", lang: "zh", courseId: "os101" }],
		});
		stores.graphStore.appendScopedNode(existing);
		await derivedIndex.rebuildAll({
			nodes: [
				{
					id: existing.id,
					name: existing.name,
					statement: existing.statement,
					aliases: ["POSIX 互斥锁"],
					courseIds: existing.courseIds,
					canonicalKey: existing.canonicalKey,
					bearerEntity: existing.bearer.entity,
					regime: existing.regime,
				},
			],
			nodeStates: [],
		});

		const chapter: NaturalChapter = {
			chapterId: "ch_deadlock",
			courseId: "os101",
			order: 2,
			title: "Mutex Reentrancy and Self-Deadlock",
			targetDate: "2026-11-10",
			materializationStatus: "queued",
			nodeIds: [],
			sourceRange: { sourceId: "src_os_book", startPage: 40, endPage: 55 },
		};
		stores.curriculumStore.writeCourses({
			courses: [],
			chapters: [chapter],
			milestones: [],
			deferredNodeIdsByCourse: {},
		});

		let receivedCandidateIds: string[] = [];
		const result = await materializeNaturalChapter(
			{
				hypergraphStore: stores.graphStore,
				curriculumStore: stores.curriculumStore,
				derivedIndex,
				writeLock: withLedgerWriteLock,
				extractFn: ({ existingCandidates }) => {
					receivedCandidateIds = existingCandidates.map((c) => c.hit.id);
					return {
						nodes: [
							{
								localId: "p_existing",
								linkToNodeId: existing.id,
								canonicalKey: existing.canonicalKey,
								name: existing.name,
								statement: existing.statement,
								bearer: existing.bearer,
								regime: existing.regime,
								corePolarity: existing.corePolarity,
							},
							{
								localId: "p_new",
								canonicalKey: "posix_mutex_self_deadlock",
								name: "POSIX Mutex Self-Deadlock",
								statement:
									"Relocking a non-recursive POSIX mutex by the owning thread deadlocks indefinitely.",
								bearer: { kind: "software_system", entity: "posix_mutex" },
								regime: ["non_recursive_default", "same_owning_thread"],
								corePolarity: "self_deadlock_on_relock",
								surfaceTerms: [
									{ term: "POSIX 互斥锁自死锁", lang: "zh", courseId: "os101" },
								],
							},
						],
						chains: [{ premises: ["p_existing"], conclusion: "p_new" }],
					};
				},
			},
			chapter,
			"A POSIX mutex guarantees mutual exclusion; relocking a default non-recursive mutex from the same thread causes self-deadlock.",
		);

		assert.equal(result.materialized, true);
		assert.equal(result.status, "materialized");
		assert.ok(receivedCandidateIds.includes(existing.id));
		assert.deepEqual(result.linkedNodeIds, [existing.id]);
		assert.equal(result.addedNodeIds.length, 1);
		assert.equal(result.addedChainIds.length, 1);

		const persistedChapters = stores.curriculumStore.readCourses().chapters;
		assert.equal(persistedChapters[0]?.materializationStatus, "materialized");
		assert.ok(persistedChapters[0]?.nodeIds.includes(existing.id));
		assert.ok(persistedChapters[0]?.nodeIds.includes(result.addedNodeIds[0]!));

		const scopedNodes = stores.graphStore.readScopedNodes();
		const created = scopedNodes.find((n) => n.id === result.addedNodeIds[0]);
		assert.equal(created?.canonicalKey, "posix_mutex_self_deadlock");
		assert.equal(created?.bearer.entity, "posix_mutex");
		assert.deepEqual(created?.regime, ["non_recursive_default", "same_owning_thread"]);
		assert.equal(created?.surfaceTerms[0]?.lang, "zh");
	});

	it("rejects malformed Graph CI proposals without mutating ledgers or marking chapter materialized", async () => {
		const chapter: NaturalChapter = {
			chapterId: "ch_invalid",
			courseId: "os101",
			order: 3,
			title: "Invalid Self-Loop Chapter",
			targetDate: "2026-11-12",
			materializationStatus: "skeleton",
			nodeIds: [],
		};
		stores.curriculumStore.writeCourses({
			courses: [],
			chapters: [chapter],
			milestones: [],
			deferredNodeIdsByCourse: {},
		});

		const result = await materializeNaturalChapter(
			{
				hypergraphStore: stores.graphStore,
				curriculumStore: stores.curriculumStore,
				derivedIndex,
				writeLock: withLedgerWriteLock,
				extractFn: () => ({
					nodes: [
						{
							localId: "p_bad",
							canonicalKey: "bad_cycle",
							name: "Bad Cycle",
							statement: "Invalid self-referential node.",
							bearer: { kind: "abstract_formal", entity: "graph_node" },
							regime: ["always"],
							corePolarity: "none",
						},
					],
					chains: [{ premises: ["p_bad"], conclusion: "p_bad" }],
				}),
			},
			chapter,
			"Invalid self loop source text.",
		);

		assert.equal(result.materialized, false);
		assert.equal(result.status, "skeleton");
		assert.equal(result.violations[0]?.code, "self_loop");
		assert.equal(stores.graphStore.readScopedNodes().length, 0);
		assert.equal(stores.graphStore.readChains().length, 0);
		assert.equal(
			stores.curriculumStore.readCourses().chapters[0]?.materializationStatus,
			"skeleton",
		);
	});
});

describe("runNightConsolidationBatch (Tarjan SCC, Cross-Course Discovery, Graph CI & TOCTOU Lock)", () => {
	it("detects Tarjan SCC & cross-course candidates, blocks CI violations, skips locked nodes inside writeLock, and rebuilds derivedIndex", async () => {
		const nA = makeNode("n_a", {
			courseIds: ["math101"],
			bearer: { kind: "abstract_formal", entity: "linear_operator" },
			regime: ["finite_dimensional"],
			corePolarity: "rank_nullity",
			name: "Kernel",
			canonicalKey: "linear_kernel",
		});
		const nB = makeNode("n_b", {
			courseIds: ["math101"],
			bearer: { kind: "abstract_formal", entity: "linear_operator" },
			regime: ["finite_dimensional"],
			corePolarity: "rank_nullity",
			name: "Nullspace",
			canonicalKey: "linear_nullspace",
		});
		const nOsKernel = makeNode("n_os_kernel", {
			courseIds: ["os101"],
			bearer: { kind: "software_system", entity: "os_kernel" },
			regime: ["ring_0"],
			corePolarity: "privileged_execution",
			name: "Kernel",
			canonicalKey: "os_kernel",
		});
		const nLocked = makeNode("n_locked_practice", {
			courseIds: ["os101"],
			bearer: { kind: "software_system", entity: "posix_mutex" },
			regime: ["non_recursive_default"],
			corePolarity: "deadlock",
		});

		for (const n of [nA, nB, nOsKernel, nLocked]) {
			stores.graphStore.appendScopedNode(n);
		}
		// Mutual cycle n_a <-> n_b to exercise Tarjan SCC detection
		stores.graphStore.appendChain({
			id: "arg_ab",
			premises: ["n_a"],
			conclusion: "n_b",
			provenance: [{ chatId: "c1", messageId: "m1" }],
			createdAt: "2026-11-01T00:00:00.000Z",
		});
		stores.graphStore.appendChain({
			id: "arg_ba",
			premises: ["n_b"],
			conclusion: "n_a",
			provenance: [{ chatId: "c1", messageId: "m2" }],
			createdAt: "2026-11-01T00:00:00.000Z",
		});

		// Lock `n_locked_practice` as currently active in a live practice session.
		activeLockRegistry.setActiveProblemNodes("chat_practice_1", [nLocked.id]);

		const result = await runNightConsolidationBatch({
			hypergraphStore: stores.graphStore,
			epistemicStore: stores.epistemicStore,
			derivedIndex,
			activeLockRegistry,
			writeLock: withLedgerWriteLock,
			proposeFn: () => ({
				crossEdges: [
					// Valid homonym_conflict with separatingFeature
					{
						kind: "homonym_conflict",
						fromNodeId: nA.id,
						toNodeId: nOsKernel.id,
						separatingFeature:
							"Algebraic vector subspace mapped to zero vs. privileged OS ring-0 supervisor.",
					},
					// Invalid confusable_with missing separatingFeature -> blocked by Graph CI
					{
						kind: "confusable_with",
						fromNodeId: nA.id,
						toNodeId: nB.id,
					},
				],
				tombstones: [
					// Invalid bearer mismatch merge -> blocked by Graph CI
					{
						kind: "merge_into",
						fromIds: [nA.id],
						toId: nOsKernel.id,
						reason: "invalid cross-bearer merge",
					},
					// Valid Graph CI tombstone, BUT n_locked_practice is locked -> skipped by TOCTOU guard!
					{
						kind: "regime_narrowed",
						nodeId: nLocked.id,
						addedRegimes: ["single_process_only"],
					},
					// Valid Graph CI & unlocked -> applied!
					{
						kind: "merge_into",
						fromIds: [nB.id],
						toId: nA.id,
						reason: "equivalent finite-dimensional nullspace",
					},
				],
			}),
		});

		assert.equal(result.sccCliqueCount, 1);
		assert.deepEqual(result.cliques[0]?.memberIds, ["n_a", "n_b"]);
		assert.ok(
			result.crossCourseCandidates.some(
				(c) =>
					c.suggestedKind === "homonym_conflict" &&
					((c.fromNodeId === nA.id && c.toNodeId === nOsKernel.id) ||
						(c.fromNodeId === nOsKernel.id && c.toNodeId === nA.id)),
			),
		);

		// Graph CI rejections
		assert.equal(result.rejectedProposals.length, 2);
		assert.ok(
			result.rejectedProposals.some((r) =>
				r.violations.some((v) => v.code === "missing_separating_feature"),
			),
		);
		assert.ok(
			result.rejectedProposals.some((r) =>
				r.violations.some((v) => v.code === "bearer_mismatch"),
			),
		);

		// TOCTOU lock skip
		assert.equal(result.skippedLockedTombstones.length, 1);
		assert.deepEqual(result.skippedLockedTombstones[0]?.lockedNodeIds, [nLocked.id]);

		// Applied entries
		assert.equal(result.appliedCrossEdges.length, 1);
		assert.equal(result.appliedCrossEdges[0]?.kind, "homonym_conflict");
		assert.equal(result.appliedTombstones.length, 1);
		assert.equal(result.appliedTombstones[0]?.kind, "merge_into");

		const tombstonesOnDisk = stores.graphStore.readTombstones();
		assert.equal(tombstonesOnDisk.length, 1);
		assert.equal(tombstonesOnDisk[0]?.kind, "merge_into");

		// DerivedIndex rebuilt & excludes retired n_b from search
		const hits = await derivedIndex.searchNodeCandidates({ query: "Nullspace" });
		assert.equal(hits.some((h) => h.id === nB.id), false);
		assert.equal(result.indexStatus.ready, true);
	});
});

describe("runNightLlamaEmbedBatch", () => {
	it("computes embeddings for missing nodes & passages, upserts vectors, and disposes in finally even on error", async () => {
		await derivedIndex.rebuildAll({
			nodes: [
				{
					id: "n_vec_1",
					name: "Bayes Theorem",
					statement: "Posterior is proportional to likelihood times prior.",
					aliases: [],
					courseIds: ["prob101"],
				},
			],
			passages: [
				{
					id: "ch_vec_1",
					courseId: "prob101",
					title: "Conditional Probability",
					text: "Bayes rule updates beliefs given new evidence.",
				},
			],
			nodeStates: [],
		});

		let disposeCalls = 0;
		const client: EmbeddingClientPort = {
			async isAvailable() {
				return true;
			},
			async embedTexts(texts) {
				return texts.map((_, idx) => new Float32Array([idx + 1, 0.5, 0.25]));
			},
			async dispose() {
				disposeCalls++;
			},
		};

		const res = await runNightLlamaEmbedBatch({
			derivedIndex,
			embeddingClient: client,
			model: "nomic-embed-test",
		});

		assert.equal(res.targetsFound, 2);
		assert.equal(res.embeddedCount, 2);
		assert.equal(res.upsertedCount, 2);
		assert.equal(res.disposed, true);
		assert.equal(disposeCalls, 1);

		const remaining = await derivedIndex.getMissingVectorTargets("nomic-embed-test");
		assert.equal(remaining.length, 0);

		// Verify dispose() still executes when embedTexts fails.
		await derivedIndex.rebuildAll({
			nodes: [
				{
					id: "n_vec_err",
					name: "Err Node",
					statement: "Triggers embedding failure",
					aliases: [],
					courseIds: ["prob101"],
				},
			],
			nodeStates: [],
		});
		let errDisposeCalls = 0;
		const failingClient: EmbeddingClientPort = {
			async isAvailable() {
				return true;
			},
			async embedTexts() {
				throw new Error("llama.cpp crashed");
			},
			async dispose() {
				errDisposeCalls++;
			},
		};
		await assert.rejects(
			() =>
				runNightLlamaEmbedBatch({
					derivedIndex,
					embeddingClient: failingClient,
					model: "nomic-embed-test",
				}),
			/llama\.cpp crashed/,
		);
		assert.equal(errDisposeCalls, 1);
	});
});

describe("evaluateSectionReadingSummary", () => {
	it("identifies omitted premises, regime violations, uncertain nodes, and proposes section_summary EpistemicEvents", async () => {
		const propositions = [
			{
				id: "n_kvl",
				name: "Kirchhoff Voltage Law",
				statement: "Sum of potential differences around any closed loop equals zero.",
				regime: ["lumped_element_model", "quasi_static_magnetic_flux"],
				courseId: "ee101",
			},
			{
				id: "n_ohm",
				name: "Ohm Law",
				statement: "Voltage across an ideal resistor equals current times resistance.",
				regime: ["linear_ohmic_resistor", "constant_temperature"],
				courseId: "ee101",
			},
		];

		const evaluation = await evaluateSectionReadingSummary({
			sectionTitle: "Circuit Loop Laws",
			chapterId: "ch_kvl",
			courseId: "ee101",
			learnerSummary:
				"Around a loop, voltages sum to zero (KVL), though I am not sure about when it fails.",
			chapterPropositions: propositions,
			nowIso: "2026-11-15T10:00:00.000Z",
			evaluateFn: () => ({
				coveredNodeIds: ["n_kvl"],
				regimeViolations: [
					{
						nodeId: "n_kvl",
						regimeTag: "lumped_element_model",
						reason: "Omitted lumped-element / quasi-static assumption.",
					},
				],
				omittedPremises: [
					{
						nodeId: "n_ohm",
						missingRegimes: ["linear_ohmic_resistor"],
						reason: "Omitted Ohm law relation and linear regime.",
					},
				],
				uncertainNodes: [
					{
						nodeId: "n_kvl",
						reason: "Learner expressed uncertainty on failure regime.",
						suggestedAction: "Run quick regime boundary check on KVL.",
					},
				],
			}),
		});

		assert.equal(evaluation.omittedPremises.length, 1);
		assert.equal(evaluation.omittedPremises[0]?.nodeId, "n_ohm");
		assert.equal(evaluation.uncertainNodes.length, 1);
		assert.equal(evaluation.uncertainNodes[0]?.nodeId, "n_kvl");
		assert.equal(evaluation.suggestedEvents.length, 2);
		for (const ev of evaluation.suggestedEvents) {
			assert.equal(ev.sourceKind, "section_summary");
		}
		const kvlEvent = evaluation.suggestedEvents.find((e) => e.nodeId === "n_kvl");
		const ohmEvent = evaluation.suggestedEvents.find((e) => e.nodeId === "n_ohm");
		assert.equal(kvlEvent?.status, "bypassed");
		assert.equal(kvlEvent?.errorKind, "regime_bypassed");
		assert.equal(ohmEvent?.status, "failed");
		assert.equal(ohmEvent?.errorKind, "cue_miss");
	});
});

describe("dispatchMaintenanceJob shared workerRequestConcurrency pool", () => {
	it("throttles concurrent maintenance jobs using the global workerRequestConcurrency pool without leaking permits", async () => {
		configureWorkerRequestAdmission(() => 2);
		const poolKey = Symbol.for("lh.worker-request-admission.pool.v1");
		const g = globalThis as typeof globalThis & {
			[poolKey]?: { active: number; limit: number; queue: unknown[] };
		};

		let running = 0;
		let maxRunning = 0;

		const makeEmbedJob = (tag: string) =>
			dispatchMaintenanceJob(
				"llama_embed_batch",
				{ model: `m_${tag}` },
				{
					derivedIndex: {
						...derivedIndex,
						async getMissingVectorTargets() {
							running++;
							maxRunning = Math.max(maxRunning, running);
							await new Promise((r) => setTimeout(r, 40));
							running--;
							return [];
						},
					},
					embeddingClient: {
						async isAvailable() {
							return true;
						},
						async embedTexts() {
							return [];
						},
						async dispose() {},
					},
				},
			);

		await Promise.all([
			makeEmbedJob("1"),
			makeEmbedJob("2"),
			makeEmbedJob("3"),
			makeEmbedJob("4"),
		]);

		assert.equal(maxRunning, 2);
		assert.equal(g[poolKey]?.active ?? 0, 0);
		assert.equal(g[poolKey]?.queue.length ?? 0, 0);

		configureWorkerRequestAdmission(() => 8);
	});
});


describe("chapter materialization contract (2026-12-13)", () => {
	const chapter: NaturalChapter = {
		chapterId: "ch_pacing_contract",
		courseId: "PHY1262",
		order: 1,
		title: "Kinematics of Simple Harmonic Motion",
		targetDate: "2026-12-20",
		materializationStatus: "queued",
		nodeIds: [],
		keyPoints: ["振幅与周期", "角频率与相位", "速度与加速度"],
	};

	it("asks for 4-7 cohesive nodes wired by a non-empty acyclic chain set", () => {
		assert.match(CHAPTER_EXTRACTOR_SYSTEM_PROMPT, /4 to 7 cohesive core concept nodes/);
		assert.match(CHAPTER_EXTRACTOR_SYSTEM_PROMPT, /Merge tightly related definitions/);
		assert.match(CHAPTER_EXTRACTOR_SYSTEM_PROMPT, /acyclic DAG/);
		assert.match(CHAPTER_EXTRACTOR_SYSTEM_PROMPT, /never a full statement/);
		assert.match(CHAPTER_EXTRACTOR_SYSTEM_PROMPT, /surfaceTerms with lang "zh"/);

		const prompt = buildChapterExtractionPrompt({
			chapter,
			sourceText: "Amplitude, angular frequency, period and phase describe the motion.",
			existingCandidates: [],
			searchQueries: [],
		});
		assert.match(prompt, /Key points:/);
		assert.ok(prompt.includes("- 振幅与周期"));
		assert.ok(prompt.includes('"chains":[{"premises":["p1"],"conclusion":"p2"}]'));
		assert.equal(prompt.includes('"chains":[]'), false);
	});

	it("the deterministic fallback writes a polarity token, not the statement", async () => {
		const extract = buildDeterministicChapterExtractor(chapter);
		const proposal = await extract({
			chapter,
			sourceText: "Amplitude is the maximum displacement from equilibrium.\nAngular frequency sets the oscillation rate.",
			existingCandidates: [],
			searchQueries: [],
		});
		assert.ok(proposal.nodes.length >= 2);
		for (const node of proposal.nodes) {
			assert.equal(node.corePolarity, "positive");
			assert.notEqual(node.corePolarity, node.statement);
		}
	});
});
