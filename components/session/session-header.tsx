"use client";

import type { ComponentProps, Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import Link from "next/link";
import {
	BookOpenIcon,
	Code2Icon,
	DumbbellIcon,
	LockIcon,
	PanelRightIcon,
	SparklesIcon,
	WaypointsIcon,
} from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { PluginSessionTopBarActions } from "@/components/plugin-chrome";
import { PhaseStepper } from "@/components/phase-divider";
import { CoverageRing } from "@/components/extraction-coverage";
import { blurAfterPointerClick } from "@/components/focus-hygiene";
import { isInteractionScopeEligible } from "@/components/plugin-input-focus";
import { Hint } from "@/components/ui/hint";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import type { InteractionLayersController } from "@/components/interaction-layers";
import type { Phase3, TeachingPace } from "@/src/core";
import type { StudioTab } from "@/components/workspace/session-studio-panel";

// Header session tools (design system v2): one quiet ghost control.
const HEADER_TOOL =
	"lh-no-drag flex shrink-0 cursor-pointer items-center gap-1.5 rounded-control px-2 py-1 font-ui text-xs font-medium transition-colors";
const HEADER_TOOL_IDLE = "text-ink-secondary hover:bg-surface-hover hover:text-ink-primary";
const HEADER_TOOL_ACTIVE = "bg-surface-hover text-ink-primary";

type PluginTopBarProps = ComponentProps<typeof PluginSessionTopBarActions>;

/** The session header (C5 split): inline rename, the phase stepper and the
 *  session tool group. All state and handlers stay in Chat; this module is
 *  purely presentational. */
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
	const hasPlan = Boolean(planTree);
	const hasCodeDefense = Boolean(codeDefenseContext);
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
					{renaming ? (
						<>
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
								className="lh-no-drag min-w-[8ch] max-w-[70%] shrink-0 bg-transparent font-title text-xl tracking-tight caret-current outline-none [field-sizing:content]"
							/>
							{/* flex-1 spacer during rename too, so the chips stay at
							    the right edge; clicks here commit via the header
							    mousedown handler. */}
							<div className="min-w-4 flex-1" aria-hidden="true" />
						</>
					) : (
					<>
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
							className="lh-no-drag -mx-1.5 min-w-4 shrink cursor-text truncate rounded-control px-1.5 text-left font-title text-xl tracking-tight transition-colors hover:bg-surface-hover"
						>
							{titleText}
							</button>
						</Hint>
							{scopeLabel ? (
								<span
									data-testid="session-scope"
									data-scope-restricted={scopeRestricted ? "true" : "false"}
									title={scopeRestrictedReason ?? scopeLabel}
									className={cn(
										"lh-no-drag flex min-w-0 max-w-[36ch] shrink items-center gap-1.5 rounded-control border px-2 py-0.5 font-ui text-xs",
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
										另开会话
									</Link>
								</span>
							) : null}
							{kind === "practice" ? (
								<span
									data-testid="phase-chip"
									data-phase="practice"
									aria-hidden="true"
									className="pointer-events-none flex shrink-0 select-none items-center gap-1 rounded-control border border-border-subtle bg-surface-subtle px-2 py-0.5 font-ui text-xs font-medium text-ink-secondary"
								>
									<DumbbellIcon className="size-3" />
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
										<Code2Icon className="size-3 text-primary" />
									) : (
										<SparklesIcon className="size-3 text-primary" />
									)}
									{sidecarKind === "code_defense" ? "Code Defense" : "Free Explore"}
								</span>
							) : null}
							{/* flex-1 spacer: keeps the chips at the right edge AND stays a
							    drag surface (no carve-out) — the freed bar is grippable. */}
							<div className="min-w-4 flex-1" aria-hidden="true" />
					</>
					)}
					{/* The extraction ring (owner-locked redesign, 2026-09-24): fills
					    with uncovered vs the chunk threshold, pulses while a run is in
					    flight, vanishes when the graph is off. Click → the exact
					    numbers. Before the phase label — the chips cluster right. */}
					{/* Practice (owner, 2026-10-04): the coverage ring hides —
					    practice never extracts, so an ever-filling ring with no
					    run behind it would lie. */}
					{kind !== "practice" && <CoverageRing chatId={chatId} refreshKey={coverageTick} />}
					{kind !== "practice" && !sidecarKind && (
						<PhaseStepper phase={phases.at(-1) ?? "probe"} completed={Boolean(completedAt)} />
					)}
					{!sidecarKind && canSkipProbe && onSkipProbe && (
						<Button
							type="button"
							variant="ghost"
							size="xs"
							data-testid="skip-probe-btn"
							disabled={busy || skippingProbe}
							onClick={() => onSkipProbe()}
							className="whitespace-nowrap"
						>
							{skippingProbe ? "Skipping…" : "Skip to teaching"}
						</Button>
					)}
					<span aria-hidden="true" className="hidden h-4 w-px shrink-0 bg-border-subtle md:block" />
					{/* The tool group (design-system polish P2): one quiet pill rail with a
					    single elevated active segment, so the five tools read as a set
					    instead of five competing buttons. Labels collapse to icons below
					    xl — the header keeps its title at medium widths. */}
					<div className="lh-no-drag flex shrink-0 items-center gap-0.5 rounded-control border border-border-subtle bg-surface-subtle p-0.5">
						{/* The plan chip (owner, plan-placement round): session-level
						    structure beside the phase chip — access to the full-DAG popup
						    at every width; the marginalia is the wide-screen glance view. */}
						{!sidecarKind && (!kind || kind === "teach") && !completedAt && teachingPace && onChangePace && (
							<Select
								aria-label="Teaching pace"
								data-testid="session-pace-select"
								value={teachingPace}
								onChange={(event) => onChangePace(event.target.value as TeachingPace)}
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
									onClick={(e) => {
										blurAfterPointerClick(e);
										setPlanOpen((open) => !open);
									}}
									className={cn(HEADER_TOOL, planOpen ? HEADER_TOOL_ACTIVE : HEADER_TOOL_IDLE)}
								>
									<WaypointsIcon className="size-3.5" aria-hidden />
									<span className="hidden xl:inline">Plan</span>
								</button>
							</Hint>
						)}
						{!sidecarKind && (!kind || kind === "teach") && (
							<Hint label="Recall" side="bottom">
								<button
									type="button"
									data-testid="reading-summary-toggle"
									aria-label="Recall"
									aria-expanded={studioOpen && effectiveStudioTab === "recall"}
									onClick={(e) => {
										blurAfterPointerClick(e);
										if (studioOpen && effectiveStudioTab === "recall") {
											setStudioOpen(false);
										} else {
											setStudioTab("recall");
											setStudioOpen(true);
										}
									}}
									className={cn(HEADER_TOOL, studioOpen && effectiveStudioTab === "recall" ? HEADER_TOOL_ACTIVE : HEADER_TOOL_IDLE)}
								>
									<BookOpenIcon className="size-3.5" aria-hidden />
									<span className="hidden xl:inline">Recall</span>
								</button>
							</Hint>
						)}
						<button
							type="button"
							data-testid="exam-simulation-toggle"
							onClick={() => handleToggleExam(!examActive)}
							className={cn(
								HEADER_TOOL,
								examActive ? "bg-warning-subtle text-warning-fg" : HEADER_TOOL_IDLE,
							)}
						>
							<LockIcon className="size-3" aria-hidden />
							{examActive ? "Exam On" : "Exam Mode"}
						</button>
						{hasCodeDefense && (
							<Hint label="Code diff" side="bottom">
								<button
									type="button"
									data-testid="code-diff-toggle"
									aria-label="Code Diff"
									aria-expanded={diffOpen}
									onClick={(e) => {
										blurAfterPointerClick(e);
										setDiffUserToggled(true);
										setDiffOpen((open) => !open);
									}}
									className={cn(HEADER_TOOL, diffOpen ? HEADER_TOOL_ACTIVE : HEADER_TOOL_IDLE)}
								>
									<Code2Icon className="size-3" aria-hidden />
									<span className="hidden xl:inline">Code Diff</span>
								</button>
							</Hint>
						)}
						<button
							type="button"
							data-testid="studio-panel-toggle"
							aria-expanded={studioOpen}
							onClick={(e) => {
								blurAfterPointerClick(e);
								setStudioOpen((open) => !open);
							}}
							className={cn(HEADER_TOOL, "relative", studioOpen ? HEADER_TOOL_ACTIVE : HEADER_TOOL_IDLE)}
						>
							<PanelRightIcon className="size-3.5" aria-hidden />
							Studio
							{studioHasIndicator && (
								<span
									aria-hidden="true"
									className="size-1.5 rounded-full bg-primary"
								/>
							)}
						</button>
						{completedAt && onReopen ? (
							<Button
								type="button"
								variant="outline"
								size="xs"
								data-testid="reopen-session-btn"
								onClick={() => onReopen()}
								className="ml-0.5"
							>
								Reopen
							</Button>
						) : canFinish && onOpenFinish ? (
							<Button
								type="button"
								variant="outline"
								size="xs"
								data-testid="finish-session-btn"
								disabled={busy}
								onClick={() => onOpenFinish()}
								className="ml-0.5"
							>
								Finish
							</Button>
						) : null}
					</div>
					<PluginSessionTopBarActions readContext={actionContext} captureContext={captureActionContext} refreshRef={refreshPluginActions} />
				</PageHeader>
	);
}
