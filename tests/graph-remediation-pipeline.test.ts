import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import type { NaturalChapter } from "../src/core/contracts/curriculum.ts";
import type { KliType, ScopedGraphNode } from "../src/core/contracts/hypergraph.ts";
import type { GraphNode } from "../src/core/contracts/graph.ts";
import {
	dtudyFillExactAuditLinks,
	dtudyPersistStructuredMetadata,
	type ExtractionScope,
	type StructuredSessionFindings,
} from "../src/agent/subagents/dtudy-extraction.ts";
import { materializeNaturalChapter } from "../src/agent/consolidation/chapter-materialize.ts";
import {
	buildConsolidationPrompt,
	discoverCrossCourseCandidates,
	discoverWithinCourseDuplicateCandidates,
	parseConsolidationProposalOutput,
} from "../src/agent/consolidation/night-consolidate.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-graph-remed-pipe-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_DATA, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { createDerivedIndex } = await import("../src/store/derived-index/index.ts");
const { stores, withLedgerWriteLock } = await import("../src/server/stores.ts");

const derivedIndex = createDerivedIndex({
	indexDir: path.join(TMP_DATA, "idx"),
	derivedSqlite: path.join(TMP_DATA, "idx", "derived.sqlite"),
	forceLevel: 3,
});

function makeScopedNode(
	id: string,
	overrides: Partial<ScopedGraphNode> = {},
): ScopedGraphNode {
	return {
		id,
		canonicalKey: `key_${id}`,
		name: `Node ${id}`,
		statement: `Concise statement for ${id}.`,
		courseIds: ["phys101"],
		nodeRole: "concept",
		bearer: { kind: "abstract_formal", entity: "vector_field" },
		regime: [],
		corePolarity: "positive",
		kliType: "principle",
		repTags: [],
		surfaceTerms: [],
		aliases: [],
		provenance: [{ chatId: "chat_1", messageId: "m1" }],
		createdAt: "2026-12-01T00:00:00.000Z",
		enrichmentStatus: "complete",
		...overrides,
	};
}

function makeChapter(overrides: Partial<NaturalChapter> = {}): NaturalChapter {
	return {
		chapterId: "ch_vec_calc",
		courseId: "phys101",
		title: "Vector Calculus Foundations",
		order: 1,
		materializationStatus: "skeleton",
		nodeIds: [],
		...overrides,
	};
}

function clearLedgers(): void {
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
}

beforeEach(() => {
	clearLedgers();
});

after(async () => {
	await derivedIndex.close();
	await stores.derivedIndex.close();
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("dtudyFillExactAuditLinks", () => {
	it("fills exact normalized name and canonicalKey matches in course-bound scope, preferring concept over supporting", () => {
		stores.graphStore.appendScopedNode(
			makeScopedNode("n_supp_gauss", {
				canonicalKey: "gauss_law",
				name: "Gauss's Law",
				nodeRole: "supporting",
				courseIds: ["phys101"],
			}),
		);
		stores.graphStore.appendScopedNode(
			makeScopedNode("n_concept_gauss", {
				canonicalKey: "gauss_law",
				name: "Gauss's Law",
				nodeRole: "concept",
				courseIds: ["phys101"],
			}),
		);
		stores.graphStore.appendScopedNode(
			makeScopedNode("n_curl_only", {
				canonicalKey: "stokes_curl_theorem",
				name: "Stokes Theorem",
				nodeRole: "supporting",
				courseIds: ["phys101"],
			}),
		);
		stores.graphStore.appendScopedNode(
			makeScopedNode("n_out_of_scope", {
				canonicalKey: "faraday_law",
				name: "Faraday's Law",
				nodeRole: "concept",
				courseIds: ["ee201"],
			}),
		);
		stores.graphStore.appendScopedNode(
			makeScopedNode("n_retired", {
				canonicalKey: "ampere_law",
				name: "Ampere's Law",
				nodeRole: "concept",
				courseIds: ["phys101"],
			}),
		);
		stores.graphStore.appendTombstone({
			id: "tb_retire_ampere",
			kind: "merge_into",
			fromIds: ["n_retired"],
			toId: "n_concept_gauss",
			reason: "test retirement",
			createdAt: "2026-12-01T00:00:00.000Z",
		});
		// Ambiguous double concept match should NOT be auto-linked.
		stores.graphStore.appendScopedNode(
			makeScopedNode("n_amb_1", {
				canonicalKey: "flux_density",
				name: "Flux Density",
				nodeRole: "concept",
				courseIds: ["phys101"],
			}),
		);
		stores.graphStore.appendScopedNode(
			makeScopedNode("n_amb_2", {
				canonicalKey: "flux_density",
				name: "Flux Density",
				nodeRole: "concept",
				courseIds: ["phys101"],
			}),
		);

		const findings: StructuredSessionFindings = {
			propositions: [
				{ id: "p1", name: "Gauss's  law!", statement: "Flux equals enclosed charge / eps0.", aliases: [] },
				{ id: "p2", name: "Curl Relation", canonicalKey: "stokes_curl_theorem", statement: "Surface curl equals line integral.", aliases: [] },
				{ id: "p3", name: "Faraday's Law", statement: "Out of scope node.", aliases: [] },
				{ id: "p4", name: "Ampere's Law", statement: "Retired node.", aliases: [] },
				{ id: "p5", name: "Flux Density", statement: "Ambiguous concept match.", aliases: [] },
				{ id: "p6", name: "Gauss's Law", statement: "Already linked by auditor.", aliases: [] },
			],
			chains: [],
		};

		const courseScope: ExtractionScope = {
			isCourseBound: true,
			courseIds: ["phys101"],
			allowedNodeIds: new Set([
				"n_supp_gauss",
				"n_concept_gauss",
				"n_curl_only",
				"n_retired",
				"n_amb_1",
				"n_amb_2",
			]),
		};

		const verdicts = dtudyFillExactAuditLinks(
			findings,
			{ links: [{ id: "p6", linkTo: "n_supp_gauss" }] },
			stores.graphStore,
			courseScope,
		);

		assert.deepEqual(verdicts.links, [
			{ id: "p6", linkTo: "n_supp_gauss" },
			{ id: "p1", linkTo: "n_concept_gauss" },
			{ id: "p2", linkTo: "n_curl_only" },
		]);
	});

	it("skips non-course-bound scopes unchanged", () => {
		stores.graphStore.appendScopedNode(
			makeScopedNode("n_free", {
				canonicalKey: "chain_rule",
				name: "Chain Rule",
				nodeRole: "concept",
			}),
		);
		const findings: StructuredSessionFindings = {
			propositions: [
				{ id: "p1", name: "Chain Rule", statement: "Derivative of composition.", aliases: [] },
			],
			chains: [],
		};
		const inputVerdicts = { links: [] };
		const out = dtudyFillExactAuditLinks(findings, inputVerdicts, stores.graphStore, {
			isCourseBound: false,
			courseIds: [],
			allowedNodeIds: null,
		});
		assert.deepEqual(out, inputVerdicts);
	});
});

describe("dtudyPersistStructuredMetadata", () => {
	it("normalizes kliType, infers bearer.kind, prevents paragraph statements in aliases, and normalizes repTags", () => {
		const prevNode = makeScopedNode("n_mutex", {
			canonicalKey: "posix_mutex",
			name: "POSIX Mutex",
			statement: "A POSIX mutex enforces mutual exclusion.",
			bearer: { kind: "other", entity: "posix_mutex" },
			kliType: "principle",
			aliases: [],
			repTags: ["Verbal"],
			courseIds: ["os101"],
		});
		stores.graphStore.appendScopedNode(prevNode);
		const beforeNodes = stores.graphStore.readNodes();

		const paragraphStatement =
			"A POSIX mutex prevents concurrent threads from entering the critical section at the same time. This second sentence explains why lock ordering prevents deadlocks in systems code.";
		const longAlias = "x".repeat(95);
		const appendedUpdate: GraphNode = {
			id: "n_mutex",
			name: "Mutual Exclusion Lock",
			statement: paragraphStatement,
			aliases: [longAlias, "mutex lock"],
			provenance: [{ chatId: "chat_2", messageId: "m2" }],
			createdAt: "2026-12-02T00:00:00.000Z",
		};
		const appendedNew: GraphNode = {
			id: "n_mosfet",
			name: "MOSFET Saturation",
			statement: "In saturation, drain current is nearly independent of Vds.",
			aliases: [paragraphStatement, "sat mode"],
			provenance: [{ chatId: "chat_2", messageId: "m3" }],
			createdAt: "2026-12-02T00:00:00.000Z",
		};
		stores.graphStore.appendNode(appendedUpdate);
		stores.graphStore.appendNode(appendedNew);

		const findings: StructuredSessionFindings = {
			propositions: [
				{
					id: "p1",
					name: appendedUpdate.name,
					statement: appendedUpdate.statement,
					aliases: appendedUpdate.aliases,
					repTags: ["Code Snippet", "verbal", "code_snippet"],
				},
				{
					id: "p2",
					name: appendedNew.name,
					statement: appendedNew.statement,
					aliases: appendedNew.aliases,
					bearerEntity: "mosfet",
					kliType: "law" as KliType,
					repTags: ["Symbolic", "Graphical Curve"],
				},
			],
			chains: [],
		};

		dtudyPersistStructuredMetadata(stores.graphStore, findings, beforeNodes, {
			isCourseBound: true,
			courseIds: ["os101"],
			allowedNodeIds: null,
		});

		const rows = stores.graphStore.readScopedNodes();
		const updatedRow = rows[1]!;
		const createdRow = rows[2]!;

		assert.equal(updatedRow.bearer.kind, "software_system");
		assert.deepEqual(updatedRow.repTags, ["verbal", "code_snippet"]);
		assert.equal(updatedRow.aliases.includes(paragraphStatement), false);
		assert.equal(updatedRow.aliases.includes(longAlias), false);
		assert.ok(updatedRow.aliases.includes("mutex lock"));
		assert.ok(updatedRow.aliases.includes("Mutual Exclusion Lock"));

		assert.equal(createdRow.bearer.kind, "physical_device");
		assert.equal(createdRow.bearer.entity, "mosfet");
		assert.equal(createdRow.kliType, "principle");
		assert.deepEqual(createdRow.repTags, ["symbolic", "graphical_curve"]);
		assert.deepEqual(createdRow.aliases, ["sat mode"]);
	});
});

describe("materializeNaturalChapter", () => {
	it("promotes supporting -> concept, normalizes metadata, deduplicates chains, and rejects cycles", async () => {
		const existingSupport = makeScopedNode("n_grad", {
			canonicalKey: "gradient_operator",
			name: "Gradient",
			statement: "The gradient gives the direction of steepest ascent.",
			courseIds: ["phys101"],
			nodeRole: "supporting",
			bearer: { kind: "other", entity: "scalar_field" },
			kliType: "definition" as KliType,
			aliases: [],
		});
		const existingTarget = makeScopedNode("n_pot", {
			canonicalKey: "scalar_potential",
			name: "Scalar Potential",
			statement: "A conservative field is the negative gradient of a scalar potential.",
			courseIds: ["phys101"],
			nodeRole: "concept",
			bearer: { kind: "abstract_formal", entity: "scalar_potential" },
		});
		stores.graphStore.appendScopedNode(existingSupport);
		stores.graphStore.appendScopedNode(existingTarget);
		stores.graphStore.appendChain({
			id: "arg_existing",
			premises: ["n_grad"],
			conclusion: "n_pot",
			provenance: [{ chatId: "chat_seed", messageId: "m1" }],
			createdAt: "2026-12-01T00:00:00.000Z",
		});

		const chapter = makeChapter();
		stores.curriculumStore.writeCourses({
			courses: [
				{
					courseId: "phys101",
					title: "Physics 101",
					memoryPoolId: "formal_derivation",
					lifecycle: "active",
					prerequisiteCourseIds: [],
					assessmentProfile: { formats: ["exam"] },
					targetRetentionBand: [0.82, 0.92],
				},
			],
			chapters: [chapter],
			milestones: [],
			deferredNodeIdsByCourse: {},
		});

		await derivedIndex.rebuildAll({
			nodes: [
				{
					id: existingSupport.id,
					name: existingSupport.name,
					statement: existingSupport.statement,
					aliases: [],
					courseIds: existingSupport.courseIds,
					canonicalKey: existingSupport.canonicalKey,
					bearerEntity: existingSupport.bearer.entity,
					regime: [],
					retired: false,
				},
			],
			nodeStates: [],
		});

		const result = await materializeNaturalChapter(
			{
				hypergraphStore: stores.graphStore,
				curriculumStore: stores.curriculumStore,
				derivedIndex,
				writeLock: withLedgerWriteLock,
				extractFn: async () => ({
					nodes: [
						{
							localId: "p_grad",
							linkToNodeId: "n_grad",
							canonicalKey: "gradient_operator",
							name: "Gradient",
							statement: "Gradient operator on a scalar field.",
							bearer: { kind: "other", entity: "scalar_field" },
							regime: [],
							corePolarity: "positive",
							kliType: "definition" as KliType,
							aliases: ["grad op", "First sentence. Second sentence pollutes aliases."],
						},
						{
							localId: "p_div",
							canonicalKey: "divergence_theorem",
							name: "Divergence Theorem",
							statement: "Closed surface flux equals volume integral of divergence.",
							bearer: { kind: "other", entity: "vector_field" },
							regime: [],
							corePolarity: "positive",
							kliType: "theorem" as KliType,
							aliases: ["Gauss divergence theorem", "x".repeat(100)],
						},
					],
					chains: [
						// Duplicate of existing n_grad -> n_pot
						{ premises: ["p_grad"], conclusion: "n_pot" },
						// Cycle against existing n_grad -> n_pot
						{ premises: ["n_pot"], conclusion: "p_grad" },
						// Valid new chain
						{ premises: ["n_pot"], conclusion: "p_div" },
						// Duplicate of the valid chain added above
						{ premises: ["n_pot", "n_pot"], conclusion: "p_div" },
						// Cycle against the newly accepted chain n_pot -> p_div
						{ premises: ["p_div"], conclusion: "n_grad" },
					],
				}),
			},
			chapter,
			"Gradient, scalar potential, and divergence theorem.",
		);

		assert.equal(result.materialized, true);
		assert.equal(result.addedNodeIds.length, 1);
		assert.deepEqual(result.linkedNodeIds, ["n_grad"]);
		assert.equal(result.addedChainIds.length, 1);

		const scopedRows = stores.graphStore.readScopedNodes();
		const promotedGrad = scopedRows.find(
			(n) => n.id === "n_grad" && n.nodeRole === "concept",
		);
		assert.ok(promotedGrad, "expected promoted concept row for n_grad");
		assert.equal(promotedGrad.bearer.kind, "abstract_formal");
		assert.equal(promotedGrad.kliType, "fact");
		assert.deepEqual(promotedGrad.aliases, ["grad op"]);

		const createdDiv = scopedRows.find((n) => n.id === result.addedNodeIds[0]);
		assert.ok(createdDiv);
		assert.equal(createdDiv.bearer.kind, "abstract_formal");
		assert.equal(createdDiv.kliType, "principle");
		assert.deepEqual(createdDiv.aliases, ["Gauss divergence theorem"]);

		const chains = stores.graphStore.readChains();
		assert.equal(chains.length, 2);
		assert.equal(chains[1]!.premises[0], "n_pot");
		assert.equal(chains[1]!.conclusion, createdDiv.id);
	});
});

describe("night consolidation discovery, prompt, and parser", () => {
	it("discovers within-course duplicates and orders supporting -> concept", () => {
		const c1 = makeScopedNode("n_concept_1", {
			canonicalKey: "gauss_flux_law",
			name: "Gauss Flux Law",
			nodeRole: "concept",
			courseIds: ["phys101"],
		});
		const s1 = makeScopedNode("n_supp_1", {
			canonicalKey: "gauss_flux_dup",
			name: "Gauss Flux Law!",
			nodeRole: "supporting",
			courseIds: ["phys101"],
		});
		const k1 = makeScopedNode("n_key_1", {
			canonicalKey: "harmonic_oscillator",
			name: "SHM Equation",
			nodeRole: "concept",
			courseIds: ["phys101"],
		});
		const k2 = makeScopedNode("n_key_2", {
			canonicalKey: "harmonic_oscillator",
			name: "Simple Harmonic Motion",
			nodeRole: "concept",
			courseIds: ["phys101"],
		});
		const j1 = makeScopedNode("n_jac_1", {
			canonicalKey: "maxwell_ampere_law",
			name: "Maxwell Ampere Displacement Current",
			nodeRole: "concept",
			courseIds: ["phys101"],
		});
		const j2 = makeScopedNode("n_jac_2", {
			canonicalKey: "maxwell_ampere_current",
			name: "Maxwell Ampere Displacement Current",
			nodeRole: "supporting",
			courseIds: ["phys101"],
		});
		const otherCourse = makeScopedNode("n_other_course", {
			canonicalKey: "harmonic_oscillator",
			name: "Gauss Flux Law",
			nodeRole: "concept",
			courseIds: ["ee201"],
		});

		const dupes = discoverWithinCourseDuplicateCandidates([
			c1,
			s1,
			k1,
			k2,
			j1,
			j2,
			otherCourse,
		]);

		const namePair = dupes.find(
			(d) =>
				(d.nodeAId === "n_supp_1" && d.nodeBId === "n_concept_1") ||
				(d.nodeAId === "n_concept_1" && d.nodeBId === "n_supp_1"),
		);
		assert.ok(namePair);
		assert.equal(namePair.nodeAId, "n_supp_1");
		assert.equal(namePair.nodeBId, "n_concept_1");
		assert.equal(namePair.score, 1.0);

		const keyPair = dupes.find(
			(d) =>
				(d.nodeAId === "n_key_1" && d.nodeBId === "n_key_2") ||
				(d.nodeAId === "n_key_2" && d.nodeBId === "n_key_1"),
		);
		assert.ok(keyPair);
		assert.equal(keyPair.score, 0.95);

		// Descending score ordering.
		for (let i = 1; i < dupes.length; i++) {
			assert.ok(dupes[i - 1]!.score >= dupes[i]!.score);
		}
		// Never emits cross-course pairs.
		assert.equal(
			dupes.some((d) => d.nodeAId === "n_other_course" || d.nodeBId === "n_other_course"),
			false,
		);
	});

	it("discovers cross-course PHY/EE shared vector-calculus terminology as refines", () => {
		const phys = makeScopedNode("n_phys_div", {
			courseIds: ["phys101"],
			name: "Electric Flux Divergence",
			canonicalKey: "electric_flux_divergence",
			statement: "Gauss law relates electric flux to enclosed charge via divergence.",
			bearer: { kind: "abstract_formal", entity: "electric_field" },
		});
		const ee = makeScopedNode("n_ee_div", {
			courseIds: ["ee201"],
			name: "Magnetic Vector Helmholtz Formulation",
			canonicalKey: "magnetic_helmholtz_formulation",
			statement: "In a source-free cavity the wave equation yields divergence and flux relations.",
			bearer: { kind: "physical_device", entity: "waveguide" },
		});

		const candidates = discoverCrossCourseCandidates([phys, ee], []);
		const refines = candidates.find((c) => c.suggestedKind === "refines");
		assert.ok(refines, "expected a refines candidate for shared math/physics terminology");
		assert.ok(refines.sharedTerms.includes("divergence"));
		assert.ok(refines.sharedTerms.includes("flux"));
	});

	it("drops unrelated same-polarity cross-course explosion and ranks vector matches first", () => {
		const a = makeScopedNode("n_phys_vec", {
			name: "Gauss Law for Magnetism",
			courseIds: ["PHYS101"],
			statement: "Closed surface magnetic flux is zero.",
		});
		const b = makeScopedNode("n_math_vec", {
			name: "Hypothesis Test Errors and Power",
			courseIds: ["MATH201"],
			statement: "Defined test with positive rule.",
		});
		const c = makeScopedNode("n_ee_vec", {
			name: "Solenoidal Field Definition",
			courseIds: ["ECE201"],
			statement: "Zero closed-surface flux field.",
		});
		const vectors: Record<string, Float32Array> = {
			n_phys_vec: new Float32Array([1, 0, 0]),
			n_ee_vec: new Float32Array([0.95, 0.31, 0]),
			n_math_vec: new Float32Array([0, 0, 1]),
		};
		const candidates = discoverCrossCourseCandidates([a, b, c], [], vectors);
		assert.equal(
			candidates.some(
				(cand) =>
					(cand.fromNodeId === "n_phys_vec" && cand.toNodeId === "n_math_vec") ||
					(cand.fromNodeId === "n_math_vec" && cand.toNodeId === "n_phys_vec"),
			),
			false,
		);
		assert.ok(candidates.length >= 1);
		assert.deepEqual(
			[candidates[0]!.fromNodeId, candidates[0]!.toNodeId].sort(),
			["n_ee_vec", "n_phys_vec"],
		);
	});

	it("detects high-cosine within-course supporting->concept duplicates", () => {
		const concept = makeScopedNode("n_concept_vec", {
			name: "Charged Disk Field",
			courseIds: ["PHYS101"],
			nodeRole: "concept",
		});
		const supporting = makeScopedNode("n_support_vec", {
			name: "Axial Disk Limits",
			courseIds: ["PHYS101"],
			nodeRole: "supporting",
		});
		const vectors: Record<string, Float32Array> = {
			n_concept_vec: new Float32Array([1, 0, 0]),
			n_support_vec: new Float32Array([0.92, 0.39, 0]),
		};
		const dups = discoverWithinCourseDuplicateCandidates([concept, supporting], vectors);
		assert.equal(dups.length, 1);
		assert.equal(dups[0]!.nodeAId, "n_support_vec");
		assert.equal(dups[0]!.nodeBId, "n_concept_vec");
		assert.ok(dups[0]!.score >= 0.9);
	});

	it("bounds consolidation prompt sections and parses valid/fenced/malformed outputs safely", () => {
		const activeNodes = Array.from({ length: 40 }, (_, i) =>
			makeScopedNode(`n_${i}`, { courseIds: [i % 2 === 0 ? "phys101" : "ee201"] }),
		);
		const crossCourseCandidates = Array.from({ length: 35 }, (_, i) => ({
			suggestedKind: "refines" as const,
			fromNodeId: `n_${i}`,
			toNodeId: `n_${(i + 1) % 40}`,
			sharedTerms: ["flux"],
			reason: "shared term",
		}));
		const withinCourseDuplicateCandidates = Array.from({ length: 25 }, (_, i) => ({
			courseId: "phys101",
			nodeAId: `n_${i}`,
			nodeBId: `n_${(i + 2) % 40}`,
			reason: "exact name",
			score: 1.0,
		}));
		const pendingEnrichmentNodes = activeNodes.slice(0, 25);

		const { systemPrompt, prompt } = buildConsolidationPrompt({
			activeNodes,
			resolvedChains: [],
			cliques: [],
			existingCrossEdges: [],
			crossCourseCandidates,
			withinCourseDuplicateCandidates,
			pendingEnrichmentNodes,
		});
		assert.match(systemPrompt, /separatingFeature/);
		assert.match(systemPrompt, /abstract_formal/);
		assert.match(systemPrompt, /Never merge distinct definitions with derived theorems/i);

		// Confirm bounded counts in rendered prompt JSON arrays.
		const crossSection = prompt.match(/Cross-course relation candidates \(top 30\):\n([\s\S]*?)\n\nWithin-course/);
		const dupSection = prompt.match(/Within-course duplicate candidates \(top 20;[^)]*\):\n([\s\S]*?)\n\nPending enrichment/);
		const pendingSection = prompt.match(/Pending enrichment nodes \(top 20\):\n([\s\S]*?)\n\nReturn strict JSON/);
		assert.equal(JSON.parse(crossSection![1]!).length, 30);
		assert.equal(JSON.parse(dupSection![1]!).length, 20);
		assert.equal(JSON.parse(pendingSection![1]!).length, 20);

		const fenced = [
			"```json",
			JSON.stringify({
				crossEdges: [
					{ kind: "refines", fromNodeId: "n_0", toNodeId: "n_1" },
					// Missing separatingFeature -> dropped
					{ kind: "homonym_conflict", fromNodeId: "n_2", toNodeId: "n_3" },
					{
						kind: "confusable_with",
						fromNodeId: "n_4",
						toNodeId: "n_5",
						separatingFeature: "Different carrier domain",
					},
				],
				tombstones: [
					{ kind: "merge_into", fromIds: ["n_6"], toId: "n_7", reason: "Exact duplicate" },
				],
				enrichedNodes: [
					{
						id: "n_8",
						name: "Gradient",
						statement: "Steepest ascent direction.",
						bearer: { kind: "other", entity: "scalar_field" },
						kliType: "definition",
						aliases: ["grad", "A. B."],
					},
				],
			}),
			"```",
		].join("\n");

		const parsed = parseConsolidationProposalOutput(fenced);
		assert.equal(parsed.crossEdges?.length, 2);
		assert.equal(parsed.tombstones?.length, 1);
		assert.equal(parsed.enrichedNodes?.length, 1);
		assert.equal(parsed.enrichedNodes![0]!.kliType, "fact");
		assert.equal(parsed.enrichedNodes![0]!.bearer.kind, "abstract_formal");
		assert.deepEqual(parsed.enrichedNodes![0]!.aliases, ["grad"]);

		assert.deepEqual(parseConsolidationProposalOutput("not valid json {{{"), {});
		assert.deepEqual(parseConsolidationProposalOutput("[]"), {});
	});
});

describe("DerivedIndex.rebuildAll vector preservation", () => {
	it("preserves surviving vectors when vectors is undefined, prunes removed IDs, and clears when vectors is []", async () => {
		for (const forceLevel of [1, 2, 3] as const) {
			const idxDir = path.join(TMP_DATA, `vec-preserve-lvl-${forceLevel}`);
			const idx = createDerivedIndex({
				indexDir: idxDir,
				derivedSqlite: path.join(idxDir, "derived.sqlite"),
				forceLevel,
			});
			try {
				await idx.rebuildAll({
					nodes: [
						{ id: "n_keep", name: "Keep", statement: "Keep me.", aliases: [], courseIds: ["phys101"] },
						{ id: "n_drop", name: "Drop", statement: "Drop me.", aliases: [], courseIds: ["phys101"] },
					],
					passages: [
						{ id: "p_keep", courseId: "phys101", text: "Keep passage." },
						{ id: "p_drop", courseId: "phys101", text: "Drop passage." },
					],
					nodeStates: [],
					vectors: [
						{ targetKind: "node", id: "n_keep", model: "m1", textHash: "h1", vector: [1, 0, 0] },
						{ targetKind: "node", id: "n_drop", model: "m1", textHash: "h2", vector: [0, 1, 0] },
						{ targetKind: "passage", id: "p_keep", model: "m1", textHash: "hp1", vector: [0, 0, 1] },
						{ targetKind: "passage", id: "p_drop", model: "m1", textHash: "hp2", vector: [1, 1, 0] },
					],
				});

				const statusPreserve = await idx.rebuildAll({
					nodes: [
						{ id: "n_keep", name: "Keep", statement: "Keep me updated.", aliases: [], courseIds: ["phys101"] },
					],
					passages: [
						{ id: "p_keep", courseId: "phys101", text: "Keep passage updated." },
					],
					nodeStates: [],
				});
				assert.equal(statusPreserve.nodeVectorCount, 1);
				assert.equal(statusPreserve.passageVectorCount, 1);

				const missingAfterPreserve = await idx.getMissingVectorTargets("m1");
				assert.equal(missingAfterPreserve.length, 0);

				const statusClear = await idx.rebuildAll({
					nodes: [
						{ id: "n_keep", name: "Keep", statement: "Keep me updated.", aliases: [], courseIds: ["phys101"] },
					],
					passages: [
						{ id: "p_keep", courseId: "phys101", text: "Keep passage updated." },
					],
					nodeStates: [],
					vectors: [],
				});
				assert.equal(statusClear.nodeVectorCount, 0);
				assert.equal(statusClear.passageVectorCount, 0);
			} finally {
				await idx.close();
			}
		}
	});
});
