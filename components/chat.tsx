"use client";

import { createContext, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { useChatSession } from "@/components/session";
import { usePlugins } from "./plugins";
import { PluginSubmissionRunner, SubmissionModelEpoch, type SubmissionAttempt } from "./plugin-submission-runner";
import { assertClipboardSubmissionFits, builtinClipboardSubmission, encodeClipboardImages, submissionImages, type BuiltinSubmissionCapture, type CaptureClipboardSubmission, type PrepareBuiltinSubmission, type PrepareThinkingSubmission, type PreparePluginQuestionSubmission, type PreparePluginProblemSubmission } from "./plugin-submission-adapters";
import { ClipboardImageDraft } from "./clipboard-images";
import { useLearnerImageClipboard } from "./learner-image-clipboard";
import { SubmittedImages } from "./submitted-images";
import { usePageSurfaceBoundary, SurfaceRegion } from "./plugin-surfaces";
import { findSurfaceBoundary } from "./plugin-surface-targets";
import { RightPanelRegion, RightPanelRevealButton } from "./right-panel";
import { NATIVE_SIDE_PANEL, NATIVE_SIDE_PANEL_IDENTITY, rightPanelOrigin } from "./right-panel-state";
import { scheduleOpeningSubmission } from "./plugin-submission-opening";
import { activeProblemOccurrenceOf, nativeSubmissionDraftKey, buildAnswer, toClientQuestion, type PluginSubmission, type PluginSubmissionTarget, type QuestionData } from "@/src/core";
import { validatePluginBuiltinSubmissionAnswer } from "@/src/core";
import { visibleQueuedSteers } from "@/components/session-core";
import { SetupDialog } from "@/components/setup-dialog";
import { Hint } from "@/components/ui/hint";
import { cn } from "@/lib/utils";
import { useModelSetup, selectedModelUnavailable, openModelPicker, ZeroKeysPill } from "@/components/setup-cta";
import { useStickToBottomContext, type StickToBottomContext } from "use-stick-to-bottom";
import {
	Conversation,
	ConversationContent,
	ConversationEmptyState,
	ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { PathText } from "@/components/file-path-chip";
import { UserTurn } from "@/components/session/user-turn";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { BrailleSpinner } from "@/components/braille-spinner";
import { ToolPartRenderer, transcriptToolDisplay } from "@/components/plugin-renderers";
import { Separator } from "@/components/ui/separator";
import { AnsweredCard } from "@/components/answered-card";
import { MalformedQuestion } from "@/components/malformed-question";
import { SubagentSteerCard } from "@/components/artifacts/steer-card";
import { ChatSessionComposer } from "@/components/composer";
import { useEnterSubmits } from "@/components/enter-submits";
import { blurAfterPointerClick } from "@/components/focus-hygiene";
import { dockStateKey } from "@/components/dock-state-key";
import { clearOpeningPrompt, readOpeningPromptEntry, stashOpeningPrompt, updateOpeningPromptAfterImageRemoval, OPENING_IMAGES_LOST, OPENING_PROMPT_FAILURE } from "@/components/opening-prompt";
import { forwardDockWheel, useDockHeight } from "@/components/dock-height";
import { createDockMorph, createDockWidthMorph } from "@/components/dock-morph";
import { useAppearance } from "@/components/settings/appearance";
import { dockContainerMax, layoutFontKey, questionCardGeometry, rootRem, type QuestionLayout } from "@/components/question-layout";
import { QueuedSteersBody, type QueuedSteerLine } from "@/components/queued-steers";
import { DictationBar, finishDictation, joinDictation, useDictation, type Dictation } from "@/components/dictation";
import { useFieldCycle } from "@/components/field-cycle";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import { JobsContext } from "@/components/jobs-context";
import { StatsBar } from "@/components/stats-bar";
import { useServerEvent, useServerResync } from "@/components/server-events";
import {
	isProviderKeyRefusal,
	firstSourceTextParts,
	firstTeachingStepByNode,
	cliContextWindowOf,
	messageAnchorId,
	sideEntryPoints,
	sideSegmentId,
	sourceTextJumpId,
	textPartMessageId,
	kbdEventForAction as kbdEventForChat,
	DISCLOSURE_KINDS,
	DISCLOSURES,
	type ChatInput,
	type ChatSettings,
	type LearningContext,
	type LhMessage,
	type LhViewMessage,
	type ModelSlotName,
} from "@/src/core";
import { PlanBlock, PlanPopup, latestTree } from "@/components/plan-block";
import { timeAgo } from "@/components/sidebar-session-rows";
import { PlanMarginalia, planExists } from "@/components/plan-window";
import { MermaidOverlay, SessionMermaidContext, type SessionImage } from "@/components/session-overlay";
import { AbortTurnDialog, type AbortMode } from "@/components/abort-turn-dialog";
import { FinishSessionDialog } from "@/components/session/finish-session-dialog";
import { RecoverSkippedAnswer } from "@/components/session/recover-skipped-answer";
import { SessionResumeCue, type SessionResumeTarget } from "@/components/session/session-resume-cue";
import { onSettingsSaved } from "@/components/settings-signal";
import { ArrowRightIcon, BookOpenIcon, CheckCircle2Icon, Code2Icon, DumbbellIcon, LockIcon, MessageCircleQuestionIcon, PanelRightIcon, SparklesIcon, WaypointsIcon } from "lucide-react";
import type { ParsonsItem, PlanBlockData } from "@/src/core";
import { ExamSimulationBar, type ExamItemTiming } from "@/components/harness/exam-simulation-bar";
import { ParsonsOrderCard } from "@/components/harness/parsons-order-card";
import {
	SidecarPromoteCard,
	extractPromoteCandidatesFromMessages,
	type SidecarPromoteCandidate,
} from "@/components/harness/sidecar-promote-card";
import {
	CodeDefenseDiffPane,
	type CodeDefenseContext,
} from "@/components/workspace/code-defense-diff-pane";
import {
	SessionStudioPanel,
	type StudioTab,
} from "@/components/workspace/session-studio-panel";
import { QuestionDock } from "@/components/question-dock";
import { PluginQuestionDockContent } from "./plugin-question-dock";
import { PluginQuestionPart, pluginQuestionTranscript } from "./plugin-question-part";
import { pluginQuestionKeySuppressed, composingQuestionKey } from "./plugin-question-keys";
import { capturePluginQuestionDismissal, confirmPluginQuestionDismissal, type PluginQuestionDismissalTarget } from "./plugin-question-dismissal";
import { pendingPluginQuestionOf, pluginQuestionCallsOf, resolveSettings, type TeachingPace, type UserSettings } from "@/src/core";
import { pluginQuestionOccurrenceKey, type PluginQuestionSnapshot } from "@/src/core";
import type { PluginQuestionDraft } from "./session-core";
import { SessionFind } from "@/components/session-find";
import { SessionMessageNavigation } from "@/components/session-navigation";
import { SelectionToolbar } from "@/components/selection-toolbar";
import { selectionActionsFor } from "@/components/selection-action-registry";
import { createCiteAction, type CitationEditTarget } from "@/components/citation-actions";
import { CitationActionsContext, type CitationActions } from "@/components/citation-chip";
import { CitationCommentPopover } from "@/components/citation-comment-popover";
import { revealCitationSource } from "@/components/citation-source";
import { createSideQuestionActions, SideThreadBody, SideThreadPanel, SideThreadPopover } from "@/components/side-thread";
import { useSideThread, type SideThreadOpenArgs } from "@/components/use-side-thread";
import { useRouter } from "next/navigation";
import { PracticeDock } from "@/components/practice-dock";
import { PluginProblemDockContent, type PluginProblemDockProps } from "./plugin-problem-dock";
import { practiceProblemForCall } from "@/src/core";
import { PluginProblemSubmitted } from "./plugin-problem-submitted";
import { readPluginProblemSubmission, pluginProblemById } from "@/src/core";
import { ThinkingCard, ProblemCard, type PracticeThinkingData } from "@/components/practice-cards";
import { GraphContextCard, type GraphContextData } from "@/components/graph-context-card";
import { PageHeader } from "@/components/page-header";
import { PluginSessionTopBarActions } from "@/components/plugin-chrome";
import { usePluginShortcutPage } from "@/components/plugin-shortcuts";
import { createPluginSessionActionContext, type PluginPageActionContext, type PluginSessionViewInput } from "@/src/core";
import type { SessionInputViewReader, SessionViewTargets, NativeQuestionViewState, ViewReaderRef } from "./session-view-readers";
import type { JobRecord, Phase3, QuestionAnswerData, QuestionFormDraft, TurnUsage, SessionPricing } from "@/src/core";
import { isSubagentSteer, newestLearnerTurnFrom } from "./transcript-rows";
import { transcriptStepDividers, type TranscriptPartDisplay } from "./transcript-step-dividers";
import { PhaseChip, PhaseDivider } from "@/components/phase-divider";
import { SessionHeader } from "@/components/session/session-header";
import { PendingTurnIndicator, SystemLine, TranscriptElementReporter, TranscriptStream } from "@/components/session/transcript-stream";
import { DockOverlay, probeArrivalExpanded, revealArrival, shouldStampGeometryMute } from "@/components/session/composer-dock";
import {
	CompactionCutDivider,
	CompactionMomentDivider,
	type CompactionDividerData,
} from "@/components/compaction-divider";
import { CoverageRing } from "@/components/extraction-coverage";
import { Button } from "@/components/ui/button";
import {
	activeProblemOf,
	pendingQuestionOf,
	problemDismissalUndoTargetOf,
	malformedQuestionsOf,
	dismissedAnswer,
	endsInFailedTurn,
	findPendingToolCall,
	gradedQuizAnswersFromView,
	phaseAt3,
	phaseTimeline,
	teachStepIndex,
	toolQuestionKind,
	questionNeedsReveal,
} from "@/src/core";
import { ReadingThinkingField } from "@/components/reading-thinking";
import { readPracticeBudgetMinutes, usePracticeStopwatch, type PracticeStopwatchController } from "@/components/practice-timer";
import { toggleAllDisclosures } from "@/components/disclosure-store";
import { practiceMemberBudgetMinutes } from "@/src/core";
import { buildPracticeReasoningCandidates } from "@/components/flashcards/candidate-source";

/**
 * Width tokens (wave-5 reskin, owner decision): the teaching PROSE spans the
 * full session width with a thin px-6 margin; the composer/question DOCK is
 * deliberately narrower (~46rem centered) per the reference. Same ELEMENT,
 * same place — width polish only.
 *
 * Transcript width (Appearance, session-appearance-layout): an optional cap
 * on the whole transcript, centered (globals.css .lh-transcript-column).
 * Full (unset) is exactly the full-bleed column above.
 */
const COLUMN = "lh-transcript-column mx-auto w-full px-4";
const DOCK = "mx-auto w-full max-w-[46.25rem] px-4";
// Header session tools (design system v2): one quiet ghost control, no
// capsules, no uppercase. Active = the hover surface plus primary ink.
const HEADER_TOOL =
	"lh-no-drag flex shrink-0 cursor-pointer items-center gap-1.5 rounded-control px-2 py-1 font-ui text-xs font-medium transition-colors";
const HEADER_TOOL_IDLE = "text-ink-secondary hover:bg-surface-hover hover:text-ink-primary";
const HEADER_TOOL_ACTIVE = "bg-surface-hover text-ink-primary";
// The DOCK container's fixed width (46rem, questionCardGeometry at the
// root font size — with its horizontal chrome, px-4 + the shell's 1px
// borders: an adapted card's content width plus that chrome is the
// container's max width) and the plan marginalia's
// geometry (owner, plan-placement round): the bare diagram sits in the
// dock band's RIGHT flank — MARGIN_GAP from the DOCK container's edge and
// the same from the column's right edge. The box width is pure CSS, so
// the diagram shrinks CONTINUOUSLY with the flank; MARGIN_MIN_W is only
// the fade floor (owner, resize round) — below it the marginalia fades
// out over the normal transition instead of popping away, and it stays
// mounted while the question owns the band so widening fades it back.
const MARGIN_GAP = 16;
const MARGIN_MIN_W = 220;
// The dock overlay's gradient band (h-24) — part of the reserved tail.
const GRADIENT_H = 96;
// Fold thresholds (owner, scroll round 1, tuned round 3): pixel distance
// from the bottom — position, not velocity. Leave the bottom → the box
// folds (visual only); reach it again → it re-opens. 96 (was 64, owner
// round 3) tolerates a small peek upward without folding; the dead band
// vs EXPAND_DIST absorbs trackpad drift.
const COLLAPSE_DIST = 96;
const EXPAND_DIST = 16;

/**
 * Server-sync channel for artifact renderers: the CENTRAL jobs poll in Chat
 * calls syncFromServer() when a background job settles — the wake turn's
 * steer + response are already persisted by then, so fresh messages replace
 * local state in one pull. sendText feeds the demo error-fix loop.
 * (contracts.ts "THE ASYNC PROTOCOL" §4.)
 */
export const ChatActionsContext = createContext<{
	chatId: string;
	syncFromServer: () => Promise<void>;
	/** Send a user message into the session (demo error-fix loop, W6). */
	sendText: (text: string) => void;
	/** Opens the model setup dialog (BYOK, 2026-09-22): refused job cards
	 *  deep-link into the same SetupDialog the send interception uses. */
	openSetup: () => void;
} | null>(null);

/** The BYOK refusal envelope from the transport's error text: the
 *  DefaultChatTransport throws the 503 body VERBATIM as the error message,
 *  so the machine-readable {code, missing} shape survives to here. Real
 *  errors (any other text) read as null and keep the honest banner.
 *  Exported pure for tests. */
export function parseModelsRefusal(message: string | undefined): ModelSlotName[] | null {
	if (!message) return null;
	try {
		const body = JSON.parse(message) as { code?: unknown; missing?: unknown };
		if (body.code === "models_not_configured" && Array.isArray(body.missing)
			&& body.missing.every((s) => typeof s === "string")) {
			return body.missing as ModelSlotName[];
		}
		return null;
	} catch {
		return null;
	}
}

/** The provider-key refusal's transport seam (zero-keys wave, Platform's
 *  66dbea9): same discipline as parseModelsRefusal — the 503 body rides
 *  the thrown error message verbatim, so the envelope's own matcher
 *  (core, invariant-tail) decides; the wording can never drift client-
 *  side. Exported pure for tests. */
export function parseProviderKeyRefusal(message: string | undefined): boolean {
	if (!message) return false;
	try {
		const body = JSON.parse(message) as { code?: unknown; error?: unknown };
		return body.code === "provider_key_missing" && typeof body.error === "string" && isProviderKeyRefusal(body.error);
	} catch {
		return false;
	}
}

/** Retry sends no composer text. Its refusal must not resurrect the draft
 * from an earlier, already-durable text send over today's unsent composer.
 * Retire that fallback synchronously, never when the async Retry settles:
 * a later ordinary send may own a new recovery draft by then. */
export function retryFailedResponse(
	send: (input: ChatInput) => void,
	submittedDraft: { current: string | null },
): void {
	submittedDraft.current = null;
	void send({ type: "retry" });
}

/** useLayoutEffect that is silent during SSR (client components still render on the server in Next). */
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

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
function hasRecoverableSkippedAnswerText(messages: readonly LhMessage[]): boolean {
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

/**
 * The teaching session. All chat state lives in useChat; the server persists
 * the canonical transcript after every turn.
 *
 * The bottom blob is ONE persistent shell whose contents swap (chat composer ↔
 * question dock ↔ collapsed bar). The shell is sticky INSIDE the scroller —
 * never overlapping the transcript at rest, never covering the scrollbar —
 * and DockOverlay animates its height on variant changes.
 */
export function Chat({
	chatId,
	title,
	initialMessages,
	initialError,
	initialPrompt,
	initiallyInFlight,
	initiallyCompacting = false,
	initialConfigured = false,
	kind = "teach",
	codeDefenseContext,
	initialCompletedAt = null,
	initialSettings,
	learningContext,
	activityRef,
	keyConditions,
	scopeLabel,
	scopeRestricted = false,
	scopeRestrictedReason,
}: {
	chatId: string;
	title: string;
	initialMessages: LhMessage[];
	/** Memory-only settlement notice supplied on reopening. */
	initialError?: string;
	/** The session kind (practice sessions, owner 2026-10-04): practice
	 *  renders no phase chip (no probe→teach arc applies) and a Practice
	 *  tag rides the header instead. Cognitive Harness 2.0 adds sidecar
	 *  `free_explore` and `code_defense` session kinds. */
	kind?: "teach" | "practice" | "free_explore" | "code_defense";
	/** The course/chapter saved on this session at creation, if any. */
	learningContext?: LearningContext;
	/** Opaque queue-activity ref for exact study-block member budgets. */
	activityRef?: string;
	keyConditions?: readonly import("./flashcards/types").FlashcardKeyConditionInput[];
	/** Server-derived scope label (course/chapter, material page or single target). */
	scopeLabel?: string;
	scopeRestricted?: boolean;
	scopeRestrictedReason?: string;
	initialPrompt?: string;
	/** A teacher turn is running server-side but attached to no client
	 * (navigated away mid-turn, returned while in flight). */
	initiallyInFlight?: boolean;
	/** A compaction holds the chat's model gate at mount (navigated away
	 * mid-compaction — the registry is live server state, the
	 * compaction-changed event already fired). The transcript spinner
	 * and send gates key on it. */
	initiallyCompacting?: boolean;
	/** slotsConfigured(server record) — the persistent setup CTA keys on
	 *  it (BYOK, owner 2026-09-22). The server gate stays the truth; this
	 *  only decides whether the pill rides the composer. */
	initialConfigured?: boolean;
	/** Optional hydrated code defense snapshot context for split-pane diff viewing. */
	codeDefenseContext?: CodeDefenseContext;
	/** Session lifecycle (2026-12-12): the completion stamp — finished
	 *  sessions render the completed header + banner, and reopen at will. */
	initialCompletedAt?: string | null;
	/** The session's own model/thinking/teaching-pace overrides (the
	 *  server page's record), so the pace select paints instantly. */
	initialSettings?: ChatSettings;
}) {
	// Reattach plumbing (background-turn runner wave): the hook holds the
	// settled terminal's callback — a stable ref assigned below, once
	// syncFromServer exists (refs, not closures: no stale capture).
	const reattachSettledRef = useRef<() => void>(() => {});
	const [selectedModel, setSelectedModel] = useState<string | undefined>();

	// THE SESSION HOOK (Wave D, owner-approved 2026-09-26): the app-owned
	// replacement for useChat + the AI-SDK transport. The record is native
	// history; the VIEW (grouped, golden-master) is derived client-side
	// (core/view.ts projectView); sends are ONE explicit input event each
	// ({chatId, input} — the stash indirection died with the SDK), and the
	// turn stream is the VERBATIM AgentEvent passthrough the server emits.
	const { canonicalMessages, reconciliation, reconcile, pluginQuestionAvailability, pluginQuestionDraft, pluginProblemAvailability, pluginProblemDraft, dismissPluginQuestion, readRecord, readStats, messages, activeMarkdownPartId, nativeMessages, hasConfirmedConversation, contextTokens, send, continueIfOwed, steer, steerQueue, submitAnswer, dismissQuestion, dismissProblem, undoProblemDismissal, questionDraft, questionImageDraft, saveQuestionDraft, status, evaluating, error, stop, clearError, resumeStream, setReattachSettled } =
		useChatSession({ chatId, initialMessages, initialError, initiallyInFlight, selectedModel });

	const controller = useOptionalInteractionLayers();
	const sessionFindScopeRef = useRef<HTMLDivElement | null>(null);
	const pageFrameRef = useRef<HTMLDivElement>(null);
	const rightPanelRef = useRef<HTMLElement>(null);
	const pathname = usePathname();
	const panelContextReader = useRef<(() => Extract<PluginPageActionContext, { surface: "session" }> | undefined) | undefined>(undefined);
	const surfaceTarget = usePageSurfaceBoundary({ active: pathname === `/chat/${encodeURIComponent(chatId)}`, viewKey: chatId, bodyRef: sessionFindScopeRef, frameRef: pageFrameRef, panelRef: rightPanelRef,
		panelView: ["session", chatId], readSessionPanel: () => panelContextReader.current?.() });
	const { manager: pluginManager, snapshot: pluginSnapshot } = usePlugins();
	const [, submissionChanged] = useState(0);
	const [preparationError, setPreparationError] = useState<string>();
	const [submissionRunner] = useState(() => new PluginSubmissionRunner(() => submissionChanged(n => n + 1)));
	const [submissionModel] = useState(() => new SubmissionModelEpoch());
	const submissionMounted = useRef(true);
	useEffect(() => { submissionMounted.current = true; return () => { submissionMounted.current = false; submissionRunner.dispose(); }; }, [submissionRunner]);
	useEffect(() => () => submissionRunner.dispose(), [surfaceTarget, submissionRunner]);
	const refreshPluginActions = useRef<(() => void) | null>(null);
	// One stable object with `changed` from the start: React's development
	// server renderer seals useRef objects, so adding `changed` to a ref later
	// threw "object is not extensible" and every chat page 500ed under next dev.
	const [inputViewReader] = useState<SessionInputViewReader>(() => ({
		current: null,
		changed: () => { if (submissionMounted.current) refreshPluginActions.current?.(); },
	}));
	const submissionLive = useRef({ nativeMessages, surfaceTarget, ready: true });
	submissionLive.current = { nativeMessages, surfaceTarget, ready: true };
	const runSubmission = async (target: PluginSubmissionTarget, capture: (signal: AbortSignal) => PluginSubmission | Promise<PluginSubmission>, current: () => boolean, deliver: (prepared: PluginSubmission, attempt: SubmissionAttempt) => Promise<boolean>): Promise<boolean> => {
		const modelRevision = submissionModel.capture();
		const attempt = submissionRunner.begin(target, pluginManager?.captureSubmissionInterceptors() ?? [], () => submissionMounted.current && submissionModel.isCurrent(modelRevision) && submissionLive.current.surfaceTarget === target.surfaceTarget && !!findSurfaceBoundary(target.surfaceTarget) && current());
		if (!attempt) return false;
		setPreparationError(undefined);
		try {
			try { await attempt.finalize(finishDictation); }
			catch {
				// Dictation owns its error UI. Release the reservation without
				// capturing, preparing or clearing any draft on failed speech.
				attempt.cancel(); attempt.refused();
				return false;
			}
			const input = await attempt.finalize(() => capture(attempt.signal));
			const prepared = await attempt.prepare(input, submissionLive.current.nativeMessages);
			if (!prepared) return false;
			attempt.check();
			return await deliver(prepared, attempt);
		} catch (error) {
			attempt.cancel(); attempt.refused();
			if (!(error instanceof DOMException && error.name === "AbortError")) setPreparationError(attempt.preparationFailure(error).message);
			return false;
		}
	};
	const textTarget = (): Extract<PluginSubmissionTarget, { type: "text" }> | undefined => surfaceTarget ? { type: "text", sessionId: chatId, sessionKind: kind === "practice" ? "practice" : "teaching", surfaceTarget, channels: ["content"] } : undefined;
	const scrollContextRef = useRef<StickToBottomContext | null>(null);
	const sourceTextParts = useMemo(() => firstSourceTextParts(messages), [messages]);
	const newestTurnFrom = newestLearnerTurnFrom(messages);
	const sideEntries = useMemo(() => sideEntryPoints(nativeMessages, messages), [nativeMessages, messages]);

	// The reattach settled terminal → the sync-and-continue seam (below).
	setReattachSettled(() => reattachSettledRef.current());

	// A turn running server-side, attached to no live view of ours (navigate
	// away mid-turn, or a wake turn discovered mid-session): the reattach
	// stream is the primary channel (resumeStream — the same rendering path
	// as a live turn); this flag is the FALLBACK liveness source — it gates
	// the composer, shows the pre-first-chunk shimmer, and drives the 1500ms
	// record poll that adopts at settle if the stream can't attach.
	const [turnInFlight, setTurnInFlight] = useState(initiallyInFlight ?? false);

	// SESSION LIFECYCLE (owner, 2026-12-12): the completion stamp, the
	// session's own settings (pace override), the learner's global pace,
	// and the finish dialog's state. `syncFromServer` keeps the first two
	// honest with the record; the agent section's save signal refreshes
	// the global pace.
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
	const [completionNotice, setCompletionNotice] = useState<{ settledNodeIds: string[]; extractionStarted: boolean } | null>(null);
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

	// Cognitive Harness 2.0: Closed-book exam simulation & per-item timing.
	const [examActive, setExamActive] = useState(false);
	const [examSubmitted, setExamSubmitted] = useState(false);
	const [examDurationMinutes, setExamDurationMinutes] = useState(30);
	const [examStartedAtMs, setExamStartedAtMs] = useState<number | null>(null);
	const [examTimings, setExamTimings] = useState<ExamItemTiming[]>([]);
	const activeExamItemRef = useRef<{ id: string; label: string; startedAtMs: number } | null>(null);
	const examShieldActive = examActive && !examSubmitted;
	const [diffOpen, setDiffOpen] = useState(() => Boolean(codeDefenseContext));
	const [diffUserToggled, setDiffUserToggled] = useState(false);
	const [studioOpen, setStudioOpen] = useState(false);
	const [studioTab, setStudioTab] = useState<StudioTab>("plan");

	// Session title: click-to-rename (owner, 2026-09-17). Clicking the header
	// title opens edit mode with everything selected — typing replaces, arrows
	// move inside. Enter or a click away commits (PUT /api/chats/:id); Escape
	// discards. The server never bumps updatedAt on a rename (sidebar order
	// must not churn), and the sidebar patch is instant via the window event —
	// its 2.5s poll is only a backstop.
	const [titleText, setTitleText] = useState(title);
	const [renaming, setRenaming] = useState(false);
	const [titleDraft, setTitleDraft] = useState("");
	const titleInputRef = useRef<HTMLInputElement | null>(null);

	const commitRename = useCallback(
		async (next: string) => {
			setRenaming(false);
			const t = next.trim();
			if (t === "" || t === titleText) return; // empty commit = discard
			try {
				const res = await fetch(`/api/chats/${chatId}`, {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ title: t }),
				});
				if (!res.ok) throw new Error(`rename failed: ${res.status}`);
				setTitleText(t);
				window.dispatchEvent(
					new CustomEvent("lh:chat-renamed", { detail: { id: chatId, title: t } }),
				);
			} catch (err) {
				console.error("rename failed:", err); // keep the old title
			}
		},
		[chatId, titleText],
	);

	// Select-all when edit mode opens: the click means "replace", so the
	// whole title highlights on entry (owner ask, 2026-09-17).
	useEffect(() => {
		if (renaming) {
			const el = titleInputRef.current;
			if (el) {
					el.focus();
					el.select();
			}
		}
	}, [renaming]);

	// ── Keyboard seams (shortcut wave A, 2026-09-17) ──
	// F2 opens the title rename (the chat header owns the editing state).
	useEffect(() => {
		const onRename = () => {
			if (!isInteractionScopeEligible(sessionFindScopeRef.current, controller)) return;
			setTitleDraft(titleText);
			setRenaming(true);
		};
		window.addEventListener("lh:kbd-rename-session", onRename);
		return () => window.removeEventListener("lh:kbd-rename-session", onRename);
	}, [titleText, controller]);

	// The OTHER rename surface (wave 6: the sidebar's inline rename): its
	// commit dispatches the same lh:chat-renamed event this header's rename
	// does — if it renamed THIS chat, patch the header title in place (the
	// event is the single source of truth; the header is one more listener).
	useEffect(() => {
		const onRenamed = (e: Event) => {
			const { id, title } = (e as CustomEvent<{ id: string; title: string }>).detail;
			if (id === chatId) setTitleText((prev) => (title !== prev ? title : prev));
		};
		window.addEventListener("lh:chat-renamed", onRenamed);
		return () => window.removeEventListener("lh:chat-renamed", onRenamed);
	}, [chatId]);

	// The Esc chain's last link: abort the turn. The background runner
	// decoupled turns from views, so the abort is ALWAYS the remote kill
	// (POST /api/activity/abort — any in-flight turn dies server-side, our
	// view renders the aborted-partial close when the finish arrives). A
	// LOCAL view also detaches first — stop() settles the client instantly
	// and keeps the partial; the server-side partial persists via the
	// abort's own onFinish. Inert when nothing runs (busyRef gate).
	const abortInFlightTurn = useCallback(() => {
		if (localStreamRef.current) stop();
		void fetch("/api/activity/abort", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ kind: "turn", id: chatId }),
		}).catch(() => {
			/* transient — the turn settles on its own; the record poll adopts */
		});
		// 409 not_running is the benign raced-settle: the stream's finish
			// already settled the view (or the poll fallback adopts) — nothing owed.
	}, [chatId, stop]);
	// ESC-abort guard (owner, 2026-10-02): the abort chain opens a confirm
	// popup EVERYWHERE (streams and pending questions alike). Both window
	// listeners fire per Esc, so the state gate here — not stopPropagation
	// ordering — is what keeps the popup's own Esc from chaining.
	// LAYERED ESC (owner, 2026-10-04): an open overlay CLAIMS Esc — closing
	// itself — before the abort chain may open its confirm. A mermaid focus,
	// the plan popup, or the setup dialog over a pending question must not
	// dismiss the question underneath.
	const [abortAsk, setAbortAsk] = useState<AbortMode | null>(null);
	const abortAskRef = useRef<AbortMode | null>(null);
	abortAskRef.current = abortAsk;
	const practiceTimerRef = useRef<PracticeStopwatchController | null>(null);
	const pluginAbortTarget = useRef<PluginQuestionDismissalTarget | null>(null);
	const pluginDismissal = useRef({ canonicalMessages, reconciliation, stop, dismissPluginQuestion });
	pluginDismissal.current = { canonicalMessages, reconciliation, stop, dismissPluginQuestion };
	const closeAbortAsk = useCallback(() => { pluginAbortTarget.current = null; setAbortAsk(null); }, []);
	useEffect(() => {
		const onAbort = () => {
			if (!isInteractionScopeEligible(sessionFindScopeRef.current, controller)) return;
			const pluginQuestion = capturePluginQuestionDismissal(pluginDismissal.current.canonicalMessages);
			const target = escAbortTarget({
				abortAsk: abortAskRef.current !== null,
				sideThread: sideThreadOpenRef.current && isInteractionScopeEligible(rightPanelRef.current?.querySelector<HTMLElement>('[data-testid="side-thread"]') ?? sessionFindScopeRef.current?.querySelector<HTMLElement>('[data-testid="side-thread"]') ?? null, controller),
				mermaidFocus: mermaidFocusRef.current !== null || figureFocusRef.current !== null,
				planOpen: planOpenRef.current,
				setupOpen: setupOpenRef.current,
				pending: pendingRef.current !== null || pluginQuestion !== null,
				problem: activeProblemRef.current !== null,
				busy: busyRef.current,
			});
			if (target === "side-thread") closeSideThreadRef.current();
			else if (target === "question") { pluginAbortTarget.current = pluginQuestion; setAbortAsk("question"); }
			else if (target === "problem") setAbortAsk("problem");
			else if (target === "turn") setAbortAsk("turn");
			else if (target === "mermaid") setMermaidFocus(null);
			else if (target === "plan") setPlanOpen(false);
			// setup closes itself; null = nothing to do — both claimed.
		};
		window.addEventListener("lh:kbd-abort-turn", onAbort);
		return () => window.removeEventListener("lh:kbd-abort-turn", onAbort);
	}, [controller]);
	const confirmAbort = useCallback(
		(mode: AbortMode) => {
			const pluginQuestion = pluginAbortTarget.current;
			closeAbortAsk();
			if (mode === "question" && pluginQuestion) {
				confirmPluginQuestionDismissal(pluginQuestion, pluginDismissal.current);
				return;
			}
			if (mode === "turn") {
				abortInFlightTurn();
				return;
			}
			// From a pending question the dismiss is silent (A2, 2026-10-03):
			// the skipped toolResult lands via the SILENT route, no turn, no
			// wake — the next plain send is the wake. MID-TURN (owner,
			// 2026-10-04 — the GLM loop): the question can only dangle because a
			// turn is STILL RUNNING, so the discard ALSO kills that turn; the
			// route parks the dismissal (202) and the settle applies it.
			const p = pendingRef.current;
			if (p) {
				const question = (p.input as { question?: string } | null)?.question ?? "";
				const reading = readingThinkingRef.current.trim() || undefined;
				clearReadingThinking();
				void closeSideThreadRef.current(); // its note lands after the skip
				const answer = dismissedAnswer(toolQuestionKind(p.tool), question);
				void dismissQuestion(
					p.toolCallId,
					reading ? { ...answer, readingThinking: reading } : answer,
					p.key,
				);
				if (busyRef.current) abortInFlightTurn();
				return;
			}
			// The practice discard (owner, 2026-10-04): ask-style — the
			// silent marker route; the conclude synthesis rides the user's
			// next input. The composer returns immediately. Mid-turn the
			// discard also kills the running turn (same park + settle law).
			const problem = activeProblemRef.current;
			if (problem) {
				practiceTimerRef.current?.stop();
				void dismissProblem(problem.toolCallId);
				if (busyRef.current) abortInFlightTurn();
			}
		},
		[abortInFlightTurn, dismissQuestion, dismissProblem, closeAbortAsk],
	);
	// Mount continuation: if the stored transcript ends with a fulfilled tool
	// (a job result landed while no client was open), resume the lesson — the
	// SDK's sendAutomaticallyWhen only fires inside addToolOutput, so reloads
	// need this nudge. Once per mount; the turn that follows ends in text (or
	// a pending question), so no loop. NEVER while a turn is already running
	// server-side — that would double-run the teacher (the server would 409
	// it; the poll below resumes instead).
	const mountContinuation = useRef(false);
	useEffect(() => {
		if (mountContinuation.current) return;
		mountContinuation.current = true;
		if (!turnInFlight) continueIfOwed(initialMessages);
		// mount-only by design (turnInFlight read at initial value)
	}, []);

	const pendingPlugin = pendingPluginQuestionOf(canonicalMessages);
	const unreadablePlugin = pluginQuestionCallsOf(canonicalMessages).find(call => call.status === "unreadable");
	const pluginOwnsDock = !!pendingPlugin || !!unreadablePlugin;
	const [pluginMicAvailable, setPluginMicAvailable] = useState(false);
	const pluginProblemIdentity = activeProblemOf(canonicalMessages)?.pluginProblem?.problemId;
	const pluginCanonicalIdentity = pendingPlugin?.questionId ?? (unreadablePlugin ? pluginQuestionOccurrenceKey(unreadablePlugin.occurrence) : pluginProblemIdentity ?? null);
	useEffect(() => {
		// Effect reconnection (including StrictMode replay) must renew the
		// canonical read; a retained identity ref cannot certify a connection.
		if (pluginCanonicalIdentity) void reconcile();
	}, [pluginCanonicalIdentity, reconcile]);
	useServerEvent("plugins-changed", () => {
		if ((pluginOwnsDock || pluginProblemIdentity) && status !== "submitted" && status !== "streaming") void reconcile();
	});
	const pending = findPendingToolCall(messages, pendingQuestionOf(nativeMessages));
	const malformedQuestions = malformedQuestionsOf(nativeMessages);
	// The abort handler reads the pending question from a ref (the window
	// listener is mount-scoped; the value it needs is render-scoped).
	const pendingRef = useRef(pending);
	pendingRef.current = pending;

	// THE ACTIVE PRACTICE PROBLEM (practice sessions, 2026-10-04): the
	// same dock-ownership rule as a pending question — an active problem
	// replaces the composer. Computed from the NATIVE record (the fold is
	// the gate the tools themselves read), not the projected view.
	const activeProblem = activeProblemOf(nativeMessages);
	const activeProblemOccurrence = activeProblemOccurrenceOf(nativeMessages);
	/** A standard practice problem whose skip is still undoable (before the
	 *  learner's next input, including after reload from the saved record). */
	const skippedProblemUndo = problemDismissalUndoTargetOf(nativeMessages);
	const [undoingSkippedProblem, setUndoingSkippedProblem] = useState(false);
	const activeProblemRef = useRef(activeProblem);
	activeProblemRef.current = activeProblem;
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
	// The real open loop: a pending question or active problem, in the same
	// precedence the dock uses. The under-header cue only reveals itself when
	// that dock is collapsed, obscured, or being read past.
	const resumeTarget: SessionResumeTarget | null = pendingPlugin
		? {
			kind: "question",
			key: `plugin:${pluginQuestionOccurrenceKey(pendingPlugin.occurrence)}`,
			label: pendingPlugin.variant === "teach" && pendingPlugin.input.type === "check"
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

	const localStream = status === "submitted" || status === "streaming";
	const busy = localStream || turnInFlight || reconciliation !== "ready";
	const busyRef = useRef(busy);
	busyRef.current = busy;
	// The attach handoff (stream-reattach wave): the moment a resumed
	// stream takes over the rendering — the SDK left "ready", so
	// submitted/streaming means chunks are flowing — localStream covers
	// busy/shimmer/gates on its own. Keeping turnInFlight set would only
	// double-render the shimmer and keep the 1500ms fallback poll fighting
	// the live stream it was a fallback FOR.
	useEffect(() => {
		if (turnInFlight && (status === "submitted" || status === "streaming")) setTurnInFlight(false);
	}, [status, turnInFlight]);

	// Mid-session discovery (jobs poll, handoff watch): a server-side turn
	// exists that none of our views holds — attach to it through the same
	// resume path as mount reattach (live rendering, instant catch-up). The
	// flag stays as the fallback until the stream attaches (watcher above);
	// concurrent resume calls are SDK-guarded (a newer one aborts the older
	// request), so discovery ticks re-firing this are harmless.
	const turnInFlightRef = useRef(turnInFlight);
	turnInFlightRef.current = turnInFlight;
	const attachToRunningTurn = useCallback(() => {
		setTurnInFlight(true);
		void resumeStream();
	}, [resumeStream]);

	// The practice dock's send (ONE lane, owner 2026-10-05): POSTs the
	// thinking against the ACTIVE problem — whether it claims an answer is
	// read from the text by the agent, not declared here. Starts a turn;
	// the dock stays mounted (the problem is still active until the agent
	// concludes).
	const submitThinking = useCallback(
		(text: string) => {
			const problem = activeProblemRef.current;
			if (!problem) return;
			void send(
				{ type: "thinking", problemCallId: problem.toolCallId, text },
				() => practiceTimerRef.current?.commitSubmission(problem.toolCallId),
			);
		},
		[send],
	);

	// Track active exam item timing & sidecar candidate proposals.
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

	// Teach-phase checks: an OPTIONAL reveal gate (owner, 2026-12-12 —
	// default OFF, so teach checks arrive open; Appearance → "Collapse
	// teaching checks" restores the reveal). Probe- and plan-phase
	// questions always arrive open; predictions always do too.
	// A pending question can never precede its phase's seam in the transcript (the teacher's turn
	// ends at the question call), so the session's current phase IS the
	// question's phase.
	const requiresReveal = useAppearance().appearance.collapseTeachChecks && (pendingPlugin ? pendingPlugin.variant === "teach" && pendingPlugin.input.type === "check" : pending !== null && questionNeedsReveal(pending.tool, pending.input, phaseAt3(messages)));

	/* The READING-THINKING channel (owner 2026-10-03): a draft field for
	 * thinking while reading the teaching prose, mounted while a check waits
	 * behind its reveal, riding the check answer (or its dismissal) as the
	 * separate `readingThinking` field. Reset per pending question. */
	const [readingThinkingSeed, setReadingThinkingSeed] = useState({ questionId: null as string | null, value: "", revision: 0 });
	const readingThinkingRef = useRef("");

	const { expandByDefault } = useAppearance().appearance;
	useEffect(() => {
		const unsubscribes = DISCLOSURE_KINDS.map((kind) => {
			const event = kbdEventForChat(DISCLOSURES[kind].action);
			const onToggle = (request: Event) => {
				if (!isInteractionScopeEligible(sessionFindScopeRef.current, controller)) return;
				request.preventDefault();
				toggleAllDisclosures(kind, expandByDefault[kind]);
			};
			window.addEventListener(event, onToggle);
			return () => window.removeEventListener(event, onToggle);
		});
		return () => {
			for (const unsubscribe of unsubscribes) unsubscribe();
		};
	}, [controller, expandByDefault]);
	const applyReadingThinking = useCallback((v: string) => {
		readingThinkingRef.current = v;
	}, []);
	const clearReadingThinking = useCallback(() => {
		readingThinkingRef.current = "";
		setReadingThinkingSeed((previous) => ({ ...previous, value: "", revision: previous.revision + 1 }));
	}, []);
	const pendingQuestionId = pendingPlugin ? pluginQuestionOccurrenceKey(pendingPlugin.occurrence) : pending?.key ?? null;
	useLayoutEffect(() => {
		// Different calls never share a draft; a failed submission of THIS
		// call restores the reading channel alongside the form's snapshot.
		const value = pendingPlugin ? pluginQuestionDraft(pendingPlugin).readingThinking : pendingQuestionId ? questionDraft(pendingQuestionId)?.readingThinking ?? "" : "";
		readingThinkingRef.current = value;
		setReadingThinkingSeed((previous) =>
			previous.questionId === pendingQuestionId && previous.value === value
				? previous
				: { questionId: pendingQuestionId, value, revision: previous.revision + 1 },
		);
	}, [pendingQuestionId, questionDraft, pluginQuestionDraft]);

	// The phase at every message (one linear fold): the transcript draws a
	// color-coded dotted divider at each boundary; the header chip reads the
	// session's current phase.
	const phases = useMemo(() => phaseTimeline(messages), [messages]);

	const [composerDraftRevision, setComposerDraftRevision] = useState(0);
	const refreshComposer = useCallback(() => setComposerDraftRevision((revision) => revision + 1), []);
	/* The composer draft ref is synchronous, so sends and dictation flushes
	 * read the latest text without a parent render per input event. Explicit
	 * resets still bump a revision so the local field can sync. */
	const textRef = useRef("");
	const composerEditRevision = useRef(0);
	const applyText = useCallback((v: string) => {
		textRef.current = v; composerEditRevision.current++;
		refreshComposer();
	}, [refreshComposer]);
	const recordComposerText = useCallback((v: string) => {
		textRef.current = v; composerEditRevision.current++;
	}, []);
	// Saved slot completeness is live, but the session's selected route
	// comes from its own ordinary model control, never today's Strong pin.
	const { catalog, configured, zeroKeys } = useModelSetup(initialConfigured);
	const catalogRef = useRef(catalog);
	catalogRef.current = catalog;
	const recordSelectedModel = useCallback((model: string | undefined) => { submissionModel.observe(model); setSelectedModel(model); }, [submissionModel]);
	const [setupOpen, setSetupOpen] = useState(false);
	/** The last explicitly-sent draft (composer send): the
	 *  refusal flow restores it into the composer, where it waits for the
	 *  learner to re-send (Save never auto-sends, owner 2026-10-09).
	 *  Auto-continuations (probe answers) never set it — their refusal
	 *  opens recovery with no replay. */
	const draftRef = useRef<string | null>(null);
	const openingDraftRef = useRef<string | null>(null);
	// Stay above the morphing dock, and adopt a handed-off draft only after
	// mounting. Neither the server render nor hydration reads browser state.
	const [composerImageDraft, setComposerImageDraft] = useState(() => new ClipboardImageDraft());
	const composerClipboard = useLearnerImageClipboard(true, composerImageDraft, () => {
		updateOpeningPromptAfterImageRemoval(chatId, textRef.current.trim(), composerImageDraft);
	});
	const [openingError, setOpeningError] = useState<string>();

	const builtinTarget = (question: QuestionData): Extract<PluginSubmissionTarget, { type: "answer" }> | undefined => {
		if (!surfaceTarget || !pending) return;
		return { type: "answer", sessionId: chatId, sessionKind: kind === "practice" ? "practice" : "teaching", surfaceTarget,
			channels: ["answer", "thinking", ...(requiresReveal ? ["readingThinking" as const] : [])],
			question: { ...toClientQuestion(question), occurrence: { messageId: pending.messageId, contentIndex: pending.contentIndex, toolCallId: pending.toolCallId, toolName: pending.tool }, ...(question.questionType ? { questionType: question.questionType } : {}) },
		};
	};
	const prepareBuiltin: PrepareBuiltinSubmission = ({ question, capture, isCurrent, captureImages }: BuiltinSubmissionCapture) => {
		const target = builtinTarget(question), original = pending;
		if (!target || !original || busyRef.current || compacting) return;
		let clipboard: ReturnType<CaptureClipboardSubmission> | undefined;
		void runSubmission(target, signal => {
			const raw = capture();
			const reading = readingThinkingRef.current;
			clipboard = captureImages?.();
			saveQuestionDraft(original.key, { readingThinking: reading });
			return builtinClipboardSubmission(question, raw, requiresReveal ? reading : "", clipboard?.files ?? [], signal);
		}, () => {
			const now = pendingQuestionOf(submissionLive.current.nativeMessages);
			return isCurrent() && !busyRef.current && now?.messageId === original.messageId && now.contentIndex === original.contentIndex && now.toolCallId === original.toolCallId && now.tool === original.tool;
		}, async (prepared, attempt) => {
			if (prepared.type !== "answer") return false;
			const raw = validatePluginBuiltinSubmissionAnswer(question, prepared.answer);
			const answer = buildAnswer(question, { ...raw, ...(prepared.thinking.text ? { thinking: prepared.thinking.text } : {}), ...(requiresReveal && prepared.readingThinking.text ? { readingThinking: prepared.readingThinking.text } : {}) }, original.tool);
			const images = submissionImages(prepared, target.channels);
			// Save newer native edits without changing the prepared payload.
			capture(); saveQuestionDraft(original.key, { readingThinking: readingThinkingRef.current });
			const input = { type: "answer" as const, toolCallId: original.toolCallId, occurrence: target.question.occurrence, answer: { ...answer, ...(images ? { images } : {}) } };
			if (clipboard?.files.length && images) assertClipboardSubmissionFits(chatId, input);
			attempt.deliver();
			return send(input, () => { clipboard?.accepted(); attempt.accepted(); }, original.key, attempt.refused);
		});
	};
	const thinkingTarget = (): Extract<PluginSubmissionTarget, { type: "thinking" }> | undefined => {
		const occurrence = activeProblemOccurrenceOf(nativeMessages);
		if (!surfaceTarget || !activeProblem || activeProblem.pluginProblem || !occurrence) return;
		return { type: "thinking", sessionId: chatId, sessionKind: kind === "practice" ? "practice" : "teaching", surfaceTarget, channels: ["content"], problem: { occurrence, statement: (activeProblem.input as { statement: string }).statement } };
	};
	const prepareThinking: PrepareThinkingSubmission = (capture, clear, captureImages) => {
		const target = thinkingTarget();
		if (!target || busyRef.current || compacting) return;
		let captured = "";
		let clipboard: ReturnType<CaptureClipboardSubmission> | undefined;
		void runSubmission(target, async signal => {
			captured = capture();
			clipboard = captureImages?.();
			return { type: "thinking", content: { text: captured, images: await encodeClipboardImages(clipboard?.files ?? [], signal) } };
		}, () => !busyRef.current && JSON.stringify(activeProblemOccurrenceOf(submissionLive.current.nativeMessages)) === JSON.stringify(target.problem.occurrence), async (prepared, attempt) => {
			if (prepared.type !== "thinking") return false;
			if (!prepared.content.text.trim() && !prepared.content.images.length) throw new Error("Thinking text or images are required. Your input has been kept.");
			const input = { type: "thinking" as const, problemCallId: target.problem.occurrence.toolCallId, occurrence: target.problem.occurrence, text: prepared.content.text, ...(prepared.content.images.length ? { images: prepared.content.images.map(image => ({ ...image })) } : {}) };
			if (clipboard?.files.length && input.images) assertClipboardSubmissionFits(chatId, input);
			attempt.deliver();
			return send(input, () => {
				practiceTimerRef.current?.commitSubmission(target.problem.occurrence.toolCallId);
				clear(captured);
				clipboard?.accepted();
				attempt.accepted();
			}, undefined, attempt.refused);
		});
	};
	const pluginProblemTarget = (): Extract<PluginSubmissionTarget, { type: "plugin-problem-submission" }> | undefined => {
		const original = activeProblem?.pluginProblem, occurrence = activeProblemOccurrence;
		if (!surfaceTarget || !original || !occurrence) return;
		return { type: "plugin-problem-submission", sessionId: chatId, sessionKind: "practice", surfaceTarget,
			channels: ["submission", "thinking"], problem: { problemId: original.problemId, occurrence, pluginId: original.pluginId, typeId: original.typeId, contractVersion: original.contractVersion, label: original.label, statement: original.input.statement } };
	};
	const preparePluginProblem: PreparePluginProblemSubmission = (capture, isCurrent, onAccepted) => {
		const original = activeProblem?.pluginProblem, occurrence = activeProblemOccurrence, target = pluginProblemTarget();
		if (!target || !original || !occurrence || busyRef.current || compacting) return Promise.resolve(false);
		return runSubmission(target, () => {
			const raw = capture();
			return { type: "plugin-problem-submission", submission: raw.submission, submissionImages: [], thinking: { text: raw.thinking ?? "", images: [] } };
		}, () => isCurrent() && !busyRef.current && activeProblemOf(submissionLive.current.nativeMessages)?.pluginProblem?.problemId === original.problemId, async (prepared, attempt) => {
			if (prepared.type !== "plugin-problem-submission") return false;
			const images = { ...(prepared.submissionImages.length ? { submission: prepared.submissionImages } : {}), ...(prepared.thinking.images.length ? { thinking: prepared.thinking.images } : {}) };
			attempt.deliver();
			return send({ type: "plugin-problem-submission", problemId: original.problemId, occurrence, submission: prepared.submission as Extract<ChatInput, { type: "plugin-problem-submission" }>["submission"],
				thinking: prepared.thinking.text, ...(Object.keys(images).length ? { images } : {}),
			}, () => { onAccepted(); attempt.accepted(); }, undefined, attempt.refused);
		});
	};
	const pluginQuestionTarget = (): Extract<PluginSubmissionTarget, { type: "plugin-question-answer" }> | undefined => {
		if (!surfaceTarget || !pendingPlugin) return;
		const original = pendingPlugin;
		return { type: "plugin-question-answer", sessionId: chatId, sessionKind: kind === "practice" ? "practice" : "teaching", surfaceTarget,
			channels: ["answer", ...(original.showThinking ? ["thinking" as const] : []), ...(requiresReveal ? ["readingThinking" as const] : [])],
			question: { questionId: original.questionId, occurrence: original.occurrence, pluginId: original.pluginId, typeId: original.typeId, contractVersion: original.contractVersion, label: original.label, variant: original.variant, showThinking: original.showThinking },
		};
	};
	const preparePluginQuestion: PreparePluginQuestionSubmission = (capture, isCurrent) => {
		const target = pluginQuestionTarget();
		if (!target || !pendingPlugin || busyRef.current || compacting) return Promise.resolve(false);
		const original = pendingPlugin;
		return runSubmission(target, () => {
			const raw = capture();
			return { type: "plugin-question-answer", answer: raw.answer, answerImages: [], thinking: { text: raw.thinking ?? "", images: [] }, readingThinking: { text: raw.readingThinking ?? "", images: [] } };
		}, () => isCurrent() && !busyRef.current && pendingPluginQuestionOf(submissionLive.current.nativeMessages)?.questionId === original.questionId, async (prepared, attempt) => {
			if (prepared.type !== "plugin-question-answer") return false;
			const images = submissionImages(prepared, target.channels);
			attempt.deliver();
			return send({ type: "plugin-question-answer", questionId: original.questionId, occurrence: original.occurrence, answer: prepared.answer as Extract<ChatInput, { type: "plugin-question-answer" }>["answer"],
				...(original.showThinking ? { thinking: prepared.thinking.text } : {}), ...(requiresReveal ? { readingThinking: prepared.readingThinking.text } : {}), ...(images ? { images } : {}),
			}, attempt.accepted, undefined, attempt.refused);
		});
	};
	const prepareText = (supplied?: string, openingAccepted?: () => void, beforePost?: (captured: string) => boolean, captureImages?: CaptureClipboardSubmission) => {
		const target = textTarget();
		if (!target || pendingRef.current || pluginOwnsDock || activeProblemRef.current || compacting) return Promise.resolve(false);
		if (!busyRef.current && zeroKeys) { setSetupOpen(true); return Promise.resolve(false); }
		if (!busyRef.current && selectedModelUnavailable(catalog, selectedModel)) { openModelPicker(); return Promise.resolve(false); }
		let captured = "", capturedRevision = 0;
		let clipboard: ReturnType<CaptureClipboardSubmission> | undefined;
		return runSubmission(target, async signal => {
			capturedRevision = composerEditRevision.current;
			captured = supplied ?? textRef.current.trim();
			clipboard = captureImages?.();
			return { type: "text", content: { text: captured, images: await encodeClipboardImages(clipboard?.files ?? [], signal) } };
		}, () => submissionLive.current.ready && !pendingQuestionOf(submissionLive.current.nativeMessages) && !pendingPluginQuestionOf(submissionLive.current.nativeMessages) && !activeProblemOf(submissionLive.current.nativeMessages), async (prepared, attempt) => {
			if (prepared.type !== "text") return false;
			if (!prepared.content.text.trim() && !prepared.content.images.length) throw new Error("Message text or images are required. Your input has been kept.");
			if (beforePost && !beforePost(captured)) { attempt.cancel(); return false; }
			const input = { type: "text" as const, text: prepared.content.text, ...(prepared.content.images.length ? { images: prepared.content.images.map(image => ({ ...image })) } : {}) };
			if (clipboard?.files.length && input.images) assertClipboardSubmissionFits(chatId, input);
			draftRef.current = captured;
			const accepted = () => { if (composerEditRevision.current === capturedRevision && textRef.current.trim() === captured) applyText(""); clipboard?.accepted(); openingAccepted?.(); attempt.accepted(); };
			attempt.deliver();
			if (busyRef.current) return steer(prepared.content.text, prepared.content.images, accepted, attempt.refused);
			return send(input, accepted, undefined, attempt.refused);
		});
	};

	const deliverOpeningPrompt = (prompt: string, options: { captureNative?: boolean; imageDraft?: ClipboardImageDraft; captureImages?: CaptureClipboardSubmission } = {}) => {
		let submitted = prompt;
		openingDraftRef.current = prompt;
		// Mark attempted BEFORE the POST: a remount restores the draft but
		// must not race or replay the still-arriving request.
		const stashAttempt = (text: string) => stashOpeningPrompt(chatId, text, true, options.imageDraft);
		if (!stashAttempt(prompt)) {
			setOpeningError(OPENING_PROMPT_FAILURE);
			return;
		}
		setOpeningError(undefined);
		draftRef.current = prompt; // The existing 503 flow must restore it too.
		void prepareText(options.captureNative ? undefined : prompt, () => {
			clearOpeningPrompt(chatId);
			openingDraftRef.current = null;
			if (draftRef.current === submitted) draftRef.current = null;
		}, captured => {
			submitted = captured; openingDraftRef.current = captured;
			const saved = stashAttempt(captured);
			if (!saved) setOpeningError(OPENING_PROMPT_FAILURE);
			return saved;
		}, options.captureImages);
	};

	const sentInitial = useRef(false);
	useEffect(() => {
		if (sentInitial.current || !surfaceTarget) return;
		return scheduleOpeningSubmission(
			() => !sentInitial.current && submissionMounted.current && submissionLive.current.surfaceTarget === surfaceTarget && !!findSurfaceBoundary(surfaceTarget),
			() => {
				sentInitial.current = true;
				const entry = readOpeningPromptEntry(chatId);
				const imageDraft = entry?.imageDraft;
				const missingImages = !imageDraft && !!entry?.imageCount;
				const prompt = entry && (imageDraft || missingImages) ? entry.text : initialPrompt || entry?.text || "";
				if (!initialPromptOwed(initialMessages, prompt, missingImages || !!imageDraft?.images.length)) {
					if (initialMessages.some(m => m.role === "user" || m.role === "assistant")) clearOpeningPrompt(chatId);
					return;
				}
				openingDraftRef.current = prompt;
				applyText(prompt);
				if (imageDraft) setComposerImageDraft(imageDraft);
				if (missingImages) {
					setOpeningError(OPENING_IMAGES_LOST);
					return; // A document fallback must not send an incomplete draft.
				}
				if (entry?.attempted || initiallyInFlight) return; // Explicit resend only.
				// Automatic opening sends only the source snapshot. It must not
				// pick up the learner's subsequent edits on the destination page.
				const openingImages = imageDraft?.capture(refreshComposer);
				deliverOpeningPrompt(prompt, { imageDraft, captureImages: openingImages ? () => openingImages : undefined });
			},
		);
	}, [chatId, initialPrompt, initialMessages, initiallyInFlight, surfaceTarget, deliverOpeningPrompt, applyText, refreshComposer]);

	useEffect(() => {
		if (!hasConfirmedConversation) return;
		clearOpeningPrompt(chatId);
		// A later canonical read may confirm a lost acknowledgment. Clear
		// only the unchanged recovered draft, never the learner's newer work.
		const opening = openingDraftRef.current;
		if (opening !== null && textRef.current === opening) applyText("");
		if (draftRef.current === opening) draftRef.current = null;
		openingDraftRef.current = null;
		setOpeningError(undefined);
	}, [chatId, hasConfirmedConversation, applyText]);

	// THE BYOK REFUSAL (owner, 2026-09-22): a send that lands the server's
	// 503 models_not_configured envelope renders as the SETUP FLOW, never
	// the error banner. The gate refuses BEFORE the write-ahead persist,
	// so the server record is the truth minus the refused send — the
	// optimistic message is an orphan that goes HOME: refetch the record,
	// drop the orphan, put the draft back in the composer, open the
	// dialog (the prefilled tiers carry their picks, the unpinned ones the
	// "needed" marks). The draft stays in the composer until the learner
	// re-sends it (owner ruling 2026-10-09).
	useEffect(() => {
		if (!error) return;
		const missing = parseModelsRefusal(error.message);
		// The key-refusal twin (zero-keys wave): a pinned model whose
		// provider key is gone also restores the draft. With another provider
		// connected, repair belongs to the ordinary current-session picker;
		// otherwise setup derives its exclusive provider/loading stage.
		const keyRefused = parseProviderKeyRefusal(error.message);
		if (!missing && !keyRefused) return; // a real error keeps the honest banner
		// ORDER MATTERS: clearError() flips this effect's own dep (`error`)
		// and would cancel the in-flight work below — so the banner dismiss,
		// the draft restore, and the dialog open all land TOGETHER after the
		// record refetch (the honest truth minus the refused send).
		let cancelled = false;
		void (async () => {
			try { await readRecord({ isCurrent: () => !cancelled }); }
			catch { /* refusal handling still restores the draft on a failed read */ }
			if (cancelled) return;
			if (draftRef.current !== null) {
				if (!textRef.current) applyText(draftRef.current);
				draftRef.current = null;
			}
			clearError();
			if (keyRefused && catalogRef.current?.providers.some((p) => p.keyPresent)) openModelPicker();
			else setSetupOpen(true);
		})();
		return () => {
			cancelled = true;
		};
		// (readRecord/clearError are stable per useChat instance — the
		//  dep pair [error, chatId] is what the flow actually keys on.)
	}, [error, chatId, readRecord]);
	// Voice dictation (STT wave, 2026-09-17): finals append at the end of
	// the current text (the page owns the separator, dictate-flush style);
	// interims ghost in the stats bar's middle slot next to the meter.
	// TAB CYCLES THE CHAT'S FIELDS (owner, keyboard round 2026-10-06):
	// reading-thinking → the active dock's field → the composer, in
	// visual order, forward-only with wrap; Tab from anywhere else
	// focuses the first live field (navigate IN). Gathered from live
	// DOM at event time — the docks mount and unmount, refs would go
	// stale. The quiz dock's rows↔thinking claim never reaches here.
	const cycleChatFields = useCallback((): readonly HTMLElement[] => {
		const pick = (sel: string) => Array.from(document.querySelectorAll<HTMLElement>(sel));
		return [
			...pick('[data-testid="reading-thinking-field"] [data-file-path-input]'),
			...pick('[data-testid="question-dock"] [data-file-path-input]'),
			...pick('[data-testid="practice-dock"] [data-file-path-input]'),
			...pick('[data-testid="composer"] [data-file-path-input]'),
		];
	}, []);
	useFieldCycle(cycleChatFields);
	const recording = useDictation({
		// Ref-first (see textRef): the join is computed from the mirror so a
		// send resuming after `await finish()` reads the dictated tail.
		append: (t) => { if (!pluginOwnsDock) applyText(joinDictation(textRef.current, t)); },
		disabled: pluginOwnsDock && !pluginMicAvailable,
	});
	const dictation: Dictation = { ...recording,
		phase: recording.destinationId === "main" ? recording.phase : "idle",
		active: recording.destinationId === "main" && recording.active,
		error: recording.destinationId === "main" ? recording.error : null,
		blocked: recording.destinationId !== "main" && recording.active,
	};
	/* When a dictation run ends, the bare composer takes focus (owner
	 * 2026-10-01) — the hands are already on the keyboard from the stop.
	 * Falling edge of `active` only (idle→idle never focuses), and ONLY the
	 * composer: with a question pending the Composer is unmounted, the ref
	 * is null, and the thinking field is left alone by design. */
	const dictationWasActiveRef = useRef(false);
	const composerInputRef = useRef<HTMLDivElement>(null);
	const sideComposer = useCallback(() => composerInputRef.current, []);
	// The shell stays mounted through composer, quiz and practice variants.
	const sideDockAnchor = useCallback(() => sessionFindScopeRef.current?.querySelector<HTMLElement>("[data-attachment-composer]") ?? null, []);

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
	}, [abortInFlightTurn, clearReadingThinking, dismissQuestion]);
	const skipActiveProblem = useCallback(() => {
		const problem = activeProblemRef.current;
		if (!problem) return;
		practiceTimerRef.current?.stop();
		void dismissProblem(problem.toolCallId);
		if (busyRef.current) abortInFlightTurn();
		requestAnimationFrame(() => composerInputRef.current?.focus());
	}, [abortInFlightTurn, dismissProblem]);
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

	// CITE (2026-10-31): selected tutor text → a citation chip in the
	// composer, then its comment popover. The transcript's scroll element
	// arrives late (StickToBottom attaches it), so it is reported up.
	const [transcriptElement, setTranscriptElement] = useState<HTMLElement | null>(null);
	const [citationEdit, setCitationEdit] = useState<CitationEditTarget | null>(null);
	const lastCiteInputRef = useRef<HTMLElement | null>(null);
	const citeInput = useCallback(() => {
		const fields = cycleChatFields();
		return fields.find((field) => field === lastCiteInputRef.current) ?? fields[0] ?? composerInputRef.current;
	}, [cycleChatFields]);
	useEffect(() => {
		const remember = (event: FocusEvent) => {
			const input = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-file-path-input]") : null;
			if (input && cycleChatFields().includes(input)) lastCiteInputRef.current = input;
		};
		document.addEventListener("focusin", remember);
		return () => document.removeEventListener("focusin", remember);
	}, [cycleChatFields]);
	const citeAction = useMemo(
		() => createCiteAction({ chatId, composer: citeInput, openEditor: setCitationEdit }),
		[chatId, citeInput],
	);
	// One durable companion per explanation/check, in teaching AND practice.
	// Main requests append new raw exchanges from every thread; closing only hides the UI.
	const workingRef = useRef("");
	const sideThread = useSideThread(chatId, nativeMessages, () => {
		// Plugin editors own opaque answer/submission values. Only host Thinking
		// is safe helper context; read its live draft without introspecting the renderer.
		if (pendingPlugin) return pendingPlugin.showThinking ? pluginQuestionDraft(pendingPlugin).thinking : "";
		if (activeProblem?.pluginProblem) return pluginProblemDraft(activeProblem.pluginProblem).thinking;
		return workingRef.current;
	}, { canonicalMessages, historyReady: !busy && (status === "ready" || status === "error") });
	const sideNavigation = useRef(0);
	const { restorePanel: restoreSidePanel, leavePanel: leaveSidePanel } = sideThread;
	useLayoutEffect(() => {
		const boundary = findSurfaceBoundary(surfaceTarget);
		const panel = boundary?.rightPanel;
		if (!boundary || !panel) return;
		const generation = {};
		const sync = () => {
			if (boundary.signal.aborted || !panel.isLayoutReady()) return;
			const intent = panel.getLayout().entries.find(entry => entry.id[0] === NATIVE_SIDE_PANEL);
			if (!intent?.nativeThread) return;
			panel.requestRemembered(intent, generation, opening => {
				void restoreSidePanel(intent.nativeThread!, opening.signal).then(result => {
					if (result === "missing") opening.dispose();
					else if (result === "failed" || result === "expired") opening.fail();
				});
			}, boundary.signal);
		};
		const unsubscribe = panel.subscribe(sync);
		const expire = () => { sideNavigation.current++; leaveSidePanel(); };
		boundary.signal.addEventListener("abort", expire, { once: true });
		sync();
		return () => { unsubscribe(); boundary.signal.removeEventListener("abort", expire); if (!boundary.signal.aborted) expire(); };
	}, [surfaceTarget, restoreSidePanel, leaveSidePanel]);
	const closeSideThread = useCallback(() => {
		const id = sideThread.state?.threadId;
		if (!id) return;
		const navigation = ++sideNavigation.current;
		const docked = sideThread.state?.mode === "panel";
		void recording.finishFor(`side:${id}`).then(() => {
			if (navigation !== sideNavigation.current) return;
			if (docked) findSurfaceBoundary(surfaceTarget)?.rightPanel?.forgetIntent(NATIVE_SIDE_PANEL_IDENTITY);
			sideThread.close(id);
		}, () => {}); // Keep the companion and its dictation error visible.
	}, [recording.finishFor, sideThread.state?.threadId, sideThread.state?.mode, sideThread.close, surfaceTarget]);
	const expandSideThread = () => { sideNavigation.current++; sideThread.expand(); };
	const floatSideThread = () => {
		sideNavigation.current++;
		findSurfaceBoundary(surfaceTarget)?.rightPanel?.forgetIntent(NATIVE_SIDE_PANEL_IDENTITY);
		sideThread.float();
	};
	const revealDockedSideThread = useCallback(() => {
		const panel = findSurfaceBoundary(surfaceTarget)?.rightPanel;
		if (!panel || (panel.getSnapshot().active === NATIVE_SIDE_PANEL && panel.getSnapshot().visible) || !panel.getSnapshot().entries.some(entry => entry.id === NATIVE_SIDE_PANEL)) return false;
		panel.select(NATIVE_SIDE_PANEL);
		const input = panel.region.querySelector<HTMLElement>('[data-testid="side-thread-input"]');
		if (isInteractionScopeEligible(input, controller)) input?.focus({ preventScroll: true });
		return true;
	}, [surfaceTarget, controller]);
	const openSideThread = useCallback((args: SideThreadOpenArgs) => {
		revealDockedSideThread();
		const navigation = ++sideNavigation.current;
		const current = sideThread.state;
		// An explicit floating opening supersedes a still-pending restored dock.
		// Never let its delayed read retarget the newly chosen conversation.
		if (current?.mode !== "panel") findSurfaceBoundary(surfaceTarget)?.rightPanel?.forgetIntent(NATIVE_SIDE_PANEL_IDENTITY);
		const source = args.sourceMessageId ?? args.passage?.sourceMessageId ?? (args.questionCallId ? nativeMessages.find((message) => message.role === "assistant" &&
			message.content.some((block) => block.type === "toolCall" && block.id === args.questionCallId))?.id : undefined);
		if (current && current.segmentId !== sideSegmentId(nativeMessages, source) && recording.active && recording.destinationId === `side:${current.threadId}`) {
			void recording.finishFor(`side:${current.threadId}`).then(() => {
				if (navigation === sideNavigation.current) sideThread.open(args);
			}, () => {});
		} else sideThread.open(args);
	}, [nativeMessages, recording.active, recording.destinationId, recording.finishFor, sideThread.open, sideThread.state, revealDockedSideThread, surfaceTarget]);
	const goToCurrentSideStep = sideThread.state && sideThread.currentSegmentId && sideThread.state.segmentId !== sideThread.currentSegmentId
		? () => openSideThread({ sourceMessageId: sideThread.currentSegmentId!, anchor: sideThread.state!.anchor }) : undefined;
	const sideDictationFor = (id: string) => {
		const destinationId = `side:${id}`;
		const owns = recording.destinationId === destinationId;
		return { phase: owns ? recording.phase : "idle" as const, active: owns && recording.active,
			blocked: !owns && recording.active, error: owns ? recording.error : null, levelRef: recording.levelRef,
			toggle: () => recording.toggleFor({ id: destinationId, append: (text) => sideThread.saveDraft(id, joinDictation(sideThread.draftFor(id), text), true) }),
			finish: () => recording.finishFor(destinationId) };
	};
	const renderSideEntry = (sourceMessageId?: string) => {
		if (!sourceMessageId) return null;
		const hasHistory = sideThread.threads.some((thread) => thread.anchor.messageId === sourceMessageId && thread.messages.length > 0);
		return <div className="mt-1 flex justify-end">
			<Button type="button" variant="ghost" size="icon-xs" data-testid="side-conversation-button" data-side-segment-id={sourceMessageId}
				data-has-history={hasHistory} aria-label={hasHistory ? "Open side conversation" : "Ask a side question"}
				title={hasHistory ? "Open side conversation" : "Ask a side question"}
				className={hasHistory ? "border border-border-subtle text-ink-secondary" : "text-ink-tertiary hover:text-ink-secondary"}
				onClick={(event) => openSideThread({ sourceMessageId, anchor: { kind: "element", element: event.currentTarget } })}>
				<MessageCircleQuestionIcon aria-hidden className="size-3.5" fill="currentColor" fillOpacity={hasHistory ? 0.12 : 0} />
			</Button>
		</div>;
	};
	const sideThreadOpenRef = useRef(false);
	sideThreadOpenRef.current = sideThread.state !== null;
	const closeSideThreadRef = useRef(closeSideThread);
	closeSideThreadRef.current = closeSideThread;
	const toggleQuestionThread = useCallback(() => {
		if (!isInteractionScopeEligible(sessionFindScopeRef.current, controller)) return;
		if (revealDockedSideThread()) return;
		if (sideThreadOpenRef.current) closeSideThreadRef.current();
		else openSideThread({ anchor: { kind: "composer" }, questionCallId: pendingRef.current?.toolCallId });
	}, [controller, openSideThread, revealDockedSideThread]);
	useEffect(() => {
		window.addEventListener(kbdEventForChat("toggle-question-thread"), toggleQuestionThread);
		return () => window.removeEventListener(kbdEventForChat("toggle-question-thread"), toggleQuestionThread);
	}, [toggleQuestionThread]);
	// Advancing the lesson does not close or disable an old conversation.
	const sideActions = useMemo(() => createSideQuestionActions({ open: openSideThread }), [openSideThread]);
	const selectionActions = useMemo(() => selectionActionsFor([citeAction, ...sideActions], pluginSnapshot.plugins, pluginManager, {
		sessionId: chatId, kind: kind === "practice" ? "practice" : "teaching", surfaceTarget,
	}), [citeAction, sideActions, pluginSnapshot.plugins, pluginManager, chatId, kind, surfaceTarget]);
	const router = useRouter();
	const transcriptElementRef = useRef<HTMLElement | null>(null);
	transcriptElementRef.current = transcriptElement;
	const citationActions = useMemo<CitationActions>(() => ({
		editComment: (citation, source) => setCitationEdit({ citation, link: source.link, start: source.start, host: source.host, input: source.host.closest<HTMLElement>("[data-file-path-input]") ?? undefined }),
		openSource: (citation) => {
			const context = scrollContextRef.current;
			revealCitationSource({
				transcript: transcriptElementRef.current,
				scroll: context ? { scrollRef: context.scrollRef, stopScroll: context.stopScroll } : null,
				citation,
				currentChatId: chatId,
				navigate: (href) => router.push(href),
			});
		},
	}), [chatId, router]);
	useEffect(() => {
		if (dictation.active) {
			dictationWasActiveRef.current = true;
		} else if (dictationWasActiveRef.current) {
			dictationWasActiveRef.current = false;
			// Do not steal focus from a helper or a newer interaction owner.
			if (!document.activeElement?.closest('[data-testid="side-thread"]') && !rightPanelOrigin(document.activeElement) && isInteractionScopeEligible(composerInputRef.current, controller)) composerInputRef.current!.focus();
		}
	}, [dictation.active, controller]);

	// Jobs never gate the composer (contracts.ts "THE ASYNC PROTOCOL" §4): job
	// tools resolve with an ack mid-turn, so the learner can interject while
	// sub-agents run — a feature, not a race: the wake pipeline queues steers
	// until the current turn ends. Only a QUESTION pending or a turn in
	// flight (client or server-side wake turn) gates sending.
	// A LIVE dictation also makes the composer sendable (owner 2026-10-01):
	// the spoken text is deferred in the run's buffer — Enter must be able
	// to trigger the finish-first send (see onSend), not be gated out by an
	// empty textarea. If nothing was said, the send is a harmless no-op.
	// Steering (2026-10-03): a turn in flight no longer gates the composer —
	// Enter while a turn runs STEERS it (the quiet queue above the composer);
	// a pending question still owns the interaction (the dock replaces the
	// composer, and there is no live turn to steer anyway — questions end
	// turns).
	// Compaction (owner round 14): the RUNNING state — compaction-changed
	// flips it; the send paths, canSend, and the docks gate on it (the
	// server's registry mutex is the structural gate; this is the
	// affordance).
	const [compacting, setCompacting] = useState(initiallyCompacting);
	submissionLive.current.ready = !compacting && reconciliation === "ready";
	// A failed model response (issue #110): Retry keeps the saved input
	// and completed work, without another learner message. Offered from
	// "error" too: a dropped stream leaves the model there, and send()
	// recovers from it. Later compaction requires new input instead.
	const retryable = !pluginOwnsDock && (status === "ready" || status === "error") && !busy && !compacting && endsInFailedTurn(nativeMessages);
	const retryFailedTurn = () => retryFailedResponse(send, draftRef);
	const sendAllowed = !pluginOwnsDock && reconciliation === "ready" && !pending && !activeProblem && !compacting && !submissionRunner.occupied;
	const pendingTextTarget = textTarget();
	const pendingTextInput = !!pendingTextTarget && !!pluginManager?.hasPendingSubmissionInput(pendingTextTarget);
	const pendingThinkingTarget = thinkingTarget();
	const pendingThinkingInput = !!pendingThinkingTarget && !!pluginManager?.hasPendingSubmissionInput(pendingThinkingTarget);

	/* THE PRACTICE PAUSE (owner round 16): between problems — practice
	 * kind, nothing active, nothing in flight, and at least one problem
	 * has ever been posed (the fresh session's opening turn is owed, not
	 * the move-on). Enter-on-empty and the Next chip both key on it. */
	const nextReady =
		kind === "practice" &&
		!pending &&
		!pluginOwnsDock &&
		!activeProblem &&
		!compacting &&
		!busy &&
		nativeMessages.some(
			(m) => m.role === "assistant" && m.content.some(
					(b, contentIndex) => b.type === "toolCall" && !!practiceProblemForCall(nativeMessages, { messageId: m.id, contentIndex, toolCallId: b.id, toolName: b.name }),
				),
		);
	const sendNext = useCallback(() => {
		if (!nextReady || submissionRunner.occupied) return;
		if (openingDraftRef.current === null && composerClipboard.images.length) { void prepareText(undefined, undefined, undefined, composerClipboard.capture); return; }
		if (pendingTextInput) { void prepareText(); return; }
		void send({ type: "next" });
	}, [nextReady, send, submissionRunner, pendingTextInput, composerClipboard]);

	/* ENTER FROM ANYWHERE (owner round 16 refinement, 2026-10-06 —
	 * keyboard-first): the move-on must not require composer focus. The
	 * window-level Enter (typing surfaces and buttons excluded — a
	 * focused composer/button keeps its own lane, so no double fire)
	 * fires the signal from body focus, a scroll, anywhere. sendNext
	 * self-guards on nextReady, so the listener is inert outside the
	 * pause — the dock-mounted listeners are gone by then (docks unmount
	 * when nothing is active; the two never overlap). */
	useEnterSubmits(sendNext, sessionFindScopeRef);

	const syncFromServer = useCallback(async () => {
		const record = await readRecord().catch(() => undefined);
		if (!record) return;
		if (Array.isArray(record.turns)) setTurns(record.turns);
		setPricing(record.pricing);
		// Lifecycle truth rides the same read: the completion stamp and the
		// session's own settings (a reopen, a pace write, a finish).
		setCompletedAt(record.completedAt ?? null);
		setChatSettings(record.settings ?? {});
		// The continuation seam (contracts.ts protocol §4): a job result
		// landing in the record leaves the agent owing a continuation — the
		// record ENDS on un-consumed results, the dock owns no question, and
		// nothing runs. The native fold (needsContinuation) is the old SDK
		// lastAssistantMessageIsCompleteWithToolCalls check.
		// Current model truth also guards retained/live failures: canonical
		// sync must never automatically replace a reply that failed to save.
		continueIfOwed(record.messages);
	}, [readRecord, continueIfOwed]);

	// ── Session lifecycle handlers (owner, 2026-12-12) ─────────────────────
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
			await syncFromServer();
			// The server queued the handoff wake: attach to the teacher's turn.
			attachToRunningTurn();
		} catch {
			/* the seam stays pending; a plain message still reaches the teacher */
		} finally {
			setSkippingProbe(false);
		}
	}, [attachToRunningTurn, chatId, skippingProbe, syncFromServer]);

	const handleReopen = useCallback(async () => {
		try {
			const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/complete`, { method: "DELETE" });
			if (!res.ok) return;
			setCompletedAt(null);
			setCompletionNotice(null);
			await syncFromServer();
		} catch {
			/* transient */
		}
	}, [chatId, syncFromServer]);

	const handleFinishCompleted = useCallback(
		(result: { completedAt: string; settledNodeIds: string[]; extractionStarted: boolean }) => {
			practiceTimerRef.current?.stop();
			setCompletedAt(result.completedAt);
			setCompletionNotice({ settledNodeIds: result.settledNodeIds, extractionStarted: result.extractionStarted });
			void syncFromServer();
		},
		[syncFromServer],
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

	// The settled terminal's other half (stream-reattach wave): the
	// transport resolved turn-settled — no turn running, the record is
	// current. Drop the fallback busy state and adopt the record (its
	// continuation check fires the owed next turn, exactly as the poll's
	// settle branch always did).
	reattachSettledRef.current = () => {
		setTurnInFlight(false);
		void syncFromServer();
	};

	// ── Append-only record adoption (owner ground rules, 2026-09-15) ──
	// Content delivered into the record server-side — sub-agent
	// artifacts, abort notes — must become visible the
	// moment it persists, mid-turn included: it sits between messages, and
	// nothing about a running turn should hide it. The full snapshot sync
	// mid-stream is forbidden (it breaks the SDK's in-place continuation
	// merge — the stale-snapshot lesson), so adoption here is APPEND-ONLY
	// (the session hook's adoptRecord): insert the record's new ids in their canonical
	// order, never rewrite a local one, keep the in-flight tail last. The
	// full syncFromServer stays the net at idle (reorder, plan blocks, turns).
	const adoptAppendOnly = useCallback(async () => {
		try {
			await readRecord({ adoption: "append" });
		} catch {
			/* transient — the idle full sync is the net */
		}
	}, [readRecord]);

	// Turn-start window: the server inserts claimed steers right after our
	// outgoing message, BEFORE the stream produces anything — so a bounded,
	// self-terminating window of three record fetches (400ms/1s/2s) catches
	// the insert and shows the marker during the turn, then stops. No
	// standing poll — the window exists only for these seconds. (The dock
	// nudges that lived here died at S5: dispatch writes announce jobs-changed
	// from the store, extraction announces activity-changed at setPhase.)
	const turnStartStatusRef = useRef(status);
	// The window must survive the submitted→streaming flip (the stream starts
	// in well under 400ms), so the timers are guarded by this ref — dropped at
	// unmount, left alone otherwise: the window self-terminates after 2s.
	const adoptionWindowOpenRef = useRef(false);
	const turnStartTimerRefs = useRef<ReturnType<typeof setTimeout>[]>([]);
	useEffect(() => {
		const was = turnStartStatusRef.current;
		turnStartStatusRef.current = status;
		if (was === "submitted" || status !== "submitted") return;
		// A turn just started (status flipped ready → submitted): open the
		// bounded adoption window.
		adoptionWindowOpenRef.current = true;
		const timers = [400, 1000, 2000].map((ms) =>
			setTimeout(() => {
				if (adoptionWindowOpenRef.current) {
					void adoptAppendOnly();
				}
			}, ms),
		);
		// Deliberately no cleanup here: this effect re-runs on every status
		// flip, which would cancel the window at submitted→streaming.
		timers.forEach((t) => {
			turnStartTimerRefs.current.push(t);
		});
	}, [status, adoptAppendOnly]);
	useEffect(() => {
		const timers = turnStartTimerRefs;
		return () => {
			adoptionWindowOpenRef.current = false;
			timers.current.forEach(clearTimeout);
			timers.current = [];
		};
	}, []);

	// The live plan popup (wave 4): opened by any transcript plan block, the
	// top-bar plan chip, and the dock band's marginalia.
	const [planOpen, setPlanOpen] = useState(false);
	// Real plan presence — gates the marginalia's clickable flank. A JSX
	// element is always truthy; gating on the node alone mounted a phantom
	// (invisible, clickable) button in the bottom-right whenever a question
	// was pending with no plan yet (owner report, UI round 2026-10-01).
	const hasPlan = useMemo(() => planExists(messages), [messages]);
	// The coverage ring's refresh chain (extraction-UX redesign): bumped at
	// turn settle — the moment this session's uncovered mass changes.
	const [coverageTick, setCoverageTick] = useState(0);
	// The mermaid focus (chrome-melt wave, 2026-09-19): md-blocks' expand
	// button registers the chart source here; the overlay (and the plan
	// popup) mount INSIDE the session-area div — both are session-scoped, so
	// the drag bar stays sharp and draggable while a focus owns the area.
	const [mermaidFocus, setMermaidFocus] = useState<string | null>(null);
	// Figure focus (2026-10-07): the figure card's fullscreen button — same
	// overlay shell as mermaid, but carrying the raw svg + the card's invert
	// state so the fullscreen view stays faithful to the toggled card.
	const [figureFocus, setFigureFocus] = useState<{ svg: string; inverted: boolean } | { image: SessionImage } | null>(null);

	// Overlay mirrors for the layered-Esc gate (owner 2026-10-04): the
	// lh:kbd-abort-turn handler reads these at EVENT time — declared here
	// beside their states, consumed below wherever the states live.
	const mermaidFocusRef = useRef(mermaidFocus);
	mermaidFocusRef.current = mermaidFocus;
	// The figure focus rides the mermaid layer in the Esc gate — the same
	// overlay class (session-scoped diagram focus, Esc claimed at the
	// document level by the overlay itself); the window chain must stay out.
	const figureFocusRef = useRef(figureFocus);
	figureFocusRef.current = figureFocus;
	const planOpenRef = useRef(planOpen);
	planOpenRef.current = planOpen;
	const setupOpenRef = useRef(setupOpen);
	setupOpenRef.current = setupOpen;
	// The session's live plan (drives the top-bar chip; the marginalia
	// derives its own from the same transcript).
	const planTree = useMemo(() => latestTree(messages), [messages]);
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
	const planTeachingSteps = useMemo(() => planOpen ? firstTeachingStepByNode(messages) : null, [planOpen, messages]);
	const planNodeLink = (nodeId: string) => {
		const step = planTeachingSteps?.get(nodeId);
		if (step) return { href: `#${encodeURIComponent(messageAnchorId(step))}`, label: "Go to teaching step" };
	};
	const followPlanNode = (href: string) => {
		setPlanOpen(false);
		if (window.location.hash === href) window.dispatchEvent(new HashChangeEvent("hashchange"));
		else window.location.hash = href;
	};

	// ── Session usage (wave-4 stats bar) ──
	// The money channel: the record's turns log and read-time server Pi
	// pricing projection. Seeded once on mount (the page doesn't carry turns),
	// refreshed when the local stream settles (each turn appends to the log
	// server-side), and kept fresh by syncFromServer whenever it already
	// fetches the record. No turns yet → the bar renders "—" everywhere.
	const [turns, setTurns] = useState<TurnUsage[]>([]);
	const [pricing, setPricing] = useState<SessionPricing | undefined>();
	// The per-chat model control state (model-picker writes via PUT; the
	// record is the source of truth, lifted here so the stats bar re-renders).
	// The dock's reserved tail height (DockOverlay reports it; the spacer at
	// the end of the transcript renders it). Lives here because the spacer is
	// inside the scroller while the dock overlays OUTSIDE it — two parents.
	// 208 ≈ gradient(96) + composer block(~112): the SSR/pre-hydration
	// guess so the static paint has a sane tail. The first layout effect
	// replaces it with the measured truth before paint.
	const [dockReserve, setDockReserve] = useState(208);
	const [dockExitFloor, setDockExitFloor] = useState(0);
	const transcriptColumnRef = useRef<HTMLDivElement>(null);
	const reportDockReserve = useCallback((height: number, exitFloor?: number) => {
		setDockReserve(height);
		if (exitFloor !== undefined) setDockExitFloor(floor => Math.max(floor, exitFloor));
	}, []);
	const reclaimDockExit = (!localStream && !turnInFlight) || status === "error";
	// Release without moving the viewport as soon as growth, scrolling, or
	// a resize makes it safe. At settle, only a learner actually at the
	// bottom should move with the remainder of an undersized reply's floor.
	useIsoLayoutEffect(() => {
		const column = transcriptColumnRef.current;
		const content = column?.parentElement;
		if (!dockExitFloor || !transcriptElement || !column || !content) return;
		const clearFloor = () => setDockExitFloor(0);
		let animation: Animation | undefined;
		const cancelReclaim = () => {
			if (!animation) return;
			animation.onfinish = null;
			animation.cancel();
			animation = undefined;
		};
		const bottomTolerance = 2; // The library targets scrollHeight - clientHeight - 1.
		const updateFloor = () => {
			const { scrollTop, scrollHeight, clientHeight } = transcriptElement;
			const viewportEnd = Math.ceil(scrollTop + clientHeight);
			const naturalHeight = column.getBoundingClientRect().height + dockReserve;
			// Use physical distance, not stick-to-bottom's near-bottom zone.
			const reading = reclaimDockExit && scrollHeight - viewportEnd > bottomTolerance;
			if (reading) {
				cancelReclaim();
				// The library can reattach on a shrink near the bottom. Keep it
				// from following our own floor adjustment over the reader's input.
				scrollContextRef.current?.stopScroll();
			}
			if (scrollTop <= 0 || naturalHeight >= viewportEnd) { clearFloor(); return; }
			if (!reclaimDockExit) return;
			if (reading) {
				// Leave a few pixels beyond the reader so trimming the floor
				// can't masquerade as the learner returning to the bottom.
				const retainedFloor = viewportEnd + bottomTolerance + 1;
				if (retainedFloor < dockExitFloor) setDockExitFloor(retainedFloor);
				return;
			}
			if (animation) return;
			if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) { clearFloor(); return; }
			animation = content.animate([
				{ minHeight: `${dockExitFloor}px` },
				{ minHeight: `${Math.max(clientHeight, naturalHeight)}px` },
			], { duration: 120, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", fill: "forwards" });
			animation.onfinish = clearFloor;
		};
		const observer = new ResizeObserver(updateFloor);
		observer.observe(column);
		observer.observe(transcriptElement);
		if (reclaimDockExit) observer.observe(content);
		transcriptElement.addEventListener("scroll", updateFloor, { passive: true });
		updateFloor();
		return () => {
			observer.disconnect();
			transcriptElement.removeEventListener("scroll", updateFloor);
			cancelReclaim();
		};
	}, [dockExitFloor, dockReserve, reclaimDockExit, transcriptElement]);
	const statsRequest = useRef<AbortController | null>(null);
	const syncTurns = useCallback(async () => {
		statsRequest.current?.abort();
		const request = new AbortController();
		statsRequest.current = request;
		try {
			const stats = await readStats(request.signal);
			if (!stats || request.signal.aborted) return;
			if (Array.isArray(stats.turns)) setTurns(stats.turns);
			setPricing(stats.pricing);
		} catch {
			// transient blip: stats stay on the last known figures
		} finally {
			if (statsRequest.current === request) statsRequest.current = null;
		}
	}, [readStats]);
	useEffect(() => {
		void syncTurns();
		return () => statsRequest.current?.abort();
	}, [syncTurns]);
	// After the learner's own turn ends the log has a fresh entry — and the
	// Post-turn settle (the SLIMMED watch — push-architecture S3,
	// 2026-10-02): our own stream just ended. Two instant LOCAL actions
	// only — the turns-only refetch lands the log entry while the server's
	// persist/endTurn lags by milliseconds, and the coverage ring re-reads
	// (this turn's messages just joined the uncovered mass). The ADOPTION
	// LOOP and the HANDOFF WATCH that lived here are RETIRED: a
	// server-initiated turn (the probe→teach handoff, a job wake, another
	// tab) is now ANNOUNCED on the events channel — the turn-started
	// subscription (below the jobs poll) attaches to it live. No polling
	// window can expire; the freeze class is gone.
	const prevStatusRef = useRef(status);
	useEffect(() => {
		const transitioned = prevStatusRef.current !== "ready" && status === "ready";
		// Every path (the old early-return skipped this on the transition
		// branch — the re-fire-on-dep-churn wart, fixed S3).
		prevStatusRef.current = status;
		if (!transitioned) return;
		// immediate: turns-only refetch — the stats bar updates even while
		// the server's persist/endTurn lags the client by milliseconds
		void syncTurns();
		// The coverage ring re-reads at turn settle too (extraction-UX
		// redesign, 2026-09-24); the ring's own running-poll handles runs.
		setCoverageTick((t) => t + 1);
		// CANONIZATION (fix B, the duplicate-previous-message bug, 2026-10-02):
		// turn-settled for OUR OWN turn arrives while the stream is still open
		// (endTurn emits from onFinish before the response terminates, so the
		// SSE frame reliably beats [DONE]) — the handler below cannot sync
		// there, it flags instead, and THIS flip consumes the flag: the record
		// reflects durable truth (a failed settlement retains its notice,
		// not its unsaved reply), so replacing the view absorbs the tail's
		// streamed c_-id copies into base under their server ids. Without
		// this the tail kept those copies forever and the next send's
		// steer-adoption window rendered them a second time. The wake handoff
		// cannot be missed by this sync: the wake fires only after the idle
		// gates + grace (≥750ms past this flip), so its turn-started event
		// lands at an idle, already-canonical view and attaches normally.
		if (settleAnnouncedRef.current) {
			settleAnnouncedRef.current = false;
			void syncFromServer();
		}
		// (The extraction-discovery nudges that lived here died at S5: the
		// pipeline announces every phase on the events channel.)
	}, [status, syncTurns, syncFromServer]);

	// A stream that died MID-FLIGHT (network): the runner decoupled the turn
	// from its view, so the server turn runs ON behind the error banner —
	// re-enter the in-flight watch (the 1500ms fallback poll adopts at
	// settle) instead of leaving the session blind until the next send's
	// 409 merge-retry heals it. One record check per error transition.
	const prevErrorStatusRef = useRef(status);
	useEffect(() => {
		const was = prevErrorStatusRef.current;
		prevErrorStatusRef.current = status;
		if (was === "error" || status !== "error") return;
		let cancelled = false;
		void (async () => {
			try {
				const record = await readRecord({ adoption: "none", isCurrent: () => !cancelled });
				if (!record) return;
				if (record.turnInFlight === true) setTurnInFlight(true);
				else void syncFromServer();
			} catch {
				/* transient — the banner stands; the next send's merge-retry heals */
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [status, readRecord, syncFromServer]);

	// ── Central job observability (contracts.ts "THE ASYNC PROTOCOL" §4) ──
	// ONE fetch of /api/jobs drives every job surface (transcript dispatch
	// cards, the sub-agents panel) and re-syncs the transcript exactly once
	// when a job settles. PUSH (architecture S4, 2026-10-02): the store
	// announces every job write on the events channel; the interval poll and
	// its pollMs/jobPartCount gating are RETIRED. The view fetches once on
	// mount, once per jobs-changed announcement (trailing-debounced — a
	// sub-agent run writes activity-line bursts; 250ms coalesces them at or
	// below the old 1s poll cadence), and once on channel resync.
	//
	// A settle no longer implies the record is complete: CONTINUATION
	// COALESCING flips the job done at claim time — while the learner's own
	// answer turn is still streaming (and a settle can race a second job's
	// wake turn). Syncing mid-turn would swap in a stale snapshot
	// mid-stream, which breaks the SDK's in-place continuation merge
	// (duplicate message ids). So: a settle during a busy turn defers the
	// sync; the next idle fetch adopts the finished record.
	const [jobs, setJobs] = useState<JobRecord[]>([]);
	const localStreamRef = useRef(false);
	localStreamRef.current = localStream;
	const jobStatusRef = useRef<Map<string, string>>(new Map());
	// A settle seen during a busy turn — the sync is owed, not dropped.
	const pendingSyncRef = useRef(false);
	// (The dispatch nudge effect that lived here — refreshActivity per new
	// dispatch tool part — died at S5: the store announces jobs-changed at
	// the dispatch write; the dock subscribes.)
	// First-fetch guard (the old first-tick guard): the initial read adopts
	// existing history (jobs recorded before mount) without nudging — a
	// nudge is only owed for a running job the feed hasn't seen THIS session.
	const firstFetchRef = useRef(true);
	// The trailing debounce for jobs-changed announcements (one timer), and
	// the ref the timer fires through (a stale closure must never fetch an
	// old chatId).
	const fetchDebounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const fetchJobsRef = useRef<() => void>(() => {});
	const fetchJobs = useCallback(async () => {
		try {
			const res = await fetch(`/api/jobs?chatId=${encodeURIComponent(chatId)}`);
			if (!res.ok) return;
			const data = (await res.json()) as { jobs?: JobRecord[]; turnInFlight?: boolean };
			const list = data.jobs ?? [];
			for (const j of list) {
				const prev = jobStatusRef.current.get(j.id);
				if (prev === "running" && j.status !== "running") {
					// A settle — the blob leaves the dock via the store's jobs-changed
					// announce at this very write (S5); this handler owns the RECORD.
					// The record is only guaranteed complete when no turn is in
					// flight — locally or server-side (a coalesced settle fires
					// mid-turn by design), so the FULL sync waits for idle.
					// Ground rule (2026-09-15): delivered content shows
					// immediately anyway — adopt append-only NOW; the idle
					// sync still settles the record properly.
					if (localStreamRef.current || data.turnInFlight === true) {
						pendingSyncRef.current = true;
						void adoptAppendOnly();
					} else {
						void syncFromServer();
					}
				}
				jobStatusRef.current.set(j.id, j.status);
			}
			firstFetchRef.current = false;
			if (
				pendingSyncRef.current &&
				!localStreamRef.current &&
				data.turnInFlight !== true
			) {
				pendingSyncRef.current = false;
				void syncFromServer();
			}
			setJobs(list);
			// (Wake-turn adoption that lived here — the turnInFlight attach
			// line — died at S3: turn-started on the events channel owns
			// discovery now. turnInFlight is STILL READ above: the settle
			// logic's idle check needs it.)
		} catch {
			/* transient fetch failure — the next jobs-changed announcement re-fetches */
		}
	}, [chatId, syncFromServer, adoptAppendOnly]);
	fetchJobsRef.current = () => void fetchJobs();
	// Mount + chat switch: the IMMEDIATE (non-debounced) initial read. The
	// firstFetch guard resets with the old rule — true only when this
	// session has never seen a job (a chat switch keeps the map: job ids
	// are unique per chat, and a newly-seen running job may still nudge).
	useEffect(() => {
		firstFetchRef.current = jobStatusRef.current.size === 0;
		void fetchJobs();
	}, [fetchJobs]); // identity changes exactly on chatId
	useServerEvent("jobs-changed", (p) => {
		if (p.chatId != null && p.chatId !== chatId) return; // ours or unattributed
		if (fetchDebounceRef.current) clearTimeout(fetchDebounceRef.current);
		fetchDebounceRef.current = setTimeout(() => {
			fetchDebounceRef.current = undefined;
			fetchJobsRef.current();
		}, 250);
	});
	// Reconnect catch-up: events missed while the channel was down.
	useServerResync(() => fetchJobsRef.current());
	useEffect(
		() => () => {
			if (fetchDebounceRef.current) clearTimeout(fetchDebounceRef.current);
		},
		[],
	);

	// ── Server-initiated turn discovery (push-architecture S3, 2026-10-02) ──
	// Every turn THIS chat runs is announced on the events channel — the
	// probe→teach handoff, a job wake, another tab's send, the
	// missed-on-mount case. This replaces the retired watch loop and the
	// 1500ms fallback record poll: discovery is no longer a polling window
	// that can expire. Handlers read REFS, not closure state — events fire
	// between renders, and a ref holds the live value at event time.
	const statusRef = useRef(status);
	statusRef.current = status;
	/** Fix B (2026-10-02): turn-settled arrived for OUR OWN turn — the
	 * record is durable (endTurn fires only after persistTurn); the ready
	 * flip consumes this flag to canonize the view onto the record. See the
	 * settle effect and the turn-settled handler below. */
	const settleAnnouncedRef = useRef(false);
	useServerEvent("turn-started", (p) => {
		// Known non-issue: beginTurn emits before registerTurn in the same
		// synchronous request flow; a GET /stream inside that sub-ms window
		// gets a settled response — unwinnable by a network round-trip,
		// self-healing via the eventual turn-settled. Do not engineer around.
		if (p.chatId !== chatId) return;
		if (localStreamRef.current) return; // our OWN turn — the 409-race guard
		if (turnInFlightRef.current) return; // already attached
		attachToRunningTurn();
	});
	useServerEvent("turn-settled", (p) => {
		if (p.chatId !== chatId) return;
		if (localStreamRef.current) {
			// Our own [DONE] path owns the BUSY settle — but not a no-op (fix B,
			// 2026-10-02): the event is the record-durable guarantee (endTurn
			// fires only after persistTurn), and it reliably beats [DONE] here
			// (endTurn emits from onFinish before the response terminates). Flag
			// it; the ready flip consumes the flag and canonizes the view onto
			// the record. (If [DONE] somehow won this race instead, this branch
			// didn't run and the fully-idle branch below already synced.)
			settleAnnouncedRef.current = true;
			return;
		}
		if (turnInFlightRef.current) {
			// The attached stream's terminal frame owns the normal settle —
			// syncing HERE would swap a stale snapshot mid-stream (the
			// continuation-coalescing law, see the jobs poll above). Only
			// the error case heals: the attached stream died, and the settle
			// says persistTurn has made the record durable truth.
			if (statusRef.current === "error") {
				setTurnInFlight(false);
				clearError();
				void syncFromServer();
			}
			return;
		}
		// Fully idle — a turn we never saw (every window missed): adopt now.
		void syncFromServer();
	});
	useServerEvent("compaction-changed", (p) => {
		// The settle-kick's background summary: while it runs, sends gate
		// (the next turn's server-side ensureCompacted awaits it anyway —
		// this only keeps the affordance honest). On finish, record-changed
		// (emitted by the compaction write itself) carries the marker in.
		if (p.chatId !== chatId) return;
		setCompacting(p.running);
	});
	useServerEvent("record-changed", (p) => {
		// The silent dismissal write (A2, 2026-10-03): no turn ever ran, so
		// only the record moved. Other tabs and post-error windows adopt;
		// our OWN dismissal already rendered its optimistic append — syncing
		// here too is harmless (the adoption law swaps local ids for the
		// server's). Busy states ignore it: a running turn owns the view,
		// and the write is 409-guarded against exactly that anyway.
		if (p.chatId !== chatId) return;
		if (localStreamRef.current || turnInFlightRef.current) return;
		void syncFromServer();
	});

	const onSend = () => {
		if (!isInteractionScopeEligible(sessionFindScopeRef.current, controller) || submissionRunner.occupied) return;
		if (openingDraftRef.current !== null) {
			deliverOpeningPrompt(textRef.current.trim(), { captureNative: true, imageDraft: composerImageDraft, captureImages: composerClipboard.capture });
			return;
		}
		void prepareText(undefined, undefined, undefined, composerClipboard.capture);
	};

	/* STEER VS SEND (owner arc 2026-10-03): a send while a turn runs steers
	 * it — the quiet queue + the live agent's steering rail; the turn's own
	 * stream lands the card when pi drains it. The branch is BUSY, not
	 * turnInFlight: the own-stream case CLEARS turnInFlight (the local
	 * dedup, chat.tsx ~370), so branching there swallowed Enter entirely
	 * during our own turn (owner live report, fixed same day). busy covers
	 * own stream AND foreign/wake turns — both have a live agent by the
	 * time the send's POST resolved, so the steer lands. Idle takes the
	 * plain send; a raced settle 409s and falls back to exactly that. */

	const readViewInput = (): PluginSessionViewInput => {
		const expected = pendingPlugin?.occurrence ?? unreadablePlugin?.occurrence
			?? (pending ? { messageId: pending.messageId, contentIndex: pending.contentIndex, toolCallId: pending.toolCallId, toolName: pending.tool } : undefined) ?? activeProblemOccurrence;
		if (!expected && !unreadablePlugin) return textTarget()!;
		const current = inputViewReader.current?.();
		const occurrence = current?.type === "answer" || current?.type === "plugin-question-answer" ? current.question.occurrence
			: current?.type === "thinking" || current?.type === "plugin-problem-submission" ? current.problem.occurrence : current?.type === "unavailable" ? current.occurrence : undefined;
		if (current && current.type !== "text" && expected && occurrence && pluginQuestionOccurrenceKey(expected) === pluginQuestionOccurrenceKey(occurrence)) return current;
		return { type: "unavailable", ...(expected ? { occurrence: expected } : {}), expanded: false, revealed: false };
	};
	const actionContext = () => surfaceTarget ? createPluginSessionActionContext({ placement: "top-bar", surface: "session", sessionId: chatId, kind: kind === "practice" ? "practice" : "teaching", surfaceTarget }, () => {
		if (!submissionMounted.current || submissionLive.current.surfaceTarget !== surfaceTarget) throw new Error("This session view is no longer active.");
		return {
			sessionId: chatId, kind: kind === "practice" ? "practice" : "teaching", title: titleText,
			messages: nativeMessages, transcript: messages, status, reconciliation, busy, compacting,
			phase: kind === "practice" ? "practice" : phases.at(-1) ?? "probe", contextTokens,
			queuedSteers: visibleQueuedSteers(steerQueue, nativeMessages), composer: { text: textRef.current },
			input: readViewInput(),
		};
	}) : undefined;
	const captureActionContext = () => {
		if (!submissionMounted.current || !surfaceTarget || !findSurfaceBoundary(surfaceTarget)) return;
		const captured = actionContext();
		if (captured) void captured.view; // Detach once at invocation, not after plugin awaits.
		return captured;
	};

	panelContextReader.current = captureActionContext;
	usePluginShortcutPage(`/chat/${encodeURIComponent(chatId)}`, captureActionContext);

	const renderAssistantParts = (m: LhViewMessage, mi: number) => {
		const entries = sideEntries.get(m.id);
		// A phase flip within the group replaces that step's plain hairline.
		const teach = mi > 0 && phases[mi] === "teach" && phases[mi - 1] !== "teach" ? teachStepIndex(m.parts) : -1;
		const rendered = (node: ReactNode, display: TranscriptPartDisplay = "visible") => ({ node, display });
		const parts = m.parts.map((part, pi) => {
			if (part.pluginProblem) return rendered(<ProblemCard key={pi} part={{ ...part, state: part.state ?? "input-available", toolCallId: part.toolCallId ?? "" }} />);
			if (part.pluginQuestion) {
				const shownInDock = part.pluginQuestion.status === "posed" && part.pluginQuestion.snapshot.questionId === pendingPlugin?.questionId;
				return rendered(<PluginQuestionPart key={pi} part={part} chatId={chatId} shownInDock={shownInDock} />,
					pluginQuestionTranscript(part, shownInDock).kind === "hidden" ? "plain-tool" : "visible");
			}
			const streamingMarkdown = part.id !== undefined && part.id === activeMarkdownPartId;
			// This quiet retry line is the failed tool's trace, not a new block.
			if (part.state === "output-error" && part.type.startsWith("tool-") && part.errorText !== "Operation aborted") {
				return rendered(<SystemLine key={`retry-${pi}`} testId="tool-retry">Retrying…</SystemLine>, "plain-tool");
			}
			switch (part.type) {
				case "text": {
					const sourceId = textPartMessageId(part.id);
					const jumpId = sourceTextJumpId(part, sourceTextParts);
					return rendered(
						<div key={part.id || pi} id={jumpId ? messageAnchorId(jumpId) : undefined} data-source-message-id={sourceId ?? undefined} className="lh-source-passage">
							<MessageResponse streaming={streamingMarkdown}>{part.text}</MessageResponse>
						</div>, part.text?.trim() ? "visible" : "plain-tool",
					);
				}
				case "reasoning":
					// The empty Thinking indicator should not split a plain tool run
					// before the first tool arrives. Real thinking still breaks it.
					return rendered(
						<Reasoning key={pi} isStreaming={streamingMarkdown} className="mb-2">
							<ReasoningTrigger />
							<ReasoningContent>{part.text ?? ""}</ReasoningContent>
						</Reasoning>, part.text?.trim() ? "visible" : "plain-tool",
					);
				case "step-start":
					return rendered(null, teach === pi ? "teach" : entries?.get(pi) ? "side-entry" : "step");
				case "data-plan-block":
					// A frozen snapshot — rendered as carried, never re-derived.
					return rendered(<PlanBlock key={pi} data={part.data as PlanBlockData} onOpen={() => setPlanOpen(true)} />);
				case "tool-quiz":
				case "tool-probe":
				case "tool-ask_user_question":
				case "tool-explain":
				case "tool-recall": {
					const malformed = !busy && malformedQuestions.find(call => call.messageId === part.sourceMessageId && call.contentIndex === part.sourceContentIndex && call.toolCallId === part.toolCallId);
					if (malformed) return rendered(<MalformedQuestion key={pi} disabled={!!pending || compacting}
						reason={pending ? "Answer or discard the remaining question first." : undefined}
						onRetry={() => {
							draftRef.current = null;
							void send({ type: "retry-question", messageId: malformed.messageId, contentIndex: malformed.contentIndex, toolCallId: malformed.toolCallId });
						}} />);
					// Pending/streaming questions live in the dock; answered ones
					// render as graded records unless closed-book exam mode is active.
					if (part.state === "output-available") {
						if (examShieldActive) {
							const ans = part.output as QuestionAnswerData | undefined;
							return rendered(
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
								</div>,
							);
						}
						return rendered(<AnsweredCard key={pi} answer={part.output as QuestionAnswerData} input={part.input} toolCallId={part.toolCallId} />);
					}
					return rendered(null, "plain-tool");
				}
				default:
					if (part.type === "tool-promote_session_candidates") {
						const rawCandidates = (part.input as { candidates?: unknown } | undefined)?.candidates;
						const count = Array.isArray(rawCandidates) ? rawCandidates.length : 0;
						return rendered(
							<SystemLine key={pi} testId="sidecar-candidates-proposed">
								Proposed {count || "candidate"} concept(s) below for confirmation.
							</SystemLine>,
						);
					}
					if (part.type === "tool-conclude" && examShieldActive) {
						return rendered(
							<div
								key={pi}
								data-testid="exam-recorded-conclude"
								className="my-1 rounded-card border bg-card p-4 text-sm text-muted-foreground"
							>
								Solution recorded — verdict, R0–R5 rung metadata, and model solution will be revealed after exam submission.
							</div>,
						);
					}
					if (part.type.startsWith("tool-")) return rendered(<ToolPartRenderer key={pi} part={part} />, transcriptToolDisplay(part, pluginSnapshot.toolRenderers, jobs));
					return rendered(null, "plain-tool");
			}
		});
		const liveTail = status === "streaming" && mi === messages.length - 1;
		const dividers = transcriptStepDividers(parts.map(({ display }) => display), liveTail);
		return parts.map(({ node }, pi) => {
			const part = m.parts[pi]!;
			if (part.type !== "step-start") return node;
			return <Fragment key={`step-${pi}`}>
				{part.sourceMessageId && !sourceTextParts.has(part.sourceMessageId) && <span id={messageAnchorId(part.sourceMessageId)} />}
				{renderSideEntry(entries?.get(pi))}
				{teach === pi ? <PhaseDivider phase="teach" /> : dividers.has(pi) ? <Separator className="my-3" /> : null}
			</Fragment>;
		});
	};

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
		malformedQuestions.length === 0 &&
		latestUserMessageId !== null &&
		hasRecoverableSkippedAnswerText(nativeMessages);

	return (
		<ChatActionsContext.Provider
			value={{
				chatId,
				syncFromServer,
				sendText: (t: string) => { void prepareText(t); },
				openSetup: () => setSetupOpen(true),
			}}
		>
		<SessionMermaidContext.Provider
			value={{
				openMermaid: setMermaidFocus,
				openFigure: (svg, inverted) => setFigureFocus({ svg, inverted }),
				openImage: image => setFigureFocus({ image }),
			}}
		>
		<JobsContext.Provider value={jobs}>
		<CitationActionsContext.Provider value={citationActions}>
		{/* The session surface: the transcript column (header + scroller) and
		    the plan-tree panel as full-height SIBLINGS — the panel spans top to
		    bottom exactly like the left sidebar, and the header (name + phase
		    chip) spans from the left sidebar's edge to the panel's edge. The
		    dock overlays the column bottom (outside the scroller); a spacer in
		    the transcript reserves its height. data-session-surface scopes the
		    session's reading rules (keep inline code/math whole when they fit, globals.css). */}
		<div
			ref={pageFrameRef}
			data-page-frame=""
			data-session-surface=""
			className={cn(
				"flex h-dvh min-w-0 transition-colors",
				examActive &&
					"border-t-2 border-t-warning shadow-[inset_0_1px_0_0_color-mix(in_oklab,var(--lh-warning)_45%,transparent)]",
			)}
		>
			<div className="flex min-w-0 flex-1 flex-col">
				{/* The top bar is its own block (owner, top-fade round 4): in flow
				    above the scroller on the plain page background — no gradient. Its
				    bottom outline (border-b border-border) matches the one that
				    separates the left sidebar — same width, same color (owner, r5).
				    h-15 (60px), not py-2: the toggle (a size-9 icon button) renders
				    only while the sidebar is CLOSED — an auto-height row would
				    collapse when it disappears and slide the title + chip up.
				    60px is an ALIGNMENT, not just a size: it equals the sidebar's
				    LH wordmark band, so the header's border-b continues that
				    band's bottom edge as one line across the app (owner, round 6). */}
				<SessionHeader
					chatId={chatId}
					renaming={renaming}
					titleDraft={titleDraft}
					setTitleDraft={setTitleDraft}
					titleInputRef={titleInputRef}
					titleText={titleText}
					setRenaming={setRenaming}
					commitRename={(next) => void commitRename(next)}
					controller={controller}
					kind={kind}
					sidecarKind={sidecarKind}
					planTree={planTree}
					planOpen={planOpen}
					setPlanOpen={setPlanOpen}
					coverageTick={coverageTick}
					phases={phases}
					studioOpen={studioOpen}
					setStudioOpen={setStudioOpen}
					effectiveStudioTab={effectiveStudioTab}
					setStudioTab={setStudioTab}
					examActive={examActive}
					handleToggleExam={handleToggleExam}
					codeDefenseContext={codeDefenseContext}
					diffOpen={diffOpen}
					setDiffOpen={setDiffOpen}
					setDiffUserToggled={setDiffUserToggled}
					studioHasIndicator={studioHasIndicator}
					actionContext={actionContext}
					captureActionContext={captureActionContext}
					refreshPluginActions={refreshPluginActions}
					completedAt={completedAt}
					canSkipProbe={(!kind || kind === "teach") && !sidecarKind && phases.at(-1) === "probe" && !completedAt}
					skippingProbe={skippingProbe}
					onSkipProbe={() => void handleSkipProbe()}
					teachingPace={effectiveTeachingPace}
					scopeLabel={scopeLabel}
					scopeRestricted={scopeRestricted}
					scopeRestrictedReason={scopeRestrictedReason}
					onChangePace={(pace) => void handleChangePace(pace)}
					canFinish={messages.length > 0 && !completedAt}
					busy={busy}
					onOpenFinish={() => setFinishOpen(true)}
					onReopen={() => void handleReopen()}
					companionReveal={<RightPanelRevealButton target={surfaceTarget} />}
				/>

				<ExamSimulationBar
					active={examActive}
					submitted={examSubmitted}
					durationMinutes={examDurationMinutes}
					startedAtMs={examStartedAtMs}
					itemTimings={examTimings}
					onDurationChange={setExamDurationMinutes}
					onToggleActive={handleToggleExam}
					onSubmitExam={handleSubmitExam}
					onResetExam={handleResetExam}
				/>

				<SessionFind scopeRef={sessionFindScopeRef} scrollContextRef={scrollContextRef} />
				<div ref={sessionFindScopeRef} data-page-main-body="" className="relative flex min-h-0 flex-1">
				<SessionResumeCue
					target={resumeTarget}
					scopeRef={sessionFindScopeRef}
					scrollElement={transcriptElement}
					scrollContextRef={scrollContextRef}
				/>
				{codeDefenseContext && diffOpen && (
					<CodeDefenseDiffPane
						context={codeDefenseContext}
						mobileOpen={diffUserToggled}
						onClose={() => {
							setDiffOpen(false);
							setDiffUserToggled(false);
						}}
					/>
				)}
				<Conversation className="h-full min-w-0 flex-1" initial="instant" contextRef={scrollContextRef}>
					<SessionMessageNavigation />
					<TranscriptElementReporter onElement={setTranscriptElement} />
					<TranscriptStream
						completed={Boolean(completedAt)}
						sessionId={chatId}
						singleTargetId={!scopeRestricted && learningContext?.targetNodeIds?.length === 1 ? learningContext.targetNodeIds[0] : undefined}
						keyConditions={examShieldActive || scopeRestricted ? undefined : resolvedKeyConditions}
						exitFloor={dockExitFloor}
						columnRef={transcriptColumnRef}
						className={COLUMN}
						examShieldActive={examShieldActive}
						empty={messages.length === 0 && !busy}
						tail={(
							<div aria-hidden data-testid="dock-spacer" style={{ height: dockReserve }} />
						)}
					>
						{messages.map((m, mi) =>
							m.role === "user" && isSubagentSteer(m) ? (
								// Sub-agent delivery (wake-pipeline steer): NO message bubble — the
								// artifact card sits in the transcript column directly, full width
								// and centered like the teacher's artifacts (contracts.ts "THE ASYNC
								// PROTOCOL" §4). Key fallback: legacy transcripts (pre id-hygiene)
								// can still hold empty ids — the index keeps keys unique for them.
								<SubagentSteerCard key={m.id || `m-${mi}`} message={m} />
							) : m.role === "user" && m.parts.some((p) => p.type === "data-probe-handoff") ? (
							// The probe→teach handoff wake (custom-message scheme): the
							// PLANNING DIVIDER IS the seam (owner ruling 2026-09-26 — it
							// replaced the "Preparing your plan…" system line; the marker
							// renders in the right spot by record construction, so the old
							// fold-based divider — which floated to the transcript top once
							// Wave D grouping merged the whole probe into one giant
							// assistant group — is gone). Never a user bubble: the wake is
							// scaffolding; the model-facing instruction lives in the adapter.
							<PhaseDivider key={m.id || `m-${mi}`} phase="plan" />
						) : m.role === "user" && m.parts.length > 0 && m.parts.every((p) => p.type.startsWith("data-")) ? (
							// Marker cards (custom messages, 2026-10-04): user-side
							// scaffolding — the graph-context pick, the practice
							// thinking trace — render as cards in the transcript
							// column directly, NO chat bubble (the subagent-steer
							// precedent). The user branch below renders text only;
							// without this hoist a data-only message read as an
							// EMPTY bubble (owner report, 2026-10-04).
							<Fragment key={m.id || `m-${mi}`}>
								{m.parts.map((part, pi) => {
									switch (part.type) {
										case "data-graph-context":
											return <GraphContextCard key={pi} data={part.data as GraphContextData} />;
										case "data-compaction":
											return <CompactionMomentDivider key={pi} data={part.data as CompactionDividerData} />;
										case "data-compaction-cut":
											return <CompactionCutDivider key={pi} data={part.data as CompactionDividerData} />;
										case "data-plugin-problem-submission": {
											const submitted = readPluginProblemSubmission(part.data);
											return <PluginProblemSubmitted key={pi} data={part.data} snapshot={submitted ? pluginProblemById(nativeMessages, submitted.problemId) : null} chatId={chatId} />;
										}
										case "data-practice-thinking":
											return <ThinkingCard key={pi} data={part.data as PracticeThinkingData} />;
										case "data-practice-next":
											// The learner's move-on signal (owner round 16): a compact
											// centered mono-caps line — chrome, the dismissal register.
											return (
												<div
													key={pi}
													data-testid="practice-next-line"
													className="my-4 flex items-center justify-center gap-1.5 font-ui text-xs font-medium text-ink-tertiary"
												>
													<ArrowRightIcon className="size-3" />
													Next problem
												</div>
											);
										default:
											return null;
									}
								})}
							</Fragment>
						) : (
								<Fragment key={m.id || `m-${mi}`}>
								{/* THE INFERRED TEACH SEAM (owner ruling 2026-09-26, the verdict
								death): teaching begins where the FIRST nodeId-tagged quiz is
								posed — the fold (phaseTimeline, the same derivation the phase chip
								reads) flips to teach exactly AT this assistant group. STEP-LEVEL
								since owner round 8 (2026-10-05 — the stacked-dividers bug): the
								plan presentation often lives in the SAME message, an earlier
								provider step than the quiz call, and the old message-level seam
								drew this divider before the plan too (Planning and Teaching
								stacked back-to-back, nothing between). teachStepIndex finds the
								step boundary governing the flip call: -1 = the message's first
								step → prepend before the whole block (this branch); a later
								index → the divider renders AT that part boundary in the loop
								below (replacing the plain step hairline — a labeled phase rule
								supersedes it). The boundary check (this index flips, the
								previous didn't) still guarantees exactly ONE divider per session.
								PREPENDED, never a replacement branch: the teach group is a real
								message with content — a replacement ternary swallowed the entire
								first lesson block (the Lacan session, 2026-09-27). */}
								{m.role === "assistant" &&
								mi > 0 &&
								phases[mi] === "teach" &&
								phases[mi - 1] !== "teach" &&
								teachStepIndex(m.parts) === -1 ? (
									<PhaseDivider key={`teach-${m.id || `m-${mi}`}`} phase="teach" />
								) : null}
								{m.role === "user" ? (
									/* THE LEARNER BUBBLE (design system v2): soft,
									    right-aligned, 75% max — the learner's voice is
									    answered content, not a quoted document. No rail,
									    no uppercase label; the wrap is the authorship mark.
									    Learner text stays plain (no LaTeX pipeline). */
									<div
										data-testid="user-message" data-learner-passage="" data-transcript-row=""
										data-older-transcript-row={mi < newestTurnFrom ? "" : undefined}
									>
										<UserTurn
											text={m.parts.filter((p) => p.type === "text").map((p) => p.text).join("\n")}
											images={m.parts.filter((part) => part.type === "image").map(part => ({ type: "image" as const, data: part.data as string, mimeType: part.mimeType as string }))}
										/>
									</div>
								) : (
								<Message from="assistant" className="max-w-full" data-transcript-row="" data-older-transcript-row={mi < newestTurnFrom ? "" : undefined}>
								<MessageContent className="w-full">
										{renderAssistantParts(m, mi)}
									</MessageContent>
									{m.role === "assistant" && renderSideEntry(sideEntries.get(m.id)?.get(m.parts.length))}
								</Message>
								)}
							</Fragment>
						))}

						{/* THE placeholder, ACTION-gated (owner, optimistic round
						    3, 2026-10-02): spinner + shimmered Thinking… from the
						    instant of any action that produces tokens — send,
						    answer, session start, reattach (status flips to
						    submitted SYNCHRONOUSLY with the action) — until the
						    turn's first APPLIED event, where the stream takes over
						    with the same look: an arrived-but-empty message renders
						    the thinking ROW (view.ts projects one empty reasoning
						    part), so submitted ⟺ placeholder and streaming ⟺ a
						    rendered row, mutually exclusive by construction.
						    Protocol events (agent_start) apply nothing and release
						    nothing — the placeholder covers the whole
						    provider-connect gap. Optional plugin grading/processing
						    uses EVALUATING… until its POST acknowledges; this changes
						    only the wording, never the action or stream gates.
						    turnInFlight: the same state
						    entered by external discovery (wake) / the poll
						    fallback. Never collapsible itself. */}
						{/* Compaction (owner round 15): the same register as the
					    thinking placeholder — a visible session-wide state while
					    the summarizer holds the model gate. Mutually exclusive with
					    the THINKING placeholder by construction (the gate sits
					    BEFORE beginTurn; the settle kick runs after endTurn). */}
						{compacting && (
							<span className="flex items-center gap-2 font-ui text-xs font-medium text-ink-secondary">
								<BrailleSpinner label="Compacting context" />
								<Shimmer duration={1}>Compacting context…</Shimmer>
							</span>
						)}
						{(status === "submitted" || turnInFlight) && (
							<PendingTurnIndicator evaluating={evaluating} />
						)}
						{openingError && <p role="alert" className="text-sm text-destructive">{openingError}</p>}
						{error && (
							<div className="flex items-center justify-between gap-3 rounded-card border border-danger-border bg-danger-subtle px-3 py-2 text-sm">
								<span>Something went wrong: {error.message}</span>
								{retryable && (
									<Button variant="outline" size="xs" data-testid="retry-failed-turn" onClick={retryFailedTurn}>
										Retry
									</Button>
								)}
							</div>
						)}
						{sidecarKind &&
							sidecarCandidates.length > 0 &&
							!busy &&
							!(studioOpen && effectiveStudioTab === "promote") && (
							<SidecarPromoteCard
								chatId={chatId}
								sessionKind={sidecarKind}
								candidates={sidecarCandidates}
								onPromote={handleSidecarPromote}
								onKeepAsRecord={handleSidecarKeepAsRecord}
							/>
						)}
						{(kind === "free_explore" || kind === "code_defense") &&
							sidecarCandidates.length === 0 &&
							messages.length > 0 &&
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
											void send({
												type: "text",
												text: "Wrap up this session and call promote_session_candidates with 1-3 key concepts for my review.",
											})
										}
									>
										Finish &amp; Review Candidates
									</Button>
								</div>
							)}
						{canRecoverSkippedAnswer && (
							<RecoverSkippedAnswer
								key={`${chatId}:${latestUserMessageId}`}
								chatId={chatId}
							/>
						)}
						{completedAt && (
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
										<Button type="button" variant="outline" size="xs" onClick={() => router.push("/")}>
											Back to Today
										</Button>
										<Button type="button" variant="outline" size="xs" data-testid="banner-reopen-btn" onClick={() => void handleReopen()}>
											Reopen
										</Button>
									</div>
								</div>
								{completionNotice && (completionNotice.settledNodeIds.length > 0 || completionNotice.extractionStarted) && (
									<p className="text-xs text-ink-tertiary">
										{completionNotice.settledNodeIds.length > 0
											? `${completionNotice.settledNodeIds.length} concept${completionNotice.settledNodeIds.length === 1 ? "" : "s"} settled into your learning progress.`
											: ""}
										{completionNotice.settledNodeIds.length > 0 && completionNotice.extractionStarted ? " " : ""}
										{completionNotice.extractionStarted ? "The session's last stretch is being extracted into your map." : ""}
									</p>
								)}
								<p className="text-xs text-ink-tertiary">
									Send a new message to keep going — the session reopens automatically.
								</p>
							</div>
						)}
					</TranscriptStream>
				{/* The dock: an overlay sibling of the scroller (the
				    use-stick-to-bottom pattern). The scroll-down button lives
				    INSIDE the overlay now (owner refinement round, 2026-09-24):
				    anchored to the dock block's top edge, so it rides every
				    height morph (typing, a question growing the band, the
				    fold) and NEVER overlaps the composer. */}
				<DockOverlay
					statsPortalHostRef={sessionFindScopeRef}
					viewReader={inputViewReader}
					viewTargets={surfaceTarget ? { text: textTarget()!, answer: builtinTarget, thinking: thinkingTarget(), pluginQuestion: pluginQuestionTarget(), pluginProblem: pluginProblemTarget() } : undefined}
					pending={pending}
					onPrepareBuiltin={prepareBuiltin}
					answerImageDraft={pending ? questionImageDraft(pending.key) : undefined}
					practiceDraftKey={activeProblemOccurrence ? nativeSubmissionDraftKey(nativeMessages, activeProblemOccurrence) : undefined}
					onBuiltinPendingInput={question => { const target = builtinTarget(question); return !!target && !!pluginManager?.hasPendingSubmissionInput(target); }}
					onPrepareThinking={prepareThinking}
					pendingThinkingInput={pendingThinkingInput}
					onPreparePluginQuestion={preparePluginQuestion}
					preparing={submissionRunner.occupied}
					preparationStatus={<>
						{preparationError && <p role="alert" className="px-4 py-2 text-sm text-destructive">{preparationError}</p>}
					</>}
					pluginQuestion={pendingPlugin}
					pluginDraft={pendingPlugin ? pluginQuestionDraft(pendingPlugin) : undefined}
					pluginAvailable={!!pendingPlugin && pluginQuestionAvailability?.questionId === pendingPlugin.questionId && pluginQuestionAvailability.status === "available"}
					pluginReady={!busy && !compacting && reconciliation === "ready"}
					onPluginMicAvailable={setPluginMicAvailable}
					onPluginSend={send}
					onPluginDismiss={() => pendingPlugin ? dismissPluginQuestion(pendingPlugin.occurrence, pendingPlugin.questionId) : unreadablePlugin ? dismissPluginQuestion(unreadablePlugin.occurrence, unreadablePlugin.annotation.status === "unreadable" ? unreadablePlugin.annotation.identity?.questionId : undefined) : Promise.resolve()}
					unreadablePlugin={!!unreadablePlugin}
					unavailableOccurrence={unreadablePlugin?.occurrence}
					reconciliation={reconciliation}
					onRetrySync={() => { void reconcile(); }}
					initialQuestionDraft={pending ? questionDraft(pending.key)?.form : undefined}
					onSaveQuestionDraft={(form) => { if (pending) saveQuestionDraft(pending.key, { form }); }}
					workingRef={workingRef}
					practice={activeProblem}
					pluginPractice={activeProblem?.pluginProblem && activeProblemOccurrence ? {
						snapshot: activeProblem.pluginProblem, occurrence: activeProblemOccurrence, chatId, draft: pluginProblemDraft(activeProblem.pluginProblem),
						available: pluginProblemAvailability?.problemId === activeProblem.pluginProblem.problemId && pluginProblemAvailability.status === "available",
						ready: !busy && !compacting && reconciliation === "ready", reconciliation: activeProblemOf(canonicalMessages)?.pluginProblem?.problemId === activeProblem.pluginProblem.problemId ? reconciliation : "syncing",
						prepareSubmission: preparePluginProblem, send, preparing: submissionRunner.occupied, compactionRunning: compacting, onEscape: dictation.cancel,
					} : undefined}
					compactionRunning={compacting}
					examShieldActive={examShieldActive}
					onSubmitThinking={submitThinking}
					onSkipQuestion={skipPendingQuestion}
					onSkipProblem={skipActiveProblem}
					practiceTimer={practiceTimer.view}
					chatId={chatId}
					onModelChange={recordSelectedModel}
					plan={
						hasPlan && !(studioOpen && effectiveStudioTab === "plan") ? (
							<PlanMarginalia messages={messages} completed={Boolean(completedAt)} />
						) : undefined
					}
					onOpenPlan={() => setPlanOpen(true)}
					requiresReveal={requiresReveal}
					readingThinking={readingThinkingSeed.value}
					readingThinkingRevision={readingThinkingSeed.revision}
					onReadingThinking={(value) => { applyReadingThinking(value); if (pendingPlugin) pluginQuestionDraft(pendingPlugin).readingThinking = value; }}
					phase={phases.at(-1) ?? "probe"}
					turns={turns}
					contextTokens={contextTokens}
					cliContextWindow={cliContextWindowOf(nativeMessages)}
					pricing={pricing}
					onReserve={reportDockReserve}
					dictationSlot={<DictationBar dictation={dictation} disabled={pluginOwnsDock && !pluginMicAvailable} />}
					dictationCancel={dictation.cancel}
					queuedSteers={visibleQueuedSteers(steerQueue, nativeMessages)}
					setupCta={
						zeroKeys ? (
							<ZeroKeysPill onOpen={() => setSetupOpen(true)} />
						) : (
							!configured && (
								<div className="pointer-events-auto mb-2 flex justify-center">
									<button
										type="button"
										data-testid="setup-cta"
										onClick={() => setSetupOpen(true)}
										className="rounded-control border border-border bg-card px-3 py-1.5 font-ui text-xs text-foreground transition-colors hover:border-muted-foreground/50 hover:bg-accent cursor-pointer"
									>
										Set up your models
									</button>
								</div>
							)
						)
					}
					composer={
						<>
							{skippedProblemUndo && !activeProblem && !pending && !pluginOwnsDock && (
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
										disabled={undoingSkippedProblem}
										onClick={() => void undoSkipProblem()}
									>
										{undoingSkippedProblem ? "Undoing…" : "Undo"}
									</Button>
								</div>
							)}
							<ChatSessionComposer
								// Stop aborts ANY in-flight turn (stream-reattach wave): the
								// square renders while a reattached/wake turn runs too — the
								// abort channel kills it server-side; stop() alone would
								// only detach our view.
								busy={busy}
								value={textRef.current}
								pendingInput={pendingTextInput}
								clipboard={composerClipboard}
								revision={composerDraftRevision}
								onChange={recordComposerText}
								inputRef={composerInputRef}
								onSend={onSend}
								onStop={abortInFlightTurn}
								sendAllowed={sendAllowed}
								dictationActive={dictation.active}
								onEscape={dictation.active ? dictation.cancel : undefined}
								// The pause affordance (owner round 16): the placeholder
								// IS the hint — empty state, exactly where Enter-on-empty
								// applies.
								nextProblem={nextReady}
								onNext={sendNext}
								placeholder={nextReady ? "Ask anything, or press Enter for the next one." : undefined}
							/>
						</>
					}
					onSubmitAnswer={(output) => {
						if (!pending) return;
						// THE ANSWER IS THE QUESTION CALL'S TOOL RESULT (fork 1, owner
						// 2026-09-26): one input event, one turn — the hook appends
						// the optimistic graded result (the AnsweredCard shows at
						// once) and the server's write-ahead persists it before the
						// turn; the teacher's reaction streams below it. Dismissals
						// ride the same callback (QuestionAnswerData.dismissed). The
						// reading-thinking draft rides along (owner 2026-10-03) — the
						// check answer is its only carrier.
						saveQuestionDraft(pending.key, { readingThinking: readingThinkingRef.current });
						const reading = readingThinkingRef.current.trim() || undefined;
						// The pending-id effect clears this only when the question
						// actually leaves. An offline preflight keeps the draft visible.
						const send = () => submitAnswer(pending.tool, pending.toolCallId, reading ? { ...output, readingThinking: reading } : output, pending.key);
						// Never wait for the helper. The server atomically appends new
						// raw side updates with this main answer.
						send();
					}}
				/>
				</Conversation>

				{sideThread.state?.mode === "popover" && (
					<SideThreadPopover
						state={sideThread.state}
						chatId={chatId}
						draft={sideThread.draftFor(sideThread.state.threadId)}
						readDraft={sideThread.draftFor.bind(null, sideThread.state.threadId)}
						dictation={sideDictationFor(sideThread.state.threadId)}
						onDraftChange={sideThread.saveDraft.bind(null, sideThread.state.threadId)}
						composer={sideComposer}
						dockAnchor={sideDockAnchor}
						onAsk={(text, retry) => sideThread.ask(text, retry, sideThread.state!.threadId)}
						onStop={sideThread.stop}
						onExpand={expandSideThread}
						onFloat={floatSideThread}
						onClose={closeSideThread}
						onCurrentStep={goToCurrentSideStep}
					/>
				)}

				<SessionStudioPanel
					open={studioOpen}
					activeTab={effectiveStudioTab}
					onTabChange={setStudioTab}
					onClose={() => setStudioOpen(false)}
					chatId={chatId}
					sessionKind={kind}
					sidecarKind={sidecarKind}
					planTree={planTree}
					messages={messages}
					onOpenPlan={() => setPlanOpen(true)}
					readingDefaultNodeIds={readingDefaultNodeIds}
					sidecarCandidates={sidecarCandidates}
					onPromote={handleSidecarPromote}
					onKeepAsRecord={handleSidecarKeepAsRecord}
					completed={Boolean(completedAt)}
				/>

				{/* The session-scoped focuses (chrome-melt wave, 2026-09-19): mounted
				    INSIDE the session area — absolute inset-0 siblings of the scroller,
				    so they own the area below the drag bar, right of the sidebar, and
				    the top bar stays sharp + draggable while a focus is open. */}
				<SurfaceRegion target={surfaceTarget}>
				{mermaidFocus !== null && (
					<MermaidOverlay chart={mermaidFocus} onClose={() => setMermaidFocus(null)} />
				)}
				{figureFocus !== null && (
					<MermaidOverlay
						{...figureFocus}
						onClose={() => setFigureFocus(null)}
					/>
				)}
				{planOpen && <PlanPopup messages={messages} completed={Boolean(completedAt)} onClose={() => setPlanOpen(false)} nodeLink={planNodeLink} onFollowNode={followPlanNode} />}
				<SelectionToolbar viewport={transcriptElement} pageTarget={surfaceTarget} actions={selectionActions} />
				{citationEdit && (
					<CitationCommentPopover
						key={`${citationEdit.start}:${citationEdit.link}`}
						target={citationEdit}
						transcript={transcriptElement}
						composer={() => citationEdit.input?.isConnected ? citationEdit.input : citeInput()}
						onClose={() => setCitationEdit(null)}
						onSend={() => {
							const input = citationEdit.input?.isConnected ? citationEdit.input : citeInput();
							if (input === composerInputRef.current) onSend();
							else if (input) requestAnimationFrame(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
						}}
					/>
				)}
				</SurfaceRegion>
				<AbortTurnDialog mode={abortAsk} onClose={closeAbortAsk} onConfirm={confirmAbort} busy={busy} />
				<FinishSessionDialog
					open={finishOpen}
					onClose={() => setFinishOpen(false)}
					chatId={chatId}
					kind={kind}
					learningContext={learningContext}
					evidenceAnswers={finishEvidenceAnswers}
					targetNodes={targetGraphNodes}
					sidecarCandidateCount={sidecarCandidates.length}
					onOpenPromote={() => {
						setStudioTab("promote");
						setStudioOpen(true);
					}}
					onCompleted={handleFinishCompleted}
				/>
				</div>
			</div>
			<RightPanelRegion regionRef={rightPanelRef} onNativeClose={closeSideThread} onNativeFloat={floatSideThread} nativeTarget={surfaceTarget}
				nativeThread={sideThread.state?.mode === "panel" ? { threadId: sideThread.state.threadId, segmentId: sideThread.state.segmentId } : undefined}
				nativeRestored={sideThread.state?.restored} native={sideThread.state?.mode === "panel" && (
				<SideThreadPanel>
					<SideThreadBody
						key={sideThread.state.threadId}
						state={sideThread.state}
						chatId={chatId}
						draft={sideThread.draftFor(sideThread.state.threadId)}
						readDraft={sideThread.draftFor.bind(null, sideThread.state.threadId)}
						dictation={sideDictationFor(sideThread.state.threadId)}
						onDraftChange={sideThread.saveDraft.bind(null, sideThread.state.threadId)}
						onAsk={(text, retry) => sideThread.ask(text, retry, sideThread.state!.threadId)}
						onStop={sideThread.stop}
						onExpand={expandSideThread}
						onFloat={floatSideThread}
						onClose={closeSideThread}
						onCurrentStep={goToCurrentSideStep}
					/>
				</SideThreadPanel>
			)} />
		</div>
		</CitationActionsContext.Provider>
		</JobsContext.Provider>
		</SessionMermaidContext.Provider>
		{/* The BYOK setup flow (owner, 2026-09-22): one mount serves the
		    persistent CTA, the refused-send interception, and the job cards'
		    deep-link. Save keeps the draft in the composer — it never sends
		    (owner ruling 2026-10-09); Esc also keeps it (the dialog is
		    closable by design — the gate is the server, not this modal). */}
		<SetupDialog
			open={setupOpen}
			onClose={() => setSetupOpen(false)}
			onDone={() => {
				setSetupOpen(false);
				// Save only saves (owner ruling 2026-10-09): the draft went
				// home into the composer at refusal time and STAYS there —
				// the learner sends it themselves.
			}}
		/>
		</ChatActionsContext.Provider>
	);
}

/**
 * The floating blob: ONE persistent shell, OVERLAID at the bottom of the
 * column (absolute — a sibling of the scroller, the use-stick-to-bottom
 * pattern; it replaced the old in-flow sticky dock, which died of the
 * fold-latency problem below). Contents swap between the chat composer and
 * the question dock; shell height morphs between variants (WAAPI, quick). A
 * spacer at the end of the transcript (rendered by ChatView from onReserve
 * reports) holds the dock's flow-space, so at-rest content scrolls fully
 * clear of the overlay.
 *
 * Why an overlay (owner, scroll round 1): an in-flow dock IS scroll geometry
 * — folding it shrinks the scroll content, so the fold had to wait until the
 * learner was a full dock-height past the bottom (any closer and the browser
 * clamp pinned them back, re-expanding the box: the oscillation). Decoupled
 * from the flow, the fold is VISUAL ONLY: it fires as soon as the learner
 * leaves the bottom, and the reserved tail only ever GROWS while a question
 * is open (a shrinking tail would reintroduce the clamp).
 *
 * Collapse: scroll up past COLLAPSE_DIST and the dock folds into a slim bar;
 * click it (or scroll back to the bottom) to re-expand. The question form
 * stays MOUNTED while collapsed (hidden, not unmounted) so a half-made
 * selection survives.
 */
/**
 * How a teach-phase question arrives (owner ruling, 2026-09-25): collapsed
 * behind the reveal button when it follows the composer — the learner
 * reads the teaching first — but OPEN when it follows another question
 * (a queued parallel check): the reading already happened, so there is
 * nothing left to wait for and the scroll height it already had is the
 * honest height.
 */
/** The layered-Esc ruling (owner, 2026-10-04): an open overlay claims Esc —
 *  closing itself — before the abort chain may open its confirm. A mermaid
 *  focus, the plan popup, or the setup dialog over a pending question must
 *  close the OVERLAY, never dismiss the question underneath. Priority is
 *  stacking order: the abort confirm (topmost, claims via its own dialog),
 *  then the session overlays (mermaid paints above plan — later in DOM),
 *  then setup (self-closing — the gate only must not fire), then the
 *  2026-10-02 abort chain proper (question before turn). */
export type EscAbortTarget = "side-thread" | "mermaid" | "plan" | "setup" | "question" | "problem" | "turn" | null;
	/**
 * Does the opening topic still owe its first send? The topic is the
 * server's ?prompt= or the sessionStorage stash. The gate is "no real
 * conversation yet" (no user/assistant message) — NOT emptiness: a
 * session started with map picks carries a graph-context MARKER as
 * message[0], and that scaffolding must never swallow the first send
 * (owner report, 2026-10-04: the turn went dead behind it — the old
 * `length === 0` check saw the marker and refused to fire).
 */
export function initialPromptOwed(messages: readonly { role: string }[], prompt: string | undefined, hasImages = false): boolean {
	if (!prompt && !hasImages) return false;
	return !messages.some((m) => m.role === "user" || m.role === "assistant");
}

export function escAbortTarget(s: {
	abortAsk: boolean;
	/** An open side thread (#16, F11): Esc closes (and commits) it before
	 *  anything else on the ladder. */
	sideThread?: boolean;
	mermaidFocus: boolean;
	planOpen: boolean;
	setupOpen: boolean;
	pending: boolean;
	/** An active practice problem (practice sessions, 2026-10-04): Esc
	 *  opens the discard confirm — below a pending question (the two
	 *  never coexist, but the layering stays strict), above the turn
	 *  abort (a live turn can be running BEHIND an idle problem only in
	 *  teaching sessions — practice problems end their pose turns). */
	problem: boolean;
	busy: boolean;
}): EscAbortTarget {
	if (s.abortAsk) return null; // the popup's own Esc — claimed by the dialog
	if (s.sideThread) return "side-thread";
	if (s.mermaidFocus) return "mermaid";
	if (s.planOpen) return "plan";
	if (s.setupOpen) return "setup";
	if (s.pending) return "question";
	if (s.problem) return "problem";
	if (s.busy) return "turn";
	return null;
}



/** Host-only composition/test seam; never part of the plugin SDK. */
export { DockOverlay, probeArrivalExpanded, revealArrival, shouldStampGeometryMute } from "@/components/session/composer-dock";
export { PendingTurnIndicator, SystemLine } from "@/components/session/transcript-stream";
