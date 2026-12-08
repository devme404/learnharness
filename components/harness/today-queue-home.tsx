"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
	AlertTriangleIcon,
	ArrowRightIcon,
	BookOpenIcon,
	CalendarCheck2Icon,
	CalendarClockIcon,
	Code2Icon,
	NetworkIcon,
	PlayIcon,
	SearchIcon,
	SparklesIcon,
	TargetIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { useNotifyHub } from "@/components/server-events";
import { useAppearance } from "@/components/settings/appearance";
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

const ACTION_COLOR: Record<QueueActionKind, string> = {
	warmup_review: "var(--lh-warning)",
	new_encode: "var(--lh-success)",
	review_recall: "var(--lh-accent)",
	practice_interleave: "var(--lh-accent)",
	l2_probe: "var(--lh-warning)",
	micro_repair: "var(--lh-warning)",
	closed_book_drill: "var(--lh-accent)",
};

const ENERGY_OPTIONS: ReadonlyArray<{
	value: "low" | "normal" | "high";
	label: string;
	title: string;
}> = [
	{ value: "low", label: "Recovery", title: "Lighter review and repair pacing" },
	{ value: "normal", label: "Steady", title: "Balanced encoding and practice" },
	{ value: "high", label: "Sprint", title: "Full cognitive load and deep drills" },
];

const REASON_LABELS: Record<string, string> = {
	outer_fringe_ready: "Prerequisites satisfied — ready to learn",
	prerequisite_decay_warmup: "Quick prerequisite refresh before continuing",
	external_coverage_probe: "Quick check on covered course material",
	active_misconception: "Targeted repair for a recent misconception",
	unverified_regime: "Verify conceptual edge cases",
	fsrs_due: "Ideal review window",
	retention_below_band: "Memory strength dipping below target",
	low_energy_suppressed: "Adjusted for Recovery pacing",
};

function formatHumanReason(reason: string): string {
	return REASON_LABELS[reason] ?? reason.replace(/_/g, " ");
}

function formatMemoryStrengthLabel(item: QueueItem): string {
	if (item.actionKind === "new_encode" && item.retrievability === 0) {
		return "New material · Ready to encode";
	}
	const pct = Math.round(item.retrievability * 100);
	if (pct >= 85) return `Strong (${pct}%)`;
	if (pct >= 65) return `Settling (${pct}%)`;
	if (pct > 0) return `Needs reinforcement (${pct}%)`;
	return "Unseen · Ready";
}

function formatBriefDate(): string {
	return new Intl.DateTimeFormat("en-US", {
		weekday: "short",
		month: "short",
		day: "numeric",
	}).format(new Date());
}

function BriefLink({
	href,
	children,
	...props
}: React.ComponentPropsWithoutRef<"a"> & { href: string }) {
	if (typeof window !== "undefined" && typeof self === "undefined") {
		return (
			<a href={href} {...props}>
				{children}
			</a>
		);
	}
	return (
		<Link href={href} {...props}>
			{children}
		</Link>
	);
}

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
 * Editorial Focus Brief (`/`): renders the daily focus status strip, the
 * Next Best Action hero card, the scannable upcoming timeline, and the
 * Cognitive Inbox (milestones, schedule overload stop-loss triage, external
 * course check-ins, and daily Code Defense entry).
 */
export function TodayQueueHome({
	queue: controlledQueue,
	onStartItem,
	onOpenNegotiate,
	onFreeQuestion,
	onStartCodeDefense,
	onConfirmTriage,
	onExternalConfirmed,
	onQueueUpdated,
}: TodayQueueHomeProps) {
	const notifyHub = useNotifyHub();
	const { appearance } = useAppearance();
	const telemetry = appearance.telemetryMode;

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
	const milestones = activeQueue?.milestoneForecasts ?? [];

	const budgetMinutes = Math.max(1, activeQueue?.budgetMinutes ?? 60);
	const totalMinutes = activeQueue?.totalMinutes ?? 0;
	const budgetPct = Math.min(100, Math.round((totalMinutes / budgetMinutes) * 100));
	const budgetTight = activeQueue ? totalMinutes > activeQueue.budgetMinutes : false;

	return (
		<div
			data-testid="today-queue-home"
			className="mx-auto w-full max-w-6xl px-6 py-7"
		>
			{/* Top Status Strip */}
			<section className="mb-7 flex flex-col gap-4 border-b border-border/70 pb-5 lg:flex-row lg:items-center lg:justify-between">
				<div className="flex flex-wrap items-baseline gap-3">
					<h1 className="font-title text-3xl tracking-tight text-foreground">
						Today&apos;s Focus
					</h1>
					<span
						suppressHydrationWarning
						className="font-mono text-xs text-muted-foreground"
					>
						{formatBriefDate()}
					</span>
					{activeQueue && (
						<StatusBadge
							text={activeQueue.horizonFeasible ? "On Track" : "Schedule Tight"}
							color={
								activeQueue.horizonFeasible ? "var(--lh-success)" : "var(--lh-warning)"
							}
						/>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-3">
					{/* Daily Budget Progress Bar */}
					{activeQueue && (
						<div
							data-testid="today-queue-budget"
							className="flex min-w-44 flex-col gap-1 rounded-lg border border-border/70 bg-card/80 px-3 py-1.5"
						>
							<div className="flex items-center justify-between gap-3 text-[11px]">
								<span className="text-muted-foreground">Daily Budget</span>
								<span className="font-mono font-medium text-foreground">
									{activeQueue.totalMinutes} / {activeQueue.budgetMinutes} min
								</span>
							</div>
							<div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
								<div
									className="h-full rounded-full transition-all duration-300"
									style={{
										width: `${budgetPct}%`,
										backgroundColor: budgetTight
											? "var(--lh-warning)"
											: "var(--lh-accent)",
									}}
								/>
							</div>
						</div>
					)}

					{/* Energy Selector */}
					<div
						data-testid="today-queue-energy"
						role="group"
						aria-label="Daily energy pacing"
						className="flex items-center gap-0.5 rounded-lg border border-border/80 bg-card p-0.5"
					>
						{ENERGY_OPTIONS.map((opt) => (
							<button
								key={opt.value}
								type="button"
								title={opt.title}
								data-testid={`energy-${opt.value}`}
								onClick={() => setEnergyChoice(opt.value)}
								className={cn(
									"cursor-pointer rounded-md px-2.5 py-1 text-xs transition-colors",
									energyChoice === opt.value
										? "bg-accent font-medium text-foreground"
										: "text-muted-foreground hover:text-foreground",
								)}
							>
								{opt.label}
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
						Negotiate Schedule
					</Button>

					<Button
						type="button"
						variant="outline"
						size="sm"
						data-testid="today-queue-free-ask"
						onClick={onFreeQuestion}
					>
						<SearchIcon className="size-3.5" />
						Quick Ask
						<kbd className="ml-0.5 rounded border border-border/80 bg-muted px-1 font-mono text-[10px] text-muted-foreground">
							⌘K
						</kbd>
					</Button>
				</div>
			</section>

			{actionError && (
				<p
					role="alert"
					className="mb-5 rounded-xl border border-destructive/50 bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
				>
					{actionError}
				</p>
			)}

			{/* Asymmetric 2-Column Main Stage */}
			<div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.65fr_1fr]">
				{/* Left Column: Hero + Timeline */}
				<div className="flex flex-col gap-6">
					{loading ? (
						<div className="rounded-2xl border border-border/80 bg-card p-6 text-sm text-muted-foreground">
							Preparing today&apos;s focus brief…
						</div>
					) : hero ? (
						<section
							data-testid="today-queue-hero"
							className="editorial-hero relative overflow-hidden rounded-2xl border border-border/80 bg-card p-6 shadow-sm"
						>
							<span
								aria-hidden="true"
								className="absolute inset-y-0 left-0 w-[3px]"
								style={{ backgroundColor: ACTION_COLOR[hero.actionKind] }}
							/>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div className="flex flex-wrap items-center gap-2">
									<span className="font-mono text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
										UP NEXT · PRIORITY #1
									</span>
									<StatusBadge
										text={ACTION_LABEL[hero.actionKind]}
										color={ACTION_COLOR[hero.actionKind]}
									/>
									{hero.courseId && <StatusBadge text={hero.courseId} />}
								</div>
								<span className="font-mono text-xs text-muted-foreground">
									~{hero.estimatedMinutes} min
									{telemetry ? ` · ${hero.nodeId}` : ""}
								</span>
							</div>

							<h2 className="mt-3 font-title text-2xl leading-snug tracking-tight text-foreground">
								{hero.title}
							</h2>

							{/* Memory Strength Bar */}
							<div className="mt-4 rounded-xl border border-border/60 bg-background/50 p-3.5">
								<div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
									<span className="font-medium text-foreground">
										Memory Strength
									</span>
									<span className="font-mono text-muted-foreground">
										{telemetry
											? `R=${Math.round(hero.retrievability * 100)}% · +${hero.expectedReadinessGain.toFixed(2)} readiness`
											: formatMemoryStrengthLabel(hero)}
									</span>
								</div>
								<div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
									<div
										className="h-full rounded-full transition-all duration-300"
										style={{
											width: `${
												hero.retrievability > 0
													? Math.max(6, Math.min(100, Math.round(hero.retrievability * 100)))
													: 8
											}%`,
											backgroundColor: ACTION_COLOR[hero.actionKind],
										}}
									/>
								</div>
								{hero.reasons.length > 0 && (
									<p className="mt-2 text-xs text-muted-foreground">
										{telemetry
											? `Signals: ${hero.reasons.join(", ")} · priority=${hero.priorityScore.toFixed(3)}`
											: hero.reasons.map(formatHumanReason).join(" · ")}
									</p>
								)}
							</div>

							<div className="mt-5 flex flex-wrap items-center justify-between gap-3">
								<span className="text-xs text-muted-foreground">
									{hero.milestoneIds.length > 0
										? `Supports ${hero.milestoneIds.length} upcoming milestone${hero.milestoneIds.length === 1 ? "" : "s"}${
												telemetry ? ` (${hero.milestoneIds.join(", ")})` : ""
											}`
										: "Core mastery progression"}
								</span>
								<Button
									type="button"
									size="sm"
									data-testid="today-queue-start-hero"
									onClick={() => onStartItem?.(hero)}
								>
									<PlayIcon className="size-3.5" />
									Start Session
								</Button>
							</div>
						</section>
					) : (
						<section
							data-testid="today-queue-empty"
							className="rounded-2xl border border-border/80 bg-card p-8 text-center"
						>
							<div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-full border border-border/70 bg-background text-muted-foreground">
								<SparklesIcon className="size-4" />
							</div>
							<h2 className="font-title text-xl tracking-tight text-foreground">
								Your focus brief is clear for today.
							</h2>
							<p className="mx-auto mt-1.5 max-w-md text-xs text-muted-foreground">
								Import a course syllabus to schedule your upcoming concepts, inspect
								your cognitive graph, or ask any question to start a session.
							</p>
							<div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
								<Button asChild variant="outline" size="sm">
									<BriefLink href="/courses">
										<BookOpenIcon className="size-3.5" />
										Import a Syllabus
									</BriefLink>
								</Button>
								<Button asChild variant="outline" size="sm">
									<BriefLink href="/graph">
										<NetworkIcon className="size-3.5" />
										Explore Cognitive Graph
									</BriefLink>
								</Button>
								<Button
									type="button"
									size="sm"
									onClick={onFreeQuestion}
								>
									<SearchIcon className="size-3.5" />
									Ask Anything (⌘K)
								</Button>
							</div>
						</section>
					)}

					{/* Upcoming Queue Timeline */}
					{rest.length > 0 && (
						<section data-testid="today-queue-list">
							<div className="mb-3 flex items-center justify-between">
								<h2 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
									Up Next Timeline ({rest.length})
								</h2>
								<span className="font-mono text-xs text-muted-foreground">
									{rest.reduce((acc, item) => acc + item.estimatedMinutes, 0)} min remaining
								</span>
							</div>
							<ol className="relative flex flex-col gap-2 pl-4 before:absolute before:inset-y-3 before:left-1.5 before:w-px before:bg-border/70">
								{rest.map((item) => (
									<li
										key={item.itemId}
										data-testid={`today-queue-item-${item.nodeId}`}
										className="relative flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-card/85 px-4 py-3 text-sm transition-colors hover:border-border"
									>
										<span
											aria-hidden="true"
											className="absolute top-1/2 -left-[13px] size-2 -translate-y-1/2 rounded-full ring-2 ring-background"
											style={{ backgroundColor: ACTION_COLOR[item.actionKind] }}
										/>
										<div className="min-w-0 flex-1">
											<div className="flex flex-wrap items-center gap-2">
												<span className="truncate font-medium text-foreground">
													{item.title}
												</span>
												<StatusBadge
													text={ACTION_LABEL[item.actionKind]}
													color={ACTION_COLOR[item.actionKind]}
												/>
												{item.courseId && (
													<span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
														{item.courseId}
													</span>
												)}
											</div>
											{telemetry && (
												<div className="mt-1 font-mono text-[11px] text-muted-foreground">
													{item.nodeId} · R={Math.round(item.retrievability * 100)}% · +
													{item.expectedReadinessGain.toFixed(2)} readiness
												</div>
											)}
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
							</ol>
						</section>
					)}
				</div>

				{/* Right Column: Cognitive Inbox */}
				<aside className="flex flex-col gap-4" aria-label="Cognitive Inbox">
					<div className="flex items-center justify-between">
						<h2 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
							Cognitive Inbox
						</h2>
					</div>

					{/* Upcoming Milestones Strip */}
					<section className="rounded-xl border border-border/80 bg-card p-4">
						<div className="mb-3 flex items-center justify-between gap-2">
							<div className="flex items-center gap-2">
								<TargetIcon className="size-4 text-muted-foreground" />
								<h3 className="text-sm font-semibold text-foreground">
									Upcoming Milestones
								</h3>
							</div>
							<BriefLink
								href="/courses"
								className="text-xs text-muted-foreground transition-colors hover:text-foreground"
							>
								Courses
							</BriefLink>
						</div>
						{milestones.length === 0 ? (
							<p className="text-xs leading-relaxed text-muted-foreground">
								No upcoming milestones yet. Add an exam or checkpoint in{" "}
								<BriefLink href="/courses" className="underline underline-offset-2 hover:text-foreground">
									Courses
								</BriefLink>{" "}
								to track readiness forecasts.
							</p>
						) : (
							<ul className="flex flex-col gap-3">
								{milestones.map((m) => {
									const pct = Math.max(0, Math.min(100, Math.round(m.projectedReadiness * 100)));
									const targetPct = Math.round(m.targetRetention * 100);
									return (
										<li
											key={m.milestoneId}
											className="rounded-lg border border-border/60 bg-background/50 p-3"
										>
											<div className="flex flex-wrap items-start justify-between gap-2">
												<div className="min-w-0 flex-1">
													<div className="truncate text-xs font-medium text-foreground">
														{m.title}
													</div>
													<div className="mt-0.5 flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
														<span>{m.courseId}</span>
														<span>·</span>
														<span>Due {m.dueDate.slice(0, 10)}</span>
													</div>
												</div>
												<StatusBadge
													text={m.feasible ? "On Track" : "At Risk"}
													color={m.feasible ? "var(--lh-success)" : "var(--lh-warning)"}
												/>
											</div>
											<div className="mt-2.5">
												<div className="mb-1 flex items-center justify-between text-[11px]">
													<span className="text-muted-foreground">
														{telemetry
															? `${m.coveredNodeCount}/${m.totalActiveNodeCount} nodes · target ${targetPct}%`
															: "Projected readiness"}
													</span>
													<span className="font-mono font-medium text-foreground">
														{pct}%
													</span>
												</div>
												<div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
													<div
														className="h-full rounded-full transition-all duration-300"
														style={{
															width: `${pct}%`,
															backgroundColor: m.feasible
																? "var(--lh-success)"
																: "var(--lh-warning)",
														}}
													/>
												</div>
											</div>
										</li>
									);
								})}
							</ul>
						)}
					</section>

					{/* Schedule Overload Triage Card */}
					{triage && (
						<section
							data-testid="triage-proposal-banner"
							className="rounded-xl border border-warning/40 bg-warning/10 p-4"
						>
							<div className="flex items-start gap-2.5">
								<AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" />
								<div className="min-w-0 flex-1">
									<div className="flex flex-wrap items-center justify-between gap-2">
										<h3 className="text-sm font-semibold text-foreground">
											{telemetry
												? `Schedule Overload (${triage.proposalId})`
												: "Schedule Overload"}
										</h3>
										<StatusBadge
											text={`-${triage.deficitMinutes} min`}
											color="var(--lh-warning)"
										/>
									</div>
									<p className="mt-1 text-xs text-muted-foreground">{triage.reason}</p>
									<p className="mt-2 text-xs leading-relaxed text-foreground">
										Defer {triage.recommendedDeferrals.length} lower-leverage topic
										{triage.recommendedDeferrals.length === 1 ? "" : "s"} (~
										{triage.estimatedMinutesSaved} min saved) to protect{" "}
										{triage.preservedHubNodeIds.length} core foundation
										{triage.preservedHubNodeIds.length === 1 ? "" : "s"}.
										{" "}Projected readiness:{" "}
										<span className="font-mono font-semibold">
											{Math.round(triage.projectedReadinessAfterTriage * 100)}%
										</span>
										.
									</p>
									{telemetry && triage.preservedHubNodeIds.length > 0 && (
										<p className="mt-1 font-mono text-[11px] text-muted-foreground">
											Protected hubs: {triage.preservedHubNodeIds.join(", ")}
										</p>
									)}
								</div>
							</div>

							{triage.recommendedDeferrals.length > 0 && (
								<ul className="mt-3 flex flex-col gap-1.5">
									{triage.recommendedDeferrals.slice(0, 4).map((cand) => (
										<li
											key={cand.nodeId}
											className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/70 px-2.5 py-1.5 text-xs"
										>
											<span className="truncate font-medium text-foreground">
												{cand.title}
											</span>
											<span className="shrink-0 font-mono text-[11px] text-muted-foreground">
												{cand.courseId} · ~{cand.estimatedMinutes}m
											</span>
										</li>
									))}
								</ul>
							)}

							<div className="mt-3 flex flex-wrap items-center gap-1.5">
								<Button
									type="button"
									size="xs"
									data-testid="triage-confirm"
									disabled={triageBusy}
									onClick={() => void handleConfirmTriage(triage)}
								>
									{triageBusy ? "Applying…" : "Apply Stop-Loss"}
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
						</section>
					)}

					{/* External Course Check-in */}
					{pendingChapters.length > 0 && (
						<section
							data-testid="external-sync-prompt"
							className="rounded-xl border border-border/80 bg-card p-4"
						>
							<div className="mb-2.5 flex items-center justify-between gap-2">
								<div className="flex items-center gap-2">
									<CalendarCheck2Icon className="size-4 text-primary" />
									<h3 className="text-sm font-semibold text-foreground">
										External Course Check-in
									</h3>
								</div>
								<StatusBadge text={`${pendingChapters.length} pending`} />
							</div>
							{activeQueue?.externalSyncPrompt?.message && (
								<p className="mb-3 text-xs text-muted-foreground">
									{activeQueue.externalSyncPrompt.message}
								</p>
							)}
							<ul className="flex flex-col gap-2.5">
								{pendingChapters.map((ch) => (
									<li
										key={ch.chapterId}
										data-testid={`external-chapter-${ch.chapterId}`}
										className="flex flex-col gap-2 rounded-lg border border-border/70 bg-background/60 p-3 text-xs"
									>
										<div>
											<div className="font-medium text-foreground">
												{ch.title}{" "}
												<span className="font-mono text-muted-foreground">
													({ch.courseId})
												</span>
											</div>
											<div className="mt-0.5 text-muted-foreground">
												Target {ch.targetDate.slice(0, 10)} · {ch.nodeCount} concept
												{ch.nodeCount === 1 ? "" : "s"}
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
											placeholder="Optional note (e.g. skipped proof)…"
											className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs outline-none focus:border-primary"
										/>
										<div className="flex flex-wrap items-center gap-1.5">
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

					{/* Daily Code Defense Card */}
					{showCodeDefense && codeDefense && (
						<section
							data-testid="code-defense-entry"
							className="rounded-xl border border-border/80 bg-card p-4"
						>
							<div className="flex items-start justify-between gap-2">
								<div className="flex items-start gap-2.5">
									<Code2Icon className="mt-0.5 size-4 shrink-0 text-primary" />
									<div>
										<div className="flex flex-wrap items-center gap-2">
											<h3 className="text-sm font-semibold text-foreground">
												Daily Code Defense
											</h3>
											<StatusBadge
												text={`${codeDefense.pendingHotspots} hotspot${codeDefense.pendingHotspots === 1 ? "" : "s"}`}
												color="var(--lh-accent)"
											/>
										</div>
										{codeDefense.projects.length > 0 && (
											<p className="mt-1 font-mono text-[11px] text-muted-foreground">
												{codeDefense.projects.map((p) => p.name).join(" · ")}
											</p>
										)}
										<p className="mt-1 text-xs text-muted-foreground">
											{codeDefense.message ??
												`${codeDefense.recentSnapshots} recent snapshot(s) across ${codeDefense.projects.length} project(s) ready for oral defense.`}
										</p>
									</div>
								</div>
							</div>
							<div className="mt-3.5 flex flex-wrap items-center justify-between gap-2">
								<Button
									type="button"
									size="sm"
									variant="outline"
									data-testid="start-code-defense"
									onClick={() => onStartCodeDefense?.(codeDefense)}
								>
									<Code2Icon className="size-3.5" />
									Launch Code Defense
								</Button>
								<BriefLink
									href="/code"
									className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
								>
									Code Lab
									<ArrowRightIcon className="size-3" />
								</BriefLink>
							</div>
						</section>
					)}
				</aside>
			</div>
		</div>
	);
}
