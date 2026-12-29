/**
 * Level 3 DerivedIndex fallback driver (zero native dependencies, zero `node:sqlite`).
 *
 * Uses pure JS `createBm25Index` (`Intl.Segmenter` multilingual tokenization)
 * + generational immutable binary vector files `vectors.<gen>.bin`.
 *
 * Key invariants:
 *  - Node vectors are kept in a contiguous flat pre-normalized `Float32Array`
 *    memory buffer for zero-copy dot-product candidate scoring.
 *  - Passage vectors are NEVER bulk-loaded into memory. Stage 2 reads ONLY
 *    the Top-200 lexical candidate IDs from `vectors.<gen>.bin` inside a short
 *    `openSync -> readSync -> closeSync` block so no file handle is ever held.
 *
 * Strictly compatible with Node 24/26 native type-stripping.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { DerivedNodeState } from "../../core/contracts/epistemic.ts";
import type {
	DerivedIndexRebuildInput,
	DerivedIndexStatus,
	DerivedIndexSyncInput,
	DerivedIndexSyncResult,
	IndexWatermark,
	IndexedNodeRecord,
	IndexedPassageRecord,
	NodeCandidateHit,
	NodeCandidateQuery,
	PassageCandidateHit,
	PassageCandidateQuery,
	VectorTargetRecord,
	VectorUpsertEntry,
} from "../../core/ports.ts";
import { createBm25Index } from "../../core/search/bm25.ts";
import { cosineSimilarity, fuseBm25AndVectorRankings } from "../../core/search/rrf.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "../atomic-write.ts";
import type { DerivedIndexDriver } from "./sqlite-driver.ts";

interface VectorFileMeta {
	model: string;
	dims: number;
	offset: number;
	byteLength: number;
	textHash?: string;
	updatedAt: string;
}

/** Bump when mastery-evidence projection rules change so cached node states are invalidated. */
const MASTERY_PROJECTION_VERSION = 2;

interface FallbackPersistedState {
	version: 1;
	masteryProjectionVersion?: number;
	generation: number;
	nodes: Record<string, IndexedNodeRecord>;
	passages: Record<string, IndexedPassageRecord>;
	derivedNodeStates: Record<string, DerivedNodeState>;
	derivedCourseNodeStates?: Record<string, DerivedNodeState>;
	watermarks: Record<string, IndexWatermark>;
	nodeVectors: Record<string, VectorFileMeta>;
	passageVectors: Record<string, VectorFileMeta>;
}

const STATE_FILE_NAME = "fallback-index.json";

function buildNodeSearchVariants(node: IndexedNodeRecord): string[] {
	const base = [
		node.name,
		node.statement,
		node.canonicalKey ?? "",
		node.bearerEntity ?? "",
		...(node.regime ?? []),
	]
		.filter((part) => part.length > 0)
		.join(" ");
	const variants = [base];
	for (const alias of node.aliases) {
		const trimmed = alias.trim();
		if (trimmed.length > 0 && trimmed !== node.statement) {
			variants.push(`${node.name} ${trimmed}`);
		}
	}
	return variants;
}

function emptyState(): FallbackPersistedState {
	return {
		version: 1,
		masteryProjectionVersion: MASTERY_PROJECTION_VERSION,
		generation: 0,
		nodes: {},
		passages: {},
		derivedNodeStates: {},
		derivedCourseNodeStates: {},
		watermarks: {},
		nodeVectors: {},
		passageVectors: {},
	};
}

function vectorBinPath(indexDir: string, generation: number): string {
	return path.join(/* turbopackIgnore: true */ indexDir, `vectors.${generation}.bin`);
}

function normalizeInto(src: ArrayLike<number>, dst: Float32Array, offset: number): boolean {
	let normSq = 0;
	for (let i = 0; i < src.length; i++) {
		const v = src[i] ?? 0;
		normSq += v * v;
	}
	if (normSq === 0 || !Number.isFinite(normSq)) return false;
	const inv = 1 / Math.sqrt(normSq);
	for (let i = 0; i < src.length; i++) {
		dst[offset + i] = (src[i] ?? 0) * inv;
	}
	return true;
}

function toFloat32Bytes(vec: number[] | Float32Array): { dims: number; bytes: Buffer } {
	const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
	return {
		dims: f32.length,
		bytes: Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength),
	};
}

function stringArraysEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function indexedNodeEqual(a: IndexedNodeRecord, b: IndexedNodeRecord): boolean {
	return (
		a.id === b.id &&
		a.name === b.name &&
		a.statement === b.statement &&
		a.canonicalKey === b.canonicalKey &&
		a.bearerEntity === b.bearerEntity &&
		a.retired === b.retired &&
		stringArraysEqual(a.aliases, b.aliases) &&
		stringArraysEqual(a.courseIds, b.courseIds) &&
		stringArraysEqual(a.regime ?? [], b.regime ?? [])
	);
}

function indexedPassageEqual(a: IndexedPassageRecord, b: IndexedPassageRecord): boolean {
	return (
		a.id === b.id &&
		a.courseId === b.courseId &&
		a.sourceId === b.sourceId &&
		a.chatId === b.chatId &&
		a.title === b.title &&
		a.text === b.text &&
		a.updatedAt === b.updatedAt &&
		stringArraysEqual(a.nodeIds ?? [], b.nodeIds ?? [])
	);
}

function derivedStateEqual(a: DerivedNodeState, b: DerivedNodeState): boolean {
	if (a === b) return true;
	try {
		return JSON.stringify(a) === JSON.stringify(b);
	} catch {
		return false;
	}
}

function watermarkEqual(a: IndexWatermark, b: IndexWatermark): boolean {
	return (
		a.ledgerName === b.ledgerName &&
		a.byteOffset === b.byteOffset &&
		a.lineCount === b.lineCount &&
		a.mtimeMs === b.mtimeMs &&
		a.updatedAt === b.updatedAt
	);
}

interface DesiredVector {
	model: string;
	dims: number;
	textHash: string;
	bytes: Buffer;
}

function loadState(stateFile: string): FallbackPersistedState {
	let raw: string;
	try {
		raw = fs.readFileSync(/* turbopackIgnore: true */ stateFile, "utf-8");
	} catch {
		return emptyState();
	}
	try {
		const parsed = JSON.parse(raw) as Partial<FallbackPersistedState>;
		if (parsed && parsed.version === 1) {
			return {
				version: 1,
				...(typeof parsed.masteryProjectionVersion === "number"
					? { masteryProjectionVersion: parsed.masteryProjectionVersion }
					: {}),
				generation: typeof parsed.generation === "number" ? parsed.generation : 0,
				nodes: parsed.nodes ?? {},
				passages: parsed.passages ?? {},
				derivedNodeStates: parsed.derivedNodeStates ?? {},
				derivedCourseNodeStates: parsed.derivedCourseNodeStates ?? {},
				watermarks: parsed.watermarks ?? {},
				nodeVectors: parsed.nodeVectors ?? {},
				passageVectors: parsed.passageVectors ?? {},
			};
		}
	} catch {
		// Corrupt JSON state resets cleanly to empty for deterministic rebuild.
	}
	return emptyState();
}

export function createFallbackDriver(indexDir: string): DerivedIndexDriver {
	fs.mkdirSync(indexDir, { recursive: true });
	const stateFile = path.join(/* turbopackIgnore: true */ indexDir, STATE_FILE_NAME);
	let state = loadState(stateFile);
	let projectionVersionStale = state.masteryProjectionVersion !== MASTERY_PROJECTION_VERSION;
	if (projectionVersionStale) {
		state = {
			...state,
			masteryProjectionVersion: MASTERY_PROJECTION_VERSION,
			derivedNodeStates: {},
			derivedCourseNodeStates: {},
		};
	}

	// Contiguous flat pre-normalized Float32Array memory buffer for node vectors.
	let nodeVecIds: string[] = [];
	let nodeVecCourseIds: string[][] = [];
	let nodeVecRetired = new Uint8Array(0);
	let nodeVecDims = 0;
	let nodeVecBuffer = new Float32Array(0);
	let nodeVecDirty = true;

	let bm25NodesDirty = true;
	let nodeBm25Index: ReturnType<typeof createBm25Index<IndexedNodeRecord>> | null = null;

	let bm25PassagesDirty = true;
	const passageBm25ByCourse = new Map<string, ReturnType<typeof createBm25Index<IndexedPassageRecord>>>();

	let stateDirty = false;

	function saveState(): void {
		if (!stateDirty) return;
		fs.mkdirSync(indexDir, { recursive: true });
		writeFileAtomicSync(stateFile, JSON.stringify(state));
		removeLeftoverTemps(stateFile);
		stateDirty = false;
	}
	if (projectionVersionStale) {
		projectionVersionStale = false;
		stateDirty = true;
		saveState();
	}

	function ensureNodeVectorBuffer(): void {
		if (!nodeVecDirty) return;
		const entries = Object.entries(state.nodeVectors).sort(([a], [b]) =>
			a < b ? -1 : a > b ? 1 : 0,
		);
		if (entries.length === 0 || state.generation <= 0) {
			nodeVecIds = [];
			nodeVecCourseIds = [];
			nodeVecRetired = new Uint8Array(0);
			nodeVecDims = 0;
			nodeVecBuffer = new Float32Array(0);
			nodeVecDirty = false;
			return;
		}

		const binFile = vectorBinPath(indexDir, state.generation);
		if (!fs.existsSync(/* turbopackIgnore: true */ binFile)) {
			nodeVecIds = [];
			nodeVecCourseIds = [];
			nodeVecRetired = new Uint8Array(0);
			nodeVecDims = 0;
			nodeVecBuffer = new Float32Array(0);
			nodeVecDirty = false;
			return;
		}

		let dims = 0;
		for (const [, meta] of entries) {
			if (meta.dims > 0) {
				dims = meta.dims;
				break;
			}
		}
		if (dims === 0) {
			nodeVecIds = [];
			nodeVecCourseIds = [];
			nodeVecRetired = new Uint8Array(0);
			nodeVecDims = 0;
			nodeVecBuffer = new Float32Array(0);
			nodeVecDirty = false;
			return;
		}

		const eligible = entries.filter(([, meta]) => meta.dims === dims && meta.byteLength >= dims * 4);
		const buffer = new Float32Array(eligible.length * dims);
		const nextIds: string[] = [];
		const nextCourses: string[][] = [];
		const nextRetired = new Uint8Array(eligible.length);
		let writeCount = 0;

		const fd = fs.openSync(binFile, "r");
		try {
			const readBuf = Buffer.allocUnsafe(dims * 4);
			for (const [id, meta] of eligible) {
				const bytesRead = fs.readSync(fd, readBuf, 0, dims * 4, meta.offset);
				if (bytesRead < dims * 4) continue;
				const f32 = new Float32Array(
					readBuf.buffer,
					readBuf.byteOffset,
					dims,
				);
				if (!normalizeInto(f32, buffer, writeCount * dims)) continue;
				const node = state.nodes[id];
				nextIds.push(id);
				nextCourses.push(node?.courseIds ?? []);
				nextRetired[writeCount] = node?.retired ? 1 : 0;
				writeCount += 1;
			}
		} finally {
			fs.closeSync(fd);
		}

		nodeVecIds = nextIds;
		nodeVecCourseIds = nextCourses;
		nodeVecRetired = nextRetired.subarray(0, writeCount);
		nodeVecDims = dims;
		nodeVecBuffer = buffer.subarray(0, writeCount * dims);
		nodeVecDirty = false;
	}

	function ensureNodeBm25(): ReturnType<typeof createBm25Index<IndexedNodeRecord>> {
		if (!bm25NodesDirty && nodeBm25Index) return nodeBm25Index;
		nodeBm25Index = createBm25Index(Object.values(state.nodes), buildNodeSearchVariants);
		bm25NodesDirty = false;
		return nodeBm25Index;
	}

	function getPassageBm25(
		courseId?: string,
	): ReturnType<typeof createBm25Index<IndexedPassageRecord>> {
		if (bm25PassagesDirty) {
			passageBm25ByCourse.clear();
			bm25PassagesDirty = false;
		}
		const key = courseId ?? "__all__";
		const existing = passageBm25ByCourse.get(key);
		if (existing) return existing;
		const items = Object.values(state.passages).filter((p) =>
			courseId ? p.courseId === courseId : true,
		);
		const built = createBm25Index(items, (p) => (p.title ? `${p.title} ${p.text}` : p.text));
		passageBm25ByCourse.set(key, built);
		return built;
	}

	function currentVectorBytesMatch(
		meta: VectorFileMeta,
		binFile: string,
		fdHolder: { fd: number | null },
		expected: Buffer,
	): boolean {
		if (
			meta.dims !== expected.byteLength / 4 ||
			meta.byteLength !== expected.byteLength
		) {
			return false;
		}
		if (fdHolder.fd === null) {
			fdHolder.fd = fs.openSync(/* turbopackIgnore: true */ binFile, "r");
		}
		const buf = Buffer.allocUnsafe(meta.byteLength);
		const got = fs.readSync(fdHolder.fd, buf, 0, meta.byteLength, meta.offset);
		return got === meta.byteLength && buf.equals(expected);
	}

	function vectorOverridesMatchCurrent(
		overrideNodes: ReadonlyMap<string, { entry: VectorUpsertEntry; dims: number; bytes: Buffer }>,
		overridePassages: ReadonlyMap<string, { entry: VectorUpsertEntry; dims: number; bytes: Buffer }>,
	): boolean {
		if (state.generation <= 0) {
			return overrideNodes.size === 0 && overridePassages.size === 0;
		}
		if (overrideNodes.size === 0 && overridePassages.size === 0) return true;
		const binFile = vectorBinPath(indexDir, state.generation);
		if (!fs.existsSync(/* turbopackIgnore: true */ binFile)) return false;
		const fdHolder: { fd: number | null } = { fd: null };
		try {
			for (const [id, item] of overrideNodes) {
				const meta = state.nodeVectors[id];
				if (
					!meta ||
					meta.model !== item.entry.model ||
					meta.dims !== item.dims ||
					(meta.textHash ?? "") !== (item.entry.textHash ?? "") ||
					!currentVectorBytesMatch(meta, binFile, fdHolder, item.bytes)
				) {
					return false;
				}
			}
			for (const [id, item] of overridePassages) {
				const meta = state.passageVectors[id];
				if (
					!meta ||
					meta.model !== item.entry.model ||
					meta.dims !== item.dims ||
					(meta.textHash ?? "") !== (item.entry.textHash ?? "") ||
					!currentVectorBytesMatch(meta, binFile, fdHolder, item.bytes)
				) {
					return false;
				}
			}
			return true;
		} finally {
			if (fdHolder.fd !== null) {
				try {
					fs.closeSync(fdHolder.fd);
				} catch {
					// Ignore close error.
				}
			}
		}
	}

	function vectorSetsMatchDesired(
		desiredNodes: ReadonlyMap<string, DesiredVector>,
		desiredPassages: ReadonlyMap<string, DesiredVector>,
	): boolean {
		const currentNodeIds = Object.keys(state.nodeVectors);
		const currentPassageIds = Object.keys(state.passageVectors);
		if (currentNodeIds.length !== desiredNodes.size) return false;
		if (currentPassageIds.length !== desiredPassages.size) return false;
		if (desiredNodes.size === 0 && desiredPassages.size === 0) return true;
		if (state.generation <= 0) return false;
		const binFile = vectorBinPath(indexDir, state.generation);
		if (!fs.existsSync(/* turbopackIgnore: true */ binFile)) return false;
		const fdHolder: { fd: number | null } = { fd: null };
		try {
			for (const [id, desired] of desiredNodes) {
				const meta = state.nodeVectors[id];
				if (
					!meta ||
					meta.model !== desired.model ||
					meta.dims !== desired.dims ||
					(meta.textHash ?? "") !== desired.textHash ||
					!currentVectorBytesMatch(meta, binFile, fdHolder, desired.bytes)
				) {
					return false;
				}
			}
			for (const [id, desired] of desiredPassages) {
				const meta = state.passageVectors[id];
				if (
					!meta ||
					meta.model !== desired.model ||
					meta.dims !== desired.dims ||
					(meta.textHash ?? "") !== desired.textHash ||
					!currentVectorBytesMatch(meta, binFile, fdHolder, desired.bytes)
				) {
					return false;
				}
			}
			return true;
		} finally {
			if (fdHolder.fd !== null) {
				try {
					fs.closeSync(fdHolder.fd);
				} catch {
					// Ignore close error.
				}
			}
		}
	}

	function rebuildMatchesCurrent(input: DerivedIndexRebuildInput): boolean {
		if (Object.keys(state.derivedCourseNodeStates ?? {}).length > 0) return false;

		const desiredNodes = new Map<string, IndexedNodeRecord>();
		for (const node of input.nodes ?? []) {
			desiredNodes.set(node.id, {
				...node,
				aliases: [...node.aliases],
				courseIds: [...node.courseIds],
			});
		}
		for (const retiredId of input.retiredNodeIds ?? []) {
			const existing = desiredNodes.get(retiredId);
			if (existing) desiredNodes.set(retiredId, { ...existing, retired: true });
		}
		if (Object.keys(state.nodes).length !== desiredNodes.size) return false;
		for (const [id, node] of desiredNodes) {
			const existing = state.nodes[id];
			if (!existing || !indexedNodeEqual(existing, node)) return false;
		}

		const desiredPassages = new Map<string, IndexedPassageRecord>();
		for (const passage of input.passages ?? []) desiredPassages.set(passage.id, passage);
		if (Object.keys(state.passages).length !== desiredPassages.size) return false;
		for (const [id, passage] of desiredPassages) {
			const existing = state.passages[id];
			if (!existing || !indexedPassageEqual(existing, passage)) return false;
		}

		const desiredStates = new Map<string, DerivedNodeState>();
		for (const nodeState of input.nodeStates ?? []) desiredStates.set(nodeState.nodeId, nodeState);
		if (Object.keys(state.derivedNodeStates).length !== desiredStates.size) return false;
		for (const [nodeId, nodeState] of desiredStates) {
			const existing = state.derivedNodeStates[nodeId];
			if (!existing || !derivedStateEqual(existing, nodeState)) return false;
		}

		const desiredWatermarks = new Map<string, IndexWatermark>();
		for (const wm of input.watermarks ?? []) desiredWatermarks.set(wm.ledgerName, wm);
		if (Object.keys(state.watermarks).length !== desiredWatermarks.size) return false;
		for (const [ledgerName, wm] of desiredWatermarks) {
			const existing = state.watermarks[ledgerName];
			if (!existing || !watermarkEqual(existing, wm)) return false;
		}

		if (input.vectors === undefined) {
			for (const id of Object.keys(state.nodeVectors)) {
				if (!desiredNodes.has(id)) return false;
			}
			for (const id of Object.keys(state.passageVectors)) {
				if (!desiredPassages.has(id)) return false;
			}
			return true;
		}

		const desiredNodeVectors = new Map<string, DesiredVector>();
		const desiredPassageVectors = new Map<string, DesiredVector>();
		for (const entry of input.vectors ?? []) {
			const { dims, bytes } = toFloat32Bytes(entry.vector);
			if (dims === 0) continue;
			const desired: DesiredVector = {
				model: entry.model,
				dims,
				textHash: entry.textHash ?? "",
				bytes,
			};
			if (entry.targetKind === "node") {
				desiredNodeVectors.set(entry.id, desired);
			} else {
				desiredPassageVectors.set(entry.id, desired);
			}
		}
		return vectorSetsMatchDesired(desiredNodeVectors, desiredPassageVectors);
	}

	function writeVectorGeneration(
		newEntries: ReadonlyArray<VectorUpsertEntry>,
		replaceExisting: boolean,
	): number {
		const prevGen = state.generation;
		const nextGen = prevGen + 1;
		const prevBin = prevGen > 0 ? vectorBinPath(indexDir, prevGen) : null;
		const nextBin = vectorBinPath(indexDir, nextGen);
		const tmpBin = `${nextBin}.tmp-${process.pid}-${Date.now()}`;

		const nextNodeVecs: Record<string, VectorFileMeta> = replaceExisting
			? {}
			: { ...state.nodeVectors };
		const nextPassageVecs: Record<string, VectorFileMeta> = replaceExisting
			? {}
			: { ...state.passageVectors };

		const overrideNodes = new Map<string, { entry: VectorUpsertEntry; dims: number; bytes: Buffer }>();
		const overridePassages = new Map<string, { entry: VectorUpsertEntry; dims: number; bytes: Buffer }>();
		let writtenCount = 0;

		for (const entry of newEntries) {
			const { dims, bytes } = toFloat32Bytes(entry.vector);
			if (dims === 0) continue;
			if (entry.targetKind === "node") {
				overrideNodes.set(entry.id, { entry, dims, bytes });
			} else {
				overridePassages.set(entry.id, { entry, dims, bytes });
			}
			writtenCount += 1;
		}

		if (!replaceExisting && vectorOverridesMatchCurrent(overrideNodes, overridePassages)) {
			return writtenCount;
		}

		const nowIso = new Date().toISOString();
		let offset = 0;

		let readFd: number | null = null;
		let writeFd: number | null = null;
		try {
			if (!replaceExisting && prevBin && fs.existsSync(/* turbopackIgnore: true */ prevBin)) {
				readFd = fs.openSync(prevBin, "r");
			}
			writeFd = fs.openSync(tmpBin, "w");

			// Copy retained node vectors not overridden.
			for (const [id, meta] of Object.entries(nextNodeVecs)) {
				if (overrideNodes.has(id) || readFd === null) continue;
				const buf = Buffer.allocUnsafe(meta.byteLength);
				const got = fs.readSync(readFd, buf, 0, meta.byteLength, meta.offset);
				if (got < meta.byteLength) {
					delete nextNodeVecs[id];
					continue;
				}
				fs.writeSync(writeFd, buf, 0, meta.byteLength, offset);
				nextNodeVecs[id] = { ...meta, offset };
				offset += meta.byteLength;
			}

			// Copy retained passage vectors not overridden.
			for (const [id, meta] of Object.entries(nextPassageVecs)) {
				if (overridePassages.has(id) || readFd === null) continue;
				const buf = Buffer.allocUnsafe(meta.byteLength);
				const got = fs.readSync(readFd, buf, 0, meta.byteLength, meta.offset);
				if (got < meta.byteLength) {
					delete nextPassageVecs[id];
					continue;
				}
				fs.writeSync(writeFd, buf, 0, meta.byteLength, offset);
				nextPassageVecs[id] = { ...meta, offset };
				offset += meta.byteLength;
			}

			// Write new/updated node vectors.
			for (const [id, item] of overrideNodes) {
				fs.writeSync(writeFd, item.bytes, 0, item.bytes.byteLength, offset);
				nextNodeVecs[id] = {
					model: item.entry.model,
					dims: item.dims,
					offset,
					byteLength: item.bytes.byteLength,
					textHash: item.entry.textHash,
					updatedAt: nowIso,
				};
				offset += item.bytes.byteLength;
			}

			// Write new/updated passage vectors.
			for (const [id, item] of overridePassages) {
				fs.writeSync(writeFd, item.bytes, 0, item.bytes.byteLength, offset);
				nextPassageVecs[id] = {
					model: item.entry.model,
					dims: item.dims,
					offset,
					byteLength: item.bytes.byteLength,
					textHash: item.entry.textHash,
					updatedAt: nowIso,
				};
				offset += item.bytes.byteLength;
			}

			fs.fsyncSync(writeFd);
		} finally {
			if (readFd !== null) {
				try {
					fs.closeSync(readFd);
				} catch {
					// Ignore close error.
				}
			}
			if (writeFd !== null) {
				try {
					fs.closeSync(writeFd);
				} catch {
					// Ignore close error.
				}
			}
		}

		fs.renameSync(tmpBin, nextBin);
		state.generation = nextGen;
		state.nodeVectors = nextNodeVecs;
		state.passageVectors = nextPassageVecs;
		stateDirty = true;
		saveState();

		if (prevBin && prevBin !== nextBin) {
			try {
				fs.unlinkSync(/* turbopackIgnore: true */ prevBin);
			} catch {
				// Best-effort cleanup of older generation bin.
			}
		}

		nodeVecDirty = true;
		return writtenCount;
	}

	const driver: DerivedIndexDriver = {
		level: 3,

		getStatus(): DerivedIndexStatus {
			return {
				level: 3,
				ready: true,
				nodeCount: Object.keys(state.nodes).length,
				passageCount: Object.keys(state.passages).length,
				nodeVectorCount: Object.keys(state.nodeVectors).length,
				passageVectorCount: Object.keys(state.passageVectors).length,
				watermarks: { ...state.watermarks },
			};
		},

		syncIncremental(input: DerivedIndexSyncInput): DerivedIndexSyncResult {
			let nodesIndexed = 0;
			let passagesIndexed = 0;
			let statesUpdated = 0;
			let nodesChanged = false;
			let passagesChanged = false;

			if (input.nodes && input.nodes.length > 0) {
				for (const node of input.nodes) {
					const next = { ...node, aliases: [...node.aliases], courseIds: [...node.courseIds] };
					const existing = state.nodes[node.id];
					if (!existing || !indexedNodeEqual(existing, next)) {
						state.nodes[node.id] = next;
						nodesChanged = true;
					}
					nodesIndexed += 1;
				}
			}

			if (input.retiredNodeIds && input.retiredNodeIds.length > 0) {
				for (const id of input.retiredNodeIds) {
					const existing = state.nodes[id];
					if (existing && existing.retired !== true) {
						existing.retired = true;
						nodesChanged = true;
					}
				}
			}

			if (nodesChanged) {
				bm25NodesDirty = true;
				nodeVecDirty = true;
			}

			if (input.passages && input.passages.length > 0) {
				for (const passage of input.passages) {
					const existing = state.passages[passage.id];
					if (!existing || !indexedPassageEqual(existing, passage)) {
						state.passages[passage.id] = { ...passage };
						passagesChanged = true;
					}
					passagesIndexed += 1;
				}
			}

			if (passagesChanged) bm25PassagesDirty = true;

			if (input.nodeStates && input.nodeStates.length > 0) {
				for (const nodeState of input.nodeStates) {
					const existing = state.derivedNodeStates[nodeState.nodeId];
					if (!existing || !derivedStateEqual(existing, nodeState)) {
						state.derivedNodeStates[nodeState.nodeId] = nodeState;
						stateDirty = true;
					}
					statesUpdated += 1;
				}
			}

			if (input.watermarks && input.watermarks.length > 0) {
				for (const wm of input.watermarks) {
					const existing = state.watermarks[wm.ledgerName];
					if (!existing || !watermarkEqual(existing, wm)) {
						state.watermarks[wm.ledgerName] = wm;
						stateDirty = true;
					}
				}
			}

			if (nodesChanged || passagesChanged) stateDirty = true;
			saveState();
			return { nodesIndexed, passagesIndexed, statesUpdated };
		},

		searchNodeCandidates(query: NodeCandidateQuery): NodeCandidateHit[] {
			const limit = Math.max(1, query.limit ?? 20);
			const includeRetired = query.includeRetired === true;
			const courseId = query.courseId;

			const lexicalHits: Array<{ id: string; score: number }> = [];
			if (query.query.trim().length > 0) {
				const bm25 = ensureNodeBm25();
				for (const hit of bm25.search(query.query)) {
					if (!includeRetired && hit.item.retired) continue;
					if (courseId && !hit.item.courseIds.includes(courseId)) continue;
					lexicalHits.push({ id: hit.id, score: hit.score });
					if (lexicalHits.length >= Math.max(limit * 4, 100)) break;
				}
			}

			const vectorHits: Array<{ id: string; score: number }> = [];
			if (query.queryVector && query.queryVector.length > 0) {
				ensureNodeVectorBuffer();
				if (nodeVecDims === query.queryVector.length && nodeVecIds.length > 0) {
					const qNorm = new Float32Array(nodeVecDims);
					if (normalizeInto(query.queryVector, qNorm, 0)) {
						for (let i = 0; i < nodeVecIds.length; i++) {
							if (!includeRetired && nodeVecRetired[i] === 1) continue;
							if (courseId && !(nodeVecCourseIds[i]?.includes(courseId) ?? false)) continue;
							const base = i * nodeVecDims;
							let dot = 0;
							for (let d = 0; d < nodeVecDims; d++) {
								dot += (nodeVecBuffer[base + d] ?? 0) * (qNorm[d] ?? 0);
							}
							vectorHits.push({ id: nodeVecIds[i]!, score: dot });
						}
						vectorHits.sort((a, b) =>
							b.score !== a.score ? b.score - a.score : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
						);
					}
				}
			}

			const bm25ScoreById = new Map(lexicalHits.map((h) => [h.id, h.score]));
			const vectorScoreById = new Map(vectorHits.map((h) => [h.id, h.score]));

			if (lexicalHits.length > 0 && vectorHits.length > 0) {
				const fused = fuseBm25AndVectorRankings(lexicalHits, vectorHits, { limit });
				return fused.map((hit) => ({
					id: hit.id,
					score: hit.rrfScore,
					bm25Score: bm25ScoreById.get(hit.id),
					vectorScore: vectorScoreById.get(hit.id),
				}));
			}

			if (lexicalHits.length > 0) {
				return lexicalHits.slice(0, limit).map((hit) => ({
					id: hit.id,
					score: hit.score,
					bm25Score: hit.score,
				}));
			}

			return vectorHits.slice(0, limit).map((hit) => ({
				id: hit.id,
				score: hit.score,
				vectorScore: hit.score,
			}));
		},

		searchPassageCandidates(query: PassageCandidateQuery): PassageCandidateHit[] {
			const limit = Math.max(1, query.limit ?? 20);
			const prefilterLimit = Math.min(Math.max(1, query.prefilterLimit ?? 200), 200);
			if (query.query.trim().length === 0) return [];

			// Stage 1: scope + JS BM25 prefilter capped at Top-200 IDs.
			const bm25 = getPassageBm25(query.courseId);
			const stage1Hits = bm25.search(query.query, prefilterLimit);
			if (stage1Hits.length === 0) return [];

			const metaById = new Map(stage1Hits.map((h) => [h.id, h]));

			// Stage 2: short-lived openSync -> readSync -> closeSync ONLY for Top-200 IDs.
			if (query.queryVector && query.queryVector.length > 0 && state.generation > 0) {
				const binFile = vectorBinPath(indexDir, state.generation);
				if (fs.existsSync(/* turbopackIgnore: true */ binFile)) {
					const vectorHits: Array<{ id: string; score: number }> = [];
					const fd = fs.openSync(binFile, "r");
					try {
						for (const hit of stage1Hits) {
							const meta = state.passageVectors[hit.id];
							if (!meta || meta.dims !== query.queryVector.length) continue;
							const buf = Buffer.allocUnsafe(meta.byteLength);
							const got = fs.readSync(fd, buf, 0, meta.byteLength, meta.offset);
							if (got < meta.byteLength) continue;
							const vec = new Float32Array(buf.buffer, buf.byteOffset, meta.dims);
							const score = cosineSimilarity(query.queryVector, vec);
							if (Number.isFinite(score)) {
								vectorHits.push({ id: hit.id, score });
							}
						}
					} finally {
						fs.closeSync(fd);
					}

					vectorHits.sort((a, b) =>
						b.score !== a.score ? b.score - a.score : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
					);

					if (vectorHits.length > 0) {
						const vecScoreById = new Map(vectorHits.map((v) => [v.id, v.score]));
						const fused = fuseBm25AndVectorRankings(stage1Hits, vectorHits, { limit });
						return fused.map((hit) => {
							const stage1 = metaById.get(hit.id);
							return {
								id: hit.id,
								score: hit.rrfScore,
								bm25Score: stage1?.score,
								vectorScore: vecScoreById.get(hit.id),
								courseId: stage1?.item.courseId,
								text: stage1?.item.text,
							};
						});
					}
				}
			}

			return stage1Hits.slice(0, limit).map((hit) => ({
				id: hit.id,
				score: hit.score,
				bm25Score: hit.score,
				courseId: hit.item.courseId,
				text: hit.item.text,
			}));
		},

		getCachedNodeStates(nodeIds?: ReadonlyArray<string>, courseId?: string): Record<string, DerivedNodeState> {
			const store = courseId ? (state.derivedCourseNodeStates ??= {}) : state.derivedNodeStates;
			const keyOf = (id: string) => (courseId ? `${courseId}\0${id}` : id);
			if (!nodeIds) {
				if (!courseId) return { ...store };
				const out: Record<string, DerivedNodeState> = {};
				for (const [key, value] of Object.entries(store)) {
					if (!key.startsWith(`${courseId}\0`)) continue;
					out[key.slice(courseId.length + 1)] = value;
				}
				return out;
			}
			const out: Record<string, DerivedNodeState> = {};
			for (const id of nodeIds) {
				const found = store[keyOf(id)];
				if (found) out[id] = found;
			}
			return out;
		},

		upsertNodeStateDelta(states: ReadonlyArray<DerivedNodeState>, courseId?: string): number {
			if (states.length === 0) return 0;
			let changed = false;
			for (const s of states) {
				const store = courseId ? (state.derivedCourseNodeStates ??= {}) : state.derivedNodeStates;
				const key = courseId ? `${courseId}\0${s.nodeId}` : s.nodeId;
				const existing = store[key];
				if (existing && derivedStateEqual(existing, s)) continue;
				store[key] = s;
				changed = true;
			}
			if (changed) {
				stateDirty = true;
				saveState();
			}
			return states.length;
		},

		upsertVectors(entries: ReadonlyArray<VectorUpsertEntry>): number {
			if (entries.length === 0) return 0;
			return writeVectorGeneration(entries, false);
		},

		getNodeVectors(nodeIds?: ReadonlyArray<string>): Record<string, Float32Array> {
			const out: Record<string, Float32Array> = {};
			const binFile = vectorBinPath(indexDir, state.generation);
			if (!fs.existsSync(/* turbopackIgnore: true */ binFile)) return out;
			const filter = nodeIds ? new Set(nodeIds) : null;
			const fd = fs.openSync(/* turbopackIgnore: true */ binFile, "r");
			try {
				for (const [id, meta] of Object.entries(state.nodeVectors)) {
					if (filter && !filter.has(id)) continue;
					const byteLen = meta.dims * 4;
					if (!Number.isInteger(meta.dims) || meta.dims <= 0) continue;
					const buf = Buffer.allocUnsafe(byteLen);
					const read = fs.readSync(fd, buf, 0, byteLen, meta.offset);
					if (read !== byteLen) continue;
					out[id] = new Float32Array(buf.buffer, buf.byteOffset, meta.dims).slice();
				}
			} finally {
				try {
					fs.closeSync(fd);
				} catch {
					// Ignore close error.
				}
			}
			return out;
		},

		getMissingVectorTargets(
			model: string,
			targetKind?: "node" | "passage",
			limit?: number,
		): VectorTargetRecord[] {
			const out: VectorTargetRecord[] = [];
			const cap = typeof limit === "number" && limit >= 0 ? limit : Number.POSITIVE_INFINITY;

			if (!targetKind || targetKind === "node") {
				const sortedNodes = Object.values(state.nodes).sort((a, b) =>
					a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
				);
				for (const node of sortedNodes) {
					if (out.length >= cap) break;
					if (node.retired) continue;
					const vec = state.nodeVectors[node.id];
					if (!vec || vec.model !== model) {
						out.push({
							targetKind: "node",
							id: node.id,
							text: `${node.name}: ${node.statement}`,
							model,
						});
					}
				}
			}

			if ((!targetKind || targetKind === "passage") && out.length < cap) {
				const sortedPassages = Object.values(state.passages).sort((a, b) =>
					a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
				);
				for (const p of sortedPassages) {
					if (out.length >= cap) break;
					const vec = state.passageVectors[p.id];
					if (!vec || vec.model !== model) {
						out.push({
							targetKind: "passage",
							id: p.id,
							text: p.title ? `${p.title}\n${p.text}` : p.text,
							model,
						});
					}
				}
			}

			return out;
		},

		rebuildAll(input: DerivedIndexRebuildInput): DerivedIndexStatus {
			if (rebuildMatchesCurrent(input)) return driver.getStatus();
			const preserveExistingVectors = input.vectors === undefined;
			const prevGen = state.generation;
			const prevNodeVectors = state.nodeVectors;
			const prevPassageVectors = state.passageVectors;
			state = emptyState();
			state.generation = prevGen;

			for (const node of input.nodes) {
				state.nodes[node.id] = { ...node, aliases: [...node.aliases], courseIds: [...node.courseIds] };
			}
			for (const retiredId of input.retiredNodeIds ?? []) {
				const existing = state.nodes[retiredId];
				if (existing) existing.retired = true;
			}
			for (const p of input.passages ?? []) {
				state.passages[p.id] = { ...p };
			}
			for (const s of input.nodeStates) {
				state.derivedNodeStates[s.nodeId] = s;
			}
			for (const wm of input.watermarks ?? []) {
				state.watermarks[wm.ledgerName] = wm;
			}

			bm25NodesDirty = true;
			bm25PassagesDirty = true;
			nodeVecDirty = true;

			stateDirty = true;
			if (preserveExistingVectors) {
				const retainedNodeVectors: Record<string, VectorFileMeta> = {};
				for (const [id, meta] of Object.entries(prevNodeVectors)) {
					if (id in state.nodes) retainedNodeVectors[id] = meta;
				}
				const retainedPassageVectors: Record<string, VectorFileMeta> = {};
				for (const [id, meta] of Object.entries(prevPassageVectors)) {
					if (id in state.passages) retainedPassageVectors[id] = meta;
				}
				state.nodeVectors = retainedNodeVectors;
				state.passageVectors = retainedPassageVectors;
				saveState();
			} else {
				writeVectorGeneration(input.vectors ?? [], true);
			}
			return driver.getStatus();
		},

		close(): void {
			// No lingering file handles are ever retained by Level 3.
		},
	};

	return driver;
}
