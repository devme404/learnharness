import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CourseScope, Milestone } from "../src/core/contracts/curriculum.ts";
import type { GraphChain, GraphNode, SessionCheckpoint, CoverageEntry, NotesSource, Position } from "../src/core/contracts.ts";
import type { ChatStore, GraphStore } from "../src/core/ports.ts";
import { mergeFindings } from "../src/core/graph.ts";
import {
	inferBearerKind,
	normalizeCorePolarityToken,
	normalizeKliType,
	sanitizeAliases,
	wouldIntroduceCycle,
} from "../src/core/hypergraph/index.ts";
import { simulateHorizonFeasibility } from "../src/core/scheduler/mpc-triage.ts";
import type { SchedulableNode, TimeSlot } from "../src/core/scheduler/daily-queue.ts";

function memoryGraphStore(): GraphStore {
	let nodes: GraphNode[] = [];
	let chains: GraphChain[] = [];
	let checkpoints: SessionCheckpoint[] = [];
	let coverage: CoverageEntry[] = [];
	let sources: NotesSource[] = [];
	let positions: Record<string, Position> = {};

	return {
		appendNode: (n) => {
			nodes.push(n);
		},
		readNodes: () => [...nodes],
		appendChain: (c) => {
			chains.push(c);
		},
		readChains: () => [...chains],
		appendCheckpoint: (cp) => {
			checkpoints.push(cp);
		},
		readCheckpoints: () => [...checkpoints],
		appendCoverage: (e) => {
			coverage.push(e);
		},
		readCoverage: () => [...coverage],
		upsertSource: (s) => {
			const idx = sources.findIndex((x) => x.id === s.id);
			if (idx >= 0) sources[idx] = s;
			else sources.push(s);
		},
		readSources: () => [...sources],
		deleteSources: (ids) => {
			const before = sources.length;
			sources = sources.filter((s) => !ids.has(s.id));
			return before - sources.length;
		},
		appendSourceUsage: () => {},
		readPositions: () => ({ ...positions }),
		writePositions: (p) => {
			positions = { ...p };
		},
		rewriteLedgers: (next) => {
			if (next.nodes !== undefined) nodes = [...next.nodes];
			if (next.chains !== undefined) chains = [...next.chains];
			if (next.checkpoints !== undefined) checkpoints = [...next.checkpoints];
			if (next.coverage !== undefined) coverage = [...next.coverage];
		},
	};
}

const dummyChatStore = {} as ChatStore;

describe("hypergraph normalize helpers", () => {
	it("normalizeKliType maps canonical types, LLM variants, and falls back to principle", () => {
		assert.equal(normalizeKliType("fact"), "fact");
		assert.equal(normalizeKliType("procedure"), "procedure");
		assert.equal(normalizeKliType("principle"), "principle");
		assert.equal(normalizeKliType("strategy"), "strategy");

		for (const v of [
			"definition",
			"concept",
			"property",
			"classification",
			"phenomenon",
			"distinction",
			"representation",
			"condition",
			"identity",
			" Definition ",
		]) {
			assert.equal(normalizeKliType(v), "fact", `expected ${v} -> fact`);
		}

		for (const v of ["method", "derivation", "process", "calculation-rule", "calculation rule", "application"]) {
			assert.equal(normalizeKliType(v), "procedure", `expected ${v} -> procedure`);
		}

		for (const v of ["law", "theorem", "formula", "model", "rule", "relation", "relationship", "criterion", "mechanism"]) {
			assert.equal(normalizeKliType(v), "principle", `expected ${v} -> principle`);
		}

		assert.equal(normalizeKliType("unknown_kind"), "principle");
		assert.equal(normalizeKliType(""), "principle");
		assert.equal(normalizeKliType(undefined), "principle");
		assert.equal(normalizeKliType(42), "principle");
	});

	it("inferBearerKind preserves explicit non-other kinds and classifies entities with token boundaries", () => {
		assert.equal(inferBearerKind("random_thing", "biological_system"), "biological_system");
		assert.equal(inferBearerKind("parallel_plate_capacitor", "other"), "physical_device");
		assert.equal(inferBearerKind("plane_conductor"), "physical_device");
		assert.equal(inferBearerKind("wave_plate"), "physical_device");
		assert.equal(inferBearerKind("mosfet"), "physical_device");
		assert.equal(inferBearerKind("charged_ring"), "physical_device");

		assert.equal(inferBearerKind("posix_mutex"), "software_system");
		assert.equal(inferBearerKind("memory_allocator"), "software_system");
		assert.equal(inferBearerKind("tcp_socket"), "software_system");
		assert.equal(inferBearerKind("linux_kernel"), "software_system");
		assert.equal(inferBearerKind("gaussian_kernel"), "abstract_formal");

		assert.equal(inferBearerKind("synapse"), "biological_system");
		assert.equal(inferBearerKind("cell_membrane"), "biological_system");

		assert.equal(inferBearerKind("market_equilibrium"), "social_economic_entity");
		assert.equal(inferBearerKind("option_price"), "social_economic_entity");

		assert.equal(inferBearerKind("random_variable"), "abstract_formal");
		assert.equal(inferBearerKind("confidence_interval"), "abstract_formal");
		assert.equal(inferBearerKind("cauchy_integral"), "abstract_formal");
		assert.equal(inferBearerKind("faraday_law"), "abstract_formal");

		// Token boundary safety: short tokens must not match substrings.
		assert.equal(inferBearerKind("offset"), "other");
		assert.equal(inferBearerKind("flaw"), "other");
		assert.equal(inferBearerKind("chi_squared"), "abstract_formal");
		assert.equal(inferBearerKind("unknown"), "other");
		assert.equal(inferBearerKind(""), "other");
	});

	it("sanitizeAliases drops long strings, newlines, and multi-sentence prose while deduplicating", () => {
		const longAlias = "a".repeat(81);
		const exactLimit = "b".repeat(80);
		const out = sanitizeAliases([
			"  Gauss's Law  ",
			"高斯定律",
			"∇·E = ρ/ε₀",
			"Gauss's Law",
			"",
			"   ",
			longAlias,
			exactLimit,
			"line one\nline two",
			"line one\rline two",
			"First sentence. Second sentence.",
			"第一句。 第二句",
		]);
		assert.deepEqual(out, ["Gauss's Law", "高斯定律", "∇·E = ρ/ε₀", exactLimit]);
		assert.deepEqual(sanitizeAliases(["123456", "12345"], 5), ["12345"]);
	});

	it("normalizeCorePolarityToken returns canonical short tokens or neutral", () => {
		assert.equal(normalizeCorePolarityToken("POSITIVE"), "positive");
		assert.equal(normalizeCorePolarityToken("Negative"), "negative");
		assert.equal(normalizeCorePolarityToken("neutral"), "neutral");
		assert.equal(normalizeCorePolarityToken("Monotone Increasing"), "monotone_increasing");
		assert.equal(normalizeCorePolarityToken("This is a sentence."), "neutral");
		assert.equal(normalizeCorePolarityToken("x".repeat(33)), "neutral");
		assert.equal(normalizeCorePolarityToken(""), "neutral");
		assert.equal(normalizeCorePolarityToken(null), "neutral");
	});
});

describe("wouldIntroduceCycle and mergeFindings cycle guard", () => {
	it("detects self-loops, direct 2-cycles, and transitive 3-cycles while allowing DAG edges", () => {
		assert.equal(wouldIntroduceCycle([], { premises: ["a"], conclusion: "a" }), true);
		assert.equal(wouldIntroduceCycle([], { premises: ["a"], conclusion: "b" }), false);

		const existing = [
			{ premises: ["a"], conclusion: "b" },
			{ premises: ["b"], conclusion: "c" },
		];
		// Direct 2-cycle: b -> a
		assert.equal(wouldIntroduceCycle(existing, { premises: ["b"], conclusion: "a" }), true);
		// Transitive 3-cycle: c -> a
		assert.equal(wouldIntroduceCycle(existing, { premises: ["c"], conclusion: "a" }), true);
		// Valid diamond edge: a -> c
		assert.equal(wouldIntroduceCycle(existing, { premises: ["a"], conclusion: "c" }), false);
		// Valid extension: c -> d
		assert.equal(wouldIntroduceCycle(existing, { premises: ["c"], conclusion: "d" }), false);
	});

	it("mergeFindings skips chains that would introduce a cycle", () => {
		const graphStore = memoryGraphStore();
		const deps = { chatStore: dummyChatStore, graphStore };

		const first = mergeFindings(
			"chat_1",
			{
				propositions: [
					{ id: "p1", name: "Node A", statement: "Statement A", aliases: [] },
					{ id: "p2", name: "Node B", statement: "Statement B", aliases: [] },
					{ id: "p3", name: "Node C", statement: "Statement C", aliases: [] },
				],
				chains: [
					{ premises: ["p1"], conclusion: "p2" },
					{ premises: ["p2"], conclusion: "p3" },
					// 3-cycle back to p1 — must be skipped.
					{ premises: ["p3"], conclusion: "p1" },
					// Direct 2-cycle back to p2 — must be skipped.
					{ premises: ["p3"], conclusion: "p2" },
					// Valid DAG diamond edge p1 -> p3 — must be accepted.
					{ premises: ["p1"], conclusion: "p3" },
				],
			},
			{ links: [] },
			deps,
			{ foldedAt: "2026-12-28T00:00:00.000Z" },
		);

		assert.equal(first.nodes, 3);
		assert.equal(first.chains, 3);
		const nodesByName = new Map(graphStore.readNodes().map((n) => [n.name, n.id]));
		const idA = nodesByName.get("Node A")!;
		const idB = nodesByName.get("Node B")!;
		const idC = nodesByName.get("Node C")!;
		const storedChains = graphStore.readChains();
		// Neither cycle edge (C -> A or C -> B) may enter the ledger.
		assert.equal(storedChains.some((c) => c.premises.includes(idC)), false);
		// mergeFindings assigns random n_<hex12> IDs and the same createdAt to all chains
		// in one call, so simplifyChains breaks ties between A->C and B->C by chain key.
		// Only when idB < idA is B->C ranked ahead of A->C so ancestry(B) covers A->C.
		if (idB < idA) {
			assert.equal(first.droppedChains, 1);
			assert.equal(storedChains.length, 2);
		} else {
			assert.equal(first.droppedChains, undefined);
			assert.equal(storedChains.length, 3);
		}
	});
});

describe("MPC triageProposal guards", () => {
	const NOW_MS = Date.parse("2026-12-16T08:00:00.000Z");

	const makeCourse = (): CourseScope => ({
		courseId: "c1",
		termId: "t1",
		title: "Test Course",
		memoryPoolId: "formal_derivation",
		lifecycle: "active",
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: ["exam"] },
		targetRetentionBand: [0.82, 0.92],
		dailyWeight: 1.0,
	});

	const makeNode = (id: string, name: string): SchedulableNode => ({
		id,
		name,
		statement: `${name} statement`,
		courseIds: ["c1"],
		nodeRole: "concept",
	});

	it("returns triageProposal: null when deficitMinutes === 0 even if a milestone is at risk", () => {
		const nodes = [makeNode("n1", "Concept 1")];
		const milestones: Milestone[] = [
			{
				milestoneId: "m1",
				courseId: "c1",
				title: "Soon Exam",
				kind: "exam",
				dueDate: "2026-12-17T00:00:00.000Z",
				chapterIds: [],
				nodeIds: ["n1"],
				targetRetention: 0.99,
			},
		];

		const sim = simulateHorizonFeasibility({
			nodes,
			chains: [],
			courses: [makeCourse()],
			milestones,
			dailyBudgetMinutes: 60,
			horizonDays: 14,
			nowMs: NOW_MS,
		});

		assert.equal(sim.deficitMinutes, 0);
		assert.equal(sim.triageProposal, null);
	});

	it("returns triageProposal: null when all days have confirmed empty slots (slotMinutes === 0)", () => {
		const nodes = [makeNode("n1", "Concept 1"), makeNode("n2", "Concept 2")];
		const milestones: Milestone[] = [
			{
				milestoneId: "m1",
				courseId: "c1",
				title: "Upcoming Exam",
				kind: "exam",
				dueDate: "2026-12-22T00:00:00.000Z",
				chapterIds: [],
				nodeIds: ["n1", "n2"],
				targetRetention: 0.85,
			},
		];

		const slotsByDate: Record<string, TimeSlot[]> = {};
		const start = new Date(NOW_MS);
		for (let d = 0; d < 14; d++) {
			const dt = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + d));
			slotsByDate[dt.toISOString().slice(0, 10)] = [];
		}

		const sim = simulateHorizonFeasibility({
			nodes,
			chains: [],
			courses: [makeCourse()],
			milestones,
			slotsByDate,
			horizonDays: 14,
			nowMs: NOW_MS,
		});

		assert.equal(sim.totalAvailableMinutes, 0);
		assert.ok(sim.deficitMinutes > 0);
		assert.ok(sim.dayBudgets.every((d) => d.slotsConfirmed === true && d.slotMinutes === 0));
		assert.equal(sim.triageProposal, null);
	});
});
