/**
 * Hypergraph & scope contracts (Cognitive Harness 2.0, §2.2).
 *
 * Pure types and browser-safe constants for scoped knowledge-graph nodes,
 * cross-scope semantic relations, and immutable tombstone redirects.
 */

import type { ProvenancePoint } from "./graph.ts";

/** FSRS fitting memory pool identifier (used for parameter pooling, never blocks graph merges). */
export type MemoryPoolId =
	| "formal_derivation"
	| "factual_lexicon"
	| "procedural_execution"
	| "argumentative_case";

export type NodeRole = "concept" | "language_semantic_rule" | "supporting";

export type BearerKind =
	| "abstract_formal"
	| "physical_device"
	| "software_system"
	| "social_economic_entity"
	| "biological_system"
	| "other";

export interface NodeBearer {
	kind: BearerKind;
	/** English snake_case carrier name, e.g. "mosfet", "bjt", "posix_mutex", "linear_operator". */
	entity: string;
}

export type KliType = "fact" | "procedure" | "principle" | "strategy";

export interface SurfaceTerm {
	term: string;
	lang: string;
	courseId?: string;
}

export interface ScopedGraphNode {
	/** "n_<hex12>" */
	id: string;
	/** English-First lowercase snake_case canonical identifier. */
	canonicalKey: string;
	/** Standard English short title. */
	name: string;
	/** Standard English proposition statement. */
	statement: string;
	/** Courses sharing this proposition. */
	courseIds: string[];
	nodeRole: NodeRole;
	bearer: NodeBearer;
	/** Applicability condition predicates in English. */
	regime: string[];
	/** Core behavioral or conclusion polarity summary in English. */
	corePolarity: string;
	kliType: KliType;
	/** Domain-declared representation tags. */
	repTags: string[];
	surfaceTerms: SurfaceTerm[];
	aliases: string[];
	provenance: ProvenancePoint[];
	createdAt: string;
	/** Present when lazily upgraded from a legacy v1 GraphNode lacking bearer/regime metadata. */
	enrichmentStatus?: "complete" | "pending_enrichment";
}

export type CrossScopeEdgeKind =
	| "refines"
	| "isomorphic_to"
	| "confusable_with"
	| "homonym_conflict";

export interface CrossScopeEdge {
	/** "ce_<hex12>" */
	id: string;
	kind: CrossScopeEdgeKind;
	fromNodeId: string;
	toNodeId: string;
	/** Required for confusable_with / homonym_conflict (English). */
	separatingFeature?: string;
	mappingSpec?: Array<{ fromRole: string; toRole: string }>;
	createdAt: string;
}

export type TombstoneEntry =
	| {
			id: string;
			kind: "merge_into";
			fromIds: string[];
			toId: string;
			reason: string;
			createdAt: string;
	  }
	| {
			id: string;
			kind: "split_into";
			fromId: string;
			coreId: string;
			deltaId: string;
			reason: string;
			createdAt: string;
	  }
	| {
			id: string;
			kind: "regime_narrowed";
			nodeId: string;
			addedRegimes: string[];
			createdAt: string;
	  };
