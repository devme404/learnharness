"use client";

import {
	type ComponentProps,
	type Dispatch,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	type RefObject,
	type SetStateAction,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import Link from "next/link";
import {
	ArrowRightIcon,
	BookOpenIcon,
	CheckCircle2Icon,
	Code2Icon,
	DumbbellIcon,
	EllipsisIcon,
	LockIcon,
	PanelRightIcon,
	SparklesIcon,
	WaypointsIcon,
} from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { PluginSessionTopBarActions } from "@/components/plugin-chrome";
import { PhaseChip, PhaseStepper } from "@/components/phase-divider";
import { CoverageRing } from "@/components/extraction-coverage";
import { blurAfterPointerClick } from "@/components/focus-hygiene";
import { isInteractionScopeEligible } from "@/components/plugin-input-focus";
import { AnchoredPopover } from "@/components/anchored-popover";
import { Hint } from "@/components/ui/hint";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import type { InteractionLayersController } from "@/components/interaction-layers";
import type { Phase3, TeachingPace } from "@/src/core";
import type { StudioTab } from "@/components/workspace/session-studio-panel";

// Header session tools: one quiet control per action on a hairline rail.
const HEADER_TOOL =
	"lh-no-drag relative flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-control px-2 font-ui text-xs font-medium transition-colors";
const HEADER_TOOL_IDLE = "text-ink-secondary hover:bg-surface-hover hover:text-ink-primary";
const HEADER_TOOL_ACTIVE = "bg-surface-elevated text-ink-primary ring-1 ring-inset ring-accent-border";
const HEADER_TOOL_WARNING = "bg-warning-subtle text-warning-fg ring-1 ring-inset ring-warning-border";
const TOOL_ICON = "size-3.5 shrink-0";

const MENU_ITEM =
	"flex w-full min-w-0 items-center gap-2 rounded-control px-2 py-1.5 text-left font-ui text-xs transition-colors disabled:pointer-events-none disabled:opacity-40";
const MENU_ITEM_IDLE = "text-ink-secondary hover:bg-surface-hover hover:text-ink-primary";
const MENU_ITEM_ACTIVE = "bg-surface-elevated text-ink-primary ring-1 ring-inset ring-accent-border";
const MENU_ITEM_WARNING = "bg-warning-subtle text-warning-fg ring-1 ring-inset ring-warning-border";

const PHASE_LABEL: Record<Phase3, string> = {
	probe: "Probing",
	plan: "Planning",
	teach: "Teaching",
};

export type SessionHeaderDensity = "full" | "wide" | "medium" | "compact";

export interface SessionHeaderLayout {
	density: SessionHeaderDensity;
	/** Show labels beside tool icons. */
	labels: boolean;
	/** Keep the tool rail inline instead of folding it into More. */
	inlineTools: boolean;
	/** Full phase track vs the compact phase chip. */
	phase: "stepper" | "chip";
	paceInline: boolean;
	skipInline: boolean;
	scopeInline: boolean;
	/** Upper bound for the title/chip group so the trailing plugin action always
	 *  keeps intrinsic slack, including with a very long title. */
	identityMaxWidthPx: number | null;
}

/** Decide the session toolbar from the ACTUAL header width (not the viewport).
 *  Width null/0 means SSR/unknown geometry: keep the full toolbar so server
 *  markup and static tests preserve every action inline. */
export function sessionHeaderLayoutForWidth(width: number | null | undefined): SessionHeaderLayout {
	if (typeof width !== "number" || !(width > 0)) {
		return {
			density: "full",
			labels: true,
			inlineTools: true,
			phase: "stepper",
			paceInline: true,
			skipInline: true,
			scopeInline: true,
			identityMaxWidthPx: null,
		};
	}
	if (width >= 1280) {
		return {
			density: "full",
			labels: true,
			inlineTools: true,
			phase: "stepper",
			paceInline: true,
			skipInline: true,
			scopeInline: true,
			identityMaxWidthPx: clamp(160, width - 880, 440),
		};
	}
	if (width >= 920) {
		return {
			density: "wide",
			labels: true,
			inlineTools: true,
			phase: "chip",
			paceInline: true,
			skipInline: false,
			scopeInline: false,
			identityMaxWidthPx: clamp(112, width - 786, 360),
		};
	}
	if (width >= 720) {
		return {
			density: "medium",
			labels: false,
			inlineTools: true,
			phase: "chip",
			paceInline: true,
			skipInline: false,
			scopeInline: false,
			identityMaxWidthPx: clamp(176, width - 524, 320),
		};
	}
	return {
		density: "compact",
		labels: false,
		inlineTools: false,
		phase: "chip",
		paceInline: false,
		skipInline: false,
		scopeInline: false,
		identityMaxWidthPx: clamp(160, width - 330, 288),
	};
}

function clamp(minimum: number, value: number, maximum: number): number {
	return Math.max(minimum, Math.min(maximum, value));
}

type PluginTopBarProps = ComponentProps<typeof PluginSessionTopBarActions>;

/** The session header (C5 split): inline rename, phase context and an
 *  actual-width responsive toolbar. All state and handlers stay in Chat; this
 *  module is purely presentational. */
export function SessionHeader({
	renaming,
	titleDraft,
	setTitleDraft,
	titleInputRef,
	titleText,
	setRenaming,
	commitRename,
	controller,
	chatId,
	kind,
	sidecarKind,
	planTree,
	planOpen,
	setPlanOpen,
	coverageTick,
	phases,
	studioOpen,
	setStudioOpen,
	effectiveStudioTab,
	setStudioTab,
	examActive,
	handleToggleExam,
	codeDefenseContext,
	diffOpen,
	setDiffOpen,
	setDiffUserToggled,
	studioHasIndicator,
	actionContext,
	captureActionContext,
	refreshPluginActions,
	completedAt = null,
	canSkipProbe = false,
	skippingProbe = false,
	onSkipProbe,
	teachingPace,
	scopeLabel,
	scopeRestricted = false,
	scopeRestrictedReason,
	onChangePace,
	canFinish = false,
	busy = false,
	onOpenFinish,
	onReopen,
	companionReveal,
}: {
	renaming: boolean;
	titleDraft: string;
	setTitleDraft: Dispatch<SetStateAction<string>>;
	titleInputRef: RefObject<HTMLInputElement | null>;
	titleText: string;
	setRenaming: Dispatch<SetStateAction<boolean>>;
	commitRename: (next: string) => void;
	controller: InteractionLayersController | null | undefined;
	chatId: string;
	kind?: "teach" | "practice" | "code_defense" | "free_explore";
	sidecarKind: "free_explore" | "code_defense" | null;
	planTree: unknown;
	planOpen: boolean;
	setPlanOpen: Dispatch<SetStateAction<boolean>>;
	coverageTick: number;
	phases: readonly Phase3[];
	studioOpen: boolean;
	setStudioOpen: Dispatch<SetStateAction<boolean>>;
	effectiveStudioTab: string;
	setStudioTab: Dispatch<SetStateAction<StudioTab>>;
	examActive: boolean;
	handleToggleExam: (active: boolean) => void;
	codeDefenseContext: unknown;
	diffOpen: boolean;
	setDiffOpen: Dispatch<SetStateAction<boolean>>;
	setDiffUserToggled: Dispatch<SetStateAction<boolean>>;
	studioHasIndicator: boolean;
	actionContext: PluginTopBarProps["readContext"];
	captureActionContext: PluginTopBarProps["captureContext"];
	refreshPluginActions: PluginTopBarProps["refreshRef"];
	/** Session lifecycle (2026-12-12): the completion stamp, if finished. */
	completedAt?: string | null;
	/** Teach session still probing — offer the one-click fast lane. */
	canSkipProbe?: boolean;
	skippingProbe?: boolean;
	onSkipProbe?: () => void;
	/** The pace in force (session override → global default). */
	teachingPace?: TeachingPace;
	/** Fixed session scope label + restricted state (server-derived). */
	scopeLabel?: string;
	scopeRestricted?: boolean;
	scopeRestrictedReason?: string;
	onChangePace?: (pace: TeachingPace) => void;
	/** A non-empty, unfinished session can be finished. */
	canFinish?: boolean;
	busy?: boolean;
	onOpenFinish?: () => void;
	onReopen?: () => void;
	/** Right-panel reveal, rendered in the header's companion slot. */
	companionReveal?: ReactNode;
}) {
	const identityRef = useRef<HTMLDivElement>(null);
	const overflowRef = useRef<HTMLButtonElement>(null);
	const [headerWidth, setHeaderWidth] = useState<number | null>(null);
	const [menuOpen, setMenuOpen] = useState(false);

	useLayoutEffect(() => {
		const anchor = identityRef.current;
		const header = anchor?.closest("header");
		if (!header) return;
		let active = true;
		const measure = () => {
			if (!active) return;
			const width = Math.round(header.clientWidth || header.getBoundingClientRect().width || 0);
			if (!(width > 0)) return;
			setHeaderWidth((previous) => (previous === width ? previous : width));
		};
		measure();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
		observer?.observe(header);
		window.addEventListener("resize", measure);
		const offZoom = window.lh?.onZoom?.(measure);
		void document.fonts?.ready.then(measure);
		return () => {
			active = false;
			observer?.disconnect();
			offZoom?.();
			window.removeEventListener("resize", measure);
		};
	}, []);

	const layout = sessionHeaderLayoutForWidth(headerWidth);
	const currentPhase = phases.at(-1) ?? "probe";
	const hasPlan = Boolean(planTree);
	const hasCodeDefense = Boolean(codeDefenseContext);
	const hasPace = !sidecarKind && (!kind || kind === "teach") && !completedAt && Boolean(teachingPace && onChangePace);
	const hasRecall = !sidecarKind && (!kind || kind === "teach");
	const skipAvailable = !sidecarKind && canSkipProbe && Boolean(onSkipProbe);
	const toolsInOverflow = !layout.inlineTools;
	const paceInOverflow = hasPace && !layout.paceInline;
	const skipInOverflow = skipAvailable && !layout.skipInline;
	const scopeInOverflow = Boolean(scopeLabel) && !layout.scopeInline;
	const hasOverflow = toolsInOverflow || paceInOverflow || skipInOverflow || scopeInOverflow;
	const showInlineScope = Boolean(scopeLabel) && layout.scopeInline;
	const showPhaseChip = kind !== "practice" && !sidecarKind;
	const phaseStatus = completedAt ? "Completed" : PHASE_LABEL[currentPhase];

	useEffect(() => {
		setMenuOpen(false);
	}, [layout.density]);
	useEffect(() => {
		if (!hasOverflow) setMenuOpen(false);
	}, [hasOverflow]);

	const toolClass = (active: boolean, iconOnly: boolean) =>
		cn(
			HEADER_TOOL,
			iconOnly && "w-7 justify-center px-0",
			active ? HEADER_TOOL_ACTIVE : HEADER_TOOL_IDLE,
		);
	const menuClass = (active: boolean, warning = false) =>
		cn(MENU_ITEM, active ? (warning ? MENU_ITEM_WARNING : MENU_ITEM_ACTIVE) : MENU_ITEM_IDLE);

	const togglePlan = (event: ReactMouseEvent<HTMLButtonElement>) => {
		blurAfterPointerClick(event);
		setPlanOpen((open) => !open);
	};
	const toggleRecall = (event: ReactMouseEvent<HTMLButtonElement>) => {
		blurAfterPointerClick(event);
		if (studioOpen && effectiveStudioTab === "recall") setStudioOpen(false);
		else {
			setStudioTab("recall");
			setStudioOpen(true);
		}
	};
	const toggleDiff = (event: ReactMouseEvent<HTMLButtonElement>) => {
		blurAfterPointerClick(event);
		setDiffUserToggled(true);
		setDiffOpen((open) => !open);
	};
	const toggleStudio = (event: ReactMouseEvent<HTMLButtonElement>) => {
		blurAfterPointerClick(event);
		setStudioOpen((open) => !open);
	};
	const toggleExam = () => handleToggleExam(!examActive);

	const menuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		const target = event.target as HTMLElement | null;
		if (target?.closest("select")) return;
		const key = event.key;
		if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") return;
		const controls = Array.from(
			event.currentTarget.querySelectorAll<HTMLElement>(
				"[data-session-menu-control]:not([disabled]):not([aria-disabled='true'])",
			),
		);
		if (controls.length === 0) return;
		const index = controls.indexOf(target as HTMLElement);
		const next =
			key === "Home"
				? 0
				: key === "End"
					? controls.length - 1
					: index < 0
						? key === "ArrowDown"
							? 0
							: controls.length - 1
						: (index + (key === "ArrowDown" ? 1 : -1) + controls.length) % controls.length;
		event.preventDefault();
		controls[next]?.focus();
	};

	const finishControl =
		completedAt && onReopen ? (
			<Button
				type="button"
				variant="outline"
				size="sm"
				data-testid="reopen-session-btn"
				onClick={() => onReopen()}
				className="h-8 shrink-0 px-2.5 text-xs"
			>
				Reopen
			</Button>
		) : canFinish && onOpenFinish ? (
			<Button
				type="button"
				variant="outline"
				size="sm"
				data-testid="finish-session-btn"
				disabled={busy}
				onClick={() => onOpenFinish()}
				className="h-8 shrink-0 px-2.5 text-xs"
			>
				Finish
			</Button>
		) : null;

	const inlineToolRail = layout.inlineTools ? (
		<div
			data-session-tool-rail=""
			className="lh-no-drag flex shrink-0 items-center gap-0.5 rounded-control border border-border-subtle bg-surface-subtle p-0.5"
		>
			{hasPace && layout.paceInline && (
				<Select
					aria-label="Teaching pace"
					data-testid="session-pace-select"
					value={teachingPace}
					onChange={(event) => onChangePace?.(event.target.value as TeachingPace)}
					className="h-7 w-auto pl-2 pr-7 text-xs"
				>
					<option value="concise">Concise</option>
					<option value="standard">Standard</option>
					<option value="deep">Deep</option>
				</Select>
			)}
			{hasPlan && (
				<Hint label={planOpen ? "Close the plan" : "Open the full plan"} side="bottom">
					<button
						type="button"
						data-testid="plan-chip"
						aria-label="Plan"
						aria-expanded={planOpen}
						onClick={togglePlan}
						className={toolClass(planOpen, !layout.labels)}
					>
						<WaypointsIcon className={TOOL_ICON} strokeWidth={1.6} aria-hidden />
						{layout.labels && <span>Plan</span>}
					</button>
				</Hint>
			)}
			{hasRecall && (
				<Hint label="Recall" side="bottom">
					<button
						type="button"
						data-testid="reading-summary-toggle"
						aria-label="Recall"
						aria-expanded={studioOpen && effectiveStudioTab === "recall"}
						onClick={toggleRecall}
						className={toolClass(studioOpen && effectiveStudioTab === "recall", !layout.labels)}
					>
						<BookOpenIcon className={TOOL_ICON} strokeWidth={1.6} aria-hidden />
						{layout.labels && <span>Recall</span>}
					</button>
				</Hint>
			)}
			<button
				type="button"
				data-testid="exam-simulation-toggle"
				aria-label="Exam mode"
				aria-pressed={examActive}
				title="Exam mode"
				onClick={toggleExam}
				className={cn(
					HEADER_TOOL,
					!layout.labels && "w-7 justify-center px-0",
					examActive ? HEADER_TOOL_WARNING : HEADER_TOOL_IDLE,
				)}
			>
				<LockIcon className="size-3 shrink-0" strokeWidth={1.6} aria-hidden />
				{layout.labels && <span>{examActive ? "Exam On" : "Exam Mode"}</span>}
			</button>
			{hasCodeDefense && (
				<Hint label="Code diff" side="bottom">
					<button
						type="button"
						data-testid="code-diff-toggle"
						aria-label="Code Diff"
						aria-expanded={diffOpen}
						onClick={toggleDiff}
						className={toolClass(diffOpen, !layout.labels)}
					>
						<Code2Icon className="size-3 shrink-0" strokeWidth={1.6} aria-hidden />
						{layout.labels && <span>Code Diff</span>}
					</button>
				</Hint>
			)}
			<button
				type="button"
				data-testid="studio-panel-toggle"
				aria-label="Studio"
				aria-expanded={studioOpen}
				title="Studio"
				onClick={toggleStudio}
				className={cn(toolClass(studioOpen, !layout.labels))}
			>
				<PanelRightIcon className={TOOL_ICON} strokeWidth={1.6} aria-hidden />
				{layout.labels && <span>Studio</span>}
				{studioHasIndicator && (
					<span
						aria-hidden="true"
						className={cn(
							"size-1.5 rounded-full bg-primary",
							!layout.labels && "absolute right-1 top-1",
						)}
					/>
				)}
			</button>
		</div>
	) : null;

	return (
		<PageHeader
			companionReveal={companionReveal}
			// While renaming the bar is NOT a drag surface: app-region:drag
			// would eat the mousedown, so click-to-escape (below) could
			// never fire. Rename mode is interactive mode (owner ask) —
			// TopBar's one escape hatch.
			drag={!renaming}
			onMouseDown={(e) => {
				// Escape hitbox: any mousedown outside the input itself blurs
				// it, running the existing onBlur commit path. The input is
				// shrink-to-fit (field-sizing), so the rest of the bar is
				// this spacer + inert chips — all click-to-exit (owner ask).
				if (renaming && e.target !== titleInputRef.current) titleInputRef.current?.blur();
			}}
		>
			<div
				ref={identityRef}
				data-session-identity=""
				data-session-layout={layout.density}
				style={layout.identityMaxWidthPx ? { maxWidth: `${layout.identityMaxWidthPx}px` } : undefined}
				className="flex min-w-0 shrink items-center gap-2"
			>
				{renaming ? (
					<input
						ref={titleInputRef}
						value={titleDraft}
						onChange={(e) => setTitleDraft(e.target.value)}
						onKeyDown={(e) => {
							if (!isInteractionScopeEligible(e.currentTarget, controller)) return;
							if (e.key === "Enter") void commitRename(titleDraft);
							// stopPropagation claims the Esc (keyboard wave A):
							// closing rename must not also abort a turn.
							else if (e.key === "Escape") {
								controller?.claimEscape(e);
								e.stopPropagation();
								setRenaming(false);
							}
						}}
						onBlur={() => void commitRename(titleDraft)}
						spellCheck={false}
						data-plugin-chrome-title
						aria-label="Session title"
						title="Rename this session"
						className="lh-no-drag min-w-[8ch] max-w-full shrink bg-transparent font-title text-xl tracking-tight caret-current outline-none [field-sizing:content]"
					/>
				) : (
					<Hint
						// F2 renames (registry) — surfaced on the hover.
						label="Rename session"
						action="rename-session"
						side="bottom"
					>
						<button
							type="button"
							onClick={() => {
								setTitleDraft(titleText);
								setRenaming(true);
							}}
							data-plugin-chrome-title
							title={titleText}
							className="lh-no-drag -mx-1.5 min-w-4 shrink cursor-text truncate rounded-control px-1.5 text-left font-title text-xl tracking-tight transition-colors hover:bg-surface-hover"
						>
							{titleText}
						</button>
					</Hint>
				)}
				{showInlineScope ? (
					<span
						data-testid="session-scope"
						data-scope-restricted={scopeRestricted ? "true" : "false"}
						title={scopeRestrictedReason ?? scopeLabel}
						className={cn(
							"lh-no-drag flex min-w-0 max-w-[24ch] shrink items-center gap-1.5 rounded-control border px-2 py-0.5 font-ui text-xs",
							scopeRestricted
								? "border-warning-border bg-warning-subtle text-warning-fg"
								: "border-border-subtle bg-surface-subtle text-ink-secondary",
						)}
					>
						<span className="truncate">{scopeLabel}</span>
						<Link
							href="/chat/new"
							data-testid="session-scope-new"
							className="shrink-0 underline-offset-2 hover:underline"
						>
							New session
						</Link>
					</span>
				) : scopeLabel && scopeRestricted ? (
					<span
						role="img"
						data-testid="session-scope-restricted-tick"
						aria-label={`Session scope: ${scopeLabel}`}
						title={scopeRestrictedReason ?? scopeLabel}
						className="flex shrink-0 items-center text-warning-fg"
					>
						<LockIcon className="size-3.5" strokeWidth={1.6} aria-hidden />
					</span>
				) : null}
				{kind === "practice" ? (
					<span
						data-testid="phase-chip"
						data-phase="practice"
						aria-hidden="true"
						className="pointer-events-none flex shrink-0 select-none items-center gap-1 rounded-control border border-border-subtle bg-surface-subtle px-2 py-0.5 font-ui text-xs font-medium text-ink-secondary"
					>
						<DumbbellIcon className="size-3" strokeWidth={1.6} />
						Practice
					</span>
				) : sidecarKind ? (
					<span
						data-testid="phase-chip"
						data-phase={sidecarKind}
						aria-hidden="true"
						className="pointer-events-none flex shrink-0 select-none items-center gap-1 rounded-control border border-border-subtle bg-surface-subtle px-2 py-0.5 font-ui text-xs font-medium text-ink-secondary"
					>
						{sidecarKind === "code_defense" ? (
							<Code2Icon className="size-3 text-primary" strokeWidth={1.6} />
						) : (
							<SparklesIcon className="size-3 text-primary" strokeWidth={1.6} />
						)}
						{sidecarKind === "code_defense" ? "Code Defense" : "Free Explore"}
					</span>
				) : layout.phase === "stepper" ? (
					<PhaseStepper phase={currentPhase} completed={Boolean(completedAt)} />
				) : completedAt ? (
					<span
						data-testid="session-completed-tick"
						aria-label="Session completed"
						title="Session completed"
						className="flex shrink-0 items-center text-ink-primary"
					>
						<CheckCircle2Icon aria-hidden="true" className="size-3.5" strokeWidth={1.6} />
					</span>
				) : showPhaseChip ? (
					<PhaseChip phase={currentPhase} />
				) : null}
			</div>

			{/* The main spacer absorbs the free row width (biased 4:1 over the
			    PageHeader trailing spacer) while keeping a zero minimum so the
			    actual-width layout never pushes controls into the companion.
			    Keeping its minimum at 0 also leaves plugin-chrome's fit check a
			    reliable 16px slack for the final plugin action. */}
			<div aria-hidden="true" className="min-w-0 flex-[4_1_0%]" />

			<div
				data-session-toolbar=""
				className="lh-no-drag flex min-w-0 shrink-0 items-center gap-1.5"
			>
				{/* Practice never extracts, so an ever-filling ring with no run
				    behind it would lie. */}
				{kind !== "practice" && <CoverageRing chatId={chatId} refreshKey={coverageTick} />}
				{skipAvailable && layout.skipInline && (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						data-testid="skip-probe-btn"
						disabled={busy || skippingProbe}
						onClick={() => onSkipProbe?.()}
						className="h-8 whitespace-nowrap px-2 text-xs"
					>
						{skippingProbe ? "Skipping…" : "Skip to teaching"}
					</Button>
				)}
				{inlineToolRail}
				{finishControl}
				{hasOverflow && (
					<Button
						ref={overflowRef}
						type="button"
						variant="ghost"
						size="icon-sm"
						data-testid="session-overflow-trigger"
						aria-label="More session controls"
						title="More session controls"
						aria-haspopup="dialog"
						aria-expanded={menuOpen}
						onClick={() => setMenuOpen((open) => !open)}
						className={cn(
							"shrink-0 rounded-control",
							menuOpen && "bg-surface-hover text-ink-primary",
						)}
					>
						<EllipsisIcon className="size-4" strokeWidth={1.6} aria-hidden />
					</Button>
				)}
			</div>

			<PluginSessionTopBarActions
				readContext={actionContext}
				captureContext={captureActionContext}
				refreshRef={refreshPluginActions}
			/>

			{menuOpen && hasOverflow && (
				<AnchoredPopover
					anchorRef={overflowRef}
					title="Session controls"
					testid="session-toolbar-menu"
					role="dialog"
					preferredSide="down"
					align="right"
					gap={6}
					returnFocus
					initialFocusSelector="[data-session-menu-control]"
					onClose={() => {
						setMenuOpen(false);
						return "closed";
					}}
					className="w-72 max-w-[calc(100vw-1rem)] rounded-card border border-border-subtle bg-popover p-1 text-ink-primary shadow-[var(--shadow-popover)]"
				>
					<div data-session-toolbar-menu="" onKeyDown={menuKeyDown}>
						<div className="flex items-center justify-between gap-3 border-b border-border-subtle px-2 pb-1.5 pt-1">
							<span className="text-xs font-medium text-ink-primary">Session controls</span>
							<span className="truncate text-xs text-ink-tertiary">{phaseStatus}</span>
						</div>

						{toolsInOverflow && (
							<div className="flex flex-col gap-0.5 pt-1">
								{hasPlan && (
									<button
										type="button"
										data-session-menu-control=""
										data-testid="plan-chip"
										aria-label="Plan"
										aria-expanded={planOpen}
										onClick={(event) => {
											togglePlan(event);
											setMenuOpen(false);
										}}
										className={menuClass(planOpen)}
									>
										<WaypointsIcon className={TOOL_ICON} strokeWidth={1.6} aria-hidden />
										<span className="min-w-0 flex-1 truncate">Plan</span>
										{planOpen && <span className="text-xs text-ink-tertiary">Open</span>}
									</button>
								)}
								{hasRecall && (
									<button
										type="button"
										data-session-menu-control=""
										data-testid="reading-summary-toggle"
										aria-label="Recall"
										aria-expanded={studioOpen && effectiveStudioTab === "recall"}
										onClick={(event) => {
											toggleRecall(event);
											setMenuOpen(false);
										}}
										className={menuClass(studioOpen && effectiveStudioTab === "recall")}
									>
										<BookOpenIcon className={TOOL_ICON} strokeWidth={1.6} aria-hidden />
										<span className="min-w-0 flex-1 truncate">Recall</span>
										{studioOpen && effectiveStudioTab === "recall" && (
											<span className="text-xs text-ink-tertiary">Open</span>
										)}
									</button>
								)}
								<button
									type="button"
									data-session-menu-control=""
									data-testid="exam-simulation-toggle"
									aria-label="Exam mode"
									aria-pressed={examActive}
									onClick={() => {
										toggleExam();
										setMenuOpen(false);
									}}
									className={menuClass(examActive, examActive)}
								>
									<LockIcon className="size-3 shrink-0" strokeWidth={1.6} aria-hidden />
									<span className="min-w-0 flex-1 truncate">Exam mode</span>
									{examActive && <span className="text-xs">On</span>}
								</button>
								{hasCodeDefense && (
									<button
										type="button"
										data-session-menu-control=""
										data-testid="code-diff-toggle"
										aria-label="Code Diff"
										aria-expanded={diffOpen}
										onClick={(event) => {
											toggleDiff(event);
											setMenuOpen(false);
										}}
										className={menuClass(diffOpen)}
									>
										<Code2Icon className="size-3 shrink-0" strokeWidth={1.6} aria-hidden />
										<span className="min-w-0 flex-1 truncate">Code diff</span>
										{diffOpen && <span className="text-xs text-ink-tertiary">Open</span>}
									</button>
								)}
								<button
									type="button"
									data-session-menu-control=""
									data-testid="studio-panel-toggle"
									aria-label="Studio"
									aria-expanded={studioOpen}
									onClick={(event) => {
										toggleStudio(event);
										setMenuOpen(false);
									}}
									className={menuClass(studioOpen)}
								>
									<PanelRightIcon className={TOOL_ICON} strokeWidth={1.6} aria-hidden />
									<span className="min-w-0 flex-1 truncate">Studio</span>
									{studioOpen && <span className="text-xs text-ink-tertiary">Open</span>}
									{studioHasIndicator && (
										<span aria-hidden="true" className="size-1.5 rounded-full bg-primary" />
									)}
								</button>
							</div>
						)}

						{(paceInOverflow || skipInOverflow) && (
							<div className="mt-1 flex flex-col gap-0.5 border-t border-border-subtle pt-1">
								{hasPace && paceInOverflow && (
									<div className="flex items-center justify-between gap-3 px-2 py-1">
										<span className="text-xs text-ink-secondary">Pace</span>
										<Select
											data-session-menu-control=""
											aria-label="Teaching pace"
											data-testid="session-pace-select"
											value={teachingPace}
											onChange={(event) => {
												onChangePace?.(event.target.value as TeachingPace);
												setMenuOpen(false);
											}}
											className="h-7 w-28 pl-2 pr-7 text-xs"
										>
											<option value="concise">Concise</option>
											<option value="standard">Standard</option>
											<option value="deep">Deep</option>
										</Select>
									</div>
								)}
								{skipInOverflow && (
									<button
										type="button"
										data-session-menu-control=""
										data-testid="skip-probe-btn"
										disabled={busy || skippingProbe}
										onClick={() => {
											onSkipProbe?.();
											setMenuOpen(false);
										}}
										className={menuClass(false)}
									>
										<ArrowRightIcon className={TOOL_ICON} strokeWidth={1.6} aria-hidden />
										<span className="min-w-0 flex-1 truncate">
											{skippingProbe ? "Skipping…" : "Skip to teaching"}
										</span>
									</button>
								)}
							</div>
						)}

						{scopeInOverflow && scopeLabel && (
							<div className="mt-1 border-t border-border-subtle pt-1">
								<div
									data-testid="session-scope"
									data-scope-restricted={scopeRestricted ? "true" : "false"}
									className={cn(
										"rounded-control px-2 py-1.5 text-xs",
										scopeRestricted
											? "border border-warning-border bg-warning-subtle text-warning-fg"
											: "text-ink-secondary",
									)}
								>
									<div className="flex items-center gap-2" title={scopeRestrictedReason ?? scopeLabel}>
										{scopeRestricted && (
											<LockIcon className="size-3 shrink-0" strokeWidth={1.6} aria-hidden />
										)}
										<span className="min-w-0 flex-1 truncate">{scopeLabel}</span>
									</div>
									<Link
										href="/chat/new"
										data-session-menu-control=""
										data-testid="session-scope-new"
										onClick={() => setMenuOpen(false)}
										className="mt-1 inline-flex text-xs underline-offset-2 hover:underline"
									>
										New session
									</Link>
								</div>
							</div>
						)}
					</div>
				</AnchoredPopover>
			)}
		</PageHeader>
	);
}
