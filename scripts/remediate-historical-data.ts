#!/usr/bin/env tsx
/**
 * Historical data remediation tool (audit cleanup, 2026-12-29).
 *
 * Dry-run by default. Pass `--apply` to execute against `--data-dir <path>`
 * (defaults to `PATHS.data`). Always creates a full external backup before
 * mutating any file.
 *
 * Usage:
 *   npx tsx scripts/remediate-historical-data.ts --data-dir /path/to/data
 *   npx tsx scripts/remediate-historical-data.ts --data-dir /path/to/data --apply
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { PATHS } from "../config.ts";
import type { EpistemicEvent } from "../src/core/contracts/epistemic.ts";
import type { ScopedGraphNode, TombstoneEntry } from "../src/core/contracts/hypergraph.ts";
import type { DerivedNodeState } from "../src/core/contracts/epistemic.ts";
import { replayEpistemicState } from "../src/core/epistemic/replay.ts";
import { sanitizeAliases } from "../src/core/hypergraph/normalize.ts";
import { collectRetiredNodeIds, resolveTombstoneChain } from "../src/core/hypergraph/tombstones.ts";
import { writeFileAtomicSync } from "../src/store/atomic-write.ts";
import { createSqliteDriver, loadNodeSqlite } from "../src/store/derived-index/sqlite-driver.ts";
import { createEpistemicStore } from "../src/store/epistemic.ts";
import { createCurriculumStore } from "../src/store/curriculum.ts";
import type { HypergraphStore } from "../src/core/dtudy-ports.ts";
import { reconcileAutoChapterCompletion } from "../src/server/chapter-auto-complete.ts";
import type { VectorUpsertEntry } from "../src/core/dtudy-ports.ts";

export interface RemediationSummary {
	apply: boolean;
	dataDir: string;
	backupDir: string | null;
	unDeferredNodes: number;
	droppedFalseNegativeSummaries: number;
	backfilledEventCourseIds: number;
	strippedContradictoryErrorKinds: number;
	backfilledPracticeLatencyMs: number;
	cleanedAliasNodes: number;
	mergedSupportingDuplicateTombstones: number;
	prunedPositionEntries: number;
	archivedBackupFiles: number;
	rebuiltIndexNodeCount: number;
	rebuiltStateCount: number;
	rebuiltCourseStateCount: number;
	preservedVectorCount: number;
	autoCompletedChapters: string[];
	clearedDelayedRetestCourses: string[];
}

function parseArgs(argv: string[]): { dataDir: string; apply: boolean } {
	let dataDir = PATHS.data;
	let apply = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--apply") {
			apply = true;
		} else if (arg === "--data-dir" && argv[i + 1]) {
			dataDir = path.resolve(argv[i + 1]!);
			i += 1;
		} else if (arg.startsWith("--data-dir=")) {
			dataDir = path.resolve(arg.slice("--data-dir=".length));
		}
	}
	return { dataDir, apply };
}

function formatStamp(date: Date): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function readJson<T>(filePath: string): T | null {
	if (!fs.existsSync(filePath)) return null;
	return JSON.parse(fs.readFileSync(filePath, "utf-8")) as T;
}

function readJsonl<T>(filePath: string): T[] {
	if (!fs.existsSync(filePath)) return [];
	const out: T[] = [];
	const raw = fs.readFileSync(filePath, "utf-8");
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			out.push(JSON.parse(trimmed) as T);
		} catch {
			// Skip malformed line defensively.
		}
	}
	return out;
}

function writeJsonlAtomic(filePath: string, items: ReadonlyArray<unknown>): void {
	const content = items.length > 0 ? `${items.map((item) => JSON.stringify(item)).join("\n")}\n` : "";
	writeFileAtomicSync(filePath, content);
}

function cosine(a: Float32Array, b: Float32Array): number {
	if (a.length === 0 || a.length !== b.length) return 0;
	let dot = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < a.length; i++) {
		const x = a[i]!;
		const y = b[i]!;
		dot += x * y;
		na += x * x;
		nb += y * y;
	}
	return na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

function cleanLegacyAliasList(aliases: ReadonlyArray<string>): string[] {
	const sanitized = sanitizeAliases(aliases, 56);
	return sanitized.filter((a) => {
		const trimmed = a.trim();
		if (!trimmed) return false;
		// Remove full explanatory sentences stuffed into aliases.
		if (/[。！？]|当且仅当|等价于|意味着|因为|所以/.test(trimmed)) return false;
		if (trimmed.split(/\s+/).length > 8) return false;
		return true;
	});
}

function buildPracticeTimingLookup(dataDir: string): Map<string, number> {
	const out = new Map<string, number>();
	const ptDir = path.join(dataDir, "practice-timing");
	if (!fs.existsSync(ptDir)) return out;
	const chatsDir = path.join(dataDir, "chats");

	for (const file of fs.readdirSync(ptDir)) {
		if (!file.endsWith(".json")) continue;
		const chatId = file.slice(0, -5);
		const pt = readJson<{ timings?: Array<{ problemCallId?: string; activeMs?: number }> }>(
			path.join(ptDir, file),
		);
		const timings = pt?.timings ?? [];
		if (timings.length === 0) continue;
		const timingByProblem = new Map<string, number>();
		for (const t of timings) {
			if (typeof t.problemCallId === "string" && typeof t.activeMs === "number" && t.activeMs > 0) {
				timingByProblem.set(t.problemCallId, Math.round(t.activeMs));
			}
		}
		if (timingByProblem.size === 0) continue;

		const chat = readJson<{ messages?: Array<{ role?: string; content?: unknown }> }>(
			path.join(chatsDir, `${chatId}.json`),
		);
		if (!chat?.messages) continue;
		let latestProblemCallId: string | null = null;
		for (const msg of chat.messages) {
			if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
			for (const block of msg.content) {
				if (!block || typeof block !== "object") continue;
				const b = block as { type?: string; id?: string; name?: string };
				if (b.type !== "toolCall" || typeof b.id !== "string") continue;
				if (b.name === "problem") {
					latestProblemCallId = b.id;
				} else if (b.name === "conclude" && latestProblemCallId) {
					const activeMs = timingByProblem.get(latestProblemCallId);
					if (activeMs !== undefined) {
						out.set(`${chatId}:${b.id}`, activeMs);
					}
				}
			}
		}
	}
	return out;
}

function findBloatedBackupEntries(dataDir: string): string[] {
	const found: string[] = [];
	const inspectDir = (dir: string, recursiveTop = false) => {
		if (!fs.existsSync(dir)) return;
		for (const entry of fs.readdirSync(dir)) {
			const full = path.join(dir, entry);
			if (
				entry.includes(".bak") ||
				entry.startsWith(".coverage-backup-") ||
				entry.endsWith(".maintenance-migrate")
			) {
				found.push(full);
			} else if (recursiveTop && fs.statSync(full).isDirectory() && !["chats", "index", "practice-timing"].includes(entry)) {
				inspectDir(full, false);
			}
		}
	};
	inspectDir(dataDir, true);
	return found;
}

export async function runRemediation(options: {
	dataDir: string;
	apply: boolean;
	now?: Date;
}): Promise<RemediationSummary> {
	const dataDir = path.resolve(options.dataDir);
	const apply = options.apply;
	const now = options.now ?? new Date();
	const nowIso = now.toISOString();
	const nowMs = now.getTime();

	const summary: RemediationSummary = {
		apply,
		dataDir,
		backupDir: null,
		unDeferredNodes: 0,
		droppedFalseNegativeSummaries: 0,
		backfilledEventCourseIds: 0,
		strippedContradictoryErrorKinds: 0,
		backfilledPracticeLatencyMs: 0,
		cleanedAliasNodes: 0,
		mergedSupportingDuplicateTombstones: 0,
		prunedPositionEntries: 0,
		archivedBackupFiles: 0,
		rebuiltIndexNodeCount: 0,
		rebuiltStateCount: 0,
		rebuiltCourseStateCount: 0,
		preservedVectorCount: 0,
		autoCompletedChapters: [],
		clearedDelayedRetestCourses: [],
	};

	if (!fs.existsSync(dataDir)) {
		throw new Error(`Data directory not found: ${dataDir}`);
	}

	let backupDir: string | null = null;
	if (apply) {
		backupDir = path.join(path.dirname(dataDir), `data.bak-audit-${formatStamp(now)}`);
		fs.cpSync(dataDir, backupDir, { recursive: true });
		summary.backupDir = backupDir;
	}

	const coursesFile = path.join(dataDir, "curriculum", "courses.json");
	const nodesFile = path.join(dataDir, "graph", "nodes.jsonl");
	const chainsFile = path.join(dataDir, "graph", "chains.jsonl");
	const crossEdgesFile = path.join(dataDir, "graph", "cross-edges.jsonl");
	const tombstonesFile = path.join(dataDir, "graph", "tombstones.jsonl");
	const positionsFile = path.join(dataDir, "graph", "positions.json");
	const eventsFile = path.join(dataDir, "epistemic", "events.jsonl");
	const sqliteFile = path.join(dataDir, "index", "derived.sqlite");
	const diagnosticsFile = path.join(dataDir, "diagnostics.json");

	// 1. Read current state
	const rawNodes = readJsonl<ScopedGraphNode>(nodesFile);
	const rawTombstones = readJsonl<TombstoneEntry>(tombstonesFile);
	const rawCrossEdges = readJsonl<{ id: string; kind: string; fromNodeId: string; toNodeId: string; createdAt: string }>(crossEdgesFile);
	const rawEvents = readJsonl<EpistemicEvent>(eventsFile);
	const coursesDoc = readJson<{
		courses: Array<{ courseId: string; lifecycle: string; currentChapterId?: string }>;
		chapters: Array<{ chapterId: string; courseId: string; order: number; title: string; nodeIds: string[]; completedAt?: string }>;
		milestones: Array<unknown>;
		deferredNodeIdsByCourse?: Record<string, string[]>;
	}>(coursesFile);

	// Latest node snapshot per id for metadata checks
	const latestNodeById = new Map<string, ScopedGraphNode>();
	for (const node of rawNodes) {
		latestNodeById.set(node.id, node);
	}
	const existingRetired = collectRetiredNodeIds(rawTombstones);

	// 2. Un-defer all deferred nodes while preserving completedAt
	if (coursesDoc?.deferredNodeIdsByCourse) {
		for (const [cid, list] of Object.entries(coursesDoc.deferredNodeIdsByCourse)) {
			if (Array.isArray(list) && list.length > 0) {
				summary.unDeferredNodes += list.length;
				coursesDoc.deferredNodeIdsByCourse[cid] = [];
			}
		}
		if (apply && summary.unDeferredNodes > 0) {
			writeFileAtomicSync(coursesFile, `${JSON.stringify(coursesDoc, null, "\t")}\n`);
		}
	}

	// 3. Clean polluted long-sentence aliases in graph/nodes.jsonl
	const cleanedNodes = rawNodes.map((node) => {
		if (!Array.isArray(node.aliases) || node.aliases.length === 0) return node;
		const nextAliases = cleanLegacyAliasList(node.aliases);
		if (nextAliases.length !== node.aliases.length || nextAliases.some((a, i) => a !== node.aliases[i])) {
			summary.cleanedAliasNodes += 1;
			return { ...node, aliases: nextAliases };
		}
		return node;
	});
	if (apply && summary.cleanedAliasNodes > 0) {
		writeJsonlAtomic(nodesFile, cleanedNodes);
	}

	// 4. Read existing vectors from SQLite (if present)
	const sqliteMod = await loadNodeSqlite();
	const preservedVectors: VectorUpsertEntry[] = [];
	const vectorById = new Map<string, Float32Array>();
	if (sqliteMod && fs.existsSync(sqliteFile)) {
		const db = new sqliteMod.DatabaseSync(sqliteFile);
		try {
			const rows = db
				.prepare("SELECT id, model, dims, text_hash, vector FROM node_vectors")
				.all() as Array<{ id: string; model: string; dims: number; text_hash: string; vector: Uint8Array }>;
			for (const row of rows) {
				const byteLen = row.dims * 4;
				if (!Number.isInteger(row.dims) || row.dims <= 0 || row.vector.byteLength !== byteLen) continue;
				const copy = new Uint8Array(byteLen);
				copy.set(row.vector);
				const vec = new Float32Array(copy.buffer);
				vectorById.set(row.id, vec);
				preservedVectors.push({
					targetKind: "node",
					id: row.id,
					model: row.model,
					vector: vec,
					...(row.text_hash ? { textHash: row.text_hash } : {}),
				});
			}
		} finally {
			db.close();
		}
	}
	summary.preservedVectorCount = preservedVectors.length;

	// 5. Merge strict same-course supporting -> concept duplicates with cosine >= 0.90
	const newTombstones: TombstoneEntry[] = [];
	const newlyRetired = new Set<string>();
	const activeNodes = [...latestNodeById.values()].filter((n) => !existingRetired.has(n.id));
	const supportingNodes = activeNodes.filter((n) => n.nodeRole === "supporting" && vectorById.has(n.id));
	const conceptNodes = activeNodes.filter((n) => n.nodeRole === "concept" && vectorById.has(n.id));

	for (const sup of supportingNodes) {
		if (newlyRetired.has(sup.id)) continue;
		const supVec = vectorById.get(sup.id)!;
		let bestConcept: ScopedGraphNode | null = null;
		let bestSim = 0;
		for (const con of conceptNodes) {
			const sameCourse = sup.courseIds.some((c) => con.courseIds.includes(c));
			if (!sameCourse) continue;
			const sim = cosine(supVec, vectorById.get(con.id)!);
			if (sim >= 0.9 && sim > bestSim) {
				bestSim = sim;
				bestConcept = con;
			}
		}
		if (bestConcept) {
			newlyRetired.add(sup.id);
			newTombstones.push({
				id: `tb_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
				kind: "merge_into",
				fromIds: [sup.id],
				toId: bestConcept.id,
				reason: `Audit remediation: supporting->concept high-similarity duplicate merge (cosine=${bestSim.toFixed(3)})`,
				createdAt: nowIso,
			});
		}
	}
	summary.mergedSupportingDuplicateTombstones = newTombstones.length;
	const allTombstones = [...rawTombstones, ...newTombstones];
	if (apply && newTombstones.length > 0) {
		writeJsonlAtomic(tombstonesFile, allTombstones);
	}

	// 6. Clean epistemic/events.jsonl
	const timingLookup = buildPracticeTimingLookup(dataDir);
	const courseIdsByNode = new Map<string, string[]>();
	for (const node of latestNodeById.values()) {
		const resolved = resolveTombstoneChain(node.id, allTombstones);
		const list = courseIdsByNode.get(resolved) ?? [];
		for (const cid of node.courseIds ?? []) {
			if (cid && !list.includes(cid)) list.push(cid);
		}
		courseIdsByNode.set(resolved, list);
	}

	const cleanedEvents: EpistemicEvent[] = [];
	for (const ev of rawEvents) {
		if (ev.sourceKind === "section_summary" && ev.status !== "demonstrated") {
			summary.droppedFalseNegativeSummaries += 1;
			continue;
		}
		let next: EpistemicEvent = { ...ev };
		if (!next.courseId) {
			const resolvedNodeId = resolveTombstoneChain(next.nodeId, allTombstones);
			const cids = courseIdsByNode.get(resolvedNodeId) ?? [];
			if (cids.length === 1) {
				next.courseId = cids[0];
				summary.backfilledEventCourseIds += 1;
			}
		}
		if (next.status === "demonstrated" && next.errorKind && next.errorKind !== "regime_bypassed") {
			delete next.errorKind;
			summary.strippedContradictoryErrorKinds += 1;
		}
		if (next.sourceKind === "practice" && next.latencyMs === undefined) {
			const parts = next.eventId.split(":");
			if (parts.length >= 2) {
				const key = `${parts[0]}:${parts[1]}`;
				const activeMs = timingLookup.get(key);
				if (activeMs !== undefined) {
					next.latencyMs = activeMs;
					summary.backfilledPracticeLatencyMs += 1;
				}
			}
		}
		cleanedEvents.push(next);
	}
	if (apply) {
		writeJsonlAtomic(eventsFile, cleanedEvents);
	}

	// 7. Prune retired / dangling entries from graph/positions.json
	const positionsDoc = readJson<{ positions?: Record<string, unknown>; updatedAt?: string }>(positionsFile);
	const allRetired = collectRetiredNodeIds(allTombstones);
	if (positionsDoc?.positions && typeof positionsDoc.positions === "object") {
		const nextPositions: Record<string, unknown> = {};
		for (const [nid, coords] of Object.entries(positionsDoc.positions)) {
			if (!latestNodeById.has(nid) || allRetired.has(nid)) {
				summary.prunedPositionEntries += 1;
				continue;
			}
			nextPositions[nid] = coords;
		}
		if (apply && summary.prunedPositionEntries > 0) {
			writeFileAtomicSync(
				positionsFile,
				`${JSON.stringify({ positions: nextPositions, updatedAt: nowIso }, null, "\t")}\n`,
			);
		}
	}

	// 8. Clear completed stale delayedRetestSession entries in diagnostics.json
	const diagDoc = readJson<{
		version?: number;
		courses?: Record<string, { runs?: unknown[]; delayedRetestSession?: { chatId: string } }>;
	}>(diagnosticsFile);
	if (diagDoc?.courses) {
		let diagChanged = false;
		for (const [cid, state] of Object.entries(diagDoc.courses)) {
			const drs = state?.delayedRetestSession;
			if (!drs?.chatId) continue;
			const chat = readJson<{ completedAt?: string }>(
				path.join(dataDir, "chats", `${drs.chatId}.json`),
			);
			if (chat?.completedAt) {
				summary.clearedDelayedRetestCourses.push(cid);
				delete state.delayedRetestSession;
				diagChanged = true;
			}
		}
		if (apply && diagChanged) {
			writeFileAtomicSync(diagnosticsFile, `${JSON.stringify(diagDoc, null, "\t")}\n`);
		}
	}

	// 9. Archive bloated .bak / .coverage-backup-* files out of data/
	const bloated = findBloatedBackupEntries(dataDir);
	summary.archivedBackupFiles = bloated.length;
	if (apply && bloated.length > 0 && backupDir) {
		const archiveRoot = path.join(backupDir, "archived-backups");
		fs.mkdirSync(archiveRoot, { recursive: true });
		for (const fullPath of bloated) {
			const rel = path.relative(dataDir, fullPath).replace(/[\\/]/g, "__");
			const dest = path.join(archiveRoot, rel);
			fs.renameSync(fullPath, dest);
		}
	}

	// 10. Rebuild derived.sqlite with cleaned nodes, states, course states, and surviving vectors
	if (apply && sqliteMod) {
		fs.mkdirSync(path.dirname(sqliteFile), { recursive: true });
		const driver = createSqliteDriver(sqliteMod, sqliteFile);
		try {
			const globalStates = replayEpistemicState(cleanedEvents, allTombstones, rawCrossEdges as never, nowMs);
			const indexedNodes = [...latestNodeById.values()].map((n) => ({
				id: n.id,
				name: n.name,
				statement: n.statement,
				aliases: [...(n.aliases ?? []), ...(n.surfaceTerms ?? []).map((s) => s.term)],
				courseIds: [...(n.courseIds ?? [])],
				canonicalKey: n.canonicalKey,
				bearerEntity: n.bearer.entity,
				regime: [...(n.regime ?? [])],
				retired: allRetired.has(n.id),
			}));

			const survivingVectors = preservedVectors.filter(
				(v) => latestNodeById.has(v.id) && !allRetired.has(v.id),
			);

			driver.rebuildAll({
				nodes: indexedNodes,
				passages: [],
				nodeStates: [...globalStates.values()],
				vectors: survivingVectors,
				watermarks: [],
				retiredNodeIds: [...allRetired],
			});

			let courseStateCount = 0;
			for (const course of coursesDoc?.courses ?? []) {
				const cStates = replayEpistemicState(
					cleanedEvents,
					allTombstones,
					rawCrossEdges as never,
					nowMs,
					{ courseId: course.courseId },
				);
				const list = [...cStates.values()] as DerivedNodeState[];
				if (list.length > 0) {
					courseStateCount += driver.upsertNodeStateDelta(list, course.courseId);
				}
			}

			summary.rebuiltIndexNodeCount = indexedNodes.length;
			summary.rebuiltStateCount = globalStates.size;
			summary.rebuiltCourseStateCount = courseStateCount;
		} finally {
			driver.close();
		}
	}

	// 11. Run reconcileAutoChapterCompletion across all active courses
	if (apply) {
		const graphStore = {
			readScopedNodes: () => readJsonl<ScopedGraphNode>(nodesFile),
			readNodes: () => readJsonl<ScopedGraphNode>(nodesFile),
			readChains: () => readJsonl(chainsFile),
			readCrossEdges: () => readJsonl(crossEdgesFile),
			readTombstones: () => readJsonl<TombstoneEntry>(tombstonesFile),
		} as unknown as HypergraphStore;
		const epistemicStore = createEpistemicStore({
			events: eventsFile,
			errorLog: path.join(dataDir, "epistemic", "error-log.jsonl"),
			archiveDir: path.join(dataDir, "epistemic"),
			archivePrefix: "events-archive-",
		});
		const curriculumStore = createCurriculumStore({
			terms: path.join(dataDir, "curriculum", "terms.json"),
			courses: coursesFile,
			constraints: path.join(dataDir, "curriculum", "constraints.json"),
		});
		const result = await reconcileAutoChapterCompletion(
			{ nowIso },
			{
				curriculumStore,
				graphStore,
				epistemicStore,
				writeLock: async (fn) => fn(),
			},
		);
		summary.autoCompletedChapters = result.autoCompleted.map(
			(ch) => `${ch.courseId}:${ch.chapterId} -> ${ch.nextChapterId ?? "done"}`,
		);
	}

	return summary;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const { dataDir, apply } = parseArgs(process.argv.slice(2));
	runRemediation({ dataDir, apply })
		.then((summary) => {
			console.log(JSON.stringify(summary, null, 2));
		})
		.catch((err) => {
			console.error("[remediate-historical-data] failed:", err);
			process.exitCode = 1;
		});
}
