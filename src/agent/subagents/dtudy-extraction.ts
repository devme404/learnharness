import { Type, type TSchema } from "typebox";
import type {
	AuditVerdicts,
	BearerKind,
	ChatRecord,
	ExtractedProposition,
	GraphNode,
	KliType,
	ScopedGraphNode,
	SessionFindings,
	SurfaceTerm,
} from "../../core/contracts.ts";
import {
	inferBearerKind,
	normalizeKliType,
	resolveTombstoneChain,
	sanitizeAliases,
	upgradeLegacyGraphNode,
} from "../../core/hypergraph/index.ts";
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
		bearerKind: Type.Optional(
			Type.Union(
				[
					Type.Literal("abstract_formal"),
					Type.Literal("physical_device"),
					Type.Literal("software_system"),
					Type.Literal("social_economic_entity"),
					Type.Literal("biological_system"),
					Type.Literal("other"),
				],
				{
					description:
						'Optional carrier/bearer kind: "abstract_formal", "physical_device", "software_system", "social_economic_entity", "biological_system", or "other".',
				},
			),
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
		repTags: Type.Optional(
			Type.Array(Type.String(), {
				description:
					'Optional representation tags in lowercase snake_case (e.g. ["symbolic", "verbal", "graphical"]).',
			}),
		),
	};
}

export function dtudyFindingsToolDescription(subject: "session" | "notes"): string {
	return `Submit the ${subject} findings with English-first canonical proposition name/statement and optional ` +
		"structured metadata (canonicalKey, bearerEntity, bearerKind, regime, surfaceTerms, kliType, repTags).";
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
		...(p.bearerKind ? { bearerKind: p.bearerKind } : {}),
		...(p.regime?.length ? { regime: p.regime } : {}),
		...(p.surfaceTerms?.length ? { surfaceTerms: p.surfaceTerms } : {}),
		...(p.kliType ? { kliType: p.kliType } : {}),
		...(p.repTags?.length ? { repTags: p.repTags } : {}),
	};
}

export type ExtractedStructuredProposition = ExtractedProposition & {
	canonicalKey?: string;
	bearerEntity?: string;
	bearerKind?: BearerKind;
	regime?: string[];
	corePolarity?: string;
	surfaceTerms?: string[];
	kliType?: KliType;
	repTags?: string[];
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

function normalizeRepTags(raw: ReadonlyArray<string> | undefined): string[] {
	if (!raw) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of raw) {
		const tag = normalizeSnakeCase(item);
		if (tag.length === 0 || seen.has(tag)) continue;
		seen.add(tag);
		out.push(tag);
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
		p.bearerKind !== undefined ||
		p.regime !== undefined ||
		p.corePolarity !== undefined ||
		p.surfaceTerms !== undefined ||
		p.kliType !== undefined ||
		p.repTags !== undefined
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
			? {
					...prev.bearer,
					kind:
						prev.bearer.kind === "other"
							? inferBearerKind(prev.bearer.entity, p.bearerKind ?? prev.bearer.kind)
							: prev.bearer.kind,
				}
			: incomingBearer
				? { kind: inferBearerKind(incomingBearer, p.bearerKind), entity: incomingBearer }
				: {
						...prev.bearer,
						kind: inferBearerKind(prev.bearer.entity, p.bearerKind ?? prev.bearer.kind),
					};
		const canonicalKey = prevHasBearer ? prev.canonicalKey : (incomingKey || prev.canonicalKey);
		const kliType = prevHasBearer
			? normalizeKliType(prev.kliType)
			: normalizeKliType(p.kliType ?? prev.kliType);
		// Alternate short labels the extractor attached to this known idea are
		// aliases, never a replacement for the canonical identity and never full
		// paragraph statements.
		const alternates: string[] = [];
		const appendedName = appended.name.trim();
		if (appendedName.length > 0 && appendedName !== prev.name.trim() && appendedName.length <= 80) {
			alternates.push(appendedName);
		}
		const appendedStatement = appended.statement.trim();
		if (appendedStatement.length > 0 && appendedStatement !== prev.statement.trim()) {
			alternates.push(...sanitizeAliases([appendedStatement], 80));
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
			repTags: normalizeRepTags([...(prev.repTags ?? []), ...(p.repTags ?? [])]),
			surfaceTerms: mergeSurfaceTerms(prev.surfaceTerms, incomingSurface),
			aliases: sanitizeAliases(mergeAliases(prev.aliases, appended.aliases, alternates)),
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
		bearer: { kind: inferBearerKind(bearerEntity, p.bearerKind), entity: bearerEntity },
		regime: incomingRegime,
		corePolarity: normalizeCorePolarity(p.corePolarity),
		kliType: normalizeKliType(p.kliType),
		repTags: normalizeRepTags(p.repTags),
		surfaceTerms: incomingSurface,
		aliases: sanitizeAliases(appended.aliases),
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
		const rowName = row.name.trim();
		if (rowName.length > 0 && rowName !== base.name.trim() && rowName.length <= 80) {
			alternates.push(rowName);
		}
		const rowStatement = row.statement.trim();
		if (rowStatement.length > 0 && rowStatement !== base.statement.trim()) {
			alternates.push(...sanitizeAliases([rowStatement], 80));
		}
	}
	return {
		...base,
		bearer,
		canonicalKey,
		repTags: normalizeRepTags(rows.flatMap((row) => row.repTags ?? [])),
		aliases: sanitizeAliases(mergeAliases(...rows.map((row) => row.aliases), alternates)),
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

function normalizeExactMatchName(raw: string): string {
	return raw
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
		.trim();
}

/**
 * Deterministic exact-match link backfill for course-bound extraction sessions:
 * when the auditor leaves a proposition unlinked even though an active in-scope
 * node shares its exact normalized `name` or `canonicalKey`, fill the link
 * (preferring `concept` over `supporting`, and only when the preferred match is unique).
 */
export function dtudyFillExactAuditLinks(
	findings: StructuredSessionFindings,
	verdicts: AuditVerdicts,
	graphStore: GraphStore,
	scope?: ExtractionScope,
): AuditVerdicts {
	if (!scope?.isCourseBound) return verdicts;

	const store = graphStore as Partial<HypergraphStore>;
	const tombstones =
		typeof store.readTombstones === "function" ? store.readTombstones() : [];
	const rawNodes =
		typeof store.readScopedNodes === "function"
			? store.readScopedNodes()
			: graphStore.readNodes().map((node) => upgradeLegacyGraphNode(node));

	const allowed = scope.allowedNodeIds ?? null;
	const activeById = new Map<string, ScopedGraphNode>();
	for (const node of rawNodes) {
		if (resolveTombstoneChain(node.id, tombstones) !== node.id) continue;
		if (allowed !== null && !allowed.has(node.id)) continue;
		const prev = activeById.get(node.id);
		if (!prev) {
			activeById.set(node.id, node);
		} else {
			activeById.set(node.id, {
				...prev,
				nodeRole:
					prev.nodeRole === "concept" || node.nodeRole === "concept"
						? "concept"
						: prev.nodeRole,
			});
		}
	}

	const activeNodes = [...activeById.values()];
	const alreadyLinked = new Set(verdicts.links.map((link) => link.id));
	const addedLinks: AuditVerdicts["links"] = [];

	for (const p of findings.propositions) {
		if (alreadyLinked.has(p.id)) continue;
		const propNormName = normalizeExactMatchName(p.name);
		const propNormKey = normalizeSnakeCase(p.canonicalKey);
		if (!propNormName && !propNormKey) continue;

		const matches = activeNodes.filter((node) => {
			if (propNormName && normalizeExactMatchName(node.name) === propNormName) {
				return true;
			}
			if (propNormKey && normalizeSnakeCase(node.canonicalKey) === propNormKey) {
				return true;
			}
			return false;
		});
		if (matches.length === 0) continue;

		const conceptMatches = matches.filter((m) => m.nodeRole === "concept");
		const supportingMatches = matches.filter((m) => m.nodeRole === "supporting");
		let chosen: ScopedGraphNode | undefined;
		if (conceptMatches.length === 1) {
			chosen = conceptMatches[0];
		} else if (conceptMatches.length === 0 && supportingMatches.length === 1) {
			chosen = supportingMatches[0];
		}
		if (chosen) {
			alreadyLinked.add(p.id);
			addedLinks.push({ id: p.id, linkTo: chosen.id });
		}
	}

	if (addedLinks.length === 0) return verdicts;
	return {
		...verdicts,
		links: [...verdicts.links, ...addedLinks],
	};
}

export async function dtudySyncDerivedIndex(
	deps: { derivedIndex?: DerivedIndexPort; graphStore: GraphStore },
	beforeNodes: ReadonlyArray<GraphNode>,
	jobKey: string,
): Promise<void> {
	await syncTouchedNodesToDerivedIndex(deps, beforeNodes, jobKey);
}
