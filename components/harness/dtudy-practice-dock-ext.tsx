"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { finishDictation } from "@/components/dictation";
import { afterPathInputComposition, isPathInputComposing } from "@/components/path-input";
import { restoreSubmittedText } from "@/components/plugin-submission-adapters";
import { cn } from "@/lib/utils";
import { PracticeTimer, type PracticeTimerView } from "@/components/practice-timer";
import type { useLearnerImageClipboard } from "@/components/learner-image-clipboard";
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
} from "./parsons-order-card";
import type { PracticeDockProps } from "../practice-dock";

/**
 * Dtudy practice dock extensions: native Parsons ordering (Q4), the manual
 * stopwatch slot, skip + draft preservation, and the submission admission
 * latch. The dock shell in practice-dock.tsx stays a thin seam over upstream.
 */

export interface PracticeDockInput {
	statement: string;
	parsonsItems?: ReadonlyArray<ParsonsItem>;
	questionKind?: string;
}

/** Dtudy-only optional props layered onto the upstream PracticeDockProps. */
export interface DtudyPracticeDockExtProps {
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

type LearnerClipboard = ReturnType<typeof useLearnerImageClipboard>;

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

export function useDtudyPracticeDock({
	props,
	thinking,
	setThinking,
	setNativeThinking,
	thinkingRef,
	editRevision,
	clipboard,
	inputRef,
}: {
	props: PracticeDockProps;
	thinking: string;
	setThinking: (value: string) => void;
	setNativeThinking: (value: string) => void;
	thinkingRef: { current: string };
	editRevision: { current: number };
	clipboard: LearnerClipboard;
	inputRef: { current: HTMLDivElement | null };
}) {
	const {
		problemCallId,
		input,
		onSubmit,
		onPrepareSubmission,
		customInput,
		hasPendingInput = false,
		preparing = false,
		compactionRunning = false,
		examMode = false,
		onSkip,
		initialParsonsDraft,
		onPreserveNativeThinking,
		onPreserveParsonsDraft,
		onClearNativeThinking,
		onClearParsonsDraft,
		timer,
	} = props;

	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => { mountedRef.current = false; };
	}, []);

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
					const prior = captured;
					if (!prior || prior.key !== key || parsonsDraftKeyRef.current !== key) return;
					const orderMatches = sameList(parsonsSequenceRef.current, prior.sequenceIds) && sameList(parsonsExcludedRef.current, prior.excludedIds);
					const thinkingMatches = thinkingRef.current.trim() === prior.thinking;
					if (!orderMatches && !thinkingMatches) return;
					const priorSequence = [...parsonsSequenceRef.current];
					const priorExcluded = [...parsonsExcludedRef.current];
					const priorThinking = thinkingRef.current;
					const priorGraded = parsonsGraded;
					const priorRecorded = parsonsRecordedKey;
					applyParsonsPrimaryAccepted(key, prior);
					endSubmission();
					return (settled: () => void) => {
						if (parsonsDraftKeyRef.current === key) {
							parsonsSequenceRef.current = priorSequence;
							parsonsExcludedRef.current = priorExcluded;
							thinkingRef.current = priorThinking;
							setParsonsSequence(priorSequence);
							setParsonsExcluded(priorExcluded);
							setThinking(priorThinking);
							setParsonsGraded(priorGraded);
							setParsonsRecordedKey(priorRecorded);
						}
						settled();
					};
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
					const prior = captured;
					if (!prior || prior.key !== key || parsonsDraftKeyRef.current !== key) return;
					if (thinkingRef.current.trim() !== prior.thinking) return;
					const priorThinking = thinkingRef.current;
					applyParsonsThinkingOnlyAccepted(key, prior.thinking);
					endSubmission();
					return (settled: () => void) => {
						if (parsonsDraftKeyRef.current === key) {
							thinkingRef.current = priorThinking;
							setThinking(priorThinking);
						}
						settled();
					};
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
					if (isPathInputComposing(inputRef.current) || editRevision.current !== capturedRevision || (customInput ? thinkingRef.current : thinkingRef.current.trim()) !== captured) return;
					const previous = thinkingRef.current;
					thinkingRef.current = "";
					setThinking("");
					if (!customInput) onClearNativeThinking?.();
					endSubmission();
					return (settled: () => void) => afterPathInputComposition(inputRef.current, () => {
						thinkingRef.current = restoreSubmittedText(previous, thinkingRef.current);
						setThinking(thinkingRef.current);
						settled();
					});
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

	const requestSkip = () => {
		if (!onSkip) return;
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
	};

	const parsonsEvaluation = parsonsGraded && parsonsGraded.key === parsonsDraftKey ? parsonsGraded.evaluation : null;
	const parsonsRecorded = parsonsRecordedKey !== null && parsonsRecordedKey === parsonsDraftKey;
	const thinkingOnlyDisabled = (!thinking.trim() && !hasPendingInput && !clipboard.images.length) || busy;
	const primaryDisabled = parsonsItems
		? (parsonsSequence.length === 0 || busy)
		: ((customInput ? !customInput.ready : (!thinking.trim() && !hasPendingInput && !clipboard.images.length)) || busy);

	return {
		parsonsItems,
		parsonsSequence,
		parsonsExcluded,
		parsonsEvaluation,
		parsonsRecorded,
		busy,
		examMode,
		onSkip,
		timer,
		submissionPending,
		compactionRunning,
		preparing,
		thinkingOnlyDisabled,
		primaryDisabled,
		handleParsonsMove,
		handleParsonsExclude,
		handleParsonsRestore,
		submit,
		submitParsonsThinkingOnly,
		requestSkip,
	};
}

export type DtudyPracticeDockState = ReturnType<typeof useDtudyPracticeDock>;

/** The Q4 Parsons ordering editor, mounted inside the measured statement region. */
export function DtudyPracticeParsons({ dtudy }: { dtudy: DtudyPracticeDockState }) {
	if (!dtudy.parsonsItems) return null;
	return (
		<ParsonsOrderView
			items={dtudy.parsonsItems}
			sequenceIds={dtudy.parsonsSequence}
			excludedIds={dtudy.parsonsExcluded}
			disabled={dtudy.busy}
			examMode={dtudy.examMode}
			evaluation={dtudy.parsonsEvaluation}
			recorded={dtudy.parsonsRecorded}
			onMove={dtudy.handleParsonsMove}
			onExclude={dtudy.handleParsonsExclude}
			onRestore={dtudy.handleParsonsRestore}
			className="mt-3"
		/>
	);
}

/** The manual stopwatch row (omitted for plugin custom editors). */
export function DtudyPracticeTimer({
	dtudy,
	customInput,
}: {
	dtudy: DtudyPracticeDockState;
	customInput: PracticeDockProps["customInput"];
}) {
	if (!dtudy.timer || customInput) return null;
	return <PracticeTimer timer={dtudy.timer} />;
}

/** The "Skip problem" ghost action (only when the host passes onSkip). */
export function DtudyPracticeSkipButton({ dtudy }: { dtudy: DtudyPracticeDockState }) {
	if (!dtudy.onSkip) return null;
	return (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			data-testid="practice-skip-btn"
			disabled={dtudy.compactionRunning || dtudy.preparing || dtudy.submissionPending}
			onClick={() => dtudy.requestSkip()}
			className={cn("h-9 rounded-control px-2.5 font-ui text-xs text-ink-secondary hover:text-ink-primary")}
		>
			Skip problem
		</Button>
	);
}

/** Secondary Parsons action: send only the thinking/attachments, keep the order. */
export function DtudyPracticeThinkingOnly({ dtudy }: { dtudy: DtudyPracticeDockState }) {
	if (!dtudy.parsonsItems) return null;
	return (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			data-testid="practice-thinking-only"
			disabled={dtudy.thinkingOnlyDisabled}
			onClick={() => dtudy.submitParsonsThinkingOnly()}
			className="h-9 rounded-control px-2.5 font-ui text-xs text-ink-secondary hover:text-ink-primary"
		>
			Submit thinking only
		</Button>
	);
}
