"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import type { StickToBottomContext } from "use-stick-to-bottom";
import { useRouter } from "next/navigation";
import { CheckCircle2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { stashOpeningPrompt } from "@/components/opening-prompt";
import { timeAgo } from "@/components/sidebar-session-rows";
import { ExamSimulationBar, type ExamItemTiming } from "@/components/harness/exam-simulation-bar";
import {
	SidecarPromoteCard,
	extractPromoteCandidatesFromMessages,
	type SidecarPromoteCandidate,
} from "@/components/harness/sidecar-promote-card";
import {
	CodeDefenseDiffPane,
	type CodeDefenseContext,
} from "@/components/workspace/code-defense-diff-pane";
import { SessionStudioPanel, type StudioTab } from "@/components/workspace/session-studio-panel";
import { SessionHeader } from "@/components/session/session-header";
import { ChatSessionComposer } from "@/components/composer";
import { SessionResumeCue, type SessionResumeTarget } from "@/components/session/session-resume-cue";
import { FinishSessionDialog } from "@/components/session/finish-session-dialog";
import { RecoverSkippedAnswer } from "@/components/session/recover-skipped-answer";
import { SystemLine } from "@/components/session/transcript-stream";
import { onSettingsSaved } from "@/components/settings-signal";
import { readPracticeBudgetMinutes, usePracticeStopwatch, type PracticeStopwatchController } from "@/components/practice-timer";
import { buildPracticeReasoningCandidates } from "@/components/flashcards/candidate-source";
import {
	practiceMemberBudgetMinutes,
	problemDismissalUndoTargetOf,
	gradedQuizAnswersFromView,
	pluginQuestionOccurrenceKey,
	resolveSettings,
	dismissedAnswer,
	toolQuestionKind,
	type AutoCompletedChapterInfo,
	type ChapterProgress,
	type ChatSettings,
	type DiagnosticBatchContext,
	type LearningContext,
	type LhMessage,
	type LhViewMessage,
	type LhViewPart,
	type PlanTree,
	type QuestionAnswerData,
	type TeachingPace,
	type UserSettings,
} from "@/src/core";
import type { FlashcardKeyConditionInput } from "@/components/flashcards/types";

// ─── Dtudy chat slots & extensions ───────────────────────────────────────────
// Everything Dtudy adds to the session surface lives here: the session
// lifecycle/handoff UI, closed-book exam simulation, sidecar promotion,
// the Studio workspace panel, native practice timing, one-click skips with
// undo, and skipped-answer recovery. components/chat.tsx only mounts the thin
// seams below.

/** Plain learner text, never a custom marker or an image-bearing turn. */
function plainLearnerAnswerText(message: LhMessage): string | null {
	if ((message as { role?: string }).role !== "user") return null;
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return null;
	let text = "";
	for (const block of content) {
		if (!block || typeof block !== "object") return null;
		const part = block as { type?: unknown; text?: unknown };
		if (part.type !== "text" || typeof part.text !== "string") return null;
		text += part.text;
	}
	return text;
}

/** Host-side mount gate for historical recovery: a dismissed native problem
 * followed by non-empty plain learner text, not retracted by an Undo Skip. */
export function hasRecoverableSkippedAnswerText(messages: readonly LhMessage[]): boolean {
	let awaitingProblemCallId: string | null = null;
	for (const message of messages) {
		const role = (message as { role?: string }).role;
		if (role === "custom") {
			const marker = message as { customType?: unknown; details?: unknown };
			const details =
				marker.details && typeof marker.details === "object"
					? (marker.details as { problemCallId?: unknown })
					: undefined;
			const problemCallId =
				typeof details?.problemCallId === "string" ? details.problemCallId : null;
			if (marker.customType === "problem-dismissed") {
				awaitingProblemCallId = problemCallId;
			} else if (
				marker.customType === "problem-dismissal-undone" &&
				problemCallId !== null &&
				problemCallId === awaitingProblemCallId
			) {
				awaitingProblemCallId = null;
			}
			continue;
		}
		if (role === "assistant" && awaitingProblemCallId !== null) {
			const content = (message as { content?: unknown }).content;
			if (!Array.isArray(content)) continue;
			for (const block of content) {
				if (!block || typeof block !== "object") continue;
				const call = block as { type?: unknown; name?: unknown; arguments?: unknown };
				if (call.type !== "toolCall") continue;
				if (call.name === "problem") {
					awaitingProblemCallId = null;
					break;
				}
				if (call.name === "conclude") {
					const outcome =
						call.arguments && typeof call.arguments === "object"
							? (call.arguments as { outcome?: unknown }).outcome
							: undefined;
					if (outcome !== "dismissed") {
						awaitingProblemCallId = null;
						break;
					}
				}
			}
			continue;
		}
		if (role === "user" && awaitingProblemCallId !== null) {
			const text = plainLearnerAnswerText(message);
			if (text !== null && text.trim().length > 0) return true;
		}
	}
	return false;
}

// ─── Session lifecycle (completion stamp, settings, pace, finish handoff) ────

export interface DtudyChatServerCallbacks {
	syncFromServer: () => Promise<void>;
	attachToRunningTurn: () => void;
}

export function useDtudySessionLifecycle({
	chatId,
	kind,
	messages,
	nativeMessages,
	status,
	initialCompletedAt,
	initialSettings,
	keyConditions,
	callbacks,
}: {
	chatId: string;
	kind: "teach" | "practice" | "free_explore" | "code_defense";
	messages: ReadonlyArray<LhViewMessage>;
	nativeMessages: readonly LhMessage[];
	status: string;
	initialCompletedAt?: string | null;
	initialSettings?: ChatSettings;
	keyConditions?: readonly FlashcardKeyConditionInput[];
	callbacks: { current: DtudyChatServerCallbacks };
}) {
	const [completedAt, setCompletedAt] = useState<string | null>(initialCompletedAt ?? null);
	// Live completion seeds come from the current native history, so a practice
	// session finished in this tab surfaces its saved reviewCard without a
	// reload (the server page only computes the initial mount seed). Pure scan:
	// no extra model requests; exam/restricted gates stay at the transcript edge.
	const resolvedKeyConditions = useMemo(() => {
		if (kind !== "practice" || !completedAt) return keyConditions;
		const liveSeeds = buildPracticeReasoningCandidates(nativeMessages, { sessionId: chatId });
		return liveSeeds.length > 0 ? liveSeeds : keyConditions;
	}, [keyConditions, kind, completedAt, nativeMessages, chatId]);
	const [chatSettings, setChatSettings] = useState<ChatSettings>(initialSettings ?? {});
	const [defaultTeachingPace, setDefaultTeachingPace] = useState<TeachingPace>("standard");
	const [finishOpen, setFinishOpen] = useState(false);
	const [skippingProbe, setSkippingProbe] = useState(false);
	const [recallSummarySubmitted, setRecallSummarySubmitted] = useState(false);
	const [completionNotice, setCompletionNotice] = useState<{
		settledNodeIds: string[];
		extractionStarted: boolean;
		chapterProgress?: ChapterProgress | null;
		autoCompletedChapter?: AutoCompletedChapterInfo | null;
		diagnosticBatch?: DiagnosticBatchContext | null;
	} | null>(null);
	const practiceTimerRef = useRef<PracticeStopwatchController | null>(null);

	const handleSummarySubmitted = useCallback(() => {
		setRecallSummarySubmitted(true);
	}, []);

	// `section_summary` writes epistemic events keyed by chat id (not a chat
	// message marker). Hydrate the dedup flag from the recent-summaries API so a
	// reloaded session does not ask for the same recall summary twice.
	useEffect(() => {
		let cancelled = false;
		const checkExistingSummary = async () => {
			try {
				const res = await fetch("/api/reading/summarize?limit=200", { cache: "no-store" });
				if (!res.ok) return;
				const body = (await res.json()) as { summaries?: Array<{ eventId?: unknown }> };
				if (cancelled || !Array.isArray(body.summaries)) return;
				const prefix = `section_summary:${chatId}:`;
				if (
					body.summaries.some(
						(entry) =>
							typeof entry?.eventId === "string" && entry.eventId.startsWith(prefix),
					)
				) {
					setRecallSummarySubmitted(true);
				}
			} catch {
				/* keep the local submission state */
			}
		};
		void checkExistingSummary();
		return () => {
			cancelled = true;
		};
	}, [chatId]);

	// On a reloaded completed practice session, ask whether it belongs to an
	// active diagnostic run so the banner can offer the next batch.
	useEffect(() => {
		if (kind !== "practice" || !completedAt) return;
		if (completionNotice?.diagnosticBatch !== undefined) return;
		let cancelled = false;
		const loadDiagnosticBatch = async () => {
			try {
				const res = await fetch(
					`/api/diagnostics?chatId=${encodeURIComponent(chatId)}`,
					{ cache: "no-store" },
				);
				if (!res.ok) return;
				const body = (await res.json()) as { batch?: DiagnosticBatchContext | null };
				if (cancelled) return;
				const batch = body?.batch ?? null;
				setCompletionNotice((previous) =>
					previous
						? { ...previous, diagnosticBatch: batch }
						: {
								settledNodeIds: [],
								extractionStarted: false,
								chapterProgress: null,
								autoCompletedChapter: null,
								diagnosticBatch: batch,
							},
				);
			} catch {
				/* no diagnostic context available */
			}
		};
		void loadDiagnosticBatch();
		return () => {
			cancelled = true;
		};
	}, [kind, completedAt, completionNotice?.diagnosticBatch, chatId]);

	useEffect(() => {
		let cancelled = false;
		const readPace = async () => {
			try {
				const res = await fetch("/api/settings", { cache: "no-store" });
				const body = (await res.json()) as { settings?: UserSettings | null };
				if (cancelled) return;
				setDefaultTeachingPace(resolveSettings(body.settings ?? null).agent.teachingPace);
			} catch {
				/* keep the factory default */
			}
		};
		void readPace();
		const unsubscribe = onSettingsSaved((section) => {
			if (section === "agent") void readPace();
		});
		return () => {
			cancelled = true;
			unsubscribe();
		};
	}, []);
	// The optimistic half of auto-reopen: a turn starting on a finished
	// session clears the banner at once (the server clears the stamp in the
	// same write-ahead that persists the message).
	useEffect(() => {
		if (status === "submitted" || status === "streaming") {
			setCompletedAt((current) => (current === null ? current : null));
			setCompletionNotice(null);
		}
	}, [status]);

	const adoptRecord = useCallback((record: { completedAt?: string | null; settings?: ChatSettings | null }) => {
		// Lifecycle truth rides the same read: the completion stamp and the
		// session's own settings (a reopen, a pace write, a finish).
		setCompletedAt(record.completedAt ?? null);
		setChatSettings(record.settings ?? {});
	}, []);

	const effectiveTeachingPace: TeachingPace = chatSettings.teachingPace ?? defaultTeachingPace;

	/** The pace write is PACE-ONLY (review fix): PATCH merges the one field
	 *  into the saved settings, so it can never revert a model/thinking
	 *  choice made in the composer's picker from a stale local snapshot. */
	const handleChangePace = useCallback(
		async (nextPace: TeachingPace) => {
			const previous = chatSettings;
			setChatSettings({ ...chatSettings, teachingPace: nextPace });
			try {
				const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/settings`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ teachingPace: nextPace }),
				});
				if (!res.ok) {
					setChatSettings(previous);
					return;
				}
				const body = (await res.json().catch(() => null)) as { settings?: ChatSettings } | null;
				if (body?.settings) setChatSettings(body.settings);
			} catch {
				setChatSettings(previous);
			}
		},
		[chatId, chatSettings],
	);

	const handleSkipProbe = useCallback(async () => {
		if (skippingProbe) return;
		setSkippingProbe(true);
		try {
			const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/skip-probe`, { method: "POST" });
			if (!res.ok) return;
			await callbacks.current.syncFromServer();
			// The server queued the handoff wake: attach to the teacher's turn.
			callbacks.current.attachToRunningTurn();
		} catch {
			/* the seam stays pending; a plain message still reaches the teacher */
		} finally {
			setSkippingProbe(false);
		}
	}, [callbacks, chatId, skippingProbe]);

	const handleReopen = useCallback(async () => {
		try {
			const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/complete`, { method: "DELETE" });
			if (!res.ok) return;
			setCompletedAt(null);
			setCompletionNotice(null);
			await callbacks.current.syncFromServer();
		} catch {
			/* transient */
		}
	}, [callbacks, chatId]);

	const handleFinishCompleted = useCallback(
		(result: {
			completedAt: string;
			settledNodeIds: string[];
			extractionStarted: boolean;
			summaryRecordedEvents?: number;
			chapterProgress?: ChapterProgress | null;
			autoCompletedChapter?: AutoCompletedChapterInfo | null;
			diagnosticBatch?: DiagnosticBatchContext | null;
		}) => {
			practiceTimerRef.current?.stop();
			if ((result.summaryRecordedEvents ?? 0) > 0) setRecallSummarySubmitted(true);
			setCompletedAt(result.completedAt);
			setCompletionNotice({
				settledNodeIds: result.settledNodeIds,
				extractionStarted: result.extractionStarted,
				chapterProgress: result.chapterProgress ?? null,
				autoCompletedChapter: result.autoCompletedChapter ?? null,
				diagnosticBatch: result.diagnosticBatch ?? null,
			});
			void callbacks.current.syncFromServer();
		},
		[callbacks],
	);

	/** The session's REAL graph targets, by readable name (the finish card). */
	const targetGraphNodes = useMemo(() => {
		const nodes = new Map<string, { id: string; name: string }>();
		for (const message of messages) {
			for (const part of message.parts) {
				if (part.type !== "data-graph-context" || !part.data || typeof part.data !== "object") continue;
				const propositions = (part.data as { propositions?: Array<{ id?: unknown; name?: unknown; statement?: unknown }> }).propositions;
				if (!Array.isArray(propositions)) continue;
				for (const proposition of propositions) {
					if (typeof proposition?.id !== "string") continue;
					if (nodes.has(proposition.id)) continue;
					nodes.set(proposition.id, {
						id: proposition.id,
						name: typeof proposition.name === "string" && proposition.name.trim() ? proposition.name : proposition.id,
					});
				}
			}
		}
		return [...nodes.values()];
	}, [messages]);

	/** Submitted native graded quiz answers from the projected transcript. */
	const finishEvidenceAnswers = useMemo(() => gradedQuizAnswersFromView(messages), [messages]);

	return {
		completedAt,
		setCompletedAt,
		recallSummarySubmitted,
		handleSummarySubmitted,
		chatSettings,
		defaultTeachingPace,
		finishOpen,
		setFinishOpen,
		skippingProbe,
		completionNotice,
		resolvedKeyConditions,
		effectiveTeachingPace,
		handleChangePace,
		handleSkipProbe,
		handleReopen,
		handleFinishCompleted,
		targetGraphNodes,
		finishEvidenceAnswers,
		practiceTimerRef,
		adoptRecord,
	};
}

export type DtudySessionLifecycleState = ReturnType<typeof useDtudySessionLifecycle>;

// ─── Closed-book exam simulation ─────────────────────────────────────────────

export function useDtudyExamSimulation({
	activeProblem,
	pending,
}: {
	activeProblem: { toolCallId: string; input: unknown } | null;
	pending: { toolCallId: string; input: unknown } | null;
}) {
	const [examActive, setExamActive] = useState(false);
	const [examSubmitted, setExamSubmitted] = useState(false);
	const [examDurationMinutes, setExamDurationMinutes] = useState(30);
	const [examStartedAtMs, setExamStartedAtMs] = useState<number | null>(null);
	const [examTimings, setExamTimings] = useState<ExamItemTiming[]>([]);
	const activeExamItemRef = useRef<{ id: string; label: string; startedAtMs: number } | null>(null);
	const examShieldActive = examActive && !examSubmitted;

	const currentExamItemKey = activeProblem
		? activeProblem.toolCallId
		: pending
			? pending.toolCallId
			: null;
	const currentExamItemLabel = activeProblem
		? ((activeProblem.input as { statement?: string })?.statement?.slice(0, 60) || "Practice problem")
		: pending
			? ((pending.input as { question?: string })?.question?.slice(0, 60) || "Question")
			: null;

	useEffect(() => {
		if (!examShieldActive) return;
		const now = Date.now();
		const prev = activeExamItemRef.current;
		if (prev && prev.id !== currentExamItemKey) {
			const delta = Math.max(0, now - prev.startedAtMs);
			setExamTimings((list) => {
				const existingIdx = list.findIndex((x) => x.id === prev.id);
				if (existingIdx !== -1) {
					return list.map((x, idx) =>
						idx === existingIdx ? { ...x, elapsedMs: x.elapsedMs + delta } : x,
					);
				}
				return [...list, { id: prev.id, label: prev.label, elapsedMs: delta }];
			});
			activeExamItemRef.current = null;
		}
		if (currentExamItemKey && currentExamItemLabel && activeExamItemRef.current?.id !== currentExamItemKey) {
			activeExamItemRef.current = {
				id: currentExamItemKey,
				label: currentExamItemLabel,
				startedAtMs: now,
			};
		}
	}, [examShieldActive, currentExamItemKey, currentExamItemLabel]);

	const handleToggleExam = useCallback(
		(next: boolean) => {
			if (next) {
				const now = Date.now();
				setExamActive(true);
				setExamSubmitted(false);
				setExamStartedAtMs(now);
				setExamTimings([]);
				activeExamItemRef.current =
					currentExamItemKey && currentExamItemLabel
						? { id: currentExamItemKey, label: currentExamItemLabel, startedAtMs: now }
						: null;
			} else {
				setExamActive(false);
				setExamSubmitted(false);
				setExamStartedAtMs(null);
				setExamTimings([]);
				activeExamItemRef.current = null;
			}
		},
		[currentExamItemKey, currentExamItemLabel],
	);

	const handleSubmitExam = useCallback(() => {
		const now = Date.now();
		const prev = activeExamItemRef.current;
		if (prev) {
			const delta = Math.max(0, now - prev.startedAtMs);
			setExamTimings((list) => {
				const existingIdx = list.findIndex((x) => x.id === prev.id);
				if (existingIdx !== -1) {
					return list.map((x, idx) =>
						idx === existingIdx ? { ...x, elapsedMs: x.elapsedMs + delta } : x,
					);
				}
				return [...list, { id: prev.id, label: prev.label, elapsedMs: delta }];
			});
			activeExamItemRef.current = null;
		}
		setExamSubmitted(true);
	}, []);

	const handleResetExam = useCallback(() => {
		setExamActive(false);
		setExamSubmitted(false);
		setExamStartedAtMs(null);
		setExamTimings([]);
		activeExamItemRef.current = null;
	}, []);

	return {
		examActive,
		examSubmitted,
		examDurationMinutes,
		setExamDurationMinutes,
		examStartedAtMs,
		examTimings,
		examShieldActive,
		handleToggleExam,
		handleSubmitExam,
		handleResetExam,
	};
}

export type DtudyExamSimulationState = ReturnType<typeof useDtudyExamSimulation>;

export function DtudyExamSimulationBar({ simulation }: { simulation: DtudyExamSimulationState }) {
	return (
		<ExamSimulationBar
			active={simulation.examActive}
			submitted={simulation.examSubmitted}
			durationMinutes={simulation.examDurationMinutes}
			startedAtMs={simulation.examStartedAtMs}
			itemTimings={simulation.examTimings}
			onDurationChange={simulation.setExamDurationMinutes}
			onToggleActive={simulation.handleToggleExam}
			onSubmitExam={simulation.handleSubmitExam}
			onResetExam={simulation.handleResetExam}
		/>
	);
}

// ─── Active practice timing ──────────────────────────────────────────────────

export function useDtudyPracticeTimer({
	chatId,
	activeProblem,
	examShieldActive,
	completedAt,
	activityRef,
	nativeMessages,
	learningContext,
	practiceTimerRef,
}: {
	chatId: string;
	activeProblem: { toolCallId: string; pluginProblem?: unknown; input: unknown } | null;
	examShieldActive: boolean;
	completedAt: string | null;
	activityRef?: string;
	nativeMessages: readonly LhMessage[];
	learningContext?: LearningContext;
	practiceTimerRef: { current: PracticeStopwatchController | null };
}) {
	// The manual stopwatch is scoped to an exact native practice problem
	// occurrence; plugin problems, exam simulation and completed sessions get
	// no timer. Other learning-budget logic owns learningContext.budgetMinutes.
	const practiceTimer = usePracticeStopwatch({
		chatId,
		problemCallId:
			!examShieldActive && !completedAt && activeProblem && !activeProblem.pluginProblem
				? activeProblem.toolCallId
				: null,
		budgetMinutes: practiceMemberBudgetMinutes({
			activityRef,
			messages: nativeMessages,
			target: "active",
			fallbackMinutes: readPracticeBudgetMinutes(learningContext),
		}),
	});
	practiceTimerRef.current = practiceTimer;
	return practiceTimer;
}

// ─── Sidecar promotion candidates ────────────────────────────────────────────

export function useDtudySidecar({
	chatId,
	kind,
	titleText,
	messages,
}: {
	chatId: string;
	kind: "teach" | "practice" | "free_explore" | "code_defense";
	titleText: string;
	messages: ReadonlyArray<LhViewMessage>;
}) {
	const sidecarCandidates = useMemo(() => extractPromoteCandidatesFromMessages(messages), [messages]);
	const sidecarKind: "free_explore" | "code_defense" | null =
		kind === "free_explore" || kind === "code_defense"
			? kind
			: titleText.startsWith("Code Defense:")
				? "code_defense"
				: sidecarCandidates.length > 0
					? "free_explore"
					: null;

	const readingDefaultNodeIds = useMemo(() => {
		const ids = new Set<string>();
		for (const msg of messages) {
			for (const part of msg.parts) {
				if (part.type === "data-graph-context" && part.data && typeof part.data === "object") {
					const props = (part.data as { propositions?: Array<{ id?: unknown }> }).propositions;
					if (Array.isArray(props)) {
						for (const prop of props) {
							if (typeof prop?.id === "string" && prop.id.trim()) ids.add(prop.id.trim());
						}
					}
				} else if (part.type === "tool-quiz" && part.input && typeof part.input === "object") {
					const nodeId = (part.input as { nodeId?: unknown }).nodeId;
					if (typeof nodeId === "string" && nodeId.trim()) ids.add(nodeId.trim());
				}
			}
		}
		return [...ids];
	}, [messages]);

	const handleSidecarPromote = useCallback(
		async (selected: SidecarPromoteCandidate[]) => {
			if (!sidecarKind) return;
			const res = await fetch("/api/graph/promote", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					chatId,
					sessionKind: sidecarKind,
					candidates: selected,
				}),
			});
			if (!res.ok) {
				const payload = (await res.json().catch(() => ({}))) as { error?: string };
				throw new Error(payload.error || `Promotion failed (${res.status})`);
			}
		},
		[chatId, sidecarKind],
	);

	const handleSidecarKeepAsRecord = useCallback(async () => {
		// Local-only acknowledgment; knowledge graph remains unchanged.
	}, []);

	return {
		sidecarCandidates,
		sidecarKind,
		readingDefaultNodeIds,
		handleSidecarPromote,
		handleSidecarKeepAsRecord,
	};
}

export type DtudySidecarState = ReturnType<typeof useDtudySidecar>;

// ─── Workspace: Studio panel + code-defense diff pane ────────────────────────

export function useDtudyWorkspace({
	codeDefenseContext,
	hasPlan,
	planTree,
	sidecarKind,
	kind,
	sidecarCandidates,
}: {
	codeDefenseContext?: CodeDefenseContext;
	hasPlan: boolean;
	planTree: PlanTree | null;
	sidecarKind: "free_explore" | "code_defense" | null;
	kind: "teach" | "practice" | "free_explore" | "code_defense";
	sidecarCandidates: ReadonlyArray<SidecarPromoteCandidate>;
}) {
	const [diffOpen, setDiffOpen] = useState(() => Boolean(codeDefenseContext));
	const [diffUserToggled, setDiffUserToggled] = useState(false);
	const [studioOpen, setStudioOpen] = useState(false);
	const [studioTab, setStudioTab] = useState<StudioTab>("plan");

	const availableStudioTabs = useMemo<StudioTab[]>(() => {
		const tabs: StudioTab[] = [];
		if (hasPlan) tabs.push("plan");
		if (!sidecarKind && kind !== "practice") tabs.push("recall");
		if (sidecarKind === "free_explore" || sidecarKind === "code_defense") tabs.push("promote");
		return tabs;
	}, [hasPlan, sidecarKind, kind]);
	const effectiveStudioTab: StudioTab = availableStudioTabs.includes(studioTab)
		? studioTab
		: (availableStudioTabs[0] ?? "recall");
	const studioHasIndicator = Boolean(planTree || sidecarCandidates.length > 0);

	return {
		diffOpen,
		setDiffOpen,
		diffUserToggled,
		setDiffUserToggled,
		studioOpen,
		setStudioOpen,
		studioTab,
		setStudioTab,
		effectiveStudioTab,
		studioHasIndicator,
	};
}

export type DtudyWorkspaceState = ReturnType<typeof useDtudyWorkspace>;

export function DtudyCodeDefensePane({
	workspace,
	context,
}: {
	workspace: DtudyWorkspaceState;
	context?: CodeDefenseContext;
}) {
	if (!context || !workspace.diffOpen) return null;
	return (
		<CodeDefenseDiffPane
			context={context}
			mobileOpen={workspace.diffUserToggled}
			onClose={() => {
				workspace.setDiffOpen(false);
				workspace.setDiffUserToggled(false);
			}}
		/>
	);
}

export function DtudyStudioPanel({
	workspace,
	sidecar,
	lifecycle,
	chatId,
	kind,
	planTree,
	messages,
	completed,
	onOpenPlan,
}: {
	workspace: DtudyWorkspaceState;
	sidecar: DtudySidecarState;
	lifecycle: DtudySessionLifecycleState;
	chatId: string;
	kind: "teach" | "practice" | "free_explore" | "code_defense";
	planTree: PlanTree | null;
	messages: ReadonlyArray<LhViewMessage>;
	completed: boolean;
	onOpenPlan: () => void;
}) {
	return (
		<SessionStudioPanel
			open={workspace.studioOpen}
			activeTab={workspace.effectiveStudioTab}
			onTabChange={workspace.setStudioTab}
			onClose={() => workspace.setStudioOpen(false)}
			chatId={chatId}
			sessionKind={kind}
			sidecarKind={sidecar.sidecarKind}
			planTree={planTree}
			messages={messages}
			onOpenPlan={onOpenPlan}
			readingDefaultNodeIds={sidecar.readingDefaultNodeIds}
			sidecarCandidates={sidecar.sidecarCandidates}
			onPromote={sidecar.handleSidecarPromote}
			onKeepAsRecord={sidecar.handleSidecarKeepAsRecord}
			onSummarySubmitted={lifecycle.handleSummarySubmitted}
			completed={completed}
		/>
	);
}

// ─── Transcript tail slots ───────────────────────────────────────────────────

export function DtudySidecarSlots({
	sidecar,
	chatId,
	kind,
	busy,
	hasMessages,
	studioOpen,
	effectiveStudioTab,
	onSendText,
}: {
	sidecar: DtudySidecarState;
	chatId: string;
	kind: "teach" | "practice" | "free_explore" | "code_defense";
	busy: boolean;
	hasMessages: boolean;
	studioOpen: boolean;
	effectiveStudioTab: StudioTab;
	onSendText: (text: string) => void;
}) {
	return (
		<>
			{sidecar.sidecarKind &&
				sidecar.sidecarCandidates.length > 0 &&
				!busy &&
				!(studioOpen && effectiveStudioTab === "promote") && (
				<SidecarPromoteCard
					chatId={chatId}
					sessionKind={sidecar.sidecarKind}
					candidates={sidecar.sidecarCandidates}
					onPromote={sidecar.handleSidecarPromote}
					onKeepAsRecord={sidecar.handleSidecarKeepAsRecord}
				/>
			)}
			{(kind === "free_explore" || kind === "code_defense") &&
				sidecar.sidecarCandidates.length === 0 &&
				hasMessages &&
				!busy && (
					<div className="flex items-center justify-between gap-3 rounded-card border border-dashed border-border-subtle bg-surface-subtle px-4 py-2.5 text-xs text-ink-secondary">
						<span>
							Sidecar {kind === "code_defense" ? "code defense" : "exploration"} active —
							wrap up when ready to review concepts for graph promotion.
						</span>
						<Button
							type="button"
							variant="outline"
							size="xs"
							data-testid="sidecar-wrap-btn"
							onClick={() =>
								onSendText(
									"Wrap up this session and call promote_session_candidates with 1-3 key concepts for my review.",
								)
							}
						>
							Finish &amp; Review Candidates
						</Button>
					</div>
				)}
		</>
	);
}

/** The historical skipped-answer recovery surface (point 2 of the skip flow). */
export function DtudySkippedAnswerRecovery({
	chatId,
	recover,
}: {
	chatId: string;
	recover: { canRecoverSkippedAnswer: boolean; latestUserMessageId: string | null };
}) {
	if (!recover.canRecoverSkippedAnswer) return null;
	return <RecoverSkippedAnswer key={`${chatId}:${recover.latestUserMessageId}`} chatId={chatId} />;
}

/** Thin slot mount for Dtudy's course/chapter session header chrome. */
export function DtudySessionHeader(props: ComponentProps<typeof SessionHeader>) {
	return <SessionHeader {...props} />;
}

/** The composer with the native practice undo-skip notice riding above it. */
export function DtudyComposerDock({
	controls,
	visible,
	...props
}: ComponentProps<typeof ChatSessionComposer> & {
	controls: DtudySkipControlsState;
	visible: boolean;
}) {
	return (
		<>
			<DtudyProblemSkipUndo controls={controls} visible={visible} />
			<ChatSessionComposer {...props} />
		</>
	);
}

/** The completed-session banner (lifecycle hands off from the same mount). */
export function DtudyCompletedSessionBanner({
	lifecycle,
	onBackToToday,
}: {
	lifecycle: DtudySessionLifecycleState;
	onBackToToday: () => void;
}) {
	const router = useRouter();
	const { completedAt, completionNotice } = lifecycle;
	const [undoneChapterId, setUndoneChapterId] = useState<string | null>(null);
	const [undoingAutoComplete, setUndoingAutoComplete] = useState(false);
	const [undoError, setUndoError] = useState<string | null>(null);
	const [advancingDiagnostic, setAdvancingDiagnostic] = useState(false);
	const [diagnosticError, setDiagnosticError] = useState<string | null>(null);
	const [diagnosticComplete, setDiagnosticComplete] = useState(false);
	useEffect(() => {
		setUndoneChapterId(null);
		setUndoingAutoComplete(false);
		setUndoError(null);
		setAdvancingDiagnostic(false);
		setDiagnosticError(null);
		setDiagnosticComplete(false);
	}, [completedAt, completionNotice]);
	if (!completedAt) return null;
	const auto = completionNotice?.autoCompletedChapter ?? null;
	const progress = completionNotice?.chapterProgress ?? null;
	const diagnosticBatch = completionNotice?.diagnosticBatch ?? null;
	const autoUndone = auto ? undoneChapterId === auto.chapterId : false;

	const advanceDiagnostic = async () => {
		if (!diagnosticBatch || advancingDiagnostic) return;
		setAdvancingDiagnostic(true);
		setDiagnosticError(null);
		try {
			const res = await fetch("/api/diagnostics", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "advance",
					courseId: diagnosticBatch.courseId,
				}),
			});
			const payload = (await res.json().catch(() => ({}))) as {
				error?: string;
				session?: { chatId?: string; openingPrompt?: string };
			};
			if (!res.ok) {
				setDiagnosticError(
					typeof payload.error === "string" && payload.error.trim()
						? payload.error
						: "Could not advance the diagnostic.",
				);
				return;
			}
			const nextChatId = payload.session?.chatId;
			if (typeof nextChatId === "string" && nextChatId) {
				if (payload.session?.openingPrompt) {
					stashOpeningPrompt(nextChatId, payload.session.openingPrompt, false);
				}
				router.push(`/chat/${nextChatId}`);
				return;
			}
			setDiagnosticComplete(true);
		} catch {
			setDiagnosticError("Could not reach the server — try again.");
		} finally {
			setAdvancingDiagnostic(false);
		}
	};

	const undoAutoComplete = async () => {
		if (!auto || undoingAutoComplete) return;
		setUndoingAutoComplete(true);
		setUndoError(null);
		try {
			const res = await fetch("/api/curriculum", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "completeChapter",
					courseId: auto.courseId,
					chapterId: auto.chapterId,
					completed: false,
				}),
			});
			if (!res.ok) {
				const payload = (await res.json().catch(() => ({}))) as { error?: string };
				setUndoError(
					typeof payload.error === "string" && payload.error.trim()
						? payload.error
						: "Could not undo automatic completion.",
				);
				return;
			}
			setUndoneChapterId(auto.chapterId);
		} catch {
			setUndoError("Could not reach the server — try again.");
		} finally {
			setUndoingAutoComplete(false);
		}
	};

	return (
		<div
			data-testid="session-completed-banner"
			className="mt-2 flex flex-col gap-2 rounded-card border border-border-subtle bg-surface-subtle px-4 py-3"
		>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex min-w-0 items-center gap-2 text-sm">
					<CheckCircle2Icon className="size-4 shrink-0 text-ink-secondary" aria-hidden />
					<span className="font-medium text-ink-primary">Session completed</span>
					<span className="text-ink-tertiary">· {timeAgo(completedAt)}</span>
				</div>
				<div className="flex items-center gap-2">
					<Button type="button" variant="outline" size="xs" onClick={onBackToToday}>
						Back to Today
					</Button>
					<Button type="button" variant="outline" size="xs" data-testid="banner-reopen-btn" onClick={() => void lifecycle.handleReopen()}>
						Reopen
					</Button>
				</div>
			</div>
			{diagnosticBatch && (
				<div
					data-testid="banner-diagnostic"
					className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border-subtle bg-surface-elevated px-3 py-2"
				>
					{diagnosticComplete ? (
						<p data-testid="banner-diagnostic-complete" className="text-xs text-ink-secondary">
							Whole-course diagnostic complete.
						</p>
					) : (
						<>
							<p className="text-xs text-ink-secondary">
								{`Diagnostic · ${diagnosticBatch.courseTitle} · Batch ${diagnosticBatch.batchIndex + 1} of ${diagnosticBatch.totalBatches}`}
							</p>
							<Button
								type="button"
								size="xs"
								data-testid="banner-diagnostic-advance"
								disabled={advancingDiagnostic}
								onClick={() => void advanceDiagnostic()}
							>
								{advancingDiagnostic
									? "Advancing…"
									: diagnosticBatch.isLastBatch
										? "Complete diagnostic"
										: `Next batch (${diagnosticBatch.batchIndex + 2}/${diagnosticBatch.totalBatches})`}
							</Button>
						</>
					)}
					{diagnosticError && (
						<p role="alert" className="w-full text-xs text-danger-fg">
							{diagnosticError}
						</p>
					)}
				</div>
			)}
			{completionNotice && (completionNotice.settledNodeIds.length > 0 || completionNotice.extractionStarted) && (
				<p className="text-xs text-ink-tertiary">
					{completionNotice.settledNodeIds.length > 0
						? `${completionNotice.settledNodeIds.length} concept${completionNotice.settledNodeIds.length === 1 ? "" : "s"} settled into your learning progress.`
						: ""}
					{completionNotice.settledNodeIds.length > 0 && completionNotice.extractionStarted ? " " : ""}
					{completionNotice.extractionStarted ? "The session's last stretch is being extracted into your map." : ""}
				</p>
			)}
			{auto && (
				<div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border-subtle bg-surface-elevated px-3 py-2">
					{autoUndone ? (
						<p data-testid="banner-auto-complete-undone" className="text-xs text-ink-secondary">
							Chapter marked incomplete — automatic completion paused for this chapter.
						</p>
					) : (
						<>
							<p data-testid="banner-auto-complete-notice" className="text-xs text-ink-secondary">
								{auto.nextChapterTitle
									? `Chapter "${auto.chapterTitle}" mastered — marked done and advanced to "${auto.nextChapterTitle}".`
									: `Chapter "${auto.chapterTitle}" mastered — marked done.`}
							</p>
							<Button
								type="button"
								variant="outline"
								size="xs"
								data-testid="banner-undo-auto-complete"
								disabled={undoingAutoComplete}
								onClick={() => void undoAutoComplete()}
							>
								{undoingAutoComplete ? "Undoing…" : "Undo"}
							</Button>
						</>
					)}
				</div>
			)}
			{auto && undoError && (
				<p role="alert" className="text-xs text-danger-fg">
					{undoError}
				</p>
			)}
			{!auto && progress && progress.totalNodes > 0 && (
				<p data-testid="banner-chapter-progress" className="text-xs text-ink-tertiary">
					{`Chapter progress: ${progress.demonstratedNodes}/${progress.totalNodes} concepts demonstrated`}
					{progress.misconceptionNodes > 0
						? ` · ${progress.misconceptionNodes} misconception${progress.misconceptionNodes === 1 ? "" : "s"} to repair`
						: ""}
				</p>
			)}
			<p className="text-xs text-ink-tertiary">
				Send a new message to keep going — the session reopens automatically.
			</p>
		</div>
	);
}

export function DtudyFinishSessionDialog({
	lifecycle,
	workspace,
	chatId,
	kind,
	learningContext,
	sidecarCandidateCount,
}: {
	lifecycle: DtudySessionLifecycleState;
	workspace: DtudyWorkspaceState;
	chatId: string;
	kind: "teach" | "practice" | "free_explore" | "code_defense";
	learningContext?: LearningContext;
	sidecarCandidateCount: number;
}) {
	return (
		<FinishSessionDialog
			open={lifecycle.finishOpen}
			onClose={() => lifecycle.setFinishOpen(false)}
			chatId={chatId}
			kind={kind}
			learningContext={learningContext}
			evidenceAnswers={lifecycle.finishEvidenceAnswers}
			recallSummarySubmitted={lifecycle.recallSummarySubmitted}
			targetNodes={lifecycle.targetGraphNodes}
			sidecarCandidateCount={sidecarCandidateCount}
			onOpenPromote={() => {
				workspace.setStudioTab("promote");
				workspace.setStudioOpen(true);
			}}
			onCompleted={lifecycle.handleFinishCompleted}
		/>
	);
}

export function DtudyResumeCue({
	target,
	scopeRef,
	scrollElement,
	scrollContextRef,
}: {
	target: SessionResumeTarget | null;
	scopeRef: { current: HTMLElement | null };
	scrollElement: HTMLElement | null;
	scrollContextRef: { current: StickToBottomContext | null };
}) {
	return (
		<SessionResumeCue
			target={target}
			scopeRef={scopeRef}
			scrollElement={scrollElement}
			scrollContextRef={scrollContextRef}
		/>
	);
}

// ─── One-click skip + undo controls ──────────────────────────────────────────

export function useDtudySkipControls({
	nativeMessages,
	undoProblemDismissal,
	pendingRef,
	readingThinkingRef,
	clearReadingThinking,
	closeSideThreadRef,
	dismissQuestion,
	dismissProblem,
	busyRef,
	abortInFlightTurn,
	activeProblemRef,
	composerInputRef,
	practiceTimerRef,
}: {
	nativeMessages: readonly LhMessage[];
	undoProblemDismissal: (problemCallId: string) => void | Promise<void>;
	pendingRef: { current: { toolCallId: string; input: unknown; key?: string; tool: string } | null };
	readingThinkingRef: { current: string };
	clearReadingThinking: () => void;
	closeSideThreadRef: { current: () => void };
	dismissQuestion: (toolCallId: string, answer: QuestionAnswerData, questionKey?: string) => void;
	dismissProblem: (problemCallId: string) => void;
	busyRef: { current: boolean };
	abortInFlightTurn: () => void;
	activeProblemRef: { current: { toolCallId: string } | null };
	composerInputRef: { current: HTMLElement | null };
	practiceTimerRef: { current: PracticeStopwatchController | null };
}) {
	/** A standard practice problem whose skip is still undoable (before the
	 *  learner's next input, including after reload from the saved record). */
	const skippedProblemUndo = problemDismissalUndoTargetOf(nativeMessages);
	const [undoingSkippedProblem, setUndoingSkippedProblem] = useState(false);

	/* THE DOCK SKIP (owner, 2026-12-12): "Skip & reply" / "Skip problem"
	 * are the explicit, one-click exits the docs promised. They do exactly
	 * what the Esc path does (silent dismissal of the question / problem;
	 * mid-turn the running turn is also stopped), minus the confirmation —
	 * Esc keeps its AbortTurnDialog as the anti-mis-touch rail. Focus moves
	 * to the bare composer on the next frame so the learner can type at once. */
	const skipPendingQuestion = useCallback(() => {
		const p = pendingRef.current;
		if (!p) return;
		const question = (p.input as { question?: string } | null)?.question ?? "";
		const reading = readingThinkingRef.current.trim() || undefined;
		clearReadingThinking();
		void closeSideThreadRef.current(); // its note lands after the skip
		const answer = dismissedAnswer(toolQuestionKind(p.tool), question);
		void dismissQuestion(p.toolCallId, reading ? { ...answer, readingThinking: reading } : answer, p.key);
		if (busyRef.current) abortInFlightTurn();
		requestAnimationFrame(() => composerInputRef.current?.focus());
	}, [abortInFlightTurn, clearReadingThinking, closeSideThreadRef, composerInputRef, dismissQuestion, pendingRef, readingThinkingRef, busyRef]);

	const skipActiveProblem = useCallback(() => {
		const problem = activeProblemRef.current;
		if (!problem) return;
		practiceTimerRef.current?.stop();
		void dismissProblem(problem.toolCallId);
		if (busyRef.current) abortInFlightTurn();
		requestAnimationFrame(() => composerInputRef.current?.focus());
	}, [abortInFlightTurn, activeProblemRef, busyRef, composerInputRef, dismissProblem, practiceTimerRef]);

	const undoSkipProblem = useCallback(async () => {
		const target = skippedProblemUndo;
		if (!target || undoingSkippedProblem) return;
		setUndoingSkippedProblem(true);
		try {
			await undoProblemDismissal(target.problemCallId);
		} finally {
			setUndoingSkippedProblem(false);
		}
	}, [skippedProblemUndo, undoingSkippedProblem, undoProblemDismissal]);

	return { skippedProblemUndo, undoingSkippedProblem, skipPendingQuestion, skipActiveProblem, undoSkipProblem };
}

export type DtudySkipControlsState = ReturnType<typeof useDtudySkipControls>;

export function DtudyProblemSkipUndo({
	controls,
	visible,
}: {
	controls: DtudySkipControlsState;
	visible: boolean;
}) {
	if (!visible) return null;
	return (
		<div
			data-testid="problem-skip-undo"
			role="status"
			className="flex items-center justify-between gap-2 border-b border-border-subtle px-4 py-2 text-xs text-ink-secondary"
		>
			<span>Problem skipped.</span>
			<Button
				type="button"
				variant="outline"
				size="xs"
				data-testid="problem-skip-undo-btn"
				disabled={controls.undoingSkippedProblem}
				onClick={() => void controls.undoSkipProblem()}
			>
				{controls.undoingSkippedProblem ? "Undoing…" : "Undo"}
			</Button>
		</div>
	);
}

// ─── Resume cue target + skipped-answer recovery flag ────────────────────────

type PendingQuestionLike = {
	key: string;
	tool: string;
	toolCallId: string;
	input: unknown;
};

type PluginQuestionLike = {
	variant?: string;
	input?: { type?: string };
	occurrence: Parameters<typeof pluginQuestionOccurrenceKey>[0];
};

export function buildDtudyResumeTarget({
	pendingPlugin,
	unreadablePlugin,
	pending,
	activeProblem,
}: {
	pendingPlugin: PluginQuestionLike | null | undefined;
	unreadablePlugin: PluginQuestionLike | null | undefined;
	pending: PendingQuestionLike | null;
	activeProblem: { toolCallId: string; pluginProblem?: { problemId: string } | null; input: unknown } | null;
}): SessionResumeTarget | null {
	return pendingPlugin
		? {
			kind: "question",
			key: `plugin:${pluginQuestionOccurrenceKey(pendingPlugin.occurrence)}`,
			label: pendingPlugin.variant === "teach" && pendingPlugin.input?.type === "check"
				? "Unanswered check · waiting for you"
				: "Unanswered question · waiting for you",
			actionLabel: "Jump to question",
		}
		: unreadablePlugin
			? {
				kind: "question",
				key: `plugin:${pluginQuestionOccurrenceKey(unreadablePlugin.occurrence)}`,
				label: "Unanswered question · waiting for you",
				actionLabel: "Jump to question",
			}
			: pending
				? {
					kind: "question",
					key: `question:${pending.key}`,
					label: pending.tool === "ask_user_question"
						? "Unanswered question · waiting for you"
						: "Unanswered check · waiting for you",
					actionLabel: "Jump to question",
				}
				: activeProblem
					? {
						kind: "problem",
						key: `problem:${activeProblem.pluginProblem?.problemId ?? activeProblem.toolCallId}`,
						label: "Problem in progress · waiting for you",
						actionLabel: "Jump to problem",
					}
					: null;
}

export function useDtudySkippedAnswerRecovery({
	kind,
	scopeRestricted,
	examActive,
	examShieldActive,
	busy,
	compacting,
	status,
	reconciliation,
	pending,
	activeProblem,
	pluginOwnsDock,
	malformedQuestionsCount,
	nativeMessages,
}: {
	kind: "teach" | "practice" | "free_explore" | "code_defense";
	scopeRestricted: boolean;
	examActive: boolean;
	examShieldActive: boolean;
	busy: boolean;
	compacting: boolean;
	status: string;
	reconciliation: string;
	pending: unknown;
	activeProblem: unknown;
	pluginOwnsDock: boolean;
	malformedQuestionsCount: number;
	nativeMessages: readonly LhMessage[];
}) {
	const latestUserMessageId = useMemo(() => {
		for (let i = nativeMessages.length - 1; i >= 0; i--) {
			const message = nativeMessages[i]!;
			if (message.role === "user") return message.id;
		}
		return null;
	}, [nativeMessages]);
	const canRecoverSkippedAnswer =
		kind === "practice" &&
		!scopeRestricted &&
		!examActive &&
		!examShieldActive &&
		!busy &&
		!compacting &&
		(status === "ready" || status === "error") &&
		reconciliation === "ready" &&
		!pending &&
		!activeProblem &&
		!pluginOwnsDock &&
		malformedQuestionsCount === 0 &&
		latestUserMessageId !== null &&
		hasRecoverableSkippedAnswerText(nativeMessages);
	return { latestUserMessageId, canRecoverSkippedAnswer };
}

// ─── Closed-book exam rendering overrides in the transcript ──────────────────

const QUESTION_TOOL_PART_TYPES = new Set([
	"tool-quiz",
	"tool-probe",
	"tool-ask_user_question",
	"tool-explain",
	"tool-recall",
]);

export function dtudyAssistantPartNode(
	part: LhViewPart,
	pi: number,
	examShieldActive: boolean,
): ReactNode | null {
	if (QUESTION_TOOL_PART_TYPES.has(part.type)) {
		if (!examShieldActive || part.state !== "output-available") return null;
		const ans = part.output as QuestionAnswerData | undefined;
		return (
			<div
				key={pi}
				data-testid="exam-recorded-answer"
				className="rounded-card border border-border-subtle bg-surface-elevated p-4 text-sm text-ink-secondary"
			>
				<div className="mb-1 text-xs font-medium text-ink-secondary">
					Closed-book response recorded
				</div>
				<div className="font-medium text-foreground">
					{ans?.questionText ?? "Response recorded"}
				</div>
				<p className="mt-1 text-xs">
					Correctness, R0–R5 hints, and explanations are hidden until exam submission.
				</p>
			</div>
		);
	}
	if (part.type === "tool-promote_session_candidates") {
		const rawCandidates = (part.input as { candidates?: unknown } | undefined)?.candidates;
		const count = Array.isArray(rawCandidates) ? rawCandidates.length : 0;
		return (
			<SystemLine key={pi} testId="sidecar-candidates-proposed">
				Proposed {count || "candidate"} concept(s) below for confirmation.
			</SystemLine>
		);
	}
	if (part.type === "tool-conclude" && examShieldActive) {
		return (
			<div
				key={pi}
				data-testid="exam-recorded-conclude"
				className="my-1 rounded-card border bg-card p-4 text-sm text-muted-foreground"
			>
				Solution recorded — verdict, R0–R5 rung metadata, and model solution will be revealed after exam submission.
			</div>
		);
	}
	return null;
}
