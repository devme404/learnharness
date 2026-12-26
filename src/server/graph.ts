import * as fs from "node:fs";
import { GRAPH_FORMAT_FILE, LEDGER_FILES, POSITIONS_FILE } from "../../config.ts";
import type {
	CourseScope,
	CrossScopeEdge,
	DerivedNodeState,
	GraphNodeTelemetry,
	GraphSnapshot,
	NaturalChapter,
	ScopedGraphNode,
	TombstoneEntry,
} from "../core/contracts.ts";
import type { GraphCostSummary } from "../core/cost-summary.ts";
import { graphCostSummary } from "../core/cost-summary.ts";
import { replayEpistemicState } from "../core/epistemic/index.ts";
import { getGraph, graphSnapshot, type DerivedGraph } from "../core/graph.ts";
// Routes create graph-context markers from the canonical first-line view;
// the core barrel deliberately omits this server-only accessor.
export { getGraph } from "../core/graph.ts";
import { MIN_CLUSTER_SIZE } from "../core/clusters.ts";
import { computeOuterFringe, estimateStateRetrievability } from "../core/scheduler/outer-fringe.ts";
import { birthSessionPartition } from "../core/session-clusters.ts";
import {
	deleteNodeTraces,
	type NodeDeletionStats,
} from "../core/graph-deletion.ts";
import { extractionStatuses } from "../agent/subagents/extraction.ts";
import { stores } from "./stores.ts";
import { callCost } from "./pricing.ts";
import { listChatCostInputs } from "../store/chats.ts";

function readHypergraphTelemetryInputs(graphStore: typeof stores.graphStore): {
	scopedNodes: ScopedGraphNode[];
	crossEdges: CrossScopeEdge[];
	tombstones: TombstoneEntry[];
} {
	const scopedNodes =
		"readScopedNodes" in graphStore && typeof graphStore.readScopedNodes === "function"
			? graphStore.readScopedNodes()
			: [];
	const crossEdges =
		"readCrossEdges" in graphStore && typeof graphStore.readCrossEdges === "function"
			? graphStore.readCrossEdges()
			: [];
	const tombstones =
		"readTombstones" in graphStore && typeof graphStore.readTombstones === "function"
			? graphStore.readTombstones()
			: [];
	return { scopedNodes, crossEdges, tombstones };
}

/** Minimal snapshot view the telemetry needs: the stored propositions and the
 *  stored chains (never the derived canvas fan-out). */
export interface NodeTelemetryInput {
	snapshot: Pick<GraphSnapshot, "propositions" | "chains">;
	scopedNodes: ReadonlyArray<ScopedGraphNode>;
	states: ReadonlyMap<string, DerivedNodeState>;
	tombstones?: ReadonlyArray<TombstoneEntry>;
	courses?: ReadonlyArray<CourseScope>;
	chapters?: ReadonlyArray<NaturalChapter>;
	deferredNodeIdsByCourse?: Readonly<Record<string, ReadonlyArray<string>>>;
	nowMs: number;
}

/**
 * Per-proposition graph telemetry from the canonical sources: replay state for
 * memory strength, and the SAME outer-fringe solver the Today queue uses for
 * readiness (`computeOuterFringe`). Readiness must never be re-derived locally:
 * a second predicate drifts on deferred/dormant nodes, OR-arguments, chapter
 * eligibility and course lifecycle, so the graph's "Ready to learn" badge would
 * contradict the queue.
 */
export function buildNodeTelemetry(input: NodeTelemetryInput): Record<string, GraphNodeTelemetry> {
	const courseIdByNode = new Map<string, string>();
	for (const chapter of input.chapters ?? []) {
		for (const nodeId of chapter.nodeIds ?? []) {
			if (!courseIdByNode.has(nodeId)) courseIdByNode.set(nodeId, chapter.courseId);
		}
	}
	for (const scopedNode of input.scopedNodes) {
		if ((scopedNode.courseIds ?? []).length > 0 && !courseIdByNode.has(scopedNode.id)) {
			courseIdByNode.set(scopedNode.id, scopedNode.courseIds[0]!);
		}
	}

	const fringe = computeOuterFringe({
		nodes: input.scopedNodes,
		chains: input.snapshot.chains,
		tombstones: input.tombstones,
		states: input.states,
		courses: input.courses,
		chapters: input.chapters,
		deferredNodeIdsByCourse: input.deferredNodeIdsByCourse,
		nowMs: input.nowMs,
	});
	const readyNodeIds = new Set(fringe.fringeNodes.map((node) => node.nodeId));

	const nodeTelemetry: Record<string, GraphNodeTelemetry> = {};
	for (const prop of input.snapshot.propositions) {
		const state = input.states.get(prop.id);
		const courseId = courseIdByNode.get(prop.id);
		nodeTelemetry[prop.id] = {
			retrievability: estimateStateRetrievability(state, input.nowMs),
			stability: state?.fsrs.stability ?? 0,
			grounding: state?.grounding ?? "unseen",
			...(courseId !== undefined ? { courseId } : {}),
			...(readyNodeIds.has(prop.id) ? { isOuterFringe: true } : {}),
		};
	}
	return nodeTelemetry;
}

function fileVersion(file: string): string {
	try {
		const stat = fs.statSync(/* turbopackIgnore: true */ file, { bigint: true });
		if (!stat.isFile()) return `${file}:not-file`;
		return `${file}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.birthtimeNs}`;
	} catch {
		return `${file}:missing`;
	}
}

/** High-resolution identity of every file getGraph derives from. Paths are
 *  included so a data-dir switch can never reuse another directory's graph. */
export function graphDerivationRevision(): string {
	return [LEDGER_FILES.nodes, LEDGER_FILES.chains, GRAPH_FORMAT_FILE].map(fileVersion).join("|");
}

let derivedGraphCache: { revision: string; graph: DerivedGraph } | null = null;

/** Validated derived-graph cache shared by server graph reads. Returns a
 *  detached copy; file identity/version changes or a newer format stamp force
 *  a fresh read (and the store's format guard still runs on that miss). */
export function cachedDerivedGraph(): DerivedGraph {
	const revision = graphDerivationRevision();
	if (derivedGraphCache?.revision === revision) return structuredClone(derivedGraphCache.graph);
	const graph = getGraph(stores.graphStore);
	derivedGraphCache = { revision, graph: structuredClone(graph) };
	return graph;
}

/**
 * Server-side graph entry for the home view (GET /api/graph). A PURE READ:
 * the extraction pipeline (the sole graph writer) is triggered by quiz
 * answers in sessions (turn-service), never from here — the home view
 * reflects whatever the pipeline has merged so far.
 */
export function graphView(): GraphSnapshot {
	const organization = stores.sourceOrganizationStore.read();
	const names = Object.fromEntries(Object.entries(organization.placements).flatMap(([id, p]) => p.name === undefined ? [] : [[id, p.name]]));
	const snapshot = graphSnapshot(stores, names, { graph: cachedDerivedGraph() });
	try {
		const nowMs = Date.now();
		const { scopedNodes, crossEdges, tombstones } = readHypergraphTelemetryInputs(stores.graphStore);
		const events = stores.epistemicStore?.readEvents?.() ?? [];
		const states = replayEpistemicState(events, tombstones, crossEdges, nowMs);
		const curriculum = stores.curriculumStore?.readState?.();
		const nodeTelemetry = buildNodeTelemetry({
			snapshot,
			scopedNodes,
			states,
			tombstones,
			courses: curriculum?.courses ?? [],
			chapters: curriculum?.chapters ?? [],
			deferredNodeIdsByCourse: curriculum?.deferredNodeIdsByCourse,
			nowMs,
		});
		return { ...snapshot, nodeTelemetry };
	} catch (error) {
		// The graph stays readable without overlays, but a broken telemetry read
		// must be visible: silence here hid every memory/frontier regression.
		console.warn(
			"[graph] node telemetry unavailable:",
			error instanceof Error ? error.message : String(error),
		);
		return snapshot;
	}
}

/**
 * The sidebar's two integers (GET /api/graph/counts — review fix).
 *
 * Deliberately NOT graphView(): the sidebar only prints how many propositions
 * the graph holds and how many birth-session clusters they form, while
 * graphView() additionally derives the whole canvas image, replays the
 * epistemic event log and builds per-node telemetry. Mounting that a second
 * time beside the canvas (and on every lh:graph-revision) doubled the heaviest
 * read in the app for two numbers. This read touches the graph store only and
 * applies the same hull rule the canvas uses (MIN_CLUSTER_SIZE), so the count
 * can never disagree with the clusters drawn next to it.
 */
export function graphCounts(): { propositions: number; clusters: number } {
	const graph = cachedDerivedGraph();
	const communities = birthSessionPartition(graph.nodes);
	return {
		propositions: graph.nodes.length,
		clusters: communities.filter((community) => community.members.length >= MIN_CLUSTER_SIZE).length,
	};
}

/** The graph view's cost surface (GET /api/graph/costs — the 2026-09 cost
 *  pill): fold every usage channel into stage totals + recent runs. A pure
 *  read over the chat records (chat-front-door runs), the notes sources
 *  (notes-front-door runs), and the naming ledger (graph-global runs);
 *  dollars are inferred by the pure core fold (core/cost-summary.ts +
 *  prices.ts) — nothing here stores or caches money. */
export function graphCosts(): GraphCostSummary {
	const chats = listChatCostInputs()
		.filter((chat) => chat.extractions.length > 0)
		.map((chat) => ({ title: chat.title, extractions: chat.extractions }));
	const sources = stores.graphStore
		.readSources()
		.filter((s) => s.extractions?.length)
		.map((s) => ({ filePath: s.filePath, extractions: s.extractions! }));
	return graphCostSummary({ chats, sources }, callCost);
}

/** The graph's version stamp (session-deletion wave 6): the max mtime
 * across every graph data file — ledgers, positions. Moves on ANY
 * graph write (merge append, settle, or a deletion's atomic rewrite),
 * never moves on reads, and needs no bookkeeping of its own: the fs
 * IS the counter. Consumers poll it (the activity feed
 *  carries it; the DELETE response returns it) to know clusters/layout
 *  must refetch — the "graph changed underneath me" signal. */
export function graphRevision(): number {
	let revision = 0;
	for (const file of [
		LEDGER_FILES.nodes,
		LEDGER_FILES.chains,
		LEDGER_FILES.sessions,
		LEDGER_FILES.coverage,
		POSITIONS_FILE,
	]) {
		try {
			revision = Math.max(revision, fs.statSync(file).mtimeMs);
		} catch {
			/* absent — nothing has ever written it */
		}
	}
	return revision;
}

// ─── single-node deletion (node interlude, owner-locked full-death) ──────────

/** What deleteGraphNode did — the route maps it straight to HTTP. */
export type NodeDeleteOutcome =
	| { ok: false; status: 404; code: "not_found"; error: string }
	| { ok: false; status: 409; code: "extraction_running"; error: string }
	| { ok: true; stats: NodeDeletionStats; graphRevision: number };

/**
 * Delete one node by id — FULL DEATH (core/graph-deletion.ts for the
 * ledger semantics). The guard family is deliberately NOT the chat
 * one, and the reasoning is worth writing down:
 *
 *   - No turn/jobs gates. Turns and background jobs never write the
 *     graph ledgers; a turn's follow-up extraction registers as a run,
 *     and every code path here is synchronous — nothing can register
 *     or merge between the gate and the ledger rewrite (the event loop
 *     never yields inside this function).
 *   - THE EXTRACTION GATE — 409 while ANY pipeline run is registered,
 *     anywhere. A mid-flight run holds findings extracted from
 *     transcripts that predate the deletion; its merges could re-add
 *     aliases, provenance, or events to the dying node (the
 *     re-reference risk the dispatch flags). Unlike chat deletion we
 *     do NOT abort the run: it belongs to some session, and killing
 *     that session's spend is outside this deletion's blast radius —
 *     the UI retries once the dock drains. A run that starts AFTER
 *     the deletion is legitimate re-learning: it reads post-deletion
 *     ledgers, mints a fresh node for a re-taught topic, and
 *     mergeFindings ignores linkTo ids that no longer exist (the
 *     existingIds guard) — no dangling edges, no resurrection.
 */
export function deleteGraphNode(nodeId: string): NodeDeleteOutcome {
	if (extractionStatuses().length > 0) {
		return {
			ok: false,
			status: 409,
			code: "extraction_running",
			error: "An extraction is running — try again when it finishes",
		};
	}
	// THE SYNC BLOCK — no awaits below (the doc above): the gate and the
	// rewrite are one atomic stretch of the event loop.
	const stats = deleteNodeTraces(stores.graphStore, nodeId);
	if (stats === null) {
		return { ok: false, status: 404, code: "not_found", error: "No such node" };
	}
	return { ok: true, stats, graphRevision: graphRevision() };
}

