"use client";

import { useCallback, useEffect, useState } from "react";
import {
	AlertTriangleIcon,
	BookOpenIcon,
	CalendarCheck2Icon,
	CalendarClockIcon,
	Code2Icon,
	FolderGit2Icon,
	LayersIcon,
	MessageSquarePlusIcon,
	NetworkIcon,
	PlayIcon,
	WrenchIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { useNotifyHub } from "@/components/server-events";
import type {
	EnergyLevel,
	MilestoneForecast,
	QueueActionKind,
	QueueItem,
	TriageProposal,
} from "@/src/core";
import { cn } from "@/lib/utils";

export interface ExternalSyncPrompt {
	pendingChapters: Array<{
		chapterId: string;
		courseId: string;
		title: string;
		targetDate: string;
		nodeCount: number;
	}>;
	message: string;
}

export interface CodeDefenseSummary {
	pendingHotspots: number;
	recentSnapshots: number;
	projects: Array<{ projectId: string; name: string; pendingHotspots: number }>;
	message: string | null;
	latestSnapshotId?: string;
}

export interface TodayQueueData {
	items: QueueItem[];
	totalMinutes: number;
	budgetMinutes: number;
	remainingMinutes: number;
	energyLevel: number;
	blockedByConstraints: string[];
	outerFringeCount: number;
	skippedNodeIds: string[];
	triageProposal: TriageProposal | null;
	externalSyncPrompt: ExternalSyncPrompt | null;
	codeDefenseSummary: CodeDefenseSummary;
	horizonFeasible: boolean;
	milestoneForecasts: MilestoneForecast[];
}

const ACTION_LABEL: Record<QueueActionKind, string> = {
	warmup_review: "Warmup Review",
	new_encode: "New Concept",
	review_recall: "Recall Review",
	practice_interleave: "Interleaved Practice",
	l2_probe: "Prereq Probe",
	micro_repair: "Micro Repair",
	closed_book_drill: "Closed-Book Drill",
};

const ACTION_COLOR: Partial<Record<QueueActionKind, string>> = {
	micro_repair: "var(--lh-warning)",
	closed_book_drill: "var(--lh-accent)",
	new_encode: "var(--lh-success)",
};

export interface TodayQueueHomeProps {
	/** Optional controlled/SSR queue seed; when omitted, fetches `/api/queue`. */
	queue?: TodayQueueData | null;
	canvasLabel?: string;
	onStartItem?: (item: QueueItem) => void;
	onOpenNegotiate?: () => void;
	onOpenCurriculum?: () => void;
	onOpenDrills?: () => void;
	onOpenMaintenance?: () => void;
	onOpenLocalProjects?: () => void;
	onSwitchToCanvas?: () => void;
	onFreeQuestion?: () => void;
	onStartCodeDefense?: (summary: CodeDefenseSummary) => void;
	onConfirmTriage?: (proposal: TriageProposal) => Promise<void> | void;
	onExternalConfirmed?: (chapterId: string, action: "confirm" | "skip" | "defer") => void;
	onQueueUpdated?: (next: TodayQueueData) => void;
}

/**
 * Main Cognitive Harness 2.0 home stage (~75% column): renders the top-priority
 * hero card, compact remaining queue list, weekly external-schedule confirmation
 * strip, daily aggregated Code Defense entry, and MPC overload TriageProposal
 * stop-loss confirmation, alongside direct switches back to Graph/Free Question.
 */
export function TodayQueueHome({
	queue: controlledQueue,
	canvasLabel = "Graph Canvas",
	onStartItem,
	onOpenNegotiate,
	onOpenCurriculum,
	onOpenDrills,
	onOpenMaintenance,
	onOpenLocalProjects,
	onSwitchToCanvas,
	onFreeQuestion,
	onStartCodeDefense,
	onConfirmTriage,
	onExternalConfirmed,
	onQueueUpdated,
}: TodayQueueHomeProps) {
	const notifyHub = useNotifyHub();
	const [fetchedQueue, setFetchedQueue] = useState<TodayQueueData | null>(null);
	const [energyChoice, setEnergyChoice] = useState<EnergyLevel>("normal");
	const [loading, setLoading] = useState(controlledQueue === undefined);
	const [busyChapterId, setBusyChapterId] = useState<string | null>(null);
	const [resolvedChapterIds, setResolvedChapterIds] = useState<Set<string>>(() => new Set());
	const [exceptionNotes, setExceptionNotes] = useState<Record<string, string>>({});
	const [triageBusy, setTriageBusy] = useState(false);
	const [dismissedTriageId, setDismissedTriageId] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);

	const activeQueue = controlledQueue !== undefined ? controlledQueue : fetchedQueue;

	const refreshQueue = useCallback(
		async (energy: EnergyLevel = energyChoice) => {
			try {
				const params = new URLSearchParams();
				params.set("energyLevel", String(energy));
				const res = await fetch(`/api/queue?${params.toString()}`);
				if (!res.ok) return;
				const data = (await res.json()) as TodayQueueData;
				setFetchedQueue(data);
				onQueueUpdated?.(data);
			} catch {
				/* Keep existing view on transient network failure */
			} finally {
				setLoading(false);
			}
		},
		[energyChoice, onQueueUpdated],
	);

	useEffect(() => {
		if (controlledQueue !== undefined) {
			setLoading(false);
			return;
		}
		void refreshQueue(energyChoice);
	}, [controlledQueue, energyChoice, refreshQueue]);

	useEffect(() => {
		if (!notifyHub || controlledQueue !== undefined) return;
		const offs = [
			notifyHub.subscribe("queue-changed", () => void refreshQueue()),
			notifyHub.subscribe("curriculum-changed", () => void refreshQueue()),
			notifyHub.subscribe("epistemic-changed", () => void refreshQueue()),
			notifyHub.subscribe("code-defense-changed", () => void refreshQueue()),
		];
		return () => {
			for (const off of offs) off();
		};
	}, [notifyHub, controlledQueue, refreshQueue]);

	const handleExternalAction = async (
		chapterId: string,
		action: "confirm" | "skip" | "defer",
	) => {
		if (busyChapterId) return;
		setBusyChapterId(chapterId);
		setActionError(null);
		try {
			const note = exceptionNotes[chapterId]?.trim();
			const res = await fetch("/api/queue/external-confirm", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					chapterId,
					action,
					...(note ? { exceptionNote: note } : {}),
				}),
			});
			const payload = (await res.json().catch(() => ({}))) as { error?: string };
			if (!res.ok) {
				throw new Error(payload.error || `Confirmation failed (${res.status})`);
			}
			setResolvedChapterIds((prev) => new Set(prev).add(chapterId));
			onExternalConfirmed?.(chapterId, action);
			if (controlledQueue === undefined) {
				await refreshQueue();
			}
		} catch (err) {
			setActionError(err instanceof Error ? err.message : "Failed to confirm external chapter");
		} finally {
			setBusyChapterId(null);
		}
	};

	const handleConfirmTriage = async (proposal: TriageProposal) => {
		if (triageBusy) return;
		setTriageBusy(true);
		setActionError(null);
		try {
			if (onConfirmTriage) {
				await onConfirmTriage(proposal);
			} else {
				const res = await fetch("/api/schedule/negotiate", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ action: "apply", patch: proposal.suggestedPatch }),
				});
				const payload = (await res.json().catch(() => ({}))) as { error?: string };
				if (!res.ok) {
					throw new Error(payload.error || `Triage apply failed (${res.status})`);
				}
			}
			setDismissedTriageId(proposal.proposalId);
			if (controlledQueue === undefined) {
				await refreshQueue();
			}
		} catch (err) {
			setActionError(err instanceof Error ? err.message : "Failed to apply triage proposal");
		} finally {
			setTriageBusy(false);
		}
	};

	const items = activeQueue?.items ?? [];
	const hero = items[0] ?? null;
	const rest = items.slice(1);
	const pendingChapters = (activeQueue?.externalSyncPrompt?.pendingChapters ?? []).filter(
		(ch) => !resolvedChapterIds.has(ch.chapterId),
	);
	const triage =
		activeQueue?.triageProposal &&
		activeQueue.triageProposal.proposalId !== dismissedTriageId
			? activeQueue.triageProposal
			: null;
	const codeDefense = activeQueue?.codeDefenseSummary;
	const showCodeDefense =
		Boolean(codeDefense) &&
		(codeDefense!.pendingHotspots > 0 || Boolean(codeDefense!.message));

	return (
		<div
			data-testid="today-queue-home"
			className="mx-auto flex h-full w-full max-w-4xl flex-col overflow-y-auto px-4 pt-16 pb-48"
		>
			{/* Top Queue Controls Bar */}
			<div className="mb-4 flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-2">
					<h1 className="font-title text-2xl tracking-tight">Today Queue</h1>
					{activeQueue && (
						<span
							data-testid="today-queue-budget"
							className="rounded-full border border-border bg-card px-2.5 py-0.5 font-mono text-xs text-muted-foreground"
						>
							{activeQueue.totalMinutes} / {activeQueue.budgetMinutes} min
						</span>
					)}
					{activeQueue && (
						<StatusBadge
							text={activeQueue.horizonFeasible ? "On Track" : "Capacity Tight"}
							color={
								activeQueue.horizonFeasible ? "var(--lh-success)" : "var(--lh-warning)"
							}
						/>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-1.5">
					<div
						data-testid="today-queue-energy"
						className="flex items-center gap-0.5 rounded-lg border border-border bg-card p-0.5"
					>
						{(["low", "normal", "high"] as const).map((lvl) => (
							<button
								key={lvl}
								type="button"
								data-testid={`energy-${lvl}`}
								onClick={() => setEnergyChoice(lvl)}
								className={cn(
									"rounded-md px-2 py-1 text-[11px] capitalize transition-colors",
									energyChoice === lvl
										? "bg-accent font-medium text-foreground"
										: "text-muted-foreground hover:text-foreground",
								)}
							>
								{lvl}
							</button>
						))}
					</div>

					<Button
						type="button"
						variant="outline"
						size="sm"
						data-testid="today-queue-adjust-schedule"
						onClick={onOpenNegotiate}
					>
						<CalendarClockIcon className="size-3.5" />
						Adjust Schedule
					</Button>
					{onOpenCurriculum && (
						<Button
							type="button"
							variant="outline"
							size="sm"
							data-testid="today-queue-curriculum"
							onClick={onOpenCurriculum}
						>
							<BookOpenIcon className="size-3.5" />
							Curriculum
						</Button>
					)}
					{onOpenDrills && (
						<Button
							type="button"
							variant="outline"
							size="sm"
							data-testid="today-queue-drills"
							onClick={onOpenDrills}
						>
							<LayersIcon className="size-3.5" />
							Quick Drills
						</Button>
					)}
					{onOpenMaintenance && (
						<Button
							type="button"
							variant="outline"
							size="sm"
							data-testid="today-queue-maintenance"
							onClick={onOpenMaintenance}
						>
							<WrenchIcon className="size-3.5" />
							Maintenance
						</Button>
					)}
					{onOpenLocalProjects && (
						<Button
							type="button"
							variant="outline"
							size="sm"
							data-testid="today-queue-projects"
							onClick={onOpenLocalProjects}
						>
							<FolderGit2Icon className="size-3.5" />
							Projects
						</Button>
					)}
					<Button
						type="button"
						variant="outline"
						size="sm"
						data-testid="today-queue-free-ask"
						onClick={onFreeQuestion}
					>
						<MessageSquarePlusIcon className="size-3.5" />
						Free Question
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						data-testid="today-queue-switch-canvas"
						onClick={onSwitchToCanvas}
					>
						<NetworkIcon className="size-3.5" />
						{canvasLabel}
					</Button>
				</div>
			</div>

			{actionError && (
				<p
					role="alert"
					className="mb-3 rounded-lg border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive"
				>
					{actionError}
				</p>
			)}

			{/* MPC Triage Stop-Loss Banner */}
			{triage && (
				<section
					data-testid="triage-proposal-banner"
					className="mb-4 rounded-xl border border-warning/40 bg-warning/10 p-4"
				>
					<div className="flex flex-wrap items-start justify-between gap-2">
						<div className="flex items-start gap-2.5">
							<AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" />
							<div>
								<div className="flex flex-wrap items-center gap-2">
									<h2 className="text-sm font-semibold">
										Horizon Overload — Stop-Loss Triage Suggested
									</h2>
									<StatusBadge
										text={`-${triage.deficitMinutes} min deficit`}
										color="var(--lh-warning)"
									/>
								</div>
								<p className="mt-1 text-xs text-muted-foreground">{triage.reason}</p>
								<p className="mt-1 text-xs text-foreground">
									Defer {triage.recommendedDeferrals.length} peripheral node(s) (saves ~
									{triage.estimatedMinutesSaved} min) while protecting{" "}
									{triage.preservedHubNodeIds.length} core conceptual hub(s). Projected
									readiness after triage:{" "}
									<span className="font-mono font-semibold">
										{Math.round(triage.projectedReadinessAfterTriage * 100)}%
									</span>
									.
								</p>
							</div>
						</div>
						<div className="flex shrink-0 flex-wrap items-center gap-1.5">
							<Button
								type="button"
								size="xs"
								data-testid="triage-confirm"
								disabled={triageBusy}
								onClick={() => void handleConfirmTriage(triage)}
							>
								{triageBusy ? "Applying…" : "Confirm Triage"}
							</Button>
							<Button
								type="button"
								variant="outline"
								size="xs"
								data-testid="triage-negotiate"
								onClick={onOpenNegotiate}
							>
								Negotiate
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="xs"
								data-testid="triage-dismiss"
								onClick={() => setDismissedTriageId(triage.proposalId)}
							>
								Dismiss
							</Button>
						</div>
					</div>
					{triage.recommendedDeferrals.length > 0 && (
						<ul className="mt-2.5 grid gap-1.5 sm:grid-cols-2">
							{triage.recommendedDeferrals.slice(0, 4).map((cand) => (
								<li
									key={cand.nodeId}
									className="rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5 text-xs"
								>
									<span className="font-medium">{cand.title}</span>{" "}
									<span className="text-muted-foreground">
										({cand.courseId} · ~{cand.estimatedMinutes}m)
									</span>
								</li>
							))}
						</ul>
					)}
				</section>
			)}

			{/* Weekly External Schedule Confirmation Strip */}
			{pendingChapters.length > 0 && (
				<section
					data-testid="external-sync-prompt"
					className="mb-4 rounded-xl border border-border bg-card p-3.5"
				>
					<div className="mb-2 flex flex-wrap items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<CalendarCheck2Icon className="size-4 text-primary" />
							<h2 className="text-sm font-semibold">External Syllabus Sync</h2>
							<StatusBadge text={`${pendingChapters.length} pending`} />
						</div>
						<span className="text-xs text-muted-foreground">
							{activeQueue?.externalSyncPrompt?.message}
						</span>
					</div>
					<ul className="flex flex-col gap-2">
						{pendingChapters.map((ch) => (
							<li
								key={ch.chapterId}
								data-testid={`external-chapter-${ch.chapterId}`}
								className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/60 px-3 py-2 text-xs"
							>
								<div className="min-w-0 flex-1">
									<div className="font-medium text-foreground">
										{ch.title}{" "}
										<span className="font-mono text-muted-foreground">
											({ch.courseId})
										</span>
									</div>
									<div className="text-muted-foreground">
										Target {ch.targetDate.slice(0, 10)} · {ch.nodeCount} concept(s)
									</div>
								</div>
								<input
									type="text"
									aria-label={`Exception note for ${ch.title}`}
									data-testid={`external-note-${ch.chapterId}`}
									value={exceptionNotes[ch.chapterId] ?? ""}
									onChange={(e) =>
										setExceptionNotes((prev) => ({
											...prev,
											[ch.chapterId]: e.target.value,
										}))
									}
									placeholder="Optional exception note…"
									className="h-7 w-44 rounded-md border border-border bg-background px-2 text-xs outline-none focus:border-primary"
								/>
								<div className="flex items-center gap-1">
									<Button
										type="button"
										size="xs"
										data-testid={`external-confirm-${ch.chapterId}`}
										disabled={busyChapterId !== null}
										onClick={() => void handleExternalAction(ch.chapterId, "confirm")}
									>
										Confirm
									</Button>
									<Button
										type="button"
										variant="outline"
										size="xs"
										data-testid={`external-defer-${ch.chapterId}`}
										disabled={busyChapterId !== null}
										onClick={() => void handleExternalAction(ch.chapterId, "defer")}
									>
										Defer
									</Button>
									<Button
										type="button"
										variant="ghost"
										size="xs"
										data-testid={`external-skip-${ch.chapterId}`}
										disabled={busyChapterId !== null}
										onClick={() => void handleExternalAction(ch.chapterId, "skip")}
									>
										Skip
									</Button>
								</div>
							</li>
						))}
					</ul>
				</section>
			)}

			{/* Top Priority Hero Card */}
			{loading ? (
				<div className="rounded-xl border border-border bg-card p-6 text-sm text-muted-foreground">
					Loading today&apos;s learning queue…
				</div>
			) : hero ? (
				<section
					data-testid="today-queue-hero"
					className="mb-4 rounded-2xl border border-border bg-card p-5 shadow-sm"
				>
					<div className="mb-2 flex flex-wrap items-center justify-between gap-2">
						<div className="flex flex-wrap items-center gap-2">
							<span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
								Top Priority Now
							</span>
							<StatusBadge
								text={ACTION_LABEL[hero.actionKind]}
								color={ACTION_COLOR[hero.actionKind]}
							/>
							{hero.courseId && <StatusBadge text={hero.courseId} />}
						</div>
						<span className="font-mono text-xs text-muted-foreground">
							~{hero.estimatedMinutes} min · R={Math.round(hero.retrievability * 100)}%
						</span>
					</div>

					<h2 className="text-lg font-semibold text-foreground">{hero.title}</h2>
					<div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
						<span>Readiness gain: +{hero.expectedReadinessGain.toFixed(2)}</span>
						{hero.reasons.length > 0 && (
							<span>· {hero.reasons.join(", ")}</span>
						)}
					</div>

					<div className="mt-4 flex flex-wrap items-center justify-between gap-2">
						<span className="text-xs text-muted-foreground">
							{hero.milestoneIds.length > 0
								? `Supports ${hero.milestoneIds.length} upcoming milestone(s)`
								: "Core mastery progression"}
						</span>
						<Button
							type="button"
							size="sm"
							data-testid="today-queue-start-hero"
							onClick={() => onStartItem?.(hero)}
						>
							<PlayIcon className="size-3.5" />
							Start Now
						</Button>
					</div>
				</section>
			) : (
				<section
					data-testid="today-queue-empty"
					className="mb-4 rounded-2xl border border-border bg-card p-5 text-center"
				>
					<p className="text-sm font-medium text-foreground">
						No scheduled queue items for today.
					</p>
					<p className="mt-1 text-xs text-muted-foreground">
						Ask a free question below, switch to the {canvasLabel.toLowerCase()}, or configure a
						course syllabus.
					</p>
				</section>
			)}

			{/* Compact Upcoming Queue List */}
			{rest.length > 0 && (
				<section data-testid="today-queue-list" className="mb-4">
					<div className="mb-2 flex items-center justify-between text-xs font-medium uppercase tracking-wide text-muted-foreground">
						<span>Up Next ({rest.length})</span>
					</div>
					<ul className="flex flex-col gap-1.5">
						{rest.map((item) => (
							<li
								key={item.itemId}
								data-testid={`today-queue-item-${item.nodeId}`}
								className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-card/80 px-3.5 py-2.5 text-sm"
							>
								<div className="min-w-0 flex-1">
									<div className="flex flex-wrap items-center gap-2">
										<span className="truncate font-medium">{item.title}</span>
										<StatusBadge
											text={ACTION_LABEL[item.actionKind]}
											color={ACTION_COLOR[item.actionKind]}
										/>
										{item.courseId && (
											<span className="font-mono text-xs text-muted-foreground">
												{item.courseId}
											</span>
										)}
									</div>
								</div>
								<div className="flex items-center gap-2.5">
									<span className="font-mono text-xs text-muted-foreground">
										{item.estimatedMinutes}m
									</span>
									<Button
										type="button"
										variant="outline"
										size="xs"
										data-testid={`today-queue-start-${item.nodeId}`}
										onClick={() => onStartItem?.(item)}
									>
										Start
									</Button>
								</div>
							</li>
						))}
					</ul>
				</section>
			)}

			{/* Daily Aggregated Code Defense Reminder Entry (at most 1 card per day) */}
			{showCodeDefense && codeDefense && (
				<section
					data-testid="code-defense-entry"
					className="rounded-xl border border-border bg-card p-3.5"
				>
					<div className="flex flex-wrap items-center justify-between gap-3">
						<div className="flex items-start gap-2.5">
							<Code2Icon className="mt-0.5 size-4 shrink-0 text-primary" />
							<div>
								<div className="flex flex-wrap items-center gap-2">
									<h2 className="text-sm font-semibold">Daily Code Defense</h2>
									<StatusBadge
										text={`${codeDefense.pendingHotspots} hotspot${codeDefense.pendingHotspots === 1 ? "" : "s"}`}
										color="var(--lh-accent)"
									/>
								</div>
								<p className="mt-0.5 text-xs text-muted-foreground">
									{codeDefense.message ??
										`${codeDefense.recentSnapshots} recent snapshot(s) across ${codeDefense.projects.length} project(s) ready for zero-write-disk oral defense.`}
								</p>
							</div>
						</div>
						<Button
							type="button"
							size="sm"
							variant="outline"
							data-testid="start-code-defense"
							onClick={() => onStartCodeDefense?.(codeDefense)}
						>
							<Code2Icon className="size-3.5" />
							Start Code Defense
						</Button>
					</div>
				</section>
			)}
		</div>
	);
}
