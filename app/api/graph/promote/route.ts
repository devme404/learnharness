import { randomBytes } from "node:crypto";
import {
	collectRetiredNodeIds,
	emit,
	type BearerKind,
	type KliType,
	type ScopedGraphNode,
} from "@/src/core";
import { stores, withLedgerWriteLock } from "@/src/server";

export const dynamic = "force-dynamic";

const MAX_PROMOTE_CANDIDATES = 10;
const VALID_KLI_TYPES = new Set<KliType>(["fact", "procedure", "principle", "strategy"]);

interface PromoteCandidateInput {
	canonicalKey: string;
	name: string;
	statement: string;
	bearerEntity?: string;
	regime?: string[];
	kliType?: KliType;
	courseId?: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function normalizeCanonicalKey(raw: string): string {
	return raw
		.normalize("NFKC")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
}

function parseCandidate(raw: unknown, index: number): PromoteCandidateInput | string {
	if (!isRecord(raw)) {
		return `candidates[${index}] must be an object`;
	}
	if (typeof raw.canonicalKey !== "string" || !raw.canonicalKey.trim()) {
		return `candidates[${index}].canonicalKey must be a non-empty string`;
	}
	if (typeof raw.name !== "string" || !raw.name.trim()) {
		return `candidates[${index}].name must be a non-empty string`;
	}
	if (typeof raw.statement !== "string" || !raw.statement.trim()) {
		return `candidates[${index}].statement must be a non-empty string`;
	}
	if (raw.bearerEntity !== undefined && typeof raw.bearerEntity !== "string") {
		return `candidates[${index}].bearerEntity must be a string`;
	}
	if (
		raw.regime !== undefined &&
		(!Array.isArray(raw.regime) || !raw.regime.every((r) => typeof r === "string"))
	) {
		return `candidates[${index}].regime must be an array of strings`;
	}
	if (
		raw.kliType !== undefined &&
		(typeof raw.kliType !== "string" || !VALID_KLI_TYPES.has(raw.kliType as KliType))
	) {
		return `candidates[${index}].kliType must be one of fact, procedure, principle, strategy`;
	}
	if (raw.courseId !== undefined && typeof raw.courseId !== "string") {
		return `candidates[${index}].courseId must be a string`;
	}

	return {
		canonicalKey: raw.canonicalKey.trim(),
		name: raw.name.trim(),
		statement: raw.statement.trim(),
		...(typeof raw.bearerEntity === "string" ? { bearerEntity: raw.bearerEntity.trim() } : {}),
		...(Array.isArray(raw.regime) ? { regime: raw.regime } : {}),
		...(typeof raw.kliType === "string" ? { kliType: raw.kliType as KliType } : {}),
		...(typeof raw.courseId === "string" && raw.courseId.trim()
			? { courseId: raw.courseId.trim() }
			: {}),
	};
}

/**
 * POST /api/graph/promote — promotes user-selected candidate concepts from a
 * `free_explore` or `code_defense` session into the persistent hypergraph.
 */
export async function POST(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (!isRecord(body)) {
		return Response.json({ error: "Body must be a JSON object" }, { status: 400 });
	}

	const chatId = typeof body.chatId === "string" ? body.chatId.trim() : "";
	if (!chatId) {
		return Response.json({ error: "chatId must be a non-empty string" }, { status: 400 });
	}

	const sessionKind = body.sessionKind;
	if (sessionKind !== "free_explore" && sessionKind !== "code_defense") {
		return Response.json(
			{ error: "sessionKind must be 'free_explore' or 'code_defense'" },
			{ status: 400 },
		);
	}

	if (!Array.isArray(body.candidates) || body.candidates.length === 0) {
		return Response.json(
			{ error: "candidates must be a non-empty array" },
			{ status: 400 },
		);
	}
	if (body.candidates.length > MAX_PROMOTE_CANDIDATES) {
		return Response.json(
			{ error: `candidates cannot exceed ${MAX_PROMOTE_CANDIDATES} items` },
			{ status: 400 },
		);
	}

	const candidates: PromoteCandidateInput[] = [];
	for (let i = 0; i < body.candidates.length; i++) {
		const parsed = parseCandidate(body.candidates[i], i);
		if (typeof parsed === "string") {
			return Response.json({ error: parsed }, { status: 400 });
		}
		candidates.push(parsed);
	}

	const nowIso = new Date().toISOString();
	const promotedIds: string[] = [];
	const skippedKeys: string[] = [];
	const promotedNodes: ScopedGraphNode[] = [];

	await withLedgerWriteLock(() => {
		const existingNodes = stores.graphStore.readScopedNodes();
		const retiredIds = collectRetiredNodeIds(stores.graphStore.readTombstones());

		const existingKeys = new Set<string>();
		const existingNames = new Set<string>();
		for (const node of existingNodes) {
			if (retiredIds.has(node.id)) continue;
			const normKey = normalizeCanonicalKey(node.canonicalKey);
			if (normKey) existingKeys.add(normKey);
			const normName = node.name.trim().toLowerCase();
			if (normName) existingNames.add(normName);
		}

		for (const cand of candidates) {
			const normalizedKey =
				normalizeCanonicalKey(cand.canonicalKey) || normalizeCanonicalKey(cand.name);
			const lowerName = cand.name.trim().toLowerCase();

			if (!normalizedKey || existingKeys.has(normalizedKey) || existingNames.has(lowerName)) {
				skippedKeys.push(cand.canonicalKey);
				continue;
			}

			const bearerEntity = cand.bearerEntity
				? normalizeCanonicalKey(cand.bearerEntity) || "general"
				: "general";
			const bearerKind: BearerKind = cand.bearerEntity
				? sessionKind === "code_defense"
					? "software_system"
					: "other"
				: "other";
			const regime = Array.isArray(cand.regime)
				? [...new Set(cand.regime.map((r) => r.trim()).filter(Boolean))]
				: [];
			const courseIds = cand.courseId ? [cand.courseId] : [];
			const nodeId = `n_${randomBytes(6).toString("hex")}`;

			const node: ScopedGraphNode = {
				id: nodeId,
				canonicalKey: normalizedKey,
				name: cand.name,
				statement: cand.statement,
				courseIds,
				nodeRole: "concept",
				bearer: {
					kind: bearerKind,
					entity: bearerEntity,
				},
				regime,
				corePolarity: cand.statement,
				kliType: cand.kliType ?? "principle",
				repTags: [],
				surfaceTerms: [
					{
						term: cand.name,
						lang: "en",
						...(courseIds[0] ? { courseId: courseIds[0] } : {}),
					},
				],
				aliases: [],
				provenance: [{ chatId, messageId: sessionKind }],
				createdAt: nowIso,
				enrichmentStatus: cand.bearerEntity ? "complete" : "pending_enrichment",
			};

			stores.graphStore.appendScopedNode(node);
			existingKeys.add(normalizedKey);
			existingNames.add(lowerName);
			promotedIds.push(nodeId);
			promotedNodes.push(node);
		}
	});

	if (promotedNodes.length > 0) {
		try {
			await stores.derivedIndex.syncIncremental({
				nodes: promotedNodes.map((n) => ({
					id: n.id,
					name: n.name,
					statement: n.statement,
					aliases: [...n.aliases, ...n.surfaceTerms.map((s) => s.term)],
					courseIds: [...n.courseIds],
					canonicalKey: n.canonicalKey,
					bearerEntity: n.bearer.entity,
					regime: [...n.regime],
					retired: false,
				})),
			});
		} catch (err) {
			console.warn("[graph/promote] derivedIndex sync failed:", err);
		}
		emit("sources-changed", {});
		emit("queue-changed", {});
	}

	return Response.json({ ok: true, promotedIds, skippedKeys });
}
