import * as fs from "node:fs";
import { LEDGER_FILES, POSITIONS_FILE } from "../../config.ts";
import type {
	CrossScopeEdge,
	GraphNodeTelemetry,
	GraphSnapshot,
	ScopedGraphNode,
	TombstoneEntry,
} from "../core/contracts.ts";
import type { GraphCostSummary } from "../core/cost-summary.ts";
import { graphCostSummary } from "../core/cost-summary.ts";
import { replayEpistemicState } from "../core/epistemic/index.ts";
import { graphSnapshot } from "../core/graph.ts";
import { estimateStateRetrievability, isStateGrounded } from "../core/scheduler/outer-fringe.ts";
import { birthSessionPartition } from "../core/session-clusters.ts";
import {
	deleteNodeTraces,
	type NodeDeletionStats,
} from "../core/graph-deletion.ts";
import { extractionStatuses } from "../agent/subagents/extraction.ts";
import { stores } from "./stores.ts";
import { callCost } from "./pricing.ts";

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

/**
 * Server-side graph entry for the home view (GET /api/graph). A PURE READ:
 * the extraction pipeline (the sole graph writer) is triggered by quiz
 * answers in sessions (turn-service), never from here — the home view
 * reflects whatever the pipeline has merged so far.
 */
export function graphView(): GraphSnapshot {
	const organization = stores.sourceOrganizationStore.read();
	const names = Object.fromEntries(Object.entries(organization.placements).flatMap(([id, p]) => p.name === undefined ? [] : [[id, p.name]]));
	const snapshot = graphSnapshot(stores, names);
	try {
		const nowMs = Date.now();
		const { scopedNodes, crossEdges, tombstones } = readHypergraphTelemetryInputs(stores.graphStore);
		const events = stores.epistemicStore?.readEvents?.() ?? [];
		const states = replayEpistemicState(events, tombstones, crossEdges, nowMs);
		const curriculum = stores.curriculumStore?.readState?.();

		const activeCourseIds = new Set<string>();
		const courseIdByNode = new Map<string, string>();
		const inActiveCourse = new Set<string>();

		if (curriculum) {
			for (const course of curriculum.courses ?? []) {
				if (course.lifecycle === "active") activeCourseIds.add(course.courseId);
			}
			for (const chapter of curriculum.chapters ?? []) {
				const isActive = activeCourseIds.has(chapter.courseId);
				for (const nodeId of chapter.nodeIds ?? []) {
					if (!courseIdByNode.has(nodeId)) {
						courseIdByNode.set(nodeId, chapter.courseId);
					}
					if (isActive) inActiveCourse.add(nodeId);
				}
			}
		}

		for (const scopedNode of scopedNodes) {
			if (scopedNode.courseIds.length > 0 && !courseIdByNode.has(scopedNode.id)) {
				courseIdByNode.set(scopedNode.id, scopedNode.courseIds[0]!);
			}
			if (scopedNode.courseIds.some((cid) => activeCourseIds.has(cid))) {
				inActiveCourse.add(scopedNode.id);
			}
		}

		const premisesByNode = new Map<string, string[]>();
		for (const edge of snapshot.logicalEdges) {
			const list = premisesByNode.get(edge.to);
			if (list) list.push(edge.from);
			else premisesByNode.set(edge.to, [edge.from]);
		}

		const nodeTelemetry: Record<string, GraphNodeTelemetry> = {};
		for (const prop of snapshot.propositions) {
			const state = states.get(prop.id);
			const grounding = state?.grounding ?? "unseen";
			const stability = state?.fsrs.stability ?? 0;
			const retrievability = estimateStateRetrievability(state, nowMs);
			const courseId = courseIdByNode.get(prop.id);
			const premises = premisesByNode.get(prop.id) ?? [];
			const isUnseen = grounding === "unseen" || grounding === "imported_only";
			const allPremisesGrounded =
				premises.length > 0
					? premises.every((pid) => isStateGrounded(states.get(pid)))
					: inActiveCourse.has(prop.id);
			const isOuterFringe = isUnseen && allPremisesGrounded;
			nodeTelemetry[prop.id] = {
				retrievability,
				stability,
				grounding,
				...(courseId !== undefined ? { courseId } : {}),
				...(isOuterFringe ? { isOuterFringe: true } : {}),
			};
		}

		return { ...snapshot, nodeTelemetry };
	} catch {
		/* partial/mock store fallback */
		return snapshot;
	}
}

/** The graph view's cost surface (GET /api/graph/costs — the 2026-09 cost
 *  pill): fold every usage channel into stage totals + recent runs. A pure
 *  read over the chat records (chat-front-door runs), the notes sources
 *  (notes-front-door runs), and the naming ledger (graph-global runs);
 *  dollars are inferred by the pure core fold (core/cost-summary.ts +
 *  prices.ts) — nothing here stores or caches money. */
export function graphCosts(): GraphCostSummary {
	const chats = stores.chatStore
		.listChats()
		.flatMap((summary) => {
			const record = stores.chatStore.getChat(summary.id);
			return record?.extractions?.length
				? [{ title: record.title ?? summary.id, extractions: record.extractions }]
				: [];
		});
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

