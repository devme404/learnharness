"use client";

import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from "react";
import { ArrowUpRightIcon } from "lucide-react";
import {
	formatSessionEvidenceSummary,
	gradedOutcomesFromAnswers,
	readGradedOutcome,
	summarizeAnswerRecords,
	summarizeConfidenceCalibration,
	type GradedQuizOutcome,
	type QuestionAnswerData,
} from "@/src/core";
import {
	buildKeyConditionCandidate,
	buildMissedQuestionCandidate,
} from "@/components/flashcards/candidate-source";
import { FlashcardCandidateList } from "@/components/flashcards/flashcard-candidate-action";
import type { FlashcardKeyConditionInput } from "@/components/flashcards/types";
import { useFlashcardPlugin } from "@/components/flashcards/use-flashcard-plugin";

interface RegisteredOutcome {
	outcome: GradedQuizOutcome;
	element: HTMLElement | null;
	answer?: QuestionAnswerData;
}

interface SessionEvidenceContextValue {
	entries: ReadonlyMap<string, RegisteredOutcome>;
	activeKey: string | null;
	report: (
		key: string,
		outcome: GradedQuizOutcome,
		element: HTMLElement | null,
		answer?: QuestionAnswerData,
	) => void;
	remove: (key: string) => void;
	jumpTo: (key: string) => void;
	keyConditions?: ReadonlyArray<FlashcardKeyConditionInput>;
	sessionId?: string;
	singleTargetId?: string;
}

const SessionEvidenceContext = createContext<SessionEvidenceContextValue | null>(null);

export function useSessionEvidence(): SessionEvidenceContextValue | null {
	return useContext(SessionEvidenceContext);
}

function sameOutcome(a: GradedQuizOutcome, b: GradedQuizOutcome): boolean {
	return a.questionText === b.questionText
		&& a.correct === b.correct
		&& a.dontKnow === b.dontKnow
		&& a.confidence === b.confidence;
}

/**
 * In-memory evidence registry for the local session transcript. It exists
 * only for the mounted page: no storage, network, model, or persistence.
 * Unmounted/malformed/ungraded answers never enter it.
 */
export function SessionEvidenceProvider({
	children,
	keyConditions,
	sessionId,
	singleTargetId,
}: {
	children: ReactNode;
	keyConditions?: ReadonlyArray<FlashcardKeyConditionInput>;
	sessionId?: string;
	singleTargetId?: string;
}) {
	const [entries, setEntries] = useState<ReadonlyMap<string, RegisteredOutcome>>(() => new Map());
	const [activeKey, setActiveKey] = useState<string | null>(null);
	const entriesRef = useRef(entries);
	entriesRef.current = entries;

	const report = useCallback((key: string, outcome: GradedQuizOutcome, element: HTMLElement | null, answer?: QuestionAnswerData) => {
		setEntries((previous) => {
			const existing = previous.get(key);
			if (existing && existing.element === element && sameOutcome(existing.outcome, outcome) && existing.answer === answer) return previous;
			const next = new Map(previous);
			next.set(key, { outcome: { ...outcome, key }, element, answer });
			return next;
		});
	}, []);

	const remove = useCallback((key: string) => {
		setEntries((previous) => {
			if (!previous.has(key)) return previous;
			const next = new Map(previous);
			next.delete(key);
			return next;
		});
		setActiveKey((current) => (current === key ? null : current));
	}, []);

	const jumpTo = useCallback((key: string) => {
		const found = entriesRef.current.get(key);
		if (!found) return;
		setActiveKey(key);
		const element = found.element;
		if (!element) return;
		const view = element.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
		// Explicit review folds the expanded NATIVE answer form first. This is
		// the dock's own visual-only fold state (form stays mounted with every
		// draft/selection intact); plugin/practice docks ignore this event so
		// their inputs are never touched, and the return cue reopens pending.
		if (view) {
			try {
				const EventCtor = view.CustomEvent ?? (typeof CustomEvent !== "undefined" ? CustomEvent : null);
				if (EventCtor) view.dispatchEvent(new EventCtor("lh:evidence-jump", { detail: { key } }));
			} catch {
				/* Folding is best-effort; scrolling still proceeds. */
			}
		}
		const styleOf = (node: Element): CSSStyleDeclaration | null => {
			try {
				const helper = view?.getComputedStyle ?? (typeof getComputedStyle === "function" ? getComputedStyle : null);
				return helper ? helper.call(view ?? undefined, node) : null;
			} catch {
				return null;
			}
		};
		let scroller: HTMLElement | null = null;
		for (let parent = element.parentElement; parent; parent = parent.parentElement) {
			const overflowY = styleOf(parent)?.overflowY;
			if (overflowY && /(auto|scroll)/.test(overflowY)) {
				scroller = parent;
				break;
			}
		}
		const rectOf = (node: Element | null) => {
			if (!node) return null;
			const rect = node.getBoundingClientRect?.();
			if (!rect) return null;
			return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height };
		};
		const hasBox = (rect: ReturnType<typeof rectOf>): rect is NonNullable<typeof rect> =>
			!!rect && rect.width > 0 && rect.height > 0;
		const scrollMarginTop = () => {
			const scrollerRect = rectOf(scroller);
			const hasScrollerBox = hasBox(scrollerRect);
			const base = hasScrollerBox ? scrollerRect.top : 0;
			let boundary = base;
			// Measure real chrome instead of assuming viewport breakpoints: the
			// surface header and any top overlay inside the main body (the
			// resume cue) can cover the scroller's top edge.
			const surface = element.closest("[data-session-surface], [data-page-frame]") ?? element.ownerDocument;
			const headerRect = rectOf(surface?.querySelector?.("header") ?? null);
			if (hasBox(headerRect)) boundary = Math.max(boundary, headerRect.bottom);
			const scope = element.closest("[data-page-main-body]") ?? element.ownerDocument;
			const cueRect = rectOf(scope?.querySelector?.('[data-testid="session-resume-cue"]') ?? null);
			if (hasBox(cueRect) && (!hasScrollerBox || (cueRect.right > scrollerRect.left && cueRect.left < scrollerRect.right))) {
				boundary = Math.max(boundary, cueRect.bottom);
			}
			const REVIEW_SCROLL_MARGIN = 16;
			return Math.max(0, Math.round(boundary - base)) + REVIEW_SCROLL_MARGIN;
		};
		let appliedMargin = -1;
		const align = () => {
			const margin = scrollMarginTop();
			element.style.scrollMarginTop = `${margin}px`;
			if (margin === appliedMargin) return;
			appliedMargin = margin;
			element.scrollIntoView?.({ block: "start" });
		};
		align();
		element.focus?.({ preventScroll: true });
		// Folding and the resume cue commit on the next React/layout pass;
		// refine with the settled overlay geometry over the next frames.
		if (view && typeof view.requestAnimationFrame === "function") {
			let frames = 0;
			const refine = () => {
				if (!element.isConnected) return;
				align();
				if (++frames < 12 && typeof view.requestAnimationFrame === "function") view.requestAnimationFrame(refine);
			};
			view.requestAnimationFrame(refine);
		}
	}, []);

	const value = useMemo<SessionEvidenceContextValue>(
		() => ({
			entries,
			activeKey,
			report,
			remove,
			jumpTo,
			...(keyConditions ? { keyConditions } : {}),
			...(sessionId ? { sessionId } : {}),
			singleTargetId,
		}),
		[entries, activeKey, report, remove, jumpTo, keyConditions, sessionId, singleTargetId],
	);

	return <SessionEvidenceContext.Provider value={value}>{children}</SessionEvidenceContext.Provider>;
}

function excerpt(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function SessionEvidenceCandidates({
	entries,
	keyConditions,
	sessionId,
	singleTargetId,
}: {
	entries: ReadonlyArray<RegisteredOutcome>;
	keyConditions?: ReadonlyArray<FlashcardKeyConditionInput>;
	sessionId?: string;
	singleTargetId?: string;
}) {
	const client = useFlashcardPlugin();
	const missed = useMemo(
		() =>
			entries
				.filter((entry) => !entry.outcome.correct)
				.map((entry) =>
					buildMissedQuestionCandidate(entry.outcome, entry.answer, {
						sessionId,
						nodeId: singleTargetId,
					}),
				),
		[entries, sessionId, singleTargetId],
	);
	const conditions = useMemo(
		() =>
			(keyConditions ?? [])
				.map(buildKeyConditionCandidate)
				.filter((source) => source.question.trim() && source.answer.trim()),
		[keyConditions],
	);
	if (!client.enabled || (missed.length === 0 && conditions.length === 0)) return null;
	return (
		<div
			data-testid="session-evidence-flashcard-candidates"
			className="mt-2 flex flex-col gap-2.5 border-t border-border-subtle pt-2.5"
		>
			{missed.length > 0 && (
				<div className="flex flex-col gap-2">
					<span className="text-xs font-medium text-ink-secondary">
						Missed checks
					</span>
					<FlashcardCandidateList
						sources={missed}
						client={client}
						testId="session-evidence-missed-candidates"
					/>
				</div>
			)}
			{conditions.length > 0 && (
				<div className="flex flex-col gap-2">
					<span className="text-xs font-medium text-ink-secondary">
						Key conditions
					</span>
					<FlashcardCandidateList
						sources={conditions}
						client={client}
						testId="session-evidence-key-conditions"
					/>
				</div>
			)}
		</div>
	);
}

export interface SessionEvidenceLedgerProps {
	completed?: boolean;
	keyConditions?: ReadonlyArray<FlashcardKeyConditionInput>;
}

/** Compact in-session retrospective. Hidden until at least one graded check
 *  has been answered; gives one-click navigation back to confident misses. */
export function SessionEvidenceLedger({ keyConditions, completed }: SessionEvidenceLedgerProps = {}) {
	const evidence = useSessionEvidence();
	const outcomes = useMemo(
		() => (evidence ? [...evidence.entries.values()].map((entry) => entry.outcome) : []),
		[evidence],
	);
	const summary = useMemo(() => summarizeConfidenceCalibration(outcomes), [outcomes]);
	if (!evidence) return null;
	if (summary.checks === 0) {
		const conditions = keyConditions ?? evidence.keyConditions;
		return completed && conditions?.length
			? <SessionEvidenceCandidates entries={[]} keyConditions={conditions} sessionId={evidence.sessionId} />
			: null;
	}
	const line = formatSessionEvidenceSummary(summary);
	if (!line) return null;
	return (
		<section
			aria-label="Session evidence"
			data-testid="session-evidence-retrospective"
			className="mt-2 border-t border-border-subtle pt-3 font-ui"
		>
			<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
				<span className="inline-flex items-center gap-1.5 font-medium text-ink-primary">
					<span aria-hidden className="h-3 w-0.5 rounded-full bg-accent-solid" />
					Session evidence
				</span>
				<span className="tabular-nums text-ink-secondary">
					{summary.checks} {summary.checks === 1 ? "check" : "checks"}
				</span>
				{summary.confidentMisses > 0 && (
					<span className="tabular-nums text-danger-fg">
						{summary.confidentMisses} confident {summary.confidentMisses === 1 ? "miss" : "misses"}
					</span>
				)}
				{summary.unsureButRight > 0 && (
					<span className="tabular-nums text-ink-secondary">
						{summary.unsureButRight} unsure but right
					</span>
				)}
				{summary.caughtGaps > 0 && (
					<span className="tabular-nums text-ink-secondary">
						{summary.caughtGaps} {summary.caughtGaps === 1 ? "unsure miss" : "unsure misses"}
					</span>
				)}
			</div>
			<p className="sr-only">{line}</p>
			{summary.highConfidenceMisses.length > 0 && (
				<div className="mt-2 flex flex-wrap items-center gap-1.5">
					<span className="text-xs text-ink-tertiary">Review confident misses</span>
					{summary.highConfidenceMisses.map((miss, index) => {
						const text = excerpt(miss.questionText);
						const label = text || `Miss ${index + 1}`;
						return (
							<button
								key={miss.key}
								type="button"
								data-testid="evidence-miss-link"
								onClick={() => evidence.jumpTo(miss.key)}
								aria-label={`Jump to confident miss (${miss.confidence}% confidence): ${label}`}
								title={text || undefined}
								className="inline-flex max-w-full items-center gap-1.5 rounded-control border border-danger-border bg-danger-subtle px-2 py-0.5 text-left text-xs text-danger-fg transition-colors hover:border-danger-fg focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-border"
							>
								<span className="shrink-0 font-medium tabular-nums">{miss.confidence}%</span>
								<span className="max-w-[34ch] truncate">{label}</span>
								<ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0" strokeWidth={1.6} />
							</button>
						);
					})}
				</div>
			)}
			<SessionEvidenceCandidates
				entries={[...evidence.entries.values()]}
				keyConditions={keyConditions ?? evidence.keyConditions}
				sessionId={evidence.sessionId}
				singleTargetId={evidence.singleTargetId}
			/>
		</section>
	);
}

/** Reusable Finish-dialog evidence line for graded local answers. Renders
 *  nothing when there are no graded quiz records. */
export function SessionEvidenceSummary({
	answers,
	className,
}: {
	answers: ReadonlyArray<QuestionAnswerData>;
	className?: string;
}) {
	const summary = summarizeAnswerRecords(answers);
	const line = formatSessionEvidenceSummary(summary);
	if (!line) return null;
	return (
		<p
			data-testid="session-evidence-summary"
			className={className ?? "text-xs text-ink-tertiary"}
		>
			{line}
		</p>
	);
}

/** Hook seam for an AnsweredCard to publish its graded record (if any). */
export function useReportSessionEvidence(
	answer: QuestionAnswerData,
	keySource: string | undefined,
	elementRef: { current: HTMLElement | null },
): boolean {
	const fallbackId = useId();
	const key = keySource ?? fallbackId;
	const evidence = useSessionEvidence();
	const outcome = useMemo(() => readGradedOutcome(answer, key), [answer, key]);
	const report = evidence?.report;
	const remove = evidence?.remove;
	const correct = outcome?.correct;
	const dontKnow = outcome?.dontKnow;
	const confidence = outcome?.confidence ?? null;
	const questionText = outcome?.questionText;
	const answeredAt = outcome?.answeredAt;
	useEffect(() => {
		if (!report || !remove || !outcome) return;
		report(key, outcome, elementRef.current, answer);
		return () => remove(key);
		// The primitives identify the record; report/remove are stable callbacks.
	}, [report, remove, key, correct, dontKnow, confidence, questionText, answeredAt]);
	return evidence?.activeKey === key;
}

/** Exposed for tests and future wiring: raw answer records → outcomes. */
export { gradedOutcomesFromAnswers };
