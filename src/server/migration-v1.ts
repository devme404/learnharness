/**
 * LearnHarness v1 -> Cognitive Harness 2.0 migration & closed-term cold sharding
 * (Cognitive Harness 2.0, §2.1, §9, §10).
 *
 *  1. `migrateLegacyGraphAndFlashcards(deps)`:
 *     Non-destructively upgrades legacy v1 `graph/nodes.jsonl` entries to
 *     `ScopedGraphNode` (flagging missing `bearer`/`regime` as
 *     `pending_enrichment`), and idempotently seeds reviewed FSRS-6 state from
 *     `core-plugin-data/flashcards/` into `epistemic/events.jsonl`
 *     (`eventId: "v1_flashcard_seed:<nodeId>"`).
 *
 *  2. `archiveClosedTermEvents(input)`:
 *     Losslessly shards closed/archived term events from active `events.jsonl`
 *     into `events-archive-<termId>.jsonl` (preserving exact `replayEpistemicState`
 *     equivalence across archives + active ledger + tombstones) and cleans up
 *     `lab-cache` directories older than 90 days.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { EPISTEMIC_FILES, LAB_CACHE_DIR, PATHS } from "../../config.ts";
import type { EpistemicEvent } from "../core/contracts/epistemic.ts";
import type { GraphNode } from "../core/contracts/graph.ts";
import type {
	CrossScopeEdge,
	ScopedGraphNode,
	TombstoneEntry,
} from "../core/contracts/hypergraph.ts";
import { replayEpistemicState } from "../core/epistemic/replay.ts";
import { upgradeLegacyGraphNode } from "../core/hypergraph/projection.ts";
import { resolveTombstoneChain } from "../core/hypergraph/tombstones.ts";
import type {
	CurriculumStore,
	DerivedIndexPort,
	EpistemicStore,
	HypergraphStore,
} from "../core/ports.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "../store/atomic-write.ts";
import { stores, withLedgerWriteLock } from "./stores.ts";

const MS_PER_DAY = 86_400_000;
const DEFAULT_LAB_CACHE_MAX_AGE_DAYS = 90;

export interface MigrationV1Deps {
	hypergraphStore?: HypergraphStore;
	epistemicStore?: EpistemicStore;
	derivedIndex?: DerivedIndexPort;
	flashcardsDir?: string;
	writeLock?: <T>(fn: () => Promise<T> | T) => Promise<T>;
	nowIso?: () => string;
}

export interface MigrationV1Result {
	totalNodeLines: number;
	upgradedNodeLines: number;
	pendingEnrichmentNodeIds: string[];
	flashcardCandidatesFound: number;
	importedFlashcardEvents: number;
	importedNodeIds: string[];
}

interface LegacyFlashcardSchedule {
	due?: number;
	stability?: number;
	difficulty?: number;
	reps?: number;
	lapses?: number;
	state?: number;
	last_review?: number | null;
}

interface LegacyFlashcardProposition {
	id?: string;
	origin?: string;
	schedule?: LegacyFlashcardSchedule;
	firstReviewedAt?: number | null;
}

interface LegacyFlashcardsFile {
	propositions?: Record<string, LegacyFlashcardProposition>;
}

function isLegacyNodeLine(node: GraphNode | ScopedGraphNode): boolean {
	const candidate = node as Partial<ScopedGraphNode>;
	return (
		typeof candidate.canonicalKey !== "string" ||
		candidate.bearer === undefined ||
		!Array.isArray(candidate.regime)
	);
}

function toValidIsoTimestamp(epochMs: unknown, fallbackIso: string): string {
	if (typeof epochMs === "number" && Number.isFinite(epochMs) && epochMs > 0) {
		return new Date(epochMs).toISOString();
	}
	return fallbackIso;
}

function readFlashcardFiles(flashcardsDir: string): LegacyFlashcardsFile[] {
	const out: LegacyFlashcardsFile[] = [];
	const primaryFile = path.join(/* turbopackIgnore: true */ flashcardsDir, "flashcards.json");

	if (fs.existsSync(/* turbopackIgnore: true */ primaryFile)) {
		try {
			const parsed = JSON.parse(
				fs.readFileSync(/* turbopackIgnore: true */ primaryFile, "utf-8"),
			) as LegacyFlashcardsFile;
			if (parsed && typeof parsed === "object") out.push(parsed);
		} catch {
			// Skip unreadable legacy flashcards file.
		}
		return out;
	}

	let entries: string[];
	try {
		entries = fs.readdirSync(/* turbopackIgnore: true */ flashcardsDir);
	} catch {
		return out;
	}
	for (const name of entries.sort()) {
		if (!name.endsWith(".json")) continue;
		const fullPath = path.join(/* turbopackIgnore: true */ flashcardsDir, name);
		try {
			const parsed = JSON.parse(
				fs.readFileSync(/* turbopackIgnore: true */ fullPath, "utf-8"),
			) as LegacyFlashcardsFile;
			if (parsed && typeof parsed === "object" && parsed.propositions) {
				out.push(parsed);
			}
		} catch {
			// Skip malformed JSON files.
		}
	}
	return out;
}

/**
 * Non-destructively upgrades legacy v1 `graph/nodes.jsonl` entries to
 * `ScopedGraphNode` (flagging missing `bearer`/`regime` as `pending_enrichment`)
 * and idempotently seeds reviewed FSRS-6 state from `core-plugin-data/flashcards/`
 * into `epistemic/events.jsonl` (`eventId: "v1_flashcard_seed:<nodeId>"`).
 */
export async function migrateLegacyGraphAndFlashcards(
	deps: MigrationV1Deps = {},
): Promise<MigrationV1Result> {
	const hypergraphStore = deps.hypergraphStore ?? stores.graphStore;
	const epistemicStore = deps.epistemicStore ?? stores.epistemicStore;
	const writeLock = deps.writeLock ?? withLedgerWriteLock;
	const nowIso = deps.nowIso ?? (() => new Date().toISOString());
	const flashcardsDir =
		deps.flashcardsDir ??
		path.join(/* turbopackIgnore: true */ PATHS.data, "core-plugin-data", "flashcards");

	const fallbackTimestamp = nowIso();

	const migrationOutcome = await writeLock(() => {
		const rawNodes = hypergraphStore.readNodes();
		const tombstones = hypergraphStore.readTombstones();

		let upgradedNodeLines = 0;
		const pendingIds = new Set<string>();
		const knownGraphNodeIds = new Set<string>();
		const upgradedNodes: ScopedGraphNode[] = rawNodes.map((raw) => {
			knownGraphNodeIds.add(raw.id);
			const wasLegacy = isLegacyNodeLine(raw);
			const scoped = upgradeLegacyGraphNode(raw);
			if (wasLegacy) upgradedNodeLines++;
			if (scoped.enrichmentStatus === "pending_enrichment") {
				pendingIds.add(scoped.id);
			}
			return scoped;
		});

		const courseIdsByNode = new Map<string, string[]>();
		for (const node of upgradedNodes) {
			const resolvedId = resolveTombstoneChain(node.id, tombstones);
			const existing = courseIdsByNode.get(resolvedId) ?? [];
			for (const cid of node.courseIds ?? []) {
				if (cid && !existing.includes(cid)) existing.push(cid);
			}
			courseIdsByNode.set(resolvedId, existing);
		}

		if (upgradedNodeLines > 0) {
			hypergraphStore.rewriteHypergraphLedgers({ nodes: upgradedNodes });
		}

		const flashcardDocs = readFlashcardFiles(flashcardsDir);
		const seedEvents: EpistemicEvent[] = [];
		const seenSeedNodes = new Set<string>();
		let flashcardCandidatesFound = 0;

		for (const doc of flashcardDocs) {
			const propositions = doc.propositions;
			if (!propositions || typeof propositions !== "object") continue;

			for (const [propKey, prop] of Object.entries(propositions)) {
				if (!prop || typeof prop !== "object") continue;
				const rawId = typeof prop.id === "string" && prop.id.trim() ? prop.id.trim() : propKey;
				const resolvedNodeId = resolveTombstoneChain(rawId, tombstones);

				if (
					(prop.origin === "file" || prop.origin === "manual") &&
					!knownGraphNodeIds.has(resolvedNodeId)
				) {
					continue;
				}

				const schedule = prop.schedule;
				if (!schedule || typeof schedule !== "object") continue;
				const reps = typeof schedule.reps === "number" ? schedule.reps : 0;
				const state = typeof schedule.state === "number" ? schedule.state : 0;
				const stability = typeof schedule.stability === "number" ? schedule.stability : 0;
				const hasHistory =
					reps > 0 || state !== 0 || stability > 0 || prop.firstReviewedAt != null;
				if (!hasHistory) continue;

				flashcardCandidatesFound++;
				if (seenSeedNodes.has(resolvedNodeId)) continue;
				seenSeedNodes.add(resolvedNodeId);

				const timestamp = toValidIsoTimestamp(
					schedule.last_review ?? prop.firstReviewedAt ?? schedule.due,
					fallbackTimestamp,
				);
				const status = state === 3 ? "failed" : "demonstrated";

				const nodeCourses = courseIdsByNode.get(resolvedNodeId) ?? [];
				const attributedCourseId = nodeCourses.length === 1 ? nodeCourses[0] : undefined;

				seedEvents.push({
					eventId: `v1_flashcard_seed:${resolvedNodeId}`,
					timestamp,
					...(attributedCourseId ? { courseId: attributedCourseId } : {}),
					sourceKind: "flashcard",
					nodeId: resolvedNodeId,
					status,
					...(status === "failed" ? { errorKind: "cue_miss" } : {}),
					tierEvaluated: 1,
					directAttempt: true,
					hintRung: 0,
				});
			}
		}

		const importedFlashcardEvents =
			seedEvents.length > 0 ? epistemicStore.appendEvents(seedEvents) : 0;

		return {
			totalNodeLines: rawNodes.length,
			upgradedNodeLines,
			pendingEnrichmentNodeIds: [...pendingIds],
			flashcardCandidatesFound,
			importedFlashcardEvents,
			importedNodeIds: seedEvents.map((e) => e.nodeId),
			upgradedNodes,
		};
	});

	if (deps.derivedIndex && migrationOutcome.upgradedNodeLines > 0) {
		await deps.derivedIndex.syncIncremental({
			nodes: migrationOutcome.upgradedNodes.map((n) => ({
				id: n.id,
				name: n.name,
				statement: n.statement,
				aliases: [...n.aliases, ...n.surfaceTerms.map((s) => s.term)],
				courseIds: [...n.courseIds],
				canonicalKey: n.canonicalKey,
				bearerEntity: n.bearer.entity,
				regime: [...n.regime],
			})),
		});
	}

	return {
		totalNodeLines: migrationOutcome.totalNodeLines,
		upgradedNodeLines: migrationOutcome.upgradedNodeLines,
		pendingEnrichmentNodeIds: migrationOutcome.pendingEnrichmentNodeIds,
		flashcardCandidatesFound: migrationOutcome.flashcardCandidatesFound,
		importedFlashcardEvents: migrationOutcome.importedFlashcardEvents,
		importedNodeIds: migrationOutcome.importedNodeIds,
	};
}

export interface ArchiveClosedTermEventsInput {
	termId: string;
	courseIds?: ReadonlyArray<string>;
	epistemicStore?: EpistemicStore;
	derivedIndex?: DerivedIndexPort;
	archiveDir?: string;
	eventsFile?: string;
	curriculumStore?: CurriculumStore;
	hypergraphStore?: HypergraphStore;
	tombstones?: ReadonlyArray<TombstoneEntry>;
	crossEdges?: ReadonlyArray<CrossScopeEdge>;
	labCacheDir?: string;
	labCacheMaxAgeDays?: number;
	nowMs?: number;
	writeLock?: <T>(fn: () => Promise<T> | T) => Promise<T>;
}

export interface ArchiveClosedTermEventsResult {
	termId: string;
	archiveFile: string;
	archivedEventCount: number;
	totalShardEventCount: number;
	remainingActiveEventCount: number;
	cleanedLabCacheDirs: string[];
}

function readJsonlEventsDirect(filePath: string): EpistemicEvent[] {
	let raw: string;
	try {
		raw = fs.readFileSync(/* turbopackIgnore: true */ filePath, "utf-8");
	} catch {
		return [];
	}
	const out: EpistemicEvent[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as EpistemicEvent;
			if (parsed && typeof parsed.eventId === "string" && typeof parsed.nodeId === "string") {
				out.push(parsed);
			}
		} catch {
			// Skip corrupt lines without dropping valid records.
		}
	}
	return out;
}

function serializeJsonlEvents(events: ReadonlyArray<EpistemicEvent>): string {
	if (events.length === 0) return "";
	return events.map((ev) => JSON.stringify(ev)).join("\n") + "\n";
}

function cleanupExpiredLabCacheDirs(
	labCacheDir: string,
	maxAgeDays: number,
	nowMs: number,
): string[] {
	let entries: string[];
	try {
		entries = fs.readdirSync(/* turbopackIgnore: true */ labCacheDir);
	} catch {
		return [];
	}

	const cutoffMs = nowMs - Math.max(0, maxAgeDays) * MS_PER_DAY;
	const removed: string[] = [];

	for (const name of entries.sort()) {
		const fullPath = path.join(/* turbopackIgnore: true */ labCacheDir, name);
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(/* turbopackIgnore: true */ fullPath);
		} catch {
			continue;
		}
		if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
		if (stat.mtimeMs < cutoffMs) {
			fs.rmSync(/* turbopackIgnore: true */ fullPath, { recursive: true, force: true });
			removed.push(fullPath);
		}
	}

	return removed;
}

/**
 * Losslessly moves epistemic events belonging to an `archived` term's courses
 * from active `events.jsonl` into `events-archive-<termId>.jsonl` while
 * preserving exact `replayEpistemicState(allEventsIncludingArchives)` equivalence,
 * and cleans up expired `lab-cache` directories older than 90 days.
 */
export async function archiveClosedTermEvents(
	input: ArchiveClosedTermEventsInput,
): Promise<ArchiveClosedTermEventsResult> {
	const sanitizedTermId = input.termId.trim().replace(/[^a-zA-Z0-9._-]+/g, "_");
	if (!sanitizedTermId) {
		throw new Error("termId must be non-empty");
	}

	const epistemicStore = input.epistemicStore ?? stores.epistemicStore;
	const archiveDir = input.archiveDir ?? EPISTEMIC_FILES.archiveDir;
	const eventsFile =
		input.eventsFile ??
		(archiveDir === EPISTEMIC_FILES.archiveDir
			? EPISTEMIC_FILES.events
			: fs.existsSync(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ archiveDir, "events.jsonl"))
				? path.join(/* turbopackIgnore: true */ archiveDir, "events.jsonl")
				: EPISTEMIC_FILES.events);
	const archiveFile = path.join(
		/* turbopackIgnore: true */ archiveDir,
		`${EPISTEMIC_FILES.archivePrefix}${sanitizedTermId}.jsonl`,
	);
	const writeLock = input.writeLock ?? withLedgerWriteLock;
	const nowMs = input.nowMs ?? Date.now();
	const labCacheDir = input.labCacheDir ?? LAB_CACHE_DIR;
	const labCacheMaxAgeDays = input.labCacheMaxAgeDays ?? DEFAULT_LAB_CACHE_MAX_AGE_DAYS;

	let resolvedCourseIds = [...(input.courseIds ?? [])];
	if (resolvedCourseIds.length === 0 && input.curriculumStore) {
		const coursesSnapshot = input.curriculumStore.readCourses();
		resolvedCourseIds = coursesSnapshot.courses
			.filter((c) => c.termId === input.termId && c.lifecycle === "archived")
			.map((c) => c.courseId);
	}
	const targetCourseSet = new Set(resolvedCourseIds);

	const shardResult = await writeLock(() => {
		const activeEvents = fs.existsSync(/* turbopackIgnore: true */ eventsFile)
			? readJsonlEventsDirect(eventsFile)
			: epistemicStore.readEvents(false);

		const toArchive: EpistemicEvent[] = [];
		const remainingActive: EpistemicEvent[] = [];
		for (const ev of activeEvents) {
			if (ev.courseId !== undefined && targetCourseSet.has(ev.courseId)) {
				toArchive.push(ev);
			} else {
				remainingActive.push(ev);
			}
		}

		const existingArchived = readJsonlEventsDirect(archiveFile);
		const mergedById = new Map<string, EpistemicEvent>();
		for (const ev of [...existingArchived, ...toArchive]) {
			if (!mergedById.has(ev.eventId)) {
				mergedById.set(ev.eventId, ev);
			}
		}
		const mergedArchived = [...mergedById.values()];

		if (toArchive.length > 0) {
			fs.mkdirSync(path.dirname(archiveFile), { recursive: true });
			writeFileAtomicSync(archiveFile, serializeJsonlEvents(mergedArchived));
			removeLeftoverTemps(archiveFile);

			fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
			writeFileAtomicSync(eventsFile, serializeJsonlEvents(remainingActive));
			removeLeftoverTemps(eventsFile);
		}

		return {
			archivedEventCount: toArchive.length,
			totalShardEventCount: mergedArchived.length,
			remainingActiveEventCount: remainingActive.length,
		};
	});

	if (input.derivedIndex) {
		const allEvents = epistemicStore.readEvents(true);
		const tombstones =
			input.tombstones ??
			(input.hypergraphStore ? input.hypergraphStore.readTombstones() : []);
		const crossEdges =
			input.crossEdges ??
			(input.hypergraphStore ? input.hypergraphStore.readCrossEdges() : []);
		const replayed = replayEpistemicState(allEvents, tombstones, crossEdges, nowMs);
		if (replayed.size > 0) {
			await input.derivedIndex.upsertNodeStateDelta([...replayed.values()]);
		}
	}

	const cleanedLabCacheDirs = cleanupExpiredLabCacheDirs(
		labCacheDir,
		labCacheMaxAgeDays,
		nowMs,
	);

	return {
		termId: input.termId,
		archiveFile,
		archivedEventCount: shardResult.archivedEventCount,
		totalShardEventCount: shardResult.totalShardEventCount,
		remainingActiveEventCount: shardResult.remainingActiveEventCount,
		cleanedLabCacheDirs,
	};
}
