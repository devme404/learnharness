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
import { ArrowUpRightIcon, ChevronDownIcon } from "lucide-react";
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
	buildCandidateFromSeed,
	buildMissedQuestionCandidate,
} from "@/components/flashcards/candidate-source";
import { FlashcardCandidateList } from "@/components/flashcards/flashcard-candidate-action";
import type {
	FlashcardCandidateSource,
	FlashcardKeyConditionInput,
} from "@/components/flashcards/types";
import {
	useFlashcardPlugin,
	type FlashcardPluginClient,
} from "@/components/flashcards/use-flashcard-plugin";

export interface RegisteredOutcome {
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

export const MAX_FLASHCARD_RECOMMENDATIONS = 2;
const MAX_RECOMMENDATION_POOL = 12;

function recommendationPriority(
	entry: RegisteredOutcome | undefined,
	source: FlashcardCandidateSource,
	index: number,
): number {
	if (entry) {
		const confidence = entry.outcome.confidence;
		if (entry.outcome.dontKnow) return 2500 - index;
		if (confidence !== null && confidence >= 70) return 4000 + confidence - index;
		return 3000 + (confidence ?? 0) - index;
	}
	if (source.origin === "missed_practice") return 2000 - index;
	if (source.kind === "key_condition") return 1000 - index;
	return 1500 - index;
}

function recommendationFingerprint(source: FlashcardCandidateSource): string {
	return `${source.question.replace(/\s+/g, " ").trim()}\n${source.answer.replace(/\s+/g, " ").trim()}`;
}

/** Build a bounded, deduplicated, quality-filtered recommendation pool. The
 * UI selects at most two candidates for the whole session; the larger pool
 * only supplies candidates when the initial status check suppresses the top. */
export function buildFlashcardRecommendationPool(
	entries: ReadonlyArray<RegisteredOutcome>,
	seeds: ReadonlyArray<FlashcardKeyConditionInput> | undefined,
	extras: { sessionId?: string; singleTargetId?: string } = {},
): FlashcardCandidateSource[] {
	const ranked: Array<{ source: FlashcardCandidateSource; priority: number; order: number }> = [];
	const seenKeys = new Set<string>();
	const seenContent = new Set<string>();
	let order = 0;
	const add = (
		source: FlashcardCandidateSource | null,
		entry: RegisteredOutcome | undefined,
		index: number,
	) => {
		if (!source) return;
		if (seenKeys.has(source.sourceKey)) return;
		const fingerprint = recommendationFingerprint(source);
		if (seenContent.has(fingerprint)) return;
		seenKeys.add(source.sourceKey);
		seenContent.add(fingerprint);
		ranked.push({
			source,
			priority: recommendationPriority(entry, source, index),
			order: order++,
		});
	};
	for (const [index, entry] of entries.entries()) {
		if (entry.outcome.correct) continue;
		add(
			buildMissedQuestionCandidate(entry.outcome, entry.answer, {
				sessionId: extras.sessionId,
				nodeId: extras.singleTargetId,
			}),
			entry,
			index,
		);
	}
	for (const [index, seed] of (seeds ?? []).entries()) {
		add(buildCandidateFromSeed(seed), undefined, index);
	}
	ranked.sort((a, b) => b.priority - a.priority || a.order - b.order);
	return ranked.slice(0, MAX_RECOMMENDATION_POOL).map((item) => item.source);
}

function suppressedSourceKeysFromStatus(result: unknown): Set<string> {
	const out = new Set<string>();
	const record =
		result && typeof result === "object" && !Array.isArray(result)
			? (result as Record<string, unknown>)
			: undefined;
	if (!record) return out;
	if (Array.isArray(record.suppressedSourceKeys)) {
		for (const key of record.suppressedSourceKeys) {
			if (typeof key === "string" && key.trim()) out.add(key.trim());
		}
	}
	if (Array.isArray(record.sources)) {
		for (const entry of record.sources) {
			const key =
				entry && typeof entry === "object"
					? (entry as { sourceKey?: unknown }).sourceKey
					: undefined;
			if (typeof key === "string" && key.trim()) out.add(key.trim());
		}
	}
	if (record.saved && typeof record.saved === "object" && !Array.isArray(record.saved)) {
		for (const key of Object.keys(record.saved as Record<string, unknown>)) {
			if (key.trim()) out.add(key.trim());
		}
	}
	return out;
}

function SessionEvidenceRecommendations({
	pool,
}: {
	pool: ReadonlyArray<FlashcardCandidateSource>;
}) {
	const client = useFlashcardPlugin();
	const candidateSignature = pool
		.map((source) => `${source.sourceKey}\u0001${source.question}\u0001${source.answer}\u0001${source.nodeId ?? ""}`)
		.join("\u0000");
	const [snapshot, setSnapshot] = useState<{
		signature: string;
		suppressed: ReadonlySet<string>;
	} | null>(null);
	const [dismissed, setDismissed] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	// Per-session suggestion budget: once a card has been shown, saving or
	// ignoring it never pulls a replacement from the larger pool.
	const suggestedKeysRef = useRef<string[]>([]);

	useEffect(() => {
		if (!client.enabled || pool.length === 0) {
			setSnapshot(null);
			return;
		}
		let live = true;
		const payload = {
			sourceKeys: pool.map((source) => source.sourceKey),
			candidates: pool.map((source) => ({
				sourceKey: source.sourceKey,
				question: source.question,
				answer: source.answer,
				...(source.nodeId ? { nodeId: source.nodeId } : {}),
			})),
		};
		void client
			.call<{
				saved?: Record<string, unknown>;
				sources?: Array<{ sourceKey?: string }>;
				suppressedSourceKeys?: string[];
			}>("candidate-status", payload)
			.then((result) => {
				if (!live) return;
				const suppressed = suppressedSourceKeysFromStatus(result);
				const suggested = suggestedKeysRef.current;
				if (suggested.length < MAX_FLASHCARD_RECOMMENDATIONS) {
					const chosenByKey = new Map(
						pool
							.filter((source) => suggested.includes(source.sourceKey))
							.map((source) => [source.sourceKey, source] as const),
					);
					const chosenContent = new Set(
						[...chosenByKey.values()].map(recommendationFingerprint),
					);
					for (const source of pool) {
						if (suggested.length >= MAX_FLASHCARD_RECOMMENDATIONS) break;
						if (suppressed.has(source.sourceKey) || chosenByKey.has(source.sourceKey)) continue;
						const fingerprint = recommendationFingerprint(source);
						if (chosenContent.has(fingerprint)) continue;
						suggested.push(source.sourceKey);
						chosenByKey.set(source.sourceKey, source);
						chosenContent.add(fingerprint);
					}
				}
				setSnapshot({ signature: candidateSignature, suppressed });
			})
			.catch(() => {
				if (!live) return;
				// Fail closed: if suppression cannot be verified, show nothing.
				setSnapshot(null);
			});
		return () => {
			live = false;
		};
		// client.call is a stable callback; candidateSignature tracks pool content.
	}, [client.enabled, client.call, candidateSignature]);

	if (!client.enabled || !snapshot || snapshot.signature !== candidateSignature) return null;
	const byKey = new Map(pool.map((source) => [source.sourceKey, source] as const));
	const visible: FlashcardCandidateSource[] = [];
	const visibleContent = new Set<string>();
	for (const key of suggestedKeysRef.current) {
		if (visible.length >= MAX_FLASHCARD_RECOMMENDATIONS) break;
		if (snapshot.suppressed.has(key) || dismissed.has(key)) continue;
		const source = byKey.get(key);
		if (!source) continue;
		const fingerprint = recommendationFingerprint(source);
		if (visibleContent.has(fingerprint)) continue;
		visibleContent.add(fingerprint);
		visible.push(source);
	}
	if (visible.length === 0) return null;
	return (
		<RecommendationDisclosure
			candidates={visible}
			client={client}
			onIgnored={(sourceKey) => {
				setDismissed((previous) => {
					const next = new Set(previous);
					next.add(sourceKey);
					return next;
				});
			}}
		/>
	);
}

function RecommendationDisclosure({
	candidates,
	client,
	onIgnored,
}: {
	candidates: ReadonlyArray<FlashcardCandidateSource>;
	client: FlashcardPluginClient;
	onIgnored: (sourceKey: string) => void;
}) {
	const [open, setOpen] = useState(false);
	return (
		<div
			data-testid="flashcard-recommendations"
			className="mt-2 border-t border-border-subtle pt-2"
		>
			<button
				type="button"
				data-testid="flashcard-recommendations-toggle"
				aria-expanded={open}
				onClick={() => setOpen((value) => !value)}
				className="inline-flex items-center gap-1 text-xs font-medium text-ink-tertiary transition-colors hover:text-ink-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-border"
			>
				<span>Recommended flashcards</span>
				<span className="tabular-nums">{candidates.length}</span>
				<ChevronDownIcon
					aria-hidden
					className={`size-3.5 transition-transform ${open ? "rotate-180" : ""}`}
				/>
			</button>
			{open && (
				<div className="mt-2" data-testid="flashcard-recommendations-body">
					<FlashcardCandidateList
						sources={candidates}
						client={client}
						testId="session-evidence-flashcard-candidates"
						onIgnored={onIgnored}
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
 *  has been answered; gives one-click navigation back to confident misses.
 *  Flashcard recommendations are a collapsed, unobtrusive addition only at
 *  the end of a completed session. */
export function SessionEvidenceLedger({ keyConditions, completed }: SessionEvidenceLedgerProps = {}) {
	const evidence = useSessionEvidence();
	const entries = useMemo(
		() => (evidence ? [...evidence.entries.values()] : []),
		[evidence],
	);
	const outcomes = useMemo(
		() => entries.map((entry) => entry.outcome),
		[entries],
	);
	const summary = useMemo(() => summarizeConfidenceCalibration(outcomes), [outcomes]);
	const seeds = keyConditions ?? evidence?.keyConditions;
	const recommendationPool = useMemo(
		() =>
			evidence
				? buildFlashcardRecommendationPool(entries, seeds, {
						sessionId: evidence.sessionId,
						singleTargetId: evidence.singleTargetId,
					})
				: [],
		[evidence, entries, seeds],
	);
	if (!evidence) return null;
	if (summary.checks === 0) {
		if (!completed || recommendationPool.length === 0) return null;
		return (
			<section
				aria-label="Flashcard recommendations"
				className="mt-2 border-t border-border-subtle pt-3 font-ui"
			>
				<SessionEvidenceRecommendations pool={recommendationPool} />
			</section>
		);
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
			{completed && recommendationPool.length > 0 && (
				<SessionEvidenceRecommendations pool={recommendationPool} />
			)}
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
