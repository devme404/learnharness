"use client";

import { useMemo } from "react";
import {
	BookOpenIcon,
	GitBranchPlusIcon,
	Maximize2Icon,
	SparklesIcon,
	WaypointsIcon,
	XIcon,
} from "lucide-react";
import { PlanBlock } from "@/components/plan-block";
import { ReadingSummaryForm } from "@/components/harness/reading-summary-drawer";
import {
	SidecarPromoteCard,
	type SidecarPromoteCandidate,
} from "@/components/harness/sidecar-promote-card";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CounterBadge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import {
	derivedNodeStatus,
	derivePlanStatuses,
	type LhViewMessage,
	type PlanBlockData,
	type PlanTree,
} from "@/src/core";

export type StudioTab = "plan" | "recall" | "promote";

export interface SessionStudioPanelProps {
	open: boolean;
	activeTab: StudioTab;
	onTabChange: (tab: StudioTab) => void;
	onClose: () => void;
	chatId: string;
	sessionKind?: "teach" | "practice" | "free_explore" | "code_defense";
	sidecarKind: "free_explore" | "code_defense" | null;
	planTree: PlanTree | null;
	messages: ReadonlyArray<LhViewMessage>;
	onOpenPlan: () => void;
	readingDefaultNodeIds: string[];
	sidecarCandidates: ReadonlyArray<SidecarPromoteCandidate>;
	onPromote?: (selected: SidecarPromoteCandidate[]) => Promise<void> | void;
	onKeepAsRecord?: () => Promise<void> | void;
	/** Called after a successful recall summary submission from the Recall tab. */
	onSummarySubmitted?: () => void;
	/** A finished session closes its last plan stay (derivePlanStatuses). */
	completed?: boolean;
	className?: string;
}

/**
 * Unified collapsible right Studio Inspector inside `<Chat />`, consolidating
 * the live Lesson Plan DAG, Recall Summary form, and Sidecar Concept Promotion.
 */
export function SessionStudioPanel({
	open,
	activeTab,
	onTabChange,
	onClose,
	chatId,
	sessionKind = "teach",
	sidecarKind,
	planTree,
	messages,
	onOpenPlan,
	readingDefaultNodeIds,
	sidecarCandidates,
	onPromote,
	onKeepAsRecord,
	onSummarySubmitted,
	completed = false,
	className,
}: SessionStudioPanelProps) {
	const hasPlan = Boolean(planTree && planTree.nodes.length > 0);
	const showRecall = !sidecarKind && sessionKind !== "practice";
	const showPromote = sidecarKind === "free_explore" || sidecarKind === "code_defense";

	const availableTabs = useMemo<StudioTab[]>(() => {
		const tabs: StudioTab[] = [];
		if (hasPlan) tabs.push("plan");
		if (showRecall) tabs.push("recall");
		if (showPromote) tabs.push("promote");
		return tabs;
	}, [hasPlan, showRecall, showPromote]);

	const resolvedTab: StudioTab | null = availableTabs.includes(activeTab)
		? activeTab
		: (availableTabs[0] ?? null);

	const statuses = useMemo(
		() =>
			planTree && planTree.nodes.length > 0
				? derivePlanStatuses(planTree, messages as Parameters<typeof derivePlanStatuses>[1], { completed })
				: null,
		[planTree, messages, completed],
	);

	const livePlanData = useMemo<PlanBlockData | null>(() => {
		if (!planTree || planTree.nodes.length === 0 || !statuses) return null;
		return {
			kind: "full",
			at: "",
			current: statuses.current,
			nodes: planTree.nodes.map((node) => ({
				id: node.id,
				title: node.title,
				status: derivedNodeStatus(statuses, node.id),
			})),
			edges: planTree.edges,
		};
	}, [planTree, statuses]);

	const visitedCount = useMemo(() => {
		if (!livePlanData) return 0;
		return livePlanData.nodes.filter((n) => n.status === "visited").length;
	}, [livePlanData]);

	if (!open) return null;

	return (
		<aside
			aria-label="Session Studio"
			data-testid="session-studio-panel"
			className={cn(
				"flex min-h-0 w-88 shrink-0 flex-col border-l border-border-subtle bg-surface-subtle xl:w-96",
				className,
			)}
		>
			{/* Studio tab bar */}
			<div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-surface-subtle px-3 py-2">
				<div role="tablist" aria-label="Studio tools" className="flex min-w-0 items-center gap-1">
					{hasPlan && (
						<button
							type="button"
							role="tab"
							aria-selected={resolvedTab === "plan"}
							data-testid="studio-tab-plan"
							onClick={() => onTabChange("plan")}
							className={cn(
								"flex cursor-pointer items-center gap-1.5 rounded-control border px-2.5 py-1 font-ui text-xs transition-colors",
								resolvedTab === "plan"
									? "border-border-subtle bg-surface-elevated font-medium text-ink-primary shadow-[var(--shadow-card)]"
									: "border-transparent text-ink-secondary hover:bg-surface-hover hover:text-ink-primary",
							)}
						>
							<WaypointsIcon className="size-3.5" aria-hidden />
							<span>Plan</span>
						</button>
					)}
					{showRecall && (
						<button
							type="button"
							role="tab"
							aria-selected={resolvedTab === "recall"}
							data-testid="studio-tab-recall"
							onClick={() => onTabChange("recall")}
							className={cn(
								"flex cursor-pointer items-center gap-1.5 rounded-control border px-2.5 py-1 font-ui text-xs transition-colors",
								resolvedTab === "recall"
									? "border-border-subtle bg-surface-elevated font-medium text-ink-primary shadow-[var(--shadow-card)]"
									: "border-transparent text-ink-secondary hover:bg-surface-hover hover:text-ink-primary",
							)}
						>
							<BookOpenIcon className="size-3.5" aria-hidden />
							<span>Recall Summary</span>
						</button>
					)}
					{showPromote && (
						<button
							type="button"
							role="tab"
							aria-selected={resolvedTab === "promote"}
							data-testid="studio-tab-promote"
							onClick={() => onTabChange("promote")}
							className={cn(
								"flex cursor-pointer items-center gap-1.5 rounded-control border px-2.5 py-1 font-ui text-xs transition-colors",
								resolvedTab === "promote"
									? "border-border-subtle bg-surface-elevated font-medium text-ink-primary shadow-[var(--shadow-card)]"
									: "border-transparent text-ink-secondary hover:bg-surface-hover hover:text-ink-primary",
							)}
						>
							<GitBranchPlusIcon className="size-3.5" aria-hidden />
							<span>Promote</span>
							{sidecarCandidates.length > 0 && (
								<CounterBadge>{sidecarCandidates.length}</CounterBadge>
							)}
						</button>
					)}
				</div>

				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					aria-label="Close studio panel"
					data-testid="studio-panel-close"
					onClick={onClose}
				>
					<XIcon className="size-3.5" />
				</Button>
			</div>

			{/* Active tab body */}
			<div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
				{resolvedTab === "plan" && livePlanData && (
					<div data-testid="studio-plan-view" className="flex flex-col gap-3 p-4">
						<div className="flex items-center justify-between gap-2">
							<div className="flex items-center gap-2">
								<span className="font-ui text-xs font-medium text-ink-secondary">
									Lesson Plan
								</span>
								<span className="text-xs tabular-nums text-ink-tertiary">
									{visitedCount}/{livePlanData.nodes.length} visited
								</span>
							</div>
							<Button
								type="button"
								variant="outline"
								size="xs"
								data-testid="studio-plan-popout"
								onClick={onOpenPlan}
							>
								<Maximize2Icon className="size-3" aria-hidden />
								Pop out
							</Button>
						</div>

						<Card tone="elevated" padding="sm">
							<PlanBlock data={livePlanData} onOpen={onOpenPlan} />
						</Card>
					</div>
				)}

				{resolvedTab === "recall" && (
					<div data-testid="studio-recall-view" className="flex min-h-0 flex-1 flex-col">
						<div className="border-b border-border-subtle bg-surface-canvas px-4 py-2.5">
							<p className="font-ui text-xs text-ink-secondary">
								Pause for 30–60s to summarize what you just learned without looking back.
							</p>
						</div>
						<ReadingSummaryForm
							chatId={chatId}
							defaultNodeIds={readingDefaultNodeIds}
							collapsibleAdvanced
							onSummarySubmitted={onSummarySubmitted}
						/>
					</div>
				)}

				{resolvedTab === "promote" && (
					<div data-testid="studio-promote-view" className="flex flex-col gap-3 p-4">
						{sidecarCandidates.length > 0 && sidecarKind ? (
							<SidecarPromoteCard
								chatId={chatId}
								sessionKind={sidecarKind}
								candidates={sidecarCandidates}
								onPromote={onPromote}
								onKeepAsRecord={onKeepAsRecord}
								className="my-0"
							/>
						) : (
							<div
								data-testid="studio-promote-empty"
								className="rounded-card border border-dashed border-border-default bg-surface-canvas p-5 text-center"
							>
								<SparklesIcon className="mx-auto mb-2 size-4 text-ink-tertiary" aria-hidden />
								<p className="font-ui text-xs font-medium text-ink-primary">
									No concepts proposed yet
								</p>
								<p className="mt-1 font-ui text-xs leading-relaxed text-ink-secondary">
									When you finish exploring, ask to review candidate concepts to promote them into your knowledge graph.
								</p>
							</div>
						)}
					</div>
				)}

				{resolvedTab === null && (
					<div className="flex flex-1 items-center justify-center p-6 text-center font-ui text-xs text-ink-secondary">
						Session tools appear here when a lesson plan or promotion candidates are active.
					</div>
				)}
			</div>
		</aside>
	);
}
