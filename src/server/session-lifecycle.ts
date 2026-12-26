/**
 * Session lifecycle — finishing, reopening, and the probe fast lane.
 *
 * THE END OF A SESSION IS A FIRST-CLASS EVENT (owner, 2026-12-12): the
 * learner can finish a Teach / Practice / sidecar session at any point. The
 * record carries `completedAt` (absent = in progress), the pending question
 * or practice problem is settled silently, the session's bound graph nodes
 * are written to the epistemic ledger so Today Queue drops what was actually
 * demonstrated, and a Teach session's tail is handed to extraction so the
 * last stretch lands in the graph. Reopening is a field deletion — the same
 * record, the same transcript.
 *
 * Everything here is honest about liveness: a running turn refuses (409),
 * the learner retries when it settles. Ledger writes go through the same
 * `withLedgerWriteLock` + incremental fold the turn settlement uses.
 */

import type {
	EpistemicEvent,
	GraphNode,
	TombstoneEntry,
} from "../core/contracts.ts";
import type {
	AutoCompletedChapterInfo,
	ChapterProgress,
	DiagnosticBatchContext,
} from "../core/index.ts";
import { reconcileAutoChapterCompletion } from "./chapter-auto-complete.ts";
import { getChapterProgressOverview } from "./chapter-progress.ts";
import { buildProbeHandoffSteer } from "../core/contracts.ts";
import { emit } from "../core/events.ts";
import { applyIncrementalEvent } from "../core/epistemic/incremental.ts";
import { resolveTombstoneChain } from "../core/hypergraph/tombstones.ts";
import {
	activeProblemOf,
	concludedByDismissalPair,
	danglingQuestionOf,
	hasProbeDone,
	newAnswerResult,
	newUserMessage,
	probeSkippedPair,
	type LhMessage,
} from "../core/native-messages.ts";
import { toolQuestionKind } from "../core/pending.ts";
import { dismissedAnswer } from "../core/question-core.ts";
import { extractionEnabled } from "../core/settings-resolution.ts";
import type {
	ChatStore,
	CurriculumStore,
	DerivedIndexPort,
	EpistemicStore,
	GraphStore,
	HypergraphStore,
} from "../core/ports.ts";
import type { ExtractionPipeline } from "../agent/subagents/extraction.ts";
import type { DiagnosticStore } from "../store/diagnostics.ts";
import { getDiagnosticBatchContextForChat } from "./diagnostic.ts";
import { deliverJobResult } from "./jobs.ts";
import { pendingPluginQuestionDismissal } from "./plugin-questions.ts";
import { submitSectionReadingSummary, type SubmitSectionReadingSummaryEvaluation } from "./queue-service.ts";
import { effectiveSettings, stores, withLedgerWriteLock } from "./stores.ts";
import { resolveChatScope } from "./session-scope.ts";
import { isTurnRunning } from "./turn-liveness.ts";

/** Optional collaborators — the defaults are the composition root's wired
 *  adapters; tests may inject narrower fakes. */
export interface SessionLifecycleDeps {
	chatStore?: ChatStore;
	graphStore?: HypergraphStore | GraphStore;
	epistemicStore?: EpistemicStore;
	derivedIndex?: DerivedIndexPort;
	/** The extraction pipeline (lazy default: the app's one pipeline). */
	extraction?: Pick<ExtractionPipeline, "startExtraction">;
	curriculumStore?: CurriculumStore;
	/** The probe→teach wake delivery (default: the app's one pipeline). */
	deliverProbeHandoff?: (steer: ReturnType<typeof buildProbeHandoffSteer>) => void;
	/** The reading-summary settlement (default: the queue service); tests
	 *  inject one that starts a turn to exercise the final liveness gate. */
	submitSummary?: typeof submitSectionReadingSummary;
	/** Optional diagnostic state for resolving the active batch context. */
	diagnosticStore?: DiagnosticStore;
	getDiagnosticBatchContext?: typeof getDiagnosticBatchContextForChat;
}

export interface CompleteChatSessionOptions {
	/** The learner's recall summary (optional — finishing without it is fine). */
	summaryText?: string;
	/** Self-reported grasp ∈ [0, 1] (optional; rides the recorded events). */
	confidence?: number;
	/** Skip the tail extraction (the route never sets it; tests and
	 *  programmatic finishing use it). */
	skipExtraction?: boolean;
	/** The completion timestamp (ISO); defaults to now. */
	nowIso?: string;
}

export type CompleteChatSessionResult =
	| {
			ok: true;
			completedAt: string;
			settledNodeIds: string[];
			extractionStarted: boolean;
			summaryRecordedEvents: number;
			summaryEvaluation?: SubmitSectionReadingSummaryEvaluation;
			chapterProgress?: ChapterProgress;
			autoCompletedChapter?: AutoCompletedChapterInfo;
			diagnosticBatch?: DiagnosticBatchContext | null;
	  }
	| {
			ok: false;
			status: 404 | 409;
			code: "not_found" | "turn_in_flight";
			error: string;
	  };

export type ReopenChatSessionResult =
	| { ok: true }
	| { ok: false; status: 404; code: "not_found"; error: string };

function graphTombstones(graphStore: SessionLifecycleDeps["graphStore"]): ReadonlyArray<TombstoneEntry> {
	if (graphStore && "readTombstones" in graphStore && typeof graphStore.readTombstones === "function") {
		return graphStore.readTombstones();
	}
	return [];
}

/** Append the silent settlements that free the dock: a dangling question
 *  (native or plugin) gets its dismissal, an active problem (native or
 *  plugin) gets its conclude pair. Both are the same shapes the Esc path
 *  writes — a finished session must never keep reading "Waiting for input"
 *  or "Problem waiting". */
function settleDanglingInputs(messages: readonly LhMessage[]): LhMessage[] {
	const next = [...messages];
	// Plugin questions are annotation-owned, so the native fold below cannot
	// see them; cancellation is the record-level dismissal the plugin dock
	// itself writes.
	next.push(...pendingPluginQuestionDismissal({ messages: next }));
	const pending = danglingQuestionOf(next);
	if (pending) {
		const questionText = (pending.input as { question?: unknown } | null)?.question;
		const answer = dismissedAnswer(
			toolQuestionKind(pending.tool),
			typeof questionText === "string" ? questionText : "",
		);
		next.push(newAnswerResult(pending.toolCallId, pending.tool, answer));
	}
	const problem = activeProblemOf(next);
	if (problem) {
		// Plugin practice problems use the same conclude-dismissal pair as
		// native ones (the dock's own discard path does exactly this), so
		// finishing never leaves a live problem behind.
		next.push(...concludedByDismissalPair(problem.toolCallId));
	}
	return next;
}

/**
 * Complete a session: settle the dangling dock state, record the learner's
 * evaluated recall summary for the session's scoped targets when supplied,
 * stamp `completedAt`, and hand a Teach session's tail to extraction. Finish
 * alone writes no synthetic demonstration. Completion never fails on
 * extraction — that is a background convenience, not a gate.
 */
export async function completeChatSession(
	chatId: string,
	opts: CompleteChatSessionOptions = {},
	deps: SessionLifecycleDeps = {},
): Promise<CompleteChatSessionResult> {
	const chatStore = deps.chatStore ?? stores.chatStore;
	const graphStore = deps.graphStore ?? stores.graphStore;
	const epistemicStore = deps.epistemicStore ?? stores.epistemicStore;
	const derivedIndex = deps.derivedIndex ?? stores.derivedIndex;

	let record = chatStore.getChat(chatId);
	if (!record) return { ok: false, status: 404, code: "not_found", error: "Unknown chat" };
	if (isTurnRunning(chatId)) {
		return {
			ok: false,
			status: 409,
			code: "turn_in_flight",
			error: "Wait for the current response to finish before completing this session.",
		};
	}

	const completedAt = opts.nowIso ?? new Date().toISOString();

	// 1. Silent dock settlement — a completed session has no pending input.
	const settledMessages = settleDanglingInputs(record.messages);
	if (settledMessages.length !== record.messages.length) {
		// Finishing is not conversation activity: the dismissal lands, the
		// sidebar order does not churn.
		chatStore.saveMessages(chatId, settledMessages, { preserveUpdatedAt: true });
		record = chatStore.getChat(chatId) ?? record;
	}

	// 2. The session's REAL graph targets from its fixed creation scope.
	const scope = resolveChatScope(record, {
		deps: {
			...(graphStore ? { graphStore: graphStore as typeof stores.graphStore } : {}),
			...(deps.curriculumStore ? { curriculumStore: deps.curriculumStore } : {}),
			...(epistemicStore ? { epistemicStore } : {}),
		},
	});
	const targetNodeIds =
		scope.status === "active" && scope.graphWritable && scope.source !== "material"
			? scope.targetNodes.map((node) => node.id)
			: [];

	let settledNodeIds: string[] = [];
	let summaryRecordedEvents = 0;
	let summaryEvaluation: SubmitSectionReadingSummaryEvaluation | undefined;

	const summaryText = typeof opts.summaryText === "string" ? opts.summaryText.trim() : "";
	if (summaryText.length > 0 && targetNodeIds.length > 0) {
		// 3a. The learner's recall summary — the richer settlement (LLM-graded
		// in production, deterministic under tests), through the same service
		// the Courses flow uses.
		try {
			const submitSummary = deps.submitSummary ?? submitSectionReadingSummary;
			const result = await submitSummary({
				chatId,
				nodeIds: targetNodeIds,
				summaryText,
				...(typeof opts.confidence === "number" ? { confidence: opts.confidence } : {}),
				nowIso: completedAt,
			});
			settledNodeIds = result.nodeIds;
			summaryRecordedEvents = result.recordedEvents;
			summaryEvaluation = result.evaluation;
		} catch (err) {
			// A failed evaluation must never strand the session in "finishing".
			// The completion still lands; the ledger keeps whatever was written.
			console.error(`[chat ${chatId}] recall summary settlement failed:`, err);
		}

	}

	// 4. FINAL LIVENESS GATE (review fix): the summary evaluation above is an
	// await (an LLM call in production), so a wake turn can start while it
	// runs. Marking the session completed mid-turn is the one state the
	// endpoint promises not to produce; the synchronous check-to-write gap
	// below has no await, so it is atomic.
	if (isTurnRunning(chatId)) {
		return {
			ok: false,
			status: 409,
			code: "turn_in_flight",
			error: "A response started while finishing — wait for it to settle, then finish again.",
		};
	}

	// 5. Mark the record completed (silent about updatedAt — sidebar order
	// is conversation activity, not lifecycle bookkeeping).
	chatStore.setChatCompleted(chatId, completedAt);
	emit("record-changed", { chatId });

	// 5b. Reconcile chapter auto-completion from the ledger. A failure here must
	// never strand a finished session, so both steps stay defensive.
	let chapterProgress: ChapterProgress | undefined;
	let autoCompletedChapter: AutoCompletedChapterInfo | undefined;
	const learningContext = record.learningContext;
	if (learningContext?.courseId) {
		const curriculumStore = deps.curriculumStore ?? stores.curriculumStore;
		let autoCompleted: AutoCompletedChapterInfo[] = [];
		try {
			const reconciled = await reconcileAutoChapterCompletion(
				{
					courseId: learningContext.courseId,
					...(learningContext.chapterId
						? { chapterId: learningContext.chapterId }
						: {}),
					nowIso: completedAt,
				},
				{ curriculumStore, graphStore, epistemicStore },
			);
			autoCompleted = reconciled.autoCompleted;
		} catch (err) {
			console.error(`[chat ${chatId}] chapter auto-completion failed:`, err);
		}
		if (learningContext.chapterId) {
			try {
				const overview = getChapterProgressOverview(
					{
						courseId: learningContext.courseId,
						nowMs: Date.parse(completedAt),
					},
					{ curriculumStore, graphStore, epistemicStore },
				);
				chapterProgress = overview.chapters[learningContext.chapterId];
				autoCompletedChapter =
					autoCompleted.find(
						(info) => info.chapterId === learningContext.chapterId,
					) ?? autoCompleted[0];
				if (!autoCompletedChapter) {
					const state = curriculumStore.readState();
					const chapter = state.chapters.find(
						(candidate) =>
							candidate.courseId === learningContext.courseId &&
							candidate.chapterId === learningContext.chapterId,
					);
					const course = state.courses.find(
						(candidate) => candidate.courseId === learningContext.courseId,
					);
					const completedAtMs = chapter?.completedAt
						? Date.parse(chapter.completedAt)
						: Number.NaN;
					const sessionCreatedMs = Date.parse(record.createdAt);
					if (
						chapter &&
						chapter.completionSource === "auto" &&
						Number.isFinite(completedAtMs) &&
						Number.isFinite(sessionCreatedMs) &&
						completedAtMs >= sessionCreatedMs
					) {
						const nextChapter = course?.currentChapterId
							? state.chapters.find(
									(candidate) =>
										candidate.courseId === course.courseId &&
										candidate.chapterId === course.currentChapterId &&
										candidate.order > chapter.order,
								)
							: undefined;
						autoCompletedChapter = {
							courseId: chapter.courseId,
							chapterId: chapter.chapterId,
							chapterTitle: chapter.title,
							nextChapterId: nextChapter?.chapterId ?? null,
							nextChapterTitle: nextChapter?.title ?? null,
						};
					}
				}
			} catch (err) {
				console.error(`[chat ${chatId}] chapter progress read failed:`, err);
			}
		}
	}

	// 6. The teaching tail: extract whatever the last stretch left uncovered
	// (no chunk threshold). Background-only, never a completion gate.
	let extractionStarted = false;
	const isTeach = !record.kind || record.kind === "teach";
	if (isTeach && !opts.skipExtraction && process.env.NODE_ENV !== "test" && extractionEnabled(effectiveSettings().graph)) {
		try {
			const pipeline = deps.extraction ?? (await import("./chat-handler.ts")).extraction;
			const started = await pipeline.startExtraction(chatId);
			if (started.status === "started") {
				extractionStarted = true;
				void started.done.catch((err) => {
					console.error(`[chat ${chatId}] post-completion extraction failed:`, err);
				});
			}
		} catch (err) {
			// Unconfigured stages, missing keys, provider refusals — all
			// silent by design: the session is still finished.
			console.info(`[chat ${chatId}] post-completion extraction skipped`);
			console.error(err);
			extractionStarted = false;
		}
	}

	// 7. Practice sessions that are the current batch of an active whole-course
	// diagnostic carry enough context for a seamless next-batch action. This is
	// best-effort and never gates completion.
	let diagnosticBatch: DiagnosticBatchContext | null | undefined;
	if (record.kind === "practice") {
		const canResolve =
			Boolean(deps.getDiagnosticBatchContext) ||
			Boolean(deps.diagnosticStore) ||
			!deps.chatStore;
		if (canResolve) {
			diagnosticBatch = null;
			try {
				const resolveBatch =
					deps.getDiagnosticBatchContext ??
					((id: string) =>
						getDiagnosticBatchContextForChat(id, {
							...(deps.diagnosticStore ? { diagnosticStore: deps.diagnosticStore } : {}),
							...(deps.curriculumStore ? { curriculumStore: deps.curriculumStore } : {}),
						}));
				diagnosticBatch = resolveBatch(chatId) ?? null;
			} catch (err) {
				console.error(`[chat ${chatId}] diagnostic batch lookup failed:`, err);
			}
		}
	}

	return {
		ok: true,
		completedAt,
		settledNodeIds,
		extractionStarted,
		summaryRecordedEvents,
		...(summaryEvaluation ? { summaryEvaluation } : {}),
		...(chapterProgress ? { chapterProgress } : {}),
		...(autoCompletedChapter ? { autoCompletedChapter } : {}),
		...(diagnosticBatch !== undefined ? { diagnosticBatch } : {}),
	};
}

/** Reopen a finished session: the field is deleted, the transcript and the
 *  settled ledger entries stay exactly as they are. */
export function reopenChatSession(chatId: string, deps: SessionLifecycleDeps = {}): ReopenChatSessionResult {
	const chatStore = deps.chatStore ?? stores.chatStore;
	if (!chatStore.getChat(chatId)) {
		return { ok: false, status: 404, code: "not_found", error: "Unknown chat" };
	}
	chatStore.setChatCompleted(chatId, null);
	emit("record-changed", { chatId });
	return { ok: true };
}

export type SkipProbeResult =
	| { ok: true; alreadyTeaching: boolean }
	| {
			ok: false;
			status: 400 | 404 | 409;
			code: "not_teach" | "not_found" | "turn_in_flight";
			error: string;
	  };

/**
 * THE PROBE FAST LANE (owner, 2026-12-12): the learner can skip the probing
 * phase entirely. The server writes the SAME seam a prober writes — a
 * schema-valid synthetic `probe_done` call plus its ack result — settles a
 * dangling probe question silently, and queues the handoff wake, so the
 * teacher plans and starts teaching in the very next turn. Nothing about
 * the three-phase state machine changes: `probe` ends exactly where it
 * always ended.
 */
export function skipProbeToTeaching(chatId: string, deps: SessionLifecycleDeps = {}): SkipProbeResult {
	const chatStore = deps.chatStore ?? stores.chatStore;
	const record = chatStore.getChat(chatId);
	if (!record) return { ok: false, status: 404, code: "not_found", error: "Unknown chat" };
	if (record.kind && record.kind !== "teach") {
		return {
			ok: false,
			status: 400,
			code: "not_teach",
			error: "Only teaching sessions have a probing phase.",
		};
	}
	if (isTurnRunning(chatId)) {
		return {
			ok: false,
			status: 409,
			code: "turn_in_flight",
			error: "Wait for the current response to finish before skipping probing.",
		};
	}
	if (hasProbeDone(record.messages)) return { ok: true, alreadyTeaching: true };

	const next = [...record.messages];
	// A dangling probe question must be answered before the seam (the tool's
	// own open-question gate demands it); the silent dismissal is the same
	// shape the Esc path writes. Plugin questions are annotation-owned and
	// get their own cancellation marker; without it the queued handoff wake
	// would park on hasUnresolvedQuestion.
	next.push(...pendingPluginQuestionDismissal({ messages: next }));
	const pending = danglingQuestionOf(next);
	if (pending) {
		const questionText = (pending.input as { question?: unknown } | null)?.question;
		next.push(
			newAnswerResult(
				pending.toolCallId,
				pending.tool,
				dismissedAnswer(toolQuestionKind(pending.tool), typeof questionText === "string" ? questionText : ""),
			),
		);
	}
	// Provider history must start from a user turn — an empty session (or one
	// carrying only markers) gets its opening line from the title.
	if (!next.some((m) => m.role === "user")) next.push(newUserMessage(record.title || "Start teaching"));
	next.push(...probeSkippedPair(record.title));
	chatStore.saveMessages(chatId, next);
	if (record.completedAt) chatStore.setChatCompleted(chatId, null);
	emit("record-changed", { chatId });

	try {
		const steer = buildProbeHandoffSteer(chatId);
		if (deps.deliverProbeHandoff) deps.deliverProbeHandoff(steer);
		else void deliverJobResult(steer).catch((err) => console.error(`[chat ${chatId}] probe handoff delivery failed:`, err));
	} catch (err) {
		// Recoverable by design: the seam is already in the transcript, so the
		// next client turn constructs the teacher anyway.
		console.error(`[chat ${chatId}] probe handoff queueing failed:`, err);
	}

	return { ok: true, alreadyTeaching: false };
}
