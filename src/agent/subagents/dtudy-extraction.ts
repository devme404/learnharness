import { Type, type TSchema } from "typebox";
import type {
	ChatRecord,
	ExtractedProposition,
	GraphNode,
	KliType,
	ScopedGraphNode,
	SessionFindings,
	SurfaceTerm,
} from "../../core/contracts.ts";
import { upgradeLegacyGraphNode } from "../../core/hypergraph/projection.ts";
import type {
	ChatStore,
	CurriculumStore,
	DerivedIndexPort,
	GraphStore,
	HypergraphStore,
	IndexedNodeRecord,
} from "../../core/ports.ts";
import {
	resolveSessionScope,
	toolScopeFromResolved,
	type ToolScope,
} from "../../core/session-scope.ts";

/** Dtudy pipeline deps added beside the upstream extraction deps. */
export interface DtudyExtractionDeps {
	/** The derived search/BM25 index — synced incrementally after each merge
	 *  so freshly extracted nodes are searchable without a full rebuild. */
	derivedIndex?: DerivedIndexPort;
	/** The curriculum catalog — resolves a session's graph-context picks
	 *  back to their course for extraction scoping. */
	curriculumStore?: CurriculumStore;
	/** Re-check a material session's source before any merge writes. */
	validateSessionMaterial?: (record: ChatRecord) => Promise<boolean> | boolean;
}

/** Wrap upstream proposition props with Dtudy English-first metadata fields. */
export function dtudyPropositionProps<T extends Record<string, TSchema>>(base: T) {
	return {
		...base,
		name: Type.String({
			description:
				"A very short canonical English label — established discipline terminology, the term the discipline itself uses, " +
				"a glossary headword a textbook would print ('Will to power', 'Divine command theory', 'Chain rule'). " +
				"Use standard English even for bilingual or Chinese sources (place localized terms in surfaceTerms/aliases). " +
				"Not a sentence, needn't be unique or self-contained: this becomes the node's global label in the graph.",
		}),
		statement: Type.String({
			description:
				"One true, self-contained, world-facing core idea at full precision in standard English. Never about the " +
				'learner, the teacher, or the reading: not "the learner understands X" but "X". A misconception ' +
				"enters as its TRUE correction.",
		}),
		canonicalKey: Type.Optional(
			Type.String({
				description:
					"Optional English-first lowercase snake_case canonical identifier (e.g. 'chain_rule_composition', 'mosfet_saturation_current').",
			}),
		),
		bearerEntity: Type.Optional(
			Type.String({
				description:
					"Optional English snake_case carrier/bearer entity (e.g. 'mosfet', 'posix_mutex', 'differentiable_function').",
			}),
		),
		regime: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Optional applicability condition predicates in English (e.g. ['saturation_region', 'v_ds >= v_gs - v_th']).",
			}),
		),
		corePolarity: Type.Optional(
			Type.String({
				description:
					"Optional short canonical polarity token in English (e.g. 'positive', 'negative', 'neutral', or short snake_case label). Never paste the full statement.",
			}),
		),
		surfaceTerms: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Optional localized surface terms, Chinese translations, aliases, or abbreviations used in the source.",
			}),
		),
		kliType: Type.Optional(
			Type.Union(
				[
					Type.Literal("fact"),
					Type.Literal("procedure"),
					Type.Literal("principle"),
					Type.Literal("strategy"),
				],
				{
					description: 'Optional KLI knowledge-component type: "fact", "procedure", "principle", or "strategy".',
				},
			),
		),
	};
}

export function dtudyFindingsToolDescription(subject: "session" | "notes"): string {
	return `Submit the ${subject} findings with English-first canonical proposition name/statement and optional ` +
		"structured metadata (canonicalKey, bearerEntity, regime, surfaceTerms, kliType).";
}

export const DTUDY_EXTRACTOR_SELECTION = `Extract the load-bearing ideas of the subject — what a reference on it would teach. Stay tight: at most 3 to 5
enduring, textbook-grade core propositions per batch. An idea earns its place only when the source's arguments run
through it — examples, notation glosses, and restatements that no argument needs are not core ideas. When THE GRAPH
SO FAR already holds an idea, reference its n_… id in chains and keep deriving from it instead of minting another
node. Never submit as a standalone proposition: a teaching metaphor or analogy (a "shadow", "spoke", "clock",
"ledger" or "ladder" figure), a transitional sentence or derivation scaffold, a reworded restatement of a concept
the graph already holds, the numeric result of a single worked example, or an applicability condition that belongs
in the parent concept's regime.`;

export function dtudyAuditorMetadata(p: ExtractedStructuredProposition) {
	return {
		...(p.canonicalKey ? { canonicalKey: p.canonicalKey } : {}),
		...(p.bearerEntity ? { bearerEntity: p.bearerEntity } : {}),
		...(p.regime?.length ? { regime: p.regime } : {}),
		...(p.surfaceTerms?.length ? { surfaceTerms: p.surfaceTerms } : {}),
		...(p.kliType ? { kliType: p.kliType } : {}),
	};
}

export type ExtractedStructuredProposition = ExtractedProposition & {
	canonicalKey?: string;
	bearerEntity?: string;
	regime?: string[];
	corePolarity?: string;
	surfaceTerms?: string[];
	kliType?: KliType;
};

export interface StructuredSessionFindings extends SessionFindings {
	propositions: ExtractedStructuredProposition[];
}

function normalizeSnakeCase(raw: string | undefined): string {
	if (!raw) return "";
	return raw
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
}

function inferSurfaceLang(term: string): string {
	if (/[\u4e00-\u9fff]/.test(term)) return "zh";
	if (/[\u3040-\u30ff]/.test(term)) return "ja";
	return "en";
}

function normalizeRegimes(raw: ReadonlyArray<string> | undefined): string[] {
	if (!raw) return [];
	const out: string[] = [];
	for (const item of raw) {
		const trimmed = item.trim();
		if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed);
	}
	return out;
}

/** The polarity field is a SHORT token, never prose: a full statement
 *  pasted here pollutes every downstream polarity consumer. Anything
 *  sentence-shaped collapses to the neutral default. */
export function normalizeCorePolarity(raw?: string): string {
	const trimmed = raw?.trim() ?? "";
	if (trimmed.length > 0 && trimmed.length <= 48 && !/[.!?。！？]/.test(trimmed)) {
		return normalizeSnakeCase(trimmed) || "positive";
	}
	return "positive";
}

/** An existing node's polarity survives only when it is already a real
 *  token (not the old statement-as-polarity corruption). */
function isRetainableCorePolarity(value: string | undefined, statement: string): value is string {
	if (!value) return false;
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed.length > 48) return false;
	if (trimmed === statement.trim()) return false;
	return !/[.!?。！？]/.test(trimmed);
}

function mergeAliases(...groups: ReadonlyArray<ReadonlyArray<string>>): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const group of groups) {
		for (const raw of group) {
			const alias = raw.trim();
			if (alias.length === 0 || seen.has(alias)) continue;
			seen.add(alias);
			out.push(alias);
		}
	}
	return out;
}

function toSurfaceTerms(raw: ReadonlyArray<string> | undefined): SurfaceTerm[] {
	if (!raw) return [];
	const seen = new Set<string>();
	const out: SurfaceTerm[] = [];
	for (const item of raw) {
		const term = item.trim();
		if (!term) continue;
		const lang = inferSurfaceLang(term);
		const key = `${lang}\u0000${term}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ term, lang });
	}
	return out;
}

function mergeSurfaceTerms(existing: ReadonlyArray<SurfaceTerm>, incoming: ReadonlyArray<SurfaceTerm>): SurfaceTerm[] {
	const seen = new Set<string>();
	const out: SurfaceTerm[] = [];
	for (const item of [...existing, ...incoming]) {
		const term = item.term.trim();
		if (!term) continue;
		const key = `${item.lang}\u0000${term}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ ...item, term });
	}
	return out;
}

function hasStructuredMetadata(p: ExtractedStructuredProposition): boolean {
	return (
		p.canonicalKey !== undefined ||
		p.bearerEntity !== undefined ||
		p.regime !== undefined ||
		p.corePolarity !== undefined ||
		p.surfaceTerms !== undefined ||
		p.kliType !== undefined
	);
}

export interface ExtractionScope {
	isCourseBound: boolean;
	courseIds: readonly string[];
	/** Restricted/legacy-uncertain scope: extract nothing into the graph. */
	blocked?: boolean;
	/** Scope upper bound for candidate/link/chain filtering; null = free. */
	allowedNodeIds?: ReadonlySet<string> | null;
	/** Canonical target ids confirmed at creation. */
	targetNodeIds?: string[];
	/** Tool-level scope passed to the auditor's candidate tools. */
	toolScope?: ToolScope;
}

/** A link to an existing node must ENRICH it — the first line's identity
 *  (name, statement, role, polarity) stands; the session's phrasing joins
 *  the aliases instead of overwriting the node. A new node inherits the
 *  session's course binding and, in a course session, is supporting only. */
function buildScopedNodeFromExtraction(
	appended: GraphNode,
	p: ExtractedStructuredProposition,
	prevRaw: GraphNode | ScopedGraphNode | undefined,
	scope?: ExtractionScope,
): ScopedGraphNode {
	const incomingKey = normalizeSnakeCase(p.canonicalKey);
	const incomingBearer = normalizeSnakeCase(p.bearerEntity);
	const incomingRegime = normalizeRegimes(p.regime);
	const incomingSurface = toSurfaceTerms(p.surfaceTerms);

	if (prevRaw) {
		const prev = upgradeLegacyGraphNode(prevRaw);
		const prevHasBearer = prev.bearer.entity.trim().length > 0 && prev.bearer.entity.trim().toLowerCase() !== "unknown";
		const bearer = prevHasBearer
			? prev.bearer
			: incomingBearer
				? { kind: "other" as const, entity: incomingBearer }
				: prev.bearer;
		const canonicalKey = prevHasBearer ? prev.canonicalKey : (incomingKey || prev.canonicalKey);
		const kliType = prevHasBearer ? prev.kliType : (p.kliType ?? prev.kliType);
		// Alternate phrasings the extractor attached to this known idea are
		// aliases, never a replacement for the canonical identity.
		const alternates: string[] = [];
		if (appended.statement.trim().length > 0 && appended.statement.trim() !== prev.statement.trim()) {
			alternates.push(appended.statement);
		}
		if (appended.name.trim().length > 0 && appended.name.trim() !== prev.name.trim()) {
			alternates.push(appended.name);
		}
		const corePolarity = isRetainableCorePolarity(prev.corePolarity, prev.statement)
			? prev.corePolarity
			: normalizeCorePolarity(p.corePolarity);
		return {
			...prev,
			id: appended.id,
			canonicalKey,
			name: prev.name,
			statement: prev.statement,
			courseIds: [...new Set([...prev.courseIds, ...(scope?.courseIds ?? [])])],
			nodeRole: prev.nodeRole,
			bearer,
			regime: [...new Set([...prev.regime, ...incomingRegime])],
			corePolarity,
			kliType,
			surfaceTerms: mergeSurfaceTerms(prev.surfaceTerms, incomingSurface),
			aliases: mergeAliases(prev.aliases, appended.aliases, alternates),
			provenance: [...appended.provenance],
			createdAt: appended.createdAt,
			enrichmentStatus: bearer.entity !== "unknown" ? "complete" : "pending_enrichment",
		};
	}

	const canonicalKey = incomingKey || normalizeSnakeCase(appended.name) || appended.id.toLowerCase();
	const bearerEntity = incomingBearer || "unknown";
	return {
		id: appended.id,
		canonicalKey,
		name: appended.name,
		statement: appended.statement,
		courseIds: [...(scope?.courseIds ?? [])],
		nodeRole: scope?.isCourseBound ? "supporting" : "concept",
		bearer: { kind: "other", entity: bearerEntity },
		regime: incomingRegime,
		corePolarity: normalizeCorePolarity(p.corePolarity),
		kliType: p.kliType ?? "principle",
		repTags: [],
		surfaceTerms: incomingSurface,
		aliases: [...appended.aliases],
		provenance: [...appended.provenance],
		createdAt: appended.createdAt,
		enrichmentStatus: bearerEntity !== "unknown" ? "complete" : "pending_enrichment",
	};
}

/**
 * Upgrade newly appended node lines in-place when any extracted proposition
 * includes optional English-first / ScopedGraphNode metadata, or when the
 * session is course-bound (its nodes owe courseIds + the supporting role).
 * Legacy batches outside a course session incur zero extra ledger writes.
 */
function persistStructuredPropositionMetadata(
	graphStore: GraphStore,
	findings: StructuredSessionFindings,
	beforeNodes: ReadonlyArray<GraphNode>,
	scope?: ExtractionScope,
): void {
	if (!findings.propositions.some(hasStructuredMetadata) && !scope?.isCourseBound) return;

	const seenPropIds = new Set<string>();
	const uniqueProps: ExtractedStructuredProposition[] = [];
	for (const p of findings.propositions) {
		if (seenPropIds.has(p.id)) continue;
		seenPropIds.add(p.id);
		uniqueProps.push(p);
	}

	const afterNodes = graphStore.readNodes();
	if (afterNodes.length < beforeNodes.length + uniqueProps.length) return;

	const latestById = new Map<string, GraphNode | ScopedGraphNode>();
	for (const node of beforeNodes) latestById.set(node.id, node);

	const updatedNodes: Array<GraphNode | ScopedGraphNode> = [...afterNodes];
	let changed = false;

	for (let i = 0; i < uniqueProps.length; i++) {
		const p = uniqueProps[i]!;
		const lineIndex = beforeNodes.length + i;
		const appended = afterNodes[lineIndex];
		if (!appended) continue;
		if (hasStructuredMetadata(p) || scope?.isCourseBound) {
			const scoped = buildScopedNodeFromExtraction(
				appended,
				p,
				latestById.get(appended.id),
				scope,
			);
			updatedNodes[lineIndex] = scoped;
			latestById.set(appended.id, scoped);
			changed = true;
		} else {
			latestById.set(appended.id, appended);
		}
	}

	if (!changed) return;
	if ("rewriteHypergraphLedgers" in graphStore && typeof graphStore.rewriteHypergraphLedgers === "function") {
		(graphStore as HypergraphStore).rewriteHypergraphLedgers({ nodes: updatedNodes });
	} else {
		graphStore.rewriteLedgers({ nodes: updatedNodes as GraphNode[] });
	}
}

/** The session's own extraction scope (owner decision, 2026-12-13): a
 *  course-bound session (any of its graph-context picks belongs to a
 *  course, by node courseIds or by chapter membership) inherits that
 *  course for every node it creates and may only create `supporting`
 *  nodes. A plain session or a notes import stays `concept`-scoped. */
export function resolveSessionExtractionScope(
	record: ChatRecord,
	graphStore: GraphStore,
	curriculumStore?: CurriculumStore,
): ExtractionScope {
	const store = graphStore as Partial<HypergraphStore>;
	const tombstones =
		typeof store.readTombstones === "function" ? store.readTombstones() : [];
	const scoped =
		typeof store.readScopedNodes === "function"
			? store.readScopedNodes()
			: graphStore.readNodes().map((node) => upgradeLegacyGraphNode(node));
	let curriculum: { courses: ReturnType<CurriculumStore["readCourses"]>["courses"]; chapters: ReturnType<CurriculumStore["readCourses"]>["chapters"] } | undefined;
	if (curriculumStore) {
		try {
			const snap = curriculumStore.readCourses();
			curriculum = { courses: snap.courses, chapters: snap.chapters };
		} catch {
			// An unreadable curriculum must not grant a guessed course; scope
			// stays restricted to the persisted binding.
		}
	}
	const resolved = resolveSessionScope({
		record,
		graph: { nodes: scoped, chains: graphStore.readChains() },
		...(curriculum ? { curriculum } : {}),
		tombstones,
	});
	if (resolved.status === "restricted" || !resolved.graphWritable) {
		return {
			isCourseBound: Boolean(resolved.courseId),
			courseIds: resolved.courseId ? [resolved.courseId] : [],
			blocked: true,
			allowedNodeIds: new Set<string>(),
			targetNodeIds: [],
		};
	}
	if (resolved.status === "free") {
		return {
			isCourseBound: false,
			courseIds: [],
			blocked: false,
			allowedNodeIds: null,
			targetNodeIds: [],
		};
	}
	return {
		isCourseBound: Boolean(resolved.courseId),
		courseIds: resolved.courseId ? [resolved.courseId] : [],
		blocked: false,
		allowedNodeIds: resolved.allowedNodeIds,
		targetNodeIds: resolved.targetNodes.map((node) => node.id),
		toolScope: toolScopeFromResolved(resolved),
	};
}
function toIndexedNode(node: ScopedGraphNode): IndexedNodeRecord {
	return {
		id: node.id,
		name: node.name,
		statement: node.statement,
		aliases: [...node.aliases, ...node.surfaceTerms.map((s) => s.term)],
		courseIds: [...node.courseIds],
		canonicalKey: node.canonicalKey,
		bearerEntity: node.bearer.entity,
		regime: [...node.regime],
		retired: false,
	};
}

/** Fold every ledger row of ONE node into the single record the derived
 *  index stores (2026-12-13). Link-append rows carry the enrichment a
 *  later session added — aliases, localized terms, course bindings,
 *  regimes, an upgraded bearer/canonicalKey — so indexing the first row
 *  alone loses it. Identity stays the first row's (getGraph's law). */
function mergeScopedRowsForIndex(rows: ReadonlyArray<ScopedGraphNode>): ScopedGraphNode {
	const base = rows[0]!;
	const hasRealBearer = (node: ScopedGraphNode): boolean => {
		const entity = node.bearer.entity.trim().toLowerCase();
		return entity.length > 0 && entity !== "unknown";
	};
	let bearer = base.bearer;
	let canonicalKey = base.canonicalKey;
	if (!hasRealBearer(base)) {
		for (let i = rows.length - 1; i >= 0; i--) {
			const row = rows[i]!;
			if (!hasRealBearer(row)) continue;
			bearer = row.bearer;
			canonicalKey = row.canonicalKey;
			break;
		}
	}
	const alternates: string[] = [];
	for (const row of rows.slice(1)) {
		if (row.name.trim().length > 0 && row.name.trim() !== base.name.trim()) alternates.push(row.name);
		if (row.statement.trim().length > 0 && row.statement.trim() !== base.statement.trim()) {
			alternates.push(row.statement);
		}
	}
	return {
		...base,
		bearer,
		canonicalKey,
		aliases: mergeAliases(...rows.map((row) => row.aliases), alternates),
		surfaceTerms: rows.reduce<SurfaceTerm[]>(
			(acc, row) => mergeSurfaceTerms(acc, row.surfaceTerms),
			[],
		),
		courseIds: [...new Set(rows.flatMap((row) => row.courseIds))],
		regime: [...new Set(rows.flatMap((row) => row.regime))],
	};
}

/** Push the nodes this merge touched into the derived index (the search /
 *  BM25 view). Rows appended by the merge cover both new nodes and
 *  link-appends, so `beforeNodes.length` is the exact boundary. */
async function syncTouchedNodesToDerivedIndex(
	deps: { derivedIndex?: DerivedIndexPort; graphStore: GraphStore },
	beforeNodes: ReadonlyArray<GraphNode>,
	jobKey: string,
): Promise<void> {
	const { derivedIndex, graphStore } = deps;
	if (!derivedIndex) return;
	const touchedIds = [...new Set(graphStore.readNodes().slice(beforeNodes.length).map((node) => node.id))];
	if (touchedIds.length === 0) return;
	const store = graphStore as Partial<HypergraphStore>;
	const scoped =
		typeof store.readScopedNodes === "function"
			? store.readScopedNodes()
			: graphStore.readNodes().map((node) => upgradeLegacyGraphNode(node));
	const touchedIdSet = new Set(touchedIds);
	const rowsById = new Map<string, ScopedGraphNode[]>();
	for (const node of scoped) {
		if (!touchedIdSet.has(node.id)) continue;
		const rows = rowsById.get(node.id);
		if (rows) rows.push(node);
		else rowsById.set(node.id, [node]);
	}
	const touchedNodes = touchedIds
		.map((id) => rowsById.get(id))
		.filter((rows): rows is ScopedGraphNode[] => rows !== undefined && rows.length > 0)
		.map(mergeScopedRowsForIndex);
	if (touchedNodes.length === 0) return;
	try {
		await derivedIndex.syncIncremental({ nodes: touchedNodes.map(toIndexedNode) });
	} catch (err) {
		console.warn(`[extraction ${jobKey}] derivedIndex sync failed:`, err);
	}
}

export interface DtudyChatScopeGate {
	blocked: boolean;
	scope: ExtractionScope;
}

export function dtudySessionScopeStart(
	chatId: string,
	graphStore: GraphStore,
	deps: DtudyExtractionDeps,
	chatStore: ChatStore,
): DtudyChatScopeGate {
	const scopeRecord = chatStore.getChat(chatId);
	const scope: ExtractionScope = scopeRecord
		? resolveSessionExtractionScope(scopeRecord, graphStore, deps.curriculumStore)
		: { isCourseBound: false, courseIds: [], blocked: false, allowedNodeIds: null };
	if (scope.blocked) {
		console.info(`[extraction ${chatId}] skipped — session scope is restricted or unavailable`);
		return { blocked: true, scope };
	}
	return { blocked: false, scope };
}

export async function dtudyValidateSessionBeforeMerge(
	chatId: string,
	sessionScope: ExtractionScope,
	deps: DtudyExtractionDeps,
	stores: { chatStore: ChatStore; graphStore: GraphStore },
): Promise<Error | undefined> {
	const freshRecord = stores.chatStore.getChat(chatId);
	if (!freshRecord) {
		const gone = new Error(`chat deleted mid-run: ${chatId}`);
		gone.name = "AbortError";
		return gone;
	}
	const freshScope = resolveSessionExtractionScope(
		freshRecord,
		stores.graphStore,
		deps.curriculumStore,
	);
	if (
		freshScope.blocked ||
		freshScope.isCourseBound !== sessionScope.isCourseBound ||
		JSON.stringify(freshScope.courseIds) !== JSON.stringify(sessionScope.courseIds) ||
		JSON.stringify([...(freshScope.allowedNodeIds ?? [])].sort()) !==
			JSON.stringify([...(sessionScope.allowedNodeIds ?? [])].sort())
	) {
		return new Error("Session scope changed before extraction merge; nothing was written.");
	}
	if (
		freshRecord.learningContext?.material &&
		deps.validateSessionMaterial &&
		!(await deps.validateSessionMaterial(freshRecord))
	) {
		return new Error("Selected material changed before extraction merge; nothing was written.");
	}
	return undefined;
}

export function dtudyMergeScopeOption(sessionScope: ExtractionScope) {
	return {
		scope: {
			allowedNodeIds: sessionScope.allowedNodeIds ?? null,
			courseIds: sessionScope.courseIds,
		},
	};
}

export function dtudyPersistStructuredMetadata(
	graphStore: GraphStore,
	findings: StructuredSessionFindings,
	beforeNodes: ReadonlyArray<GraphNode>,
	scope?: ExtractionScope,
): void {
	persistStructuredPropositionMetadata(graphStore, findings, beforeNodes, scope);
}

export async function dtudySyncDerivedIndex(
	deps: { derivedIndex?: DerivedIndexPort; graphStore: GraphStore },
	beforeNodes: ReadonlyArray<GraphNode>,
	jobKey: string,
): Promise<void> {
	await syncTouchedNodesToDerivedIndex(deps, beforeNodes, jobKey);
}
