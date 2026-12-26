/**
 * Dtudy graph extensions seam (thin layer): revision-validated derived-graph
 * cache, provenance-aware node telemetry, sidebar counts, and cached chat-cost
 * inputs. Upstream `graph.ts` keeps its public graph reads and delegates these
 * seams here.
 */

import * as fs from "node:fs";
import { GRAPH_FORMAT_FILE, LEDGER_FILES } from "../../config.ts";
import type {
	CourseScope,
	CrossScopeEdge,
	DerivedNodeState,
	ExtractionRunUsage,
	GraphNodeTelemetry,
	GraphSnapshot,
	NaturalChapter,
	ScopedGraphNode,
	TombstoneEntry,
} from "../core/contracts.ts";
import { replayEpistemicState } from "../core/epistemic/index.ts";
import { getGraph, graphSnapshot, type DerivedGraph } from "../core/graph.ts";
import { MIN_CLUSTER_SIZE } from "../core/clusters.ts";
import { computeOuterFringe, estimateStateRetrievability } from "../core/scheduler/outer-fringe.ts";
import { birthSessionPartition } from "../core/session-clusters.ts";
import { stores } from "./stores.ts";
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

/** Server-side graph snapshot with cached derived graph + node telemetry. */
export function graphViewWithTelemetry(names: Readonly<Record<string, string>>): GraphSnapshot {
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

/** Cached compact chat extraction inputs for graphCosts(). */
export function graphCostChats(): { title: string; extractions: ExtractionRunUsage[] }[] {
	return listChatCostInputs()
		.filter((chat) => chat.extractions.length > 0)
		.map((chat) => ({ title: chat.title, extractions: chat.extractions }));
}
