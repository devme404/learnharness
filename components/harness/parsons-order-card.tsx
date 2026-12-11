"use client";

import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from "react";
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
 * Q4 Parsons Problem ordering card: lets the learner reorder proof/code steps
 * via Up/Down buttons or keyboard shortcuts (ArrowUp/ArrowDown) and move
 * distractors in/out of an exclusion bin, grading via pure `evaluateParsonsSubmission`.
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
	const itemMap = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
	const validation = useMemo(() => validateParsonsItems(items), [items]);

	const defaultSequence = useMemo(() => {
		if (initialSequenceIds) {
			return initialSequenceIds.filter((id) => itemMap.has(id));
		}
		const excludedSet = new Set(initialExcludedIds ?? []);
		return items.map((i) => i.id).filter((id) => !excludedSet.has(id));
	}, [items, itemMap, initialSequenceIds, initialExcludedIds]);

	const defaultExcluded = useMemo(() => {
		if (!initialExcludedIds) return [];
		return initialExcludedIds.filter((id) => itemMap.has(id));
	}, [itemMap, initialExcludedIds]);

	const [sequenceIds, setSequenceIds] = useState<string[]>(defaultSequence);
	const [excludedIds, setExcludedIds] = useState<string[]>(defaultExcluded);
	const [submittedEval, setSubmittedEval] = useState<ParsonsEvaluationResult | null>(null);
	const [submittedRecorded, setSubmittedRecorded] = useState(false);

	// Reset local ordering when the incoming item set identity changes.
	const itemsSignature = useMemo(() => items.map((i) => i.id).join("|"), [items]);
	useEffect(() => {
		setSequenceIds(defaultSequence);
		setExcludedIds(defaultExcluded);
		setSubmittedEval(null);
		setSubmittedRecorded(false);
	}, [itemsSignature, defaultSequence, defaultExcluded]);

	const commitState = useCallback(
		(nextSeq: string[], nextExcl: string[]) => {
			setSequenceIds(nextSeq);
			setExcludedIds(nextExcl);
			setSubmittedEval(null);
			setSubmittedRecorded(false);
			onOrderChange?.(nextSeq, nextExcl);
		},
		[onOrderChange],
	);

	const handleMove = useCallback(
		(id: string, direction: "up" | "down") => {
			if (disabled) return;
			const nextSeq = moveParsonsItem(sequenceIds, id, direction);
			if (nextSeq.every((v, i) => v === sequenceIds[i])) return;
			commitState(nextSeq, excludedIds);
		},
		[disabled, sequenceIds, excludedIds, commitState],
	);

	const handleExclude = useCallback(
		(id: string) => {
			if (disabled) return;
			const next = excludeParsonsItem(sequenceIds, excludedIds, id);
			commitState(next.sequenceIds, next.excludedIds);
		},
		[disabled, sequenceIds, excludedIds, commitState],
	);

	const handleRestore = useCallback(
		(id: string) => {
			if (disabled) return;
			const next = restoreParsonsItem(sequenceIds, excludedIds, id);
			commitState(next.sequenceIds, next.excludedIds);
		},
		[disabled, sequenceIds, excludedIds, commitState],
	);

	const onSequenceKeyDown = (e: KeyboardEvent<HTMLElement>, id: string) => {
		if (disabled) return;
		if (e.key === "ArrowUp") {
			e.preventDefault();
			handleMove(id, "up");
		} else if (e.key === "ArrowDown") {
			e.preventDefault();
			handleMove(id, "down");
		} else if (e.key === "Delete" || e.key === "Backspace" || e.key === "ArrowRight") {
			e.preventDefault();
			handleExclude(id);
		}
	};

	const onExcludedKeyDown = (e: KeyboardEvent<HTMLElement>, id: string) => {
		if (disabled) return;
		if (e.key === "Enter" || e.key === " " || e.key === "ArrowLeft" || e.key === "Backspace") {
			e.preventDefault();
			handleRestore(id);
		}
	};

	const handleSubmit = () => {
		if (disabled || sequenceIds.length === 0) return;
		const evaluation = evaluateParsonsSubmission(items, sequenceIds);
		setSubmittedEval(evaluation);
		setSubmittedRecorded(true);
		onSubmit?.({ submittedOrder: sequenceIds, excludedIds, evaluation });
	};

	return (
		<section
			data-testid="parsons-order-card"
			className={cn("rounded-card border border-border/75 bg-card p-4 text-card-foreground", className)}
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

			<div className="grid gap-3 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
				{/* Active solution sequence */}
				<div
					data-testid="parsons-sequence-zone"
					aria-label="Ordered solution steps"
					className="rounded-card border border-border/75 bg-background/60 p-2.5"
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
										className="flex items-center gap-2 rounded-control border border-border/75 bg-card px-2.5 py-2 text-sm outline-none transition-colors focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/40"
									>
										<span className="w-5 shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
											{idx + 1}.
										</span>
										<span className="min-w-0 flex-1 break-words font-mono text-xs sm:text-sm">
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
												onClick={() => handleMove(id, "up")}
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
												onClick={() => handleMove(id, "down")}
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
					className="rounded-card border border-dashed border-border/75 bg-background/35 p-2.5"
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
										className="flex items-center gap-2 rounded-control border border-border/65 bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/40"
									>
										<span className="min-w-0 flex-1 break-words font-mono line-through">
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

			<div className="mt-3 flex flex-wrap items-center justify-between gap-2">
				<div className="font-ui text-xs text-muted-foreground">
					{submittedRecorded && examMode && (
						<span data-testid="parsons-exam-recorded" className="text-warning">
							Order recorded — grading &amp; explanation revealed after exam submission.
						</span>
					)}
					{submittedEval && !examMode && (
						<div data-testid="parsons-evaluation-feedback" className="flex flex-wrap items-center gap-2">
							{submittedEval.passed ? (
								<span className="inline-flex items-center gap-1.5 rounded-control border border-success/40 bg-success/10 px-2.5 py-1 font-medium text-foreground">
									<CheckCircle2Icon className="size-3.5 text-success" />
									Exact sequence &amp; distractors rejected (<span className="font-mono">100%</span>)
								</span>
							) : (
								<span className="inline-flex items-center gap-1.5 rounded-control border border-warning/40 bg-warning/10 px-2.5 py-1 font-medium text-foreground">
									<XCircleIcon className="size-3.5 text-warning" />
									Accuracy <span className="font-mono">{Math.round(submittedEval.orderAccuracy * 100)}%</span>
									{submittedEval.includedDistractors.length > 0 &&
										` · ${submittedEval.includedDistractors.length} distractor(s) included`}
									{submittedEval.missingRequired.length > 0 &&
										` · ${submittedEval.missingRequired.length} required step(s) excluded`}
									{submittedEval.outOfOrderIds.length > 0 &&
										` · ${submittedEval.outOfOrderIds.length} step(s) out of order`}
								</span>
							)}
						</div>
					)}
				</div>
				<Button
					type="button"
					size="sm"
					data-testid="parsons-submit-btn"
					disabled={disabled || sequenceIds.length === 0}
					onClick={handleSubmit}
				>
					{submitLabel}
				</Button>
			</div>
		</section>
	);
}
