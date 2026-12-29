/**
 * Tests for Wave 5A-2:
 * - `composeInstructions(...)` across all 5 `AgentKind`s
 * - English-first extraction schemas and `ScopedGraphNode` metadata persistence
 *   for both legacy and structured propositions (session + notes doors).
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseStep, type ToolCall } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import type { AgentKind } from "../src/agent/teacher-agent.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-wave5-prompts-extraction-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_DATA, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { composeInstructions } = await import("../src/agent/teacher-agent.ts");
const { newGraphContextMessage } = await import("../src/core/native-messages.ts");
const { createExtractionPipeline, resolveSessionExtractionScope } = await import(
	"../src/agent/subagents/extraction.ts"
);
const { getGraph } = await import("../src/core/graph.ts");
const { projectHypergraphView } = await import("../src/core/hypergraph/projection.ts");
const { stores } = await import("../src/server/stores.ts");

function clearStores(): void {
	stores.graphStore.rewriteHypergraphLedgers({
		nodes: [],
		chains: [],
		coverage: [],
		checkpoints: [],
		crossEdges: [],
		tombstones: [],
	});
}

beforeEach(() => {
	clearStores();
});

after(async () => {
	await stores.derivedIndex.close();
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

function fauxEngine(steps: FauxResponseStep[]): PiEngine {
	const faux = createFauxCore({});
	faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

function submitModel(name: string, input: unknown): PiEngine {
	return fauxEngine([
		() =>
			fauxAssistantMessage(
				[fauxToolCall(name, input as ToolCall["arguments"], { id: `${name}-call` })],
				{ stopReason: "toolUse" },
			),
	]);
}

function teacherChat(title: string, passages: Array<{ id: string; text: string }>): string {
	const chat = stores.chatStore.createChat(title);
	const messages: LhMessage[] = [
		{ id: "u1", role: "user", content: `Teach me ${title}`, timestamp: Date.now() } as never,
	];
	for (let i = 0; i < passages.length; i++) {
		const p = passages[i]!;
		messages.push({
			id: p.id,
			role: "assistant",
			content: [{ type: "text", text: p.text }],
			api: "openai-completions",
			provider: "openrouter",
			model: "test",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			stopReason: "stop",
			timestamp: Date.now() + i + 1,
		} as never);
		if (i < passages.length - 1) {
			messages.push({
				id: `u_sep_${i}`,
				role: "user",
				content: "continue",
				timestamp: Date.now() + i + 100,
			} as never);
		}
	}
	stores.chatStore.saveMessages(chat.id, messages);
	return chat.id;
}

describe("composeInstructions across all 5 AgentKinds", () => {
	const allKinds: AgentKind[] = ["prober", "teacher", "practice", "code_defense", "free_explore"];

	it("composes non-empty instructions for every AgentKind", () => {
		for (const kind of allKinds) {
			const prompt = composeInstructions(kind);
			assert.equal(typeof prompt, "string");
			assert.ok(prompt.trim().length > 100, `${kind} prompt should be non-trivial`);
		}
	});

	it("prober includes Adaptive DAG-CAT Probing doctrine", () => {
		const prompt = composeInstructions("prober");
		assert.match(prompt, /## Adaptive DAG-CAT Probing/);
		assert.match(prompt, /\[DAG-CAT Probe Hint\]/);
		assert.match(prompt, /frontier prerequisite edges/i);
		assert.match(prompt, /`regime`/);
		assert.match(prompt, /`probe_done`/);
	});

	it("teacher includes Cross-Course Anchors, Regimes & Diagrams doctrine", () => {
		const prompt = composeInstructions("teacher");
		assert.match(prompt, /## Cross-Course Anchors, Regimes & Diagrams/);
		assert.match(prompt, /`query_learner_anchors`/);
		assert.match(prompt, /`query_misconception_history`/);
		assert.match(prompt, /`regime`/);
		assert.match(prompt, /`tikz`/);
		assert.match(prompt, /`circuitikz`/);
		assert.match(prompt, /`pgfplots`/);
	});

	it("practice includes Structured Assessment Fields & Lab Execution doctrine", () => {
		const prompt = composeInstructions("practice");
		assert.match(prompt, /## Structured Assessment Fields & Lab Execution/);
		assert.match(prompt, /\[Assessment Allocation Hint\]/);
		for (const field of [
			"questionKind",
			"targetChainId",
			"decisionNodes",
			"regimeCheckIds",
			"essentialClaims",
			"forbiddenConflations",
			"parsonsItems",
			"nodeAttributions",
			"auditPerEssentialClaim",
			"regimeChecked",
			"codeErrorPatterns",
			"exactQuote",
			"run_lab_probe",
		]) {
			assert.ok(prompt.includes(field), `practice prompt should mention ${field}`);
		}
		assert.match(prompt, /explicit unique non-negative integer `orderIndex`/);
		assert.match(prompt, /shuffled order — never the solution order/);
		assert.match(prompt, /at least 2 non-distractor steps/);
	});

	it("sidecar roles keep role-specific instructions isolated from phase-specific appendices", () => {
		const codeDefense = composeInstructions("code_defense");
		assert.match(codeDefense, /# Code Defense/);
		assert.match(codeDefense, /promote_session_candidates/);
		assert.doesNotMatch(codeDefense, /## Adaptive DAG-CAT Probing/);
		assert.doesNotMatch(codeDefense, /## Cross-Course Anchors, Regimes & Diagrams/);
		assert.doesNotMatch(codeDefense, /## Structured Assessment Fields & Lab Execution/);

		const freeExplore = composeInstructions("free_explore");
		assert.match(freeExplore, /# Free Explore/);
		assert.match(freeExplore, /query_learner_anchors/);
		assert.match(freeExplore, /query_misconception_history/);
		assert.doesNotMatch(freeExplore, /## Adaptive DAG-CAT Probing/);
		assert.doesNotMatch(freeExplore, /## Cross-Course Anchors, Regimes & Diagrams/);
		assert.doesNotMatch(freeExplore, /## Structured Assessment Fields & Lab Execution/);
	});
});

describe("extraction pipeline: legacy and English-first structured propositions", () => {
	it("exposes English-first canonical descriptions and optional structured fields on submit_findings", async () => {
		const chatId = teacherChat("MOSFET Saturation", [
			{ id: "a1", text: "In saturation (Vds >= Vgs - Vth), a MOSFET acts as a voltage-controlled current source." },
		]);

		let toolDescription = "";
		let propProperties: Record<string, { description?: string }> = {};

		const pipeline = createExtractionPipeline({
			chatStore: stores.chatStore,
			graphStore: stores.graphStore,
			coverage: stores.coverage,
			extractor: fauxEngine([
				(context) => {
					const system = context.messages.find((m) => m.role === "system");
					assert.ok(system && system.role === "system");
					const submitTool = system.toolsAdded?.find((t) => t.name === "submit_findings");
					assert.ok(submitTool, "submit_findings tool must be registered");
					toolDescription = submitTool.description ?? "";
					const params = submitTool.parameters as {
						properties?: {
							propositions?: {
								items?: { properties?: Record<string, { description?: string }> };
							};
						};
					};
					propProperties = params.properties?.propositions?.items?.properties ?? {};
					return fauxAssistantMessage(
						[
							fauxToolCall(
								"submit_findings",
								{
									propositions: [
										{
											id: "p1",
											name: "MOSFET Saturation Current",
											statement: "In saturation, MOSFET drain current is primarily controlled by gate-source overdrive voltage.",
											aliases: [],
											messageId: "a1",
										},
									],
									chains: [],
								},
								{ id: "legacy-call" },
							),
						],
						{ stopReason: "toolUse" },
					);
				},
			]),
			auditor: submitModel("submit_review", { links: [] }),
		});

		const stats = await pipeline.runExtraction(chatId);
		assert.deepEqual(stats, { nodes: 1, chains: 0 });
		assert.match(toolDescription, /English-first/i);
		assert.match(propProperties.name?.description ?? "", /English/i);
		assert.match(propProperties.statement?.description ?? "", /English/i);
		for (const optField of ["canonicalKey", "bearerEntity", "regime", "surfaceTerms", "kliType"]) {
			assert.ok(optField in propProperties, `submit_findings schema should define optional ${optField}`);
		}

		// Legacy submission leaves optional fields untouched on raw node lines.
		const rawNode = stores.graphStore.readNodes()[0] as unknown as Record<string, unknown>;
		assert.equal(rawNode.name, "MOSFET Saturation Current");
		assert.equal("bearer" in rawNode, false);
		assert.equal("canonicalKey" in rawNode, false);
	});

	it("threads optional English-first structured metadata into ScopedGraphNode persistence for sessions", async () => {
		const chatId = teacherChat("MOSFET 饱和区特性", [
			{
				id: "a1",
				text: "MOSFET 在饱和区 (Vds >= Vgs - Vth) 时漏极电流主要由过驱动电压决定。",
			},
			{
				id: "a2",
				text: "因此小信号跨导 gm 在饱和区随过驱动电压线性或平方根变化。",
			},
		]);

		let auditorPayload: { propositions: Array<Record<string, unknown>> } | null = null;
		const pipeline = createExtractionPipeline({
			chatStore: stores.chatStore,
			graphStore: stores.graphStore,
			coverage: stores.coverage,
			extractor: submitModel("submit_findings", {
				propositions: [
					{
						id: "p1",
						name: "MOSFET Saturation Drain Current",
						statement: "When Vds >= Vgs - Vth, MOSFET drain current is governed by gate-source overdrive voltage.",
						aliases: ["饱和区漏极电流关系"],
						messageId: "a1",
						canonicalKey: "MOSFET Saturation Drain Current",
						bearerEntity: "MOSFET",
						regime: ["Vds >= Vgs - Vth", "long_channel_approximation"],
						surfaceTerms: ["饱和区漏极电流", "MOSFET saturation"],
						kliType: "principle",
					},
					{
						id: "p2",
						name: "Small-Signal Transconductance",
						statement: "MOSFET small-signal transconductance measures drain current sensitivity to gate-source voltage.",
						aliases: [],
						messageId: "a2",
					},
				],
				chains: [{ premises: ["p1"], conclusion: "p2" }],
			}),
			auditor: fauxEngine([
				(context) => {
					const lastUser = [...context.messages].reverse().find((m) => m.role === "user");
					const text = typeof lastUser?.content === "string" ? lastUser.content : "";
					auditorPayload = JSON.parse(text.slice(text.indexOf("{")));
					return fauxAssistantMessage(
						[fauxToolCall("submit_review", { links: [] }, { id: "audit-call" })],
						{ stopReason: "toolUse" },
					);
				},
			]),
		});

		const stats = await pipeline.runExtraction(chatId);
		assert.deepEqual(stats, { nodes: 2, chains: 1 });
		if (!auditorPayload) throw new Error("expected auditor payload");
		const payload: { propositions: Array<Record<string, unknown>> } = auditorPayload;
		assert.equal(payload.propositions[0]?.canonicalKey, "MOSFET Saturation Drain Current");
		assert.equal(payload.propositions[0]?.bearerEntity, "MOSFET");
		assert.equal(payload.propositions[1]?.canonicalKey, undefined);

		const scopedNodes = stores.graphStore.readScopedNodes();
		assert.equal(scopedNodes.length, 2);

		const p1Node = scopedNodes.find((n) => n.name === "MOSFET Saturation Drain Current")!;
		assert.ok(p1Node);
		assert.equal(p1Node.canonicalKey, "mosfet_saturation_drain_current");
		assert.equal(p1Node.bearer.entity, "mosfet");
		assert.deepEqual(p1Node.regime, ["Vds >= Vgs - Vth", "long_channel_approximation"]);
		assert.equal(p1Node.kliType, "principle");
		assert.equal(p1Node.enrichmentStatus, "complete");
		assert.deepEqual(p1Node.surfaceTerms, [
			{ term: "饱和区漏极电流", lang: "zh" },
			{ term: "MOSFET saturation", lang: "en" },
		]);
		assert.deepEqual(p1Node.aliases, ["饱和区漏极电流关系"]);

		// Mixed-batch legacy item still reads cleanly as pending_enrichment.
		const p2Node = scopedNodes.find((n) => n.name === "Small-Signal Transconductance")!;
		assert.ok(p2Node);
		assert.equal(p2Node.enrichmentStatus, "pending_enrichment");
		assert.equal(p2Node.nodeRole, "concept");

		// getGraph preserves the derived reasoning chain and canonical metadata.
		const derived = getGraph(stores.graphStore);
		assert.equal(derived.chains.length, 1);
		assert.deepEqual(derived.chains[0]?.premises, [p1Node.id]);
		assert.equal(derived.chains[0]?.conclusion, p2Node.id);
	});

	it("notes import accepts structured metadata and enriches linked legacy nodes", async () => {
		stores.graphStore.appendNode({
			id: "n_legacy_mutex",
			name: "POSIX Mutex Exclusion",
			statement: "A POSIX mutex provides mutual exclusion for a critical section.",
			aliases: ["互斥锁"],
			createdAt: "2026-09-01T00:00:00.000Z",
			provenance: [{ chatId: "chat_old", messageId: "m1" }],
		});

		const pipeline = createExtractionPipeline({
			chatStore: stores.chatStore,
			graphStore: stores.graphStore,
			coverage: stores.coverage,
			extractor: submitModel("submit_findings", {
				propositions: [
					{
						id: "p1",
						name: "POSIX Mutex Exclusion",
						statement: "A POSIX mutex ensures at most one thread executes the protected critical section at a time.",
						aliases: ["POSIX 互斥锁"],
						messageId: "stray-ignored-by-notes",
						canonicalKey: "posix_mutex_mutual_exclusion",
						bearerEntity: "posix_mutex",
						regime: ["non_recursive_default", "same_process_threads"],
						surfaceTerms: ["POSIX 互斥锁", "mutex"],
						kliType: "principle",
					},
				],
				chains: [],
			}),
			auditor: submitModel("submit_review", {
				links: [{ id: "p1", linkTo: "n_legacy_mutex" }],
			}),
		});

		const stats = await pipeline.importNotes({
			filePath: "/notes/os-concurrency.md",
			text: "POSIX mutex ensures mutual exclusion in non-recursive mode.",
		});
		assert.deepEqual(stats, { nodes: 0, chains: 0 });

		const projected = projectHypergraphView({
			nodes: stores.graphStore.readScopedNodes(),
			chains: stores.graphStore.readChains(),
		});
		const enriched = projected.nodeById.get("n_legacy_mutex")!;
		assert.ok(enriched);
		assert.equal(enriched.canonicalKey, "posix_mutex_mutual_exclusion");
		assert.equal(enriched.bearer.entity, "posix_mutex");
		assert.deepEqual(enriched.regime, ["non_recursive_default", "same_process_threads"]);
		assert.equal(enriched.kliType, "principle");
		assert.equal(enriched.enrichmentStatus, "complete");
		assert.ok(enriched.surfaceTerms.some((s) => s.term === "POSIX 互斥锁" && s.lang === "zh"));
		assert.ok(enriched.surfaceTerms.some((s) => s.term === "mutex" && s.lang === "en"));

		// Legacy getGraph view keeps the first line's identity and unions aliases + provenance.
		const merged = getGraph(stores.graphStore).nodes.find((n) => n.id === "n_legacy_mutex")!;
		assert.ok(merged.aliases.includes("互斥锁"));
		assert.ok(merged.aliases.includes("POSIX 互斥锁"));
		assert.equal(merged.provenance.length, 2);
	});
});

describe("extraction scoping: course-bound sessions and identity-preserving links", () => {
	const scoped = (overrides: {
		id: string;
		name: string;
		statement: string;
		courseIds?: string[];
		nodeRole?: "concept" | "language_semantic_rule" | "supporting";
		corePolarity?: string;
		aliases?: string[];
	}) => ({
		canonicalKey: overrides.id,
		name: overrides.name,
		statement: overrides.statement,
		courseIds: overrides.courseIds ?? [],
		nodeRole: overrides.nodeRole ?? "concept",
		bearer: { kind: "abstract_formal" as const, entity: "test_entity" },
		regime: [],
		corePolarity: overrides.corePolarity ?? "positive",
		kliType: "principle" as const,
		repTags: [],
		surfaceTerms: [],
		aliases: overrides.aliases ?? [],
		provenance: [],
		createdAt: "2026-12-01T00:00:00.000Z",
		enrichmentStatus: "complete" as const,
		id: overrides.id,
	});

	async function courseBoundChat(pickedId: string, title: string): Promise<string> {
		const picked = stores.graphStore.readScopedNodes().find((n) => n.id === pickedId)!;
		const chat = stores.chatStore.createChat(title, undefined, {
			courseId: "PHY1262",
			source: "nodes",
			targetNodeIds: [picked.id],
			goal: "Study the selected concept",
		});
		stores.chatStore.saveMessages(chat.id, [
			newGraphContextMessage(
				[{ id: picked.id, name: picked.name, statement: picked.statement }],
				[],
			),
			{
				id: "u1",
				role: "user",
				content: "Explain this",
				timestamp: Date.now(),
			} as never,
			{
				id: "a1",
				role: "assistant",
				content: [{ type: "text", text: "A body pulled back toward equilibrium oscillates." }],
				timestamp: Date.now(),
				stopReason: "stop",
				api: "faux",
				provider: "synthetic",
				model: "synthetic-test",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			} as never,
		]);
		return chat.id;
	}

	it("gives a new node the session's course, the supporting role and a polarity token", async () => {
		stores.graphStore.appendScopedNode(
			scoped({
				id: "n_outline_shm",
				name: "Simple Harmonic Motion",
				statement: "A harmonic oscillator's restoring force is proportional to displacement.",
				courseIds: ["PHY1262"],
			}),
		);
		const chatId = await courseBoundChat("n_outline_shm", "SHM teaching");

		const pipeline = createExtractionPipeline({
			chatStore: stores.chatStore,
			graphStore: stores.graphStore,
			coverage: stores.coverage,
			extractor: submitModel("submit_findings", {
				propositions: [
					{
						id: "p1",
						name: "Oscillation Phase",
						statement: "The phase of a harmonic oscillation fixes its state within a period.",
						aliases: [],
						messageId: "a1",
					},
				],
				chains: [],
			}),
			auditor: submitModel("submit_review", { links: [] }),
		});

		const stats = await pipeline.runExtraction(chatId);
		assert.deepEqual(stats, { nodes: 1, chains: 0 });

		const created = stores.graphStore.readScopedNodes().find((n) => n.name === "Oscillation Phase");
		assert.ok(created);
		assert.deepEqual(created.courseIds, ["PHY1262"]);
		assert.equal(created.nodeRole, "supporting");
		assert.equal(created.corePolarity, "positive");
		assert.notEqual(created.corePolarity, created.statement);
	});

	it("keeps the linked node's identity and joins the session's phrasing as aliases", async () => {
		stores.graphStore.appendScopedNode(
			scoped({
				id: "n_shm",
				name: "Simple Harmonic Motion",
				statement: "A harmonic oscillator's restoring force is proportional to displacement.",
				courseIds: ["PHY1262"],
				nodeRole: "concept",
				corePolarity: "positive",
				aliases: ["SHM"],
			}),
		);
		const chatId = await courseBoundChat("n_shm", "SHM identity");

		const pipeline = createExtractionPipeline({
			chatStore: stores.chatStore,
			graphStore: stores.graphStore,
			coverage: stores.coverage,
			extractor: submitModel("submit_findings", {
				propositions: [
					{
						id: "p1",
						name: "Oscillatory Motion",
						statement: "A body oscillates when a restoring force pulls it back toward equilibrium.",
						aliases: ["周期运动"],
						messageId: "a1",
					},
				],
				chains: [],
			}),
			auditor: submitModel("submit_review", { links: [{ id: "p1", linkTo: "n_shm" }] }),
		});

		await pipeline.runExtraction(chatId);

		const rows = stores.graphStore.readScopedNodes().filter((n) => n.id === "n_shm");
		assert.equal(rows.length, 2, "the link appends a second line for the same node");
		const linkedRow = rows[1]!;
		assert.equal(linkedRow.name, "Simple Harmonic Motion");
		assert.equal(
			linkedRow.statement,
			"A harmonic oscillator's restoring force is proportional to displacement.",
		);
		assert.equal(linkedRow.nodeRole, "concept");
		assert.equal(linkedRow.corePolarity, "positive");
		assert.ok(linkedRow.aliases.includes("SHM"));
		assert.ok(linkedRow.aliases.includes("周期运动"));
		assert.ok(linkedRow.aliases.includes("Oscillatory Motion"));
		assert.ok(
			linkedRow.aliases.includes(
				"A body oscillates when a restoring force pulls it back toward equilibrium.",
			),
		);
		// The canonical first-line view is untouched.
		const canonical = getGraph(stores.graphStore).nodes.find((n) => n.id === "n_shm")!;
		assert.equal(canonical.name, "Simple Harmonic Motion");
		assert.equal(
			canonical.statement,
			"A harmonic oscillator's restoring force is proportional to displacement.",
		);
	});

	it("syncs the merged nodes into the derived index", async () => {
		const syncCalls: Array<{ nodes?: Array<{ id: string; name: string; courseIds: string[] }> }> = [];
		const mockDerivedIndex = {
			syncIncremental: async (input: { nodes?: Array<{ id: string; name: string; courseIds: string[] }> }) => {
				syncCalls.push(input);
				return {
					nodesIndexed: input.nodes?.length ?? 0,
					passagesIndexed: 0,
					statesUpdated: 0,
				};
			},
		} as never;

		const chatId = teacherChat("Derived index sync", [{ id: "a1", text: "Momentum is conserved absent external force." }]);
		const pipeline = createExtractionPipeline({
			chatStore: stores.chatStore,
			graphStore: stores.graphStore,
			coverage: stores.coverage,
			derivedIndex: mockDerivedIndex,
			extractor: submitModel("submit_findings", {
				propositions: [
					{
						id: "p1",
						name: "Momentum Conservation",
						statement: "Absent external forces, total momentum of a closed system is conserved.",
						aliases: [],
						messageId: "a1",
					},
				],
				chains: [],
			}),
			auditor: submitModel("submit_review", { links: [] }),
		});

		await pipeline.runExtraction(chatId);
		assert.equal(syncCalls.length, 1);
		const indexed = syncCalls[0]!.nodes ?? [];
		assert.equal(indexed.length, 1);
		assert.equal(indexed[0]!.name, "Momentum Conservation");

		// A plain session (no graph-context) stays concept-scoped.
		const created = stores.graphStore.readScopedNodes().find((n) => n.name === "Momentum Conservation")!;
		assert.equal(created.nodeRole, "concept");
		assert.deepEqual(created.courseIds, []);
	});

	it("keeps notes-imported nodes concept-scoped with a polarity token", async () => {
		const pipeline = createExtractionPipeline({
			chatStore: stores.chatStore,
			graphStore: stores.graphStore,
			coverage: stores.coverage,
			extractor: submitModel("submit_findings", {
				propositions: [
					{
						id: "p1",
						name: "Entropy Increase",
						statement: "The entropy of an isolated system never decreases.",
						aliases: [],
						messageId: "ignored-in-notes",
					},
				],
				chains: [],
			}),
			auditor: submitModel("submit_review", { links: [] }),
		});

		await pipeline.importNotes({
			filePath: "/notes/thermo.md",
			text: "Entropy of an isolated system never decreases.",
		});

		const created = stores.graphStore.readScopedNodes().find((n) => n.name === "Entropy Increase")!;
		assert.equal(created.nodeRole, "concept");
		assert.deepEqual(created.courseIds, []);
		// Legacy (no structured fields) keeps the raw node line untouched.
		const rawNode = stores.graphStore.readNodes().find((n) => n.name === "Entropy Increase")! as unknown as Record<string, unknown>;
		assert.equal("bearer" in rawNode, false);
		assert.equal("canonicalKey" in rawNode, false);
	});
	it("indexes the merged link-append row, not just the first ledger row", async () => {
		stores.graphStore.appendScopedNode(
			scoped({
				id: "n_link_merge",
				name: "Simple Harmonic Motion",
				statement: "A harmonic oscillator's restoring force is proportional to displacement.",
				courseIds: ["PHY1262"],
				aliases: ["SHM"],
			}),
		);
		const chatId = await courseBoundChat("n_link_merge", "SHM link merge");

		type SyncedNode = {
			id: string;
			name: string;
			statement: string;
			aliases: string[];
			courseIds: string[];
		};
		const syncCalls: Array<{ nodes?: SyncedNode[] }> = [];
		const mockDerivedIndex = {
			syncIncremental: async (input: { nodes?: SyncedNode[] }) => {
				syncCalls.push(input);
				return {
					nodesIndexed: input.nodes?.length ?? 0,
					passagesIndexed: 0,
					statesUpdated: 0,
				};
			},
		} as never;

		const pipeline = createExtractionPipeline({
			chatStore: stores.chatStore,
			graphStore: stores.graphStore,
			coverage: stores.coverage,
			derivedIndex: mockDerivedIndex,
			extractor: submitModel("submit_findings", {
				propositions: [
					{
						id: "p1",
						name: "Oscillatory Motion",
						statement: "A body oscillates when a restoring force pulls it back toward equilibrium.",
						aliases: ["周期运动"],
						messageId: "a1",
						surfaceTerms: ["简谐振动"],
					},
				],
				chains: [],
			}),
			auditor: submitModel("submit_review", { links: [{ id: "p1", linkTo: "n_link_merge" }] }),
		});

		await pipeline.runExtraction(chatId);
		assert.equal(syncCalls.length, 1);
		const indexed = syncCalls[0]?.nodes?.find((n) => n.id === "n_link_merge");
		assert.ok(indexed);
		// Identity stays the canonical first row.
		assert.equal(indexed.name, "Simple Harmonic Motion");
		assert.equal(
			indexed.statement,
			"A harmonic oscillator's restoring force is proportional to displacement.",
		);
		// Everything the link-append row added rides along.
		assert.ok(indexed.aliases.includes("SHM"));
		assert.ok(indexed.aliases.includes("周期运动"));
		assert.ok(indexed.aliases.includes("简谐振动"));
		assert.ok(indexed.aliases.includes("Oscillatory Motion"));
		assert.ok(
			indexed.aliases.includes(
				"A body oscillates when a restoring force pulls it back toward equilibrium.",
			),
		);
		assert.deepEqual(indexed.courseIds, ["PHY1262"]);
	});

	it("uses the persisted course binding for extraction scope instead of inferring from picks", () => {
		stores.graphStore.appendScopedNode(
			scoped({
				id: "n_late_course",
				name: "Late Course Row",
				statement: "The first ledger row carries no course binding.",
				courseIds: [],
			}),
		);
		stores.graphStore.appendScopedNode(
			scoped({
				id: "n_late_course",
				name: "Late Course Row",
				statement: "A later link row binds the course.",
				courseIds: ["PHY1262"],
			}),
		);
		const chat = stores.chatStore.createChat("late course scope", undefined, {
			courseId: "PHY1262",
			source: "nodes",
			targetNodeIds: ["n_late_course"],
		});
		stores.chatStore.saveMessages(chat.id, [
			newGraphContextMessage(
				[{ id: "n_late_course", name: "Late Course Row", statement: "Late Course Row" }],
				[],
			),
		]);

		const scope = resolveSessionExtractionScope(stores.chatStore.getChat(chat.id)!, stores.graphStore);
		assert.equal(scope.isCourseBound, true);
		assert.deepEqual(scope.courseIds, ["PHY1262"]);
		assert.equal(scope.blocked, false);
	});
});
