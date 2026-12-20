/**
 * Server adapter for the course-scoped recent-evidence note injected into
 * teaching, probing and practice turns. Reads only canonical saved chats in
 * the same course (or the current session when it has no course binding);
 * never reads files named inside records, secrets or unrelated courses.
 */

import type { ChatRecord } from "../core/contracts/chat.ts";
import type { LhMessage } from "../core/native-messages.ts";
import type { ResolvedSessionScope } from "../core/session-scope.ts";
import {
	buildRecentEvidence,
	formatRecentEvidenceNote,
	RECENT_EVIDENCE_MAX_SESSIONS,
	type RecentEvidence,
} from "../core/recent-evidence.ts";
import { readSavedChatsForEvidence } from "../store/chats.ts";

export const RECENT_EVIDENCE_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const RECENT_EVIDENCE_READ_TIMEOUT_MS = 2_500;

export interface RecentEvidenceServerOptions {
	courseIdRestricted?: boolean;
	maxFileBytes?: number;
	timeoutMs?: number;
	signal?: AbortSignal;
	readSaved?: typeof readSavedChatsForEvidence;
	resolveNodeId?: (id: string) => string;
	/** Explicit Phase 3 override; absent reads LH_CONTEXT_EVIDENCE=1. */
	optimized?: boolean;
	targetNodeIds?: readonly string[];
	prerequisiteNodeIds?: readonly string[];
	confusableNodeIds?: readonly string[];
	/** Raw current record messages (not a pre-filtered visible list). */
	visibleMessages?: readonly LhMessage[];
}

export function recentEvidenceOptimizationEnabled(): boolean {
	return process.env.LH_CONTEXT_EVIDENCE === "1";
}

async function readCourseSessions(
	record: ChatRecord,
	courseId: string | undefined,
	options: RecentEvidenceServerOptions,
	excludeMaterial: boolean,
): Promise<ChatRecord[]> {
	// Free/course-less sessions keep evidence local to the current
	// transcript; an explicit course id shares only same-course sessions.
	if (!courseId || options.courseIdRestricted) return [];
	const readSaved = options.readSaved ?? readSavedChatsForEvidence;
	const timeout = AbortSignal.timeout(options.timeoutMs ?? RECENT_EVIDENCE_READ_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	const out: ChatRecord[] = [];
	try {
		for await (const saved of readSaved(
			options.maxFileBytes ?? RECENT_EVIDENCE_MAX_FILE_BYTES,
			signal,
			{ newestFirst: true },
		)) {
			if (!saved) continue;
			if (saved.id === record.id) continue;
			if (saved.learningContext?.courseId !== courseId) continue;
			if (excludeMaterial && (saved.learningContext?.source === "material" || saved.learningContext?.material !== undefined)) continue;
			const kind = saved.kind ?? "teach";
			if (kind !== "teach" && kind !== "practice") continue;
			out.push(saved);
			if (out.length >= RECENT_EVIDENCE_MAX_SESSIONS) break;
		}
	} catch {
		// A timeout/abort is a bounded read failure: use whatever was gathered.
	}
	return out;
}

export interface CollectRecentEvidenceOptions extends RecentEvidenceServerOptions {
	/** Restricted/material scopes skip cross-session reads by default. */
	courseIdRestricted?: boolean;
}

type RecentEvidenceScope = Pick<ResolvedSessionScope, "courseId" | "allowedNodeIds" | "status"> &
	Partial<Pick<ResolvedSessionScope, "source">>;

export async function collectRecentEvidence(
	record: ChatRecord,
	scope?: RecentEvidenceScope | null,
	options: CollectRecentEvidenceOptions = {},
): Promise<RecentEvidence> {
	const optimized = options.optimized ?? recentEvidenceOptimizationEnabled();
	const courseId = scope?.courseId ?? record.learningContext?.courseId;
	const restricted = scope?.status === "restricted" || record.learningContext?.source === "material" ||
		options.courseIdRestricted === true ||
		(optimized && (scope?.source === "material" || record.learningContext?.material !== undefined));
	const saved = await readCourseSessions(
		record,
		courseId,
		{ ...options, courseIdRestricted: restricted },
		optimized,
	);
	const baseInput = {
		current: record,
		saved,
		...(courseId ? { courseId } : {}),
		...(scope?.allowedNodeIds ? { allowedNodeIds: scope.allowedNodeIds } : {}),
		...(options.resolveNodeId ? { resolveNodeId: options.resolveNodeId } : {}),
	};
	if (optimized) {
		try {
			return buildRecentEvidence({
				...baseInput,
				optimized: true,
				...(options.targetNodeIds !== undefined ? { targetNodeIds: options.targetNodeIds } : {}),
				...(options.prerequisiteNodeIds !== undefined ? { prerequisiteNodeIds: options.prerequisiteNodeIds } : {}),
				...(options.confusableNodeIds !== undefined ? { confusableNodeIds: options.confusableNodeIds } : {}),
				...(options.visibleMessages !== undefined ? { visibleMessages: options.visibleMessages } : {}),
			});
		} catch {
			// An optimized projection failure falls back within the same
			// permissions and the already-read session snapshot (never a re-read).
		}
	}
	return buildRecentEvidence(baseInput);
}

export async function buildRecentEvidenceNote(
	record: ChatRecord,
	scope?: RecentEvidenceScope | null,
	options: CollectRecentEvidenceOptions = {},
): Promise<string | undefined> {
	const evidence = await collectRecentEvidence(record, scope, options);
	return formatRecentEvidenceNote(evidence);
}
