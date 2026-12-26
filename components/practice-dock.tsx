"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ViewReaderRef } from "./session-view-readers";
import { ChevronRightIcon } from "lucide-react";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import { finishDictation, joinDictation, useDictationTarget } from "@/components/dictation";
import { useEnterSubmits } from "@/components/enter-submits";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import { PathInput } from "@/components/path-input";
import type { PrepareThinkingSubmission } from "./plugin-submission-adapters";
import { LearnerImageStrip, useLearnerImageClipboard } from "./learner-image-clipboard";
import { cn } from "@/lib/utils";
import { PracticeTimer, type PracticeTimerView } from "./practice-timer";
import {
	evaluateParsonsSubmission,
	formatParsonsSubmissionText,
	type ParsonsEvaluationResult,
	type ParsonsItem,
} from "@/src/core";
import {
	ParsonsOrderView,
	excludeParsonsItem,
	moveParsonsItem,
	normalizeParsonsDraft,
	parsonsItemIds,
	restoreParsonsItem,
	type ParsonsDraft,
} from "./harness/parsons-order-card";

/**
 * The practice dock (practice sessions, owner design 2026-10-04): an
 * ACTIVE problem replaces the chat composer — the persistent bottom blob
 * morphs into the problem. The agent's statement above; the learner's
 * half below — "Your thinking", a labeled field with ONE Send button
 * (owner round 2, 2026-10-05): Enter sends, Shift+Enter makes a newline.
 * There are no lanes — whether a submission claims an answer is apparent
 * from the thinking itself; the agent reads it. One problem may carry
 * many submissions; each starts a turn.
 *
 * Q4 Parsons problems integrate their ordering editor INSIDE the measured
 * statement scroll/fold region. The primary submit / Enter sends the chosen
 * order + exclusions + optional thinking + attachments through the existing
 * prepareThinking pipeline; a secondary thinking-only action preserves the
 * ordering draft. No grading verdict ever enters the learner message, and
 * closed-book exams suppress instant correctness feedback.
 *
 * Collapse (scroll-up → slim bar) is owned by the DockOverlay; this
 * component is content only, and the expanded form stays MOUNTED while
 * collapsed (hidden) so a half-written trace survives scrolling.
 *
 * The commitment (modelSolution, decisionPoints, …) rides the tool call's
 * arguments and is NOT rendered here — only the statement is the
 * learner's. Esc dismisses the problem (the layered-Esc chain; the
 * confirm dialog then the silent route) — claimed by the page, not here.
 */

export interface PracticeDockInput {
	statement: string;
	parsonsItems?: ReadonlyArray<ParsonsItem>;
	questionKind?: string;
}

export interface PracticeDockProps {
	viewReader?: ViewReaderRef<string>;
	/** The active problem's tool-call id (submissions target it). */
	problemCallId: string;
	/** The pose's arguments — only the statement is the learner's (the
	 *  mode badge would edge toward announcing the target; dropped). */
	input: PracticeDockInput;
	/** Collapse state, owned by the DockOverlay. */
	expanded: boolean;
	onExpand: () => void;
	/** text — POST {type:"thinking"} (one lane; the register is read from the text). */
	onSubmit: (text: string) => void;
	onPrepareSubmission?: PrepareThinkingSubmission;
	/** Host-owned alternative editor. The native statement/thinking/controls stay shared. */
	customInput?: {
		editor: ReactNode;
		thinking: string;
		onThinkingChange(value: string): void;
		ready: boolean;
		prepare: PrepareThinkingSubmission;
	};
	hasPendingInput?: boolean;
	preparing?: boolean;
	/** Escape in the thinking field stops dictation (threaded from the page). */
	onEscape?: () => void;
	/** Compaction is running for this chat (owner round 14): the thinking
	 *  POST would block on the server's compaction gate — disable submit
	 *  and say so in the hint row. The server registry is the real gate;
	 *  this is the affordance. */
	compactionRunning?: boolean;
	/** Closed-book exam simulation: hide instant Parsons grading feedback. */
	examMode?: boolean;
	/** A one-click escape from the dock (owner, 2026-12-12): silently skips
	 *  the problem and returns the learner to the plain composer. */
	onSkip?: () => void;
	/** Parent-owned ephemeral draft restoration for native undo-skip. */
	initialNativeThinking?: string;
	/** Parent-owned ephemeral Parsons draft restoration for native undo-skip. */
	initialParsonsDraft?: ParsonsDraft;
	/** Preserve the latest unsent native thinking when Skip is invoked. */
	onPreserveNativeThinking?: (thinking: string) => void;
	/** Preserve the latest unsent Parsons ordering when Skip is invoked. */
	onPreserveParsonsDraft?: (draft: ParsonsDraft | null) => void;
	/** Drop any preserved native thinking once an accepted submit clears it. */
	onClearNativeThinking?: () => void;
	/** Drop any preserved Parsons ordering once an accepted primary submit clears it. */
	onClearParsonsDraft?: () => void;
	/** Native practice stopwatch view; omitted for plugins/custom editors. */
	timer?: PracticeTimerView;
}

function sameList(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
	return a.length === b.length && a.every((value, index) => value === b[index]);
}

function defaultParsonsDraft(items: ReadonlyArray<ParsonsItem>): ParsonsDraft {
	return { sequenceIds: parsonsItemIds(items), excludedIds: [] };
}

function resolveInitialParsonsDraft(
	items: ReadonlyArray<ParsonsItem>,
	draft?: ParsonsDraft,
): ParsonsDraft {
	const normalized = normalizeParsonsDraft(draft, items);
	if (!normalized) return defaultParsonsDraft(items);
	if (normalized.sequenceIds.length === 0 && normalized.excludedIds.length === 0) {
		return defaultParsonsDraft(items);
	}
	return normalized;
}

function parsonsItemsSignature(items: ReadonlyArray<ParsonsItem> | null): string {
	if (!items) return "";
	return (Array.isArray(items) ? items : [])
		.map((raw) => {
			const item = raw && typeof raw === "object" ? (raw as Partial<ParsonsItem>) : null;
			return `${item?.id ?? ""}\u0000${item?.text ?? ""}\u0000${item?.isDistractor === true ? "1" : "0"}\u0000${item?.orderIndex ?? ""}`;
		})
		.join("\u0001");
}

export function PracticeDock({ viewReader, problemCallId, input, expanded, onExpand, onSubmit, onPrepareSubmission, customInput, hasPendingInput = false, preparing = false, onEscape, compactionRunning = false, examMode = false, onSkip, initialNativeThinking, initialParsonsDraft, onPreserveNativeThinking, onPreserveParsonsDraft, onClearNativeThinking, onClearParsonsDraft, timer }: PracticeDockProps) {
	const controller = useOptionalInteractionLayers();
	const clipboard = useLearnerImageClipboard(Boolean(expanded && onPrepareSubmission && !customInput));
	const rootRef = useRef<HTMLElement>(null);
	const [nativeThinking, setNativeThinking] = useState(initialNativeThinking ?? "");
	const custom = useRef(customInput); custom.current = customInput;
	const thinking = customInput ? customInput.thinking : nativeThinking;
	const setThinking = (value: string) => { if (custom.current) custom.current.onThinkingChange(value); else setNativeThinking(value); };
	// Ref MIRRORS the field ("nothing gets lost", the question-dock
	// discipline): a submit resuming after `await finishDictation()` reads
	// the tail, never a stale closure.
	const thinkingRef = useRef(thinking); thinkingRef.current = thinking;
	const editRevision = useRef(0);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => { mountedRef.current = false; };
	}, []);
	useLayoutEffect(() => {
		if (!viewReader) return;
		const read = () => thinkingRef.current;
		viewReader.current = read;
		return () => { if (viewReader.current === read) viewReader.current = null; };
	}, [viewReader]);

	useDictationTarget(
		useCallback(
			(t: string) => {
				const v = joinDictation(thinkingRef.current, t);
				thinkingRef.current = v; editRevision.current++;
				setThinking(v);
			},
			[],
		),
		true,
	);

	useLayoutEffect(() => { viewReader?.changed?.(); }, [viewReader, thinking]);

	// ── Native Parsons draft (owned here so collapse/folding preserves it) ──
	const parsonsRaw = input.parsonsItems;
	const parsonsItems = !customInput && Array.isArray(parsonsRaw) && parsonsRaw.length > 0
		? (parsonsRaw as ReadonlyArray<ParsonsItem>)
		: null;
	const itemsSignature = useMemo(() => parsonsItemsSignature(parsonsItems), [parsonsItems]);
	const parsonsDraftKey = parsonsItems ? `${problemCallId}\u0001${itemsSignature}` : null;

	const [nativeProblemKey, setNativeProblemKey] = useState(problemCallId);
	if (nativeProblemKey !== problemCallId) {
		setNativeProblemKey(problemCallId);
		if (!customInput) {
			thinkingRef.current = "";
			setNativeThinking("");
		}
	}
	const [parsonsKey, setParsonsKey] = useState(parsonsDraftKey);
	const [parsonsSequence, setParsonsSequence] = useState<string[]>(() =>
		parsonsItems
			? resolveInitialParsonsDraft(parsonsItems, initialParsonsDraft).sequenceIds
			: [],
	);
	const [parsonsExcluded, setParsonsExcluded] = useState<string[]>(() =>
		parsonsItems
			? resolveInitialParsonsDraft(parsonsItems, initialParsonsDraft).excludedIds
			: [],
	);
	const [parsonsGraded, setParsonsGraded] = useState<{ key: string; evaluation: ParsonsEvaluationResult } | null>(null);
	const [parsonsRecordedKey, setParsonsRecordedKey] = useState<string | null>(null);

	const parsonsItemsRef = useRef(parsonsItems);
	const parsonsSequenceRef = useRef(parsonsSequence);
	const parsonsExcludedRef = useRef(parsonsExcluded);
	const parsonsDraftKeyRef = useRef(parsonsDraftKey);
	const examModeRef = useRef(examMode);
	const [submissionPending, setSubmissionPending] = useState(false);
	const submissionLatchRef = useRef(false);
	const problemChanged = nativeProblemKey !== problemCallId;
	if (problemChanged) {
		submissionLatchRef.current = false;
		setSubmissionPending(false);
	}
	if (parsonsKey !== parsonsDraftKey) {
		setParsonsKey(parsonsDraftKey);
		const next = parsonsItems
			? defaultParsonsDraft(parsonsItems)
			: { sequenceIds: [], excludedIds: [] };
		parsonsSequenceRef.current = next.sequenceIds;
		parsonsExcludedRef.current = next.excludedIds;
		setParsonsSequence(next.sequenceIds);
		setParsonsExcluded(next.excludedIds);
		setParsonsGraded(null);
		setParsonsRecordedKey(null);
	}
	parsonsItemsRef.current = parsonsItems;
	parsonsSequenceRef.current = parsonsSequence;
	parsonsExcludedRef.current = parsonsExcluded;
	parsonsDraftKeyRef.current = parsonsDraftKey;
	examModeRef.current = examMode;

	// ── Submission admission + stale/busy latch ──
	const endSubmission = useCallback(() => {
		submissionLatchRef.current = false;
		if (mountedRef.current) setSubmissionPending(false);
	}, []);
	const beginSubmission = () => {
		if (submissionLatchRef.current) return false;
		submissionLatchRef.current = true;
		setSubmissionPending(true);
		return true;
	};
	const previousPreparingRef = useRef(preparing);
	useEffect(() => {
		const wasPreparing = previousPreparingRef.current;
		previousPreparingRef.current = preparing;
		if (wasPreparing && !preparing) endSubmission();
	}, [preparing, endSubmission]);
	const busy = compactionRunning || preparing || submissionPending;
	const settlePrepareResult = (result: void | boolean | Promise<boolean | void>) => {
		if (typeof result === "boolean") {
			endSubmission();
			return;
		}
		if (result && typeof (result as Promise<unknown>).then === "function") {
			void Promise.resolve(result).then(() => endSubmission(), () => endSubmission());
		}
	};

	// ── Parsons order mutations ──
	const commitParsons = (nextSequence: string[], nextExcluded: string[]) => {
		parsonsSequenceRef.current = nextSequence;
		parsonsExcludedRef.current = nextExcluded;
		setParsonsSequence(nextSequence);
		setParsonsExcluded(nextExcluded);
		setParsonsGraded(null);
		setParsonsRecordedKey(null);
	};
	const handleParsonsMove = (id: string, direction: "up" | "down") => {
		if (busy) return;
		const current = parsonsSequenceRef.current;
		const next = moveParsonsItem(current, id, direction);
		if (sameList(next, current)) return;
		commitParsons(next, [...parsonsExcludedRef.current]);
	};
	const handleParsonsExclude = (id: string) => {
		if (busy) return;
		const next = excludeParsonsItem(parsonsSequenceRef.current, parsonsExcludedRef.current, id);
		if (sameList(next.sequenceIds, parsonsSequenceRef.current) && sameList(next.excludedIds, parsonsExcludedRef.current)) return;
		commitParsons(next.sequenceIds, next.excludedIds);
	};
	const handleParsonsRestore = (id: string) => {
		if (busy) return;
		const next = restoreParsonsItem(parsonsSequenceRef.current, parsonsExcludedRef.current, id);
		if (sameList(next.sequenceIds, parsonsSequenceRef.current) && sameList(next.excludedIds, parsonsExcludedRef.current)) return;
		commitParsons(next.sequenceIds, next.excludedIds);
	};

	const applyParsonsPrimaryAccepted = (
		key: string,
		captured: { sequenceIds: string[]; excludedIds: string[]; thinking: string },
	) => {
		if (parsonsDraftKeyRef.current !== key) return;
		const currentSequence = parsonsSequenceRef.current;
		const currentExcluded = parsonsExcludedRef.current;
		const currentThinking = thinkingRef.current.trim();
		const orderMatches = sameList(currentSequence, captured.sequenceIds) && sameList(currentExcluded, captured.excludedIds);
		const thinkingMatches = currentThinking === captured.thinking;
		if (thinkingMatches) {
			thinkingRef.current = "";
			setThinking("");
			onClearNativeThinking?.();
		}
		if (orderMatches) {
			const items = parsonsItemsRef.current ?? [];
			const evaluation = evaluateParsonsSubmission(items, captured.sequenceIds);
			const reset = defaultParsonsDraft(items);
			parsonsSequenceRef.current = reset.sequenceIds;
			parsonsExcludedRef.current = reset.excludedIds;
			setParsonsSequence(reset.sequenceIds);
			setParsonsExcluded(reset.excludedIds);
			onClearParsonsDraft?.();
			if (examModeRef.current) {
				setParsonsGraded(null);
				setParsonsRecordedKey(key);
			} else {
				setParsonsRecordedKey(null);
				setParsonsGraded({ key, evaluation });
			}
		}
	};

	const applyParsonsThinkingOnlyAccepted = (key: string, capturedThinking: string) => {
		if (parsonsDraftKeyRef.current !== key) return;
		if (thinkingRef.current.trim() === capturedThinking) {
			thinkingRef.current = "";
			setThinking("");
			onClearNativeThinking?.();
		}
	};

	const submitParsonsPrimary = () => {
		if (compactionRunning || preparing || submissionLatchRef.current) return;
		const items = parsonsItemsRef.current;
		const key = parsonsDraftKeyRef.current;
		if (!items || !key || parsonsSequenceRef.current.length === 0) return;
		const prepare = onPrepareSubmission;
		if (!beginSubmission()) return;
		if (!prepare) {
			const sequenceIds = [...parsonsSequenceRef.current];
			const excludedIds = [...parsonsExcludedRef.current];
			const thinkingText = thinkingRef.current.trim();
			const text = formatParsonsSubmissionText(items, sequenceIds, excludedIds, thinkingText);
			onSubmit(text);
			applyParsonsPrimaryAccepted(key, { sequenceIds, excludedIds, thinking: thinkingText });
			endSubmission();
			return;
		}
		let captured: { key: string; sequenceIds: string[]; excludedIds: string[]; thinking: string } | null = null;
		let failure: unknown;
		try {
			const result = prepare(
				() => {
					if (parsonsDraftKeyRef.current !== key) {
						captured = null;
						return "";
					}
					const sequenceIds = [...parsonsSequenceRef.current];
					const excludedIds = [...parsonsExcludedRef.current];
					const thinkingText = thinkingRef.current.trim();
					captured = { key, sequenceIds, excludedIds, thinking: thinkingText };
					return formatParsonsSubmissionText(parsonsItemsRef.current ?? items, sequenceIds, excludedIds, thinkingText);
				},
				() => {
					if (captured && captured.key === key) {
						applyParsonsPrimaryAccepted(key, captured);
					}
					endSubmission();
				},
				clipboard.capture,
			);
			settlePrepareResult(result);
		} catch (error) {
			failure = error;
		}
		if (failure !== undefined) {
			endSubmission();
			throw failure;
		}
	};

	const submitParsonsThinkingOnly = () => {
		if (compactionRunning || preparing || submissionLatchRef.current) return;
		const items = parsonsItemsRef.current;
		const key = parsonsDraftKeyRef.current;
		if (!items || !key) return;
		if (!thinkingRef.current.trim() && !hasPendingInput && !clipboard.images.length) return;
		const prepare = onPrepareSubmission;
		if (!beginSubmission()) return;
		if (!prepare) {
			const captured = thinkingRef.current.trim();
			onSubmit(captured);
			applyParsonsThinkingOnlyAccepted(key, captured);
			endSubmission();
			return;
		}
		let captured: { key: string; thinking: string } | null = null;
		let failure: unknown;
		try {
			const result = prepare(
				() => {
					if (parsonsDraftKeyRef.current !== key) {
						captured = null;
						return "";
					}
					const thinkingText = thinkingRef.current.trim();
					captured = { key, thinking: thinkingText };
					return thinkingText;
				},
				() => {
					if (captured && captured.key === key) {
						applyParsonsThinkingOnlyAccepted(key, captured.thinking);
					}
					endSubmission();
				},
				clipboard.capture,
			);
			settlePrepareResult(result);
		} catch (error) {
			failure = error;
		}
		if (failure !== undefined) {
			endSubmission();
			throw failure;
		}
	};

	const submit = () => {
		if (compactionRunning || preparing || submissionLatchRef.current) return;
		if (parsonsItemsRef.current) {
			submitParsonsPrimary();
			return;
		}
		const prepare = customInput?.prepare ?? onPrepareSubmission;
		if (prepare) {
			if (customInput ? !customInput.ready : (!thinkingRef.current.trim() && !hasPendingInput && !clipboard.images.length)) return;
			if (!beginSubmission()) return;
			let capturedRevision = editRevision.current;
			let failure: unknown;
			try {
				const result = prepare(() => { capturedRevision = editRevision.current; return customInput ? thinkingRef.current : thinkingRef.current.trim(); }, captured => {
					if (editRevision.current === capturedRevision && (customInput ? thinkingRef.current : thinkingRef.current.trim()) === captured) {
						thinkingRef.current = ""; setThinking("");
						if (!customInput) onClearNativeThinking?.();
					}
					endSubmission();
				}, customInput ? undefined : clipboard.capture);
				settlePrepareResult(result);
			} catch (error) {
				failure = error;
			}
			if (failure !== undefined) {
				endSubmission();
				throw failure;
			}
			return;
		}
		const text = thinkingRef.current.trim();
		if (text.length === 0) return;
		thinkingRef.current = "";
		setThinking("");
		if (!customInput) onClearNativeThinking?.();
		onSubmit(text);
	};

	/* ENTER SUBMITS FROM ANYWHERE (owner round 6, 2026-10-05): dictation
	 * means the field is often never focused — the window-level Enter
	 * (typing surfaces and buttons excluded) submits the trace. Mounted
	 * while the dock is — collapsed bar included (the trace survives). */
	useEnterSubmits(submit, rootRef);

	/* ── the collapsed bar ── */
	const bar = (
			<button
				ref={element => { if (!customInput) rootRef.current = element; }}
				type="button"
				data-testid="practice-dock-bar"
				onClick={onExpand}
				className="flex w-full cursor-pointer items-center gap-2 px-4 py-3 text-left text-sm text-muted-foreground transition-colors hover:text-foreground"
			>
				<ChevronRightIcon className="size-4 shrink-0 rotate-90" />
				<span className="font-medium">Problem</span>
				<span className="min-w-0 flex-1 truncate">{input.statement}</span>
			</button>
		);
	if (!expanded && !customInput) return bar;

	const parsonsEvaluation = parsonsGraded && parsonsGraded.key === parsonsDraftKey ? parsonsGraded.evaluation : null;
	const parsonsRecorded = parsonsRecordedKey !== null && parsonsRecordedKey === parsonsDraftKey;
	const thinkingOnlyDisabled = (!thinking.trim() && !hasPendingInput && !clipboard.images.length) || busy;
	const primaryDisabled = parsonsItems
		? (parsonsSequence.length === 0 || busy)
		: ((customInput ? !customInput.ready : (!thinking.trim() && !hasPendingInput && !clipboard.images.length)) || busy);

	/* ── the expanded form ── */
	return (
		<div ref={element => { rootRef.current = element; }} data-testid="practice-dock" data-problem={problemCallId}>
			{!expanded && bar}
			<div hidden={!expanded}>
			{/* The agent's half: the 'Problem' eyebrow (mirroring the quiz
			    cards' label row — owner round, 2026-10-05) + the statement,
			    markdown + LaTeX rendered, capped by the measured column
			    (--dock-max-h; the old fixed 40vh cut long problems short).
			    Native Parsons ordering is the answer editor inside this same
			    measured scroll/fold region along with the statement. */}
			<div data-dock-scroll-area="" className="max-h-[var(--dock-max-h,40vh)] overflow-y-auto px-4 pt-3 pb-2">
				<div className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">Problem</div>
				<div className="lh-prose text-base">
					<ToolContentResponse>{input.statement}</ToolContentResponse>
				</div>
				{parsonsItems && (
					<ParsonsOrderView
						items={parsonsItems}
						sequenceIds={parsonsSequence}
						excludedIds={parsonsExcluded}
						disabled={busy}
						examMode={examMode}
						evaluation={parsonsEvaluation}
						recorded={parsonsRecorded}
						onMove={handleParsonsMove}
						onExclude={handleParsonsExclude}
						onRestore={handleParsonsRestore}
						className="mt-3"
					/>
				)}
			</div>

			{timer && !customInput && <PracticeTimer timer={timer} />}

			{customInput?.editor}

			{/* The learner's half: Enter SENDS (owner round 2, 2026-10-05);
			    Shift+Enter makes a newline — less to decide about. */}
			<div
				data-testid="practice-thinking-field"
				className="m-1.5 rounded-card border border-border/70 bg-background/60 transition-colors focus-within:border-primary/50"
			>
				<div className="px-2.5 pt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
					YOUR THINKING
				</div>
				<LearnerImageStrip clipboard={clipboard} />
				<PathInput
					onPasteImages={clipboard.onPasteImages}
					value={thinking}
					onValueChange={(value) => {
						thinkingRef.current = value; editRevision.current++;
						setThinking(value);
					}}
					onKeyDown={(e) => {
						if (!isInteractionScopeEligible(e.currentTarget, controller)) return;
						// Esc ends dictation — stopPropagation claims it (the
						// keyboard machine) so the window chain doesn't also fire.
						if (e.key === "Escape" && onEscape) {
							controller?.claimEscape(e);
							e.preventDefault();
							e.stopPropagation();
							onEscape();
							return;
						}
						// Enter SENDS — the single lane (owner round 2, 2026-10-05);
						// Shift+Enter is the newline, ⌘/Ctrl+Enter the chord too.
						if (e.key === "Enter" && (!e.shiftKey || e.metaKey || e.ctrlKey)) {
							e.preventDefault();
							submit();
						}
					}}
					placeholder="Work here, think out loud."
					className={cn(
						"field-sizing-content lh-input max-h-64 min-h-16 w-full resize-none bg-transparent px-2.5 pb-2 outline-none placeholder:text-muted-foreground",
					)}
				/>
				{/* The submit row (owner round 4, 2026-10-05): IDENTICAL to the
				    question dock's — hint left, the SAME Button (h-9, px-3.5),
				    one p-1 row. Corner radii concentric: shell 16 − m-1.5 (6) =
				    field 10 − p-1 (4) = button 6. */}
				<div className="flex min-w-0 flex-wrap items-center justify-between gap-2 p-1">
					<span aria-hidden className="min-w-0 flex-1 basis-40 pl-1.5 text-xs text-muted-foreground sm:flex-none">
						{compactionRunning ? "compacting session…" : parsonsItems ? "↵ submits order · ⇧↵ newline" : "↵ submits · ⇧↵ newline"}
					</span>
					{onSkip && (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							data-testid="practice-skip-btn"
							disabled={compactionRunning || preparing || submissionPending}
							onClick={() => {
								void finishDictation().then(() => {
									if (!customInput) {
										onPreserveNativeThinking?.(thinkingRef.current);
										if (parsonsItemsRef.current) {
											onPreserveParsonsDraft?.({
												sequenceIds: [...parsonsSequenceRef.current],
												excludedIds: [...parsonsExcludedRef.current],
											});
										}
									}
									onSkip();
								}, () => {});
							}}
							className="h-9 rounded-control px-2.5 font-ui text-xs text-ink-secondary hover:text-ink-primary"
						>
							Skip problem
						</Button>
					)}
					{parsonsItems && (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							data-testid="practice-thinking-only"
							disabled={thinkingOnlyDisabled}
							onClick={() => submitParsonsThinkingOnly()}
							className="h-9 rounded-control px-2.5 font-ui text-xs text-ink-secondary hover:text-ink-primary"
						>
							Submit thinking only
						</Button>
					)}
					<Button
						type="button"
						data-testid="practice-send"
						disabled={primaryDisabled}
						onClick={() => (parsonsItems ? submitParsonsPrimary() : submit())}
						className="h-9 rounded-control px-3.5 text-sm font-medium"
					>
						{parsonsItems ? (
							"Submit order"
						) : (
							customInput ? "Submit" : "Submit thinking"
						)}
					</Button>
				</div>
			</div>
			</div>
		</div>
	);
}
