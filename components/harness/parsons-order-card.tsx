"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
	ArrowDownIcon,
	ArrowUpIcon,
	BanIcon,
	CheckCircle2Icon,
	RotateCcwIcon,
	XCircleIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import {
	evaluateParsonsSubmission,
	validateParsonsItems,
	type ParsonsEvaluationResult,
	type ParsonsItem,
} from "@/src/core";
import { cn } from "@/lib/utils";

/** Unsubmitted Parsons ordering draft (ephemeral, never persisted). */
export interface ParsonsDraft {
	sequenceIds: string[];
	excludedIds: string[];
}

/**
 * Pure helper: moves an item one slot up or down inside `order`.
 * Returns a new array; leaves `order` unchanged if the move is out of bounds.
 */
export function moveParsonsItem(
	order: ReadonlyArray<string>,
	id: string,
	direction: "up" | "down",
): string[] {
	const index = order.indexOf(id);
	if (index === -1) return [...order];
	const target = direction === "up" ? index - 1 : index + 1;
	if (target < 0 || target >= order.length) return [...order];
	const next = [...order];
	const [item] = next.splice(index, 1);
	next.splice(target, 0, item!);
	return next;
}

/**
 * Pure helper: moves an item from the active solution sequence into the
 * distractor exclusion bin.
 */
export function excludeParsonsItem(
	sequenceIds: ReadonlyArray<string>,
	excludedIds: ReadonlyArray<string>,
	id: string,
): { sequenceIds: string[]; excludedIds: string[] } {
	if (!sequenceIds.includes(id)) {
		return { sequenceIds: [...sequenceIds], excludedIds: [...excludedIds] };
	}
	return {
		sequenceIds: sequenceIds.filter((x) => x !== id),
		excludedIds: excludedIds.includes(id) ? [...excludedIds] : [...excludedIds, id],
	};
}

/**
 * Pure helper: restores an item from the distractor exclusion bin back to the
 * end of the active solution sequence.
 */
export function restoreParsonsItem(
	sequenceIds: ReadonlyArray<string>,
	excludedIds: ReadonlyArray<string>,
	id: string,
): { sequenceIds: string[]; excludedIds: string[] } {
	if (!excludedIds.includes(id)) {
		return { sequenceIds: [...sequenceIds], excludedIds: [...excludedIds] };
	}
	return {
		sequenceIds: sequenceIds.includes(id) ? [...sequenceIds] : [...sequenceIds, id],
		excludedIds: excludedIds.filter((x) => x !== id),
	};
}

/** Unique, non-empty item ids in authored (initial display) order. */
export function parsonsItemIds(items: ReadonlyArray<ParsonsItem>): string[] {
	const ids: string[] = [];
	const seen = new Set<string>();
	for (const raw of Array.isArray(items) ? items : []) {
		const item = raw && typeof raw === "object" ? (raw as Partial<ParsonsItem>) : null;
		const id = typeof item?.id === "string" ? item.id : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		ids.push(id);
	}
	return ids;
}

/** Normalizes a restored/untrusted draft against the current item ids. */
export function normalizeParsonsDraft(
	draft: ParsonsDraft | undefined,
	items: ReadonlyArray<ParsonsItem>,
): ParsonsDraft | undefined {
	if (!draft || typeof draft !== "object") return undefined;
	const valid = new Set(parsonsItemIds(items));
	const seen = new Set<string>();
	const sequenceIds: string[] = [];
	for (const id of Array.isArray(draft.sequenceIds) ? draft.sequenceIds : []) {
		if (typeof id !== "string" || !valid.has(id) || seen.has(id)) continue;
		seen.add(id);
		sequenceIds.push(id);
	}
	const excludedIds: string[] = [];
	for (const id of Array.isArray(draft.excludedIds) ? draft.excludedIds : []) {
		if (typeof id !== "string" || !valid.has(id) || seen.has(id)) continue;
		seen.add(id);
		excludedIds.push(id);
	}
	return { sequenceIds, excludedIds };
}

export interface ParsonsOrderViewProps {
	items: ReadonlyArray<ParsonsItem>;
	sequenceIds: ReadonlyArray<string>;
	excludedIds: ReadonlyArray<string>;
	disabled?: boolean;
	/** Closed-book exam mode hides instant correctness/accuracy feedback. */
	examMode?: boolean;
	/** Practice-mode grading result shown after an accepted submission. */
	evaluation?: ParsonsEvaluationResult | null;
	/** Exam-mode acknowledgement shown after an accepted submission. */
	recorded?: boolean;
	statement?: string;
	actions?: ReactNode;
	onMove?: (id: string, direction: "up" | "down") => void;
	onExclude?: (id: string) => void;
	onRestore?: (id: string) => void;
	className?: string;
}

/**
 * Controlled Q4 Parsons ordering editor. The host owns the draft so it can
 * preserve/reconcile it through folding, preparation failure and undo-skip.
 */
export function ParsonsOrderView({
	items,
	sequenceIds,
	excludedIds,
	disabled = false,
	examMode = false,
	evaluation = null,
	recorded = false,
	statement,
	actions,
	onMove,
	onExclude,
	onRestore,
	className,
}: ParsonsOrderViewProps) {
	const itemMap = useMemo(() => {
		const map = new Map<string, ParsonsItem>();
		for (const raw of Array.isArray(items) ? items : []) {
			if (!raw || typeof raw !== "object") continue;
			if (typeof raw.id !== "string" || typeof raw.text !== "string" || map.has(raw.id)) continue;
			map.set(raw.id, raw);
		}
		return map;
	}, [items]);
	const validation = useMemo(() => validateParsonsItems(items, { legacy: true }), [items]);
	const sectionRef = useRef<HTMLElement>(null);
	const pendingFocusRef = useRef<{ zone: "step" | "excluded"; id: string } | null>(null);

	const handleExclude = (id: string) => {
		if (disabled) return;
		if (onExclude && sequenceIds.includes(id)) pendingFocusRef.current = { zone: "excluded", id };
		onExclude?.(id);
	};

	const handleRestore = (id: string) => {
		if (disabled) return;
		if (onRestore && excludedIds.includes(id)) pendingFocusRef.current = { zone: "step", id };
		onRestore?.(id);
	};

	// Exclude/restore unmounts the focused row and mounts it in the other zone;
	// move focus with the row so keyboard flow is preserved (never a body drop).
	useLayoutEffect(() => {
		const pending = pendingFocusRef.current;
		if (!pending) return;
		pendingFocusRef.current = null;
		const root = sectionRef.current;
		if (!root) return;
		const testId = `parsons-${pending.zone}-${pending.id}`;
		const target = Array.from(root.querySelectorAll<HTMLElement>("[data-testid]"))
			.find((element) => element.getAttribute("data-testid") === testId);
		target?.focus();
	});

	const onSequenceKeyDown = (e: KeyboardEvent<HTMLElement>, id: string) => {
		if (disabled) return;
		if (e.key === "ArrowUp") {
			e.preventDefault();
			e.stopPropagation();
			onMove?.(id, "up");
		} else if (e.key === "ArrowDown") {
			e.preventDefault();
			e.stopPropagation();
			onMove?.(id, "down");
		} else if (e.key === "Delete" || e.key === "Backspace" || e.key === "ArrowRight") {
			e.preventDefault();
			e.stopPropagation();
			handleExclude(id);
		}
	};

	const onExcludedKeyDown = (e: KeyboardEvent<HTMLElement>, id: string) => {
		if (disabled) return;
		if (e.key === "Enter" || e.key === " " || e.key === "ArrowLeft" || e.key === "Backspace") {
			e.preventDefault();
			e.stopPropagation();
			handleRestore(id);
		}
	};

	const showFeedback = recorded || (evaluation !== null && evaluation !== undefined);
	return (
		<section
			ref={sectionRef}
			data-testid="parsons-order-card"
			className={cn("min-w-0 rounded-card border border-border/75 bg-card p-4 text-card-foreground", className)}
		>
			<div className="mb-2 flex flex-wrap items-center justify-between gap-2">
				<div className="flex items-center gap-2">
					<span className="font-ui text-xs font-medium uppercase tracking-wide text-muted-foreground">
						Q4 · Parsons Ordering
					</span>
					{examMode && <StatusBadge text="Closed-book" color="var(--lh-warning)" />}
				</div>
				<span className="font-mono text-xs text-muted-foreground">
					↑/↓ reorder · →/Del exclude distractor
				</span>
			</div>

			{statement && (
				<p className="mb-3 text-sm leading-relaxed text-foreground">{statement}</p>
			)}

			{!validation.valid && (
				<p role="alert" className="mb-3 text-xs text-error">
					{validation.errors.join("; ")}
				</p>
			)}

			<div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
				{/* Active solution sequence */}
				<div
					data-testid="parsons-sequence-zone"
					aria-label="Ordered solution steps"
					className="min-w-0 rounded-card border border-border/75 bg-background/60 p-2.5"
				>
					<div className="mb-2 flex items-center justify-between font-ui text-xs font-medium uppercase tracking-wide text-muted-foreground">
						<span>Solution Sequence (<span className="font-mono tabular-nums">{sequenceIds.length}</span>)</span>
					</div>
					{sequenceIds.length === 0 ? (
						<p className="py-4 text-center font-ui text-xs text-muted-foreground">
							All steps excluded. Restore steps from the distractor bin.
						</p>
					) : (
						<ol className="flex flex-col gap-1.5">
							{sequenceIds.map((id, idx) => {
								const item = itemMap.get(id);
								if (!item) return null;
								return (
									<li
										key={id}
										tabIndex={disabled ? -1 : 0}
										data-testid={`parsons-step-${id}`}
										data-order-index={idx}
										onKeyDown={(e) => onSequenceKeyDown(e, id)}
										className="flex min-w-0 items-center gap-2 rounded-control border border-border/75 bg-card px-2.5 py-2 text-sm outline-none transition-colors focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/40"
									>
										<span className="w-5 shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
											{idx + 1}.
										</span>
										<span className="min-w-0 flex-1 [overflow-wrap:anywhere] font-mono text-xs sm:text-sm">
											{item.text}
										</span>
										<div className="flex shrink-0 items-center gap-1">
											<Button
												type="button"
												variant="ghost"
												size="icon-xs"
												aria-label={`Move ${item.text} up`}
												data-testid={`parsons-move-up-${id}`}
												disabled={disabled || idx === 0}
												onClick={() => onMove?.(id, "up")}
											>
												<ArrowUpIcon className="size-3.5" />
											</Button>
											<Button
												type="button"
												variant="ghost"
												size="icon-xs"
												aria-label={`Move ${item.text} down`}
												data-testid={`parsons-move-down-${id}`}
												disabled={disabled || idx === sequenceIds.length - 1}
												onClick={() => onMove?.(id, "down")}
											>
												<ArrowDownIcon className="size-3.5" />
											</Button>
											<Button
												type="button"
												variant="ghost"
												size="icon-xs"
												aria-label={`Exclude ${item.text} as distractor`}
												data-testid={`parsons-exclude-${id}`}
												disabled={disabled}
												onClick={() => handleExclude(id)}
											>
												<BanIcon className="size-3.5" />
											</Button>
										</div>
									</li>
								);
							})}
						</ol>
					)}
				</div>

				{/* Distractor exclusion bin */}
				<div
					data-testid="parsons-distractor-zone"
					aria-label="Distractor exclusion bin"
					className="min-w-0 rounded-card border border-dashed border-border/75 bg-background/35 p-2.5"
				>
					<div className="mb-2 flex items-center justify-between font-ui text-xs font-medium uppercase tracking-wide text-muted-foreground">
						<span>Distractor Bin (<span className="font-mono tabular-nums">{excludedIds.length}</span>)</span>
					</div>
					{excludedIds.length === 0 ? (
						<p className="py-4 text-center font-ui text-xs text-muted-foreground">
							Move irrelevant or decoy steps here.
						</p>
					) : (
						<ul className="flex flex-col gap-1.5">
							{excludedIds.map((id) => {
								const item = itemMap.get(id);
								if (!item) return null;
								return (
									<li
										key={id}
										tabIndex={disabled ? -1 : 0}
										data-testid={`parsons-excluded-${id}`}
										onKeyDown={(e) => onExcludedKeyDown(e, id)}
										className="flex min-w-0 items-center gap-2 rounded-control border border-border/65 bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/40"
									>
										<span className="min-w-0 flex-1 [overflow-wrap:anywhere] font-mono line-through">
											{item.text}
										</span>
										<Button
											type="button"
											variant="ghost"
											size="icon-xs"
											aria-label={`Restore ${item.text} to sequence`}
											data-testid={`parsons-restore-${id}`}
											disabled={disabled}
											onClick={() => handleRestore(id)}
										>
											<RotateCcwIcon className="size-3.5" />
										</Button>
									</li>
								);
							})}
						</ul>
					)}
				</div>
			</div>

			{(showFeedback || actions) && (
				<div className="mt-3 flex flex-wrap items-center justify-between gap-2">
					<div className="font-ui text-xs text-muted-foreground">
						{recorded && examMode && (
							<span data-testid="parsons-exam-recorded" className="text-warning">
								Order recorded — grading &amp; explanation revealed after exam submission.
							</span>
						)}
						{evaluation && !examMode && (
							<div data-testid="parsons-evaluation-feedback" className="flex flex-wrap items-center gap-2">
								{evaluation.passed ? (
									<span className="inline-flex items-center gap-1.5 rounded-control border border-success/40 bg-success/10 px-2.5 py-1 font-medium text-foreground">
										<CheckCircle2Icon className="size-3.5 text-success" />
										Exact sequence &amp; distractors rejected (<span className="font-mono">100%</span>)
									</span>
								) : (
									<span className="inline-flex items-center gap-1.5 rounded-control border border-warning/40 bg-warning/10 px-2.5 py-1 font-medium text-foreground">
										<XCircleIcon className="size-3.5 text-warning" />
										Accuracy <span className="font-mono">{Math.round(evaluation.orderAccuracy * 100)}%</span>
										{evaluation.includedDistractors.length > 0 &&
											` · ${evaluation.includedDistractors.length} distractor(s) included`}
										{evaluation.missingRequired.length > 0 &&
											` · ${evaluation.missingRequired.length} required step(s) excluded`}
										{evaluation.outOfOrderIds.length > 0 &&
											` · ${evaluation.outOfOrderIds.length} step(s) out of order`}
									</span>
								)}
							</div>
						)}
					</div>
					{actions}
				</div>
			)}
		</section>
	);
}

export interface ParsonsSubmissionPayload {
	submittedOrder: string[];
	excludedIds: string[];
	evaluation: ParsonsEvaluationResult;
}

export interface ParsonsOrderCardProps {
	items: ReadonlyArray<ParsonsItem>;
	statement?: string;
	initialSequenceIds?: ReadonlyArray<string>;
	initialExcludedIds?: ReadonlyArray<string>;
	disabled?: boolean;
	/** Closed-book exam mode hides instant correctness/accuracy feedback. */
	examMode?: boolean;
	submitLabel?: string;
	onOrderChange?: (sequenceIds: string[], excludedIds: string[]) => void;
	onSubmit?: (payload: ParsonsSubmissionPayload) => void;
	className?: string;
}

/**
 * Standalone Q4 Parsons card wrapper (kept for direct harness/legacy use).
 * State resets only when the authored item content changes, never on ordinary
 * parent rerenders with a fresh array reference (which could lose the draft).
 */
export function ParsonsOrderCard({
	items,
	statement,
	initialSequenceIds,
	initialExcludedIds,
	disabled = false,
	examMode = false,
	submitLabel = "Submit Order",
	onOrderChange,
	onSubmit,
	className,
}: ParsonsOrderCardProps) {
	const buildDefault = useCallback((): ParsonsDraft => {
		const ids = parsonsItemIds(items);
		const valid = new Set(ids);
		const seen = new Set<string>();
		const allowed = (list?: ReadonlyArray<string>) => {
			const out: string[] = [];
			for (const id of list ?? []) {
				if (typeof id !== "string" || !valid.has(id) || seen.has(id)) continue;
				seen.add(id);
				out.push(id);
			}
			return out;
		};
		if (initialSequenceIds) {
			const sequenceIds = allowed(initialSequenceIds);
			const excludedIds = allowed(initialExcludedIds);
			return { sequenceIds, excludedIds };
		}
		const excludedSet = new Set(initialExcludedIds ?? []);
		return { sequenceIds: ids.filter((id) => !excludedSet.has(id)), excludedIds: allowed(initialExcludedIds) };
	}, [items, initialSequenceIds, initialExcludedIds]);

	const identity = useMemo(() => {
		const itemPart = (Array.isArray(items) ? items : [])
			.map((raw) => {
				const item = raw && typeof raw === "object" ? (raw as Partial<ParsonsItem>) : null;
				return `${item?.id ?? ""}\u0000${item?.text ?? ""}\u0000${item?.isDistractor === true ? "1" : "0"}\u0000${item?.orderIndex ?? ""}`;
			})
			.join("\u0001");
		const initialPart = JSON.stringify({
			sequenceIds: initialSequenceIds ? [...initialSequenceIds] : null,
			excludedIds: initialExcludedIds ? [...initialExcludedIds] : null,
		});
		return `${itemPart}\u0002${initialPart}`;
	}, [items, initialSequenceIds, initialExcludedIds]);

	const [identityState, setIdentityState] = useState(identity);
	const [draft, setDraft] = useState<ParsonsDraft>(() => buildDefault());
	const [submittedEval, setSubmittedEval] = useState<{ identity: string; evaluation: ParsonsEvaluationResult } | null>(null);
	const [submittedRecorded, setSubmittedRecorded] = useState<{ identity: string; recorded: boolean } | null>(null);

	// Derived state reset during render (no effect loop): only a real content
	// change resets local ordering; ordinary rerenders preserve the draft.
	if (identityState !== identity) {
		setIdentityState(identity);
		setDraft(buildDefault());
		setSubmittedEval(null);
		setSubmittedRecorded(null);
	}

	const commitState = useCallback(
		(nextSeq: string[], nextExcl: string[]) => {
			setDraft({ sequenceIds: nextSeq, excludedIds: nextExcl });
			setSubmittedEval(null);
			setSubmittedRecorded(null);
			onOrderChange?.(nextSeq, nextExcl);
		},
		[onOrderChange],
	);

	const handleMove = (id: string, direction: "up" | "down") => {
		if (disabled) return;
		const nextSeq = moveParsonsItem(draft.sequenceIds, id, direction);
		if (nextSeq.every((v, i) => v === draft.sequenceIds[i])) return;
		commitState(nextSeq, draft.excludedIds);
	};

	const handleExclude = (id: string) => {
		if (disabled) return;
		const next = excludeParsonsItem(draft.sequenceIds, draft.excludedIds, id);
		commitState(next.sequenceIds, next.excludedIds);
	};

	const handleRestore = (id: string) => {
		if (disabled) return;
		const next = restoreParsonsItem(draft.sequenceIds, draft.excludedIds, id);
		commitState(next.sequenceIds, next.excludedIds);
	};

	const handleSubmit = () => {
		if (disabled || draft.sequenceIds.length === 0) return;
		const evaluation = evaluateParsonsSubmission(items, draft.sequenceIds);
		setSubmittedEval({ identity, evaluation });
		setSubmittedRecorded({ identity, recorded: true });
		onSubmit?.({ submittedOrder: draft.sequenceIds, excludedIds: draft.excludedIds, evaluation });
	};

	const evaluation = submittedEval?.identity === identity ? submittedEval.evaluation : null;
	const recorded = submittedRecorded?.identity === identity ? submittedRecorded.recorded : false;

	return (
		<ParsonsOrderView
			items={items}
			sequenceIds={draft.sequenceIds}
			excludedIds={draft.excludedIds}
			disabled={disabled}
			examMode={examMode}
			evaluation={evaluation}
			recorded={recorded}
			statement={statement}
			className={className}
			onMove={handleMove}
			onExclude={handleExclude}
			onRestore={handleRestore}
			actions={
				<Button
					type="button"
					size="sm"
					data-testid="parsons-submit-btn"
					disabled={disabled || draft.sequenceIds.length === 0}
					onClick={handleSubmit}
				>
					{submitLabel}
				</Button>
			}
		/>
	);
}
