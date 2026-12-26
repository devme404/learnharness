"use client";

import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { finishDictation } from "@/components/dictation";
import { cn } from "@/lib/utils";
import { CONFIDENCE_STOPS } from "@/src/core";
import { CONFIDENCE_COLORS, confidenceRailStyle } from "@/components/confidence-rail";
import { CONFIDENCE_ROW_PAD } from "@/components/question-layout";

// ─── Dtudy question dock presentation extensions ─────────────────────────────
// The ledger tick, the named confidence calibration scale, the skip escape and
// the option-row ledger treatment live here so the dock shell itself stays a
// thin seam over the upstream component.

/** The ledger tick that marks a pending question's label row (Study Ledger). */
export const QC_LABEL_TICK = "h-3 w-0.5 shrink-0 rounded-full bg-accent-solid";

// Shared geometry for the dock's option rows and the answered-card layout
// stand-in. Mirrors the Dtudy design-system v2 control tokens.
export const QC_OPTION_LIST = "flex flex-col gap-2 pb-2";
export const QC_OPTION_ROW = "relative flex items-center gap-3 rounded-control border border-border-subtle px-3 py-2 text-left text-sm outline-none transition-colors";
export const QC_OPTION_MARK = "flex size-4 shrink-0 items-center justify-center border";
// Let markdown wrap or scroll locally rather than widening the row.
export const QC_OPTION_LABEL = "min-w-0";
export const QC_OPTION_LETTER = "text-xs font-medium leading-none";

const QC_CONFIDENCE_ROW = "flex flex-col gap-1.5";
const QC_CONFIDENCE_HEAD = "flex items-baseline justify-between gap-3";
const QC_CONFIDENCE_LABEL = "text-sm font-medium text-ink-secondary";
const QC_CONFIDENCE_TRACK = "relative h-4 min-w-0";
const QC_CONFIDENCE_LEGEND = "flex items-center justify-between text-xs text-ink-tertiary";
// Sized for "100%", shorter values right-aligned against the rail end.
const QC_CONFIDENCE_VALUE = "w-[4ch] shrink-0 text-right text-sm font-medium tabular-nums text-ink-primary";
const CONFIDENCE_HEADING = "Confidence — chance you’re right";

export function DtudyQuestionOptionMark({
	multiple,
	selected,
	letter,
}: {
	multiple: boolean;
	selected: boolean;
	letter?: string;
}) {
	return (
		<span
			className={cn(
				QC_OPTION_MARK,
				multiple ? "rounded-control" : "rounded-full",
				selected ? "border-accent-solid bg-accent-solid text-ink-on-accent" : "border-border-strong",
			)}
		>
			{letter ? (
				<span data-option-letter={letter} className={cn(QC_OPTION_LETTER, !selected && "text-ink-tertiary")}>
					{letter}
				</span>
			) : (
				selected && (
					<span className={cn(multiple ? "text-base leading-none" : "size-1.5 rounded-full bg-current")}>
						{multiple ? "✓" : ""}
					</span>
				)
			)}
		</span>
	);
}

export function DtudyQuestionOptionRow({
	multiple,
	selected,
	highlighted,
	letter,
	children,
	className,
	...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
	multiple: boolean;
	selected: boolean;
	highlighted?: boolean;
	letter?: string;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			role={multiple ? "checkbox" : "radio"}
			aria-checked={selected}
			{...props}
			className={cn(
				QC_OPTION_ROW,
				selected ? "border-accent-border bg-accent-subtle" : "border-border-subtle hover:bg-surface-hover",
				highlighted && !selected && "ring-1 ring-accent-border bg-accent-subtle",
				className,
			)}
		>
			<span
				aria-hidden
				className={cn(
					"absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-accent-solid transition-opacity",
					selected ? "opacity-100" : "opacity-0",
				)}
			/>
			<DtudyQuestionOptionMark multiple={multiple} selected={selected} letter={letter} />
			<span className={QC_OPTION_LABEL}>{children}</span>
		</button>
	);
}

/** Dtudy confidence calibration row: names the scale, anchors 50% as a guess. */
export function DtudyConfidenceControl({
	confIdx,
	dontKnow,
	onConfIdxChange,
}: {
	confIdx: number;
	dontKnow: boolean;
	onConfIdxChange: (index: number) => void;
}) {
	const value = CONFIDENCE_STOPS[confIdx]!;
	return (
		<div className={QC_CONFIDENCE_ROW}>
			<div className={QC_CONFIDENCE_HEAD}>
				<span className={cn(QC_CONFIDENCE_LABEL, dontKnow ? "text-ink-tertiary" : "text-ink-secondary")}>
					{CONFIDENCE_HEADING}
				</span>
				<span data-testid="confidence-value" className={cn(QC_CONFIDENCE_VALUE, dontKnow && "text-ink-tertiary")}>
					{dontKnow ? "—" : `${value}%`}
				</span>
			</div>
			<div className={cn(QC_CONFIDENCE_TRACK, dontKnow && "opacity-40")} data-testid="confidence-track">
				{/* The RAIL is painted here, not on the input: this overlay spans
				    exactly the thumb-CENTER range (inset 8px = half the 16px disc,
				    left and right), so at 0 and 100 the disc sits flush against the
				    rail's very ends. The input follows the rail in DOM order so its
				    thumb paints above it. */}
				<div
					aria-hidden
					data-testid="confidence-rail"
					className="pointer-events-none absolute top-1/2 left-2 right-2 h-1.5 -translate-y-1/2 rounded-full border border-border"
					style={confidenceRailStyle(value)}
				/>
				<input
					type="range"
					min={0}
					max={100}
					step={1}
					value={value}
					disabled={dontKnow}
					aria-label="Confidence — chance you’re right"
					aria-valuetext={`${value} percent`}
					title="Chance your selected answer is right — 50% is a guess. Adjust with ←/→."
					data-testid="confidence-slider"
					onChange={(e) => {
						const raw = Number(e.target.value);
						let best = 0;
						for (let i = 1; i < CONFIDENCE_STOPS.length; i++) {
							if (Math.abs(CONFIDENCE_STOPS[i]! - raw) < Math.abs(CONFIDENCE_STOPS[best]! - raw)) best = i;
						}
						onConfIdxChange(best);
					}}
					style={{ color: CONFIDENCE_COLORS[confIdx] }}
					className={cn(
						"absolute inset-0 h-4 w-full cursor-pointer appearance-none bg-transparent outline-none",
						"[&::-webkit-slider-runnable-track]:h-4 [&::-webkit-slider-runnable-track]:bg-transparent",
						"[&::-webkit-slider-thumb]:size-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-current",
						"[&::-moz-range-track]:h-4 [&::-moz-range-track]:bg-transparent",
						"[&::-moz-range-thumb]:size-4 [&::-moz-range-thumb]:appearance-none [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-current",
					)}
				/>
			</div>
			<div className={QC_CONFIDENCE_LEGEND} aria-hidden="true">
				<span>0%</span>
				<span>50% = guess</span>
				<span>100%</span>
			</div>
		</div>
	);
}

/** The question dock's one-click escape: skip and return to the plain composer. */
export function DtudyQuestionSkipButton({
	onSkip,
	disabled,
}: {
	onSkip?: () => void;
	disabled?: boolean;
}) {
	if (!onSkip) return null;
	return (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			data-testid="question-skip-btn"
			disabled={disabled}
			onClick={() => {
				void finishDictation().then(() => onSkip(), () => {});
			}}
			className="ml-auto h-9 rounded-control px-2.5 font-ui text-xs text-ink-secondary hover:text-ink-primary"
		>
			Skip &amp; reply
		</Button>
	);
}

/** The detached question-card stand-in's confidence row (same classes as live). */
export function dtudyConfidenceStandIn(doc: Document): HTMLElement {
	const el = (tag: string, className: string, ...children: (Node | string)[]) => {
		const node = doc.createElement(tag);
		node.className = className;
		node.append(...children);
		return node;
	};
	return el(
		"div",
		CONFIDENCE_ROW_PAD,
		el(
			"div",
			QC_CONFIDENCE_ROW,
			el(
				"div",
				QC_CONFIDENCE_HEAD,
				el("span", QC_CONFIDENCE_LABEL, CONFIDENCE_HEADING),
				el("span", QC_CONFIDENCE_VALUE, "50%"),
			),
			el("div", QC_CONFIDENCE_TRACK),
			el(
				"div",
				QC_CONFIDENCE_LEGEND,
				el("span", "", "0%"),
				el("span", "", "50% = guess"),
				el("span", "", "100%"),
			),
		),
	);
}
