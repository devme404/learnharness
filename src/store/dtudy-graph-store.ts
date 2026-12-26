/**
 * Dtudy hypergraph ledger extension for the upstream GraphStore adapter
 * (thin seam): scoped-node reads, cross-scope edges, tombstones, and the
 * synchronous multi-ledger rewrite used by deletion/migration. The base
 * v1 node/chain/coverage/checkpoint ledgers stay in `graph.ts`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { HYPERGRAPH_FILES } from "../../config.ts";
import { assertGraphFormat, ensureGraphFormat } from "./graph-format.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";
import { upgradeLegacyGraphNode } from "../core/hypergraph/projection.ts";
import type {
	CoverageEntry,
	CrossScopeEdge,
	GraphChain,
	GraphNode,
	ScopedGraphNode,
	SessionCheckpoint,
	TombstoneEntry,
} from "../core/contracts.ts";
import type { GraphStore, HypergraphLedgerRewriteInput, HypergraphStore } from "../core/ports.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isString = (v: unknown): v is string => typeof v === "string";

const CROSS_EDGE_KINDS = new Set(["refines", "isomorphic_to", "confusable_with", "homonym_conflict"]);

const isCrossScopeEdge = (v: unknown): v is CrossScopeEdge => {
	if (
		!isRecord(v) ||
		!isString(v.id) ||
		!isString(v.kind) ||
		!CROSS_EDGE_KINDS.has(v.kind) ||
		!isString(v.fromNodeId) ||
		!isString(v.toNodeId) ||
		!isString(v.createdAt)
	) {
		return false;
	}
	if (v.separatingFeature !== undefined && !isString(v.separatingFeature)) return false;
	if (
		v.mappingSpec !== undefined &&
		(!Array.isArray(v.mappingSpec) ||
			!v.mappingSpec.every((item) => isRecord(item) && isString(item.fromRole) && isString(item.toRole)))
	) {
		return false;
	}
	return true;
};

const isTombstoneEntry = (v: unknown): v is TombstoneEntry => {
	if (!isRecord(v) || !isString(v.id) || !isString(v.kind) || !isString(v.createdAt)) return false;
	if (v.kind === "merge_into") {
		return Array.isArray(v.fromIds) && v.fromIds.every(isString) && isString(v.toId) && isString(v.reason);
	}
	if (v.kind === "split_into") {
		return isString(v.fromId) && isString(v.coreId) && isString(v.deltaId) && isString(v.reason);
	}
	if (v.kind === "regime_narrowed") {
		return isString(v.nodeId) && Array.isArray(v.addedRegimes) && v.addedRegimes.every(isString);
	}
	return false;
};

function appendLineAbsent<T>(file: string, record: T): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	ensureGraphFormat(); // the lazy format stamp (graph-format.ts)
	fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf-8");
}

function readValidAbsent<T>(file: string, isValid: (v: unknown) => v is T): T[] {
	assertGraphFormat(); // honest refusal on a newer-stamped data dir
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf-8");
	} catch {
		return [];
	}
	const out: unknown[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			out.push(JSON.parse(trimmed));
		} catch {
			// Corrupt line: skip rather than fail the whole read.
		}
	}
	if (out.length === 0) return [];
	return out.filter(isValid);
}

function writeJsonlLedger(file: string, records: readonly unknown[]): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	// JSONL: one record per line, trailing newline — the reader must see
	// exactly what appendLine would have written.
	const body = records.map((record) => JSON.stringify(record)).join("\n") + (records.length > 0 ? "\n" : "");
	writeFileAtomicSync(file, body);
	removeLeftoverTemps(file); // crash leftovers would still hold the purged records
}

export function decorateGraphStore<T extends GraphStore>(base: T): HypergraphStore {
	let decorated!: HypergraphStore;
	decorated = {
		...base,
		appendScopedNode(node: ScopedGraphNode): void {
			base.appendNode(node as unknown as GraphNode);
		},
		readScopedNodes(): ScopedGraphNode[] {
			return base.readNodes().map((node) => upgradeLegacyGraphNode(node));
		},
		appendCrossEdge(edge: CrossScopeEdge): void {
			appendLineAbsent(HYPERGRAPH_FILES.crossEdges, edge);
		},
		readCrossEdges(): CrossScopeEdge[] {
			return readValidAbsent(HYPERGRAPH_FILES.crossEdges, isCrossScopeEdge);
		},
		appendTombstone(entry: TombstoneEntry): void {
			appendLineAbsent(HYPERGRAPH_FILES.tombstones, entry);
		},
		readTombstones(): TombstoneEntry[] {
			return readValidAbsent(HYPERGRAPH_FILES.tombstones, isTombstoneEntry);
		},
		rewriteHypergraphLedgers(next: HypergraphLedgerRewriteInput): void {
			const baseNext: {
				nodes?: GraphNode[];
				chains?: GraphChain[];
				coverage?: CoverageEntry[];
				checkpoints?: SessionCheckpoint[];
			} = {};
			if (next.nodes !== undefined) baseNext.nodes = next.nodes as GraphNode[];
			if (next.chains !== undefined) baseNext.chains = next.chains;
			if (next.coverage !== undefined) baseNext.coverage = next.coverage;
			if (next.checkpoints !== undefined) baseNext.checkpoints = next.checkpoints;
			if (
				baseNext.nodes !== undefined ||
				baseNext.chains !== undefined ||
				baseNext.coverage !== undefined ||
				baseNext.checkpoints !== undefined
			) {
				decorated.rewriteLedgers(baseNext);
			}
			if (next.crossEdges !== undefined) writeJsonlLedger(HYPERGRAPH_FILES.crossEdges, next.crossEdges);
			if (next.tombstones !== undefined) writeJsonlLedger(HYPERGRAPH_FILES.tombstones, next.tombstones);
		},
	};
	return decorated;
}
