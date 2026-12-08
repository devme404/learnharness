"use client";

import { useEffect, useRef, useState } from "react";
import {
	ArrowRightIcon,
	CalendarClockIcon,
	CheckCircle2Icon,
	SparklesIcon,
	XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { useOptionalInteractionLayers } from "@/components/interaction-layers";
import { useAppearance } from "@/components/settings/appearance";
import type {
	CurriculumState,
	SchedulePatch,
	SchedulePatchOp,
	SchedulePatchPreview,
} from "@/src/core";
import { cn } from "@/lib/utils";

const QUICK_PROMPTS = [
	"Protect upcoming exams this week",
	"Cap study load to 40m/day",
	"Lighter schedule for the next 3 days",
] as const;

export interface ScheduleNegotiateResult {
	action: "preview" | "apply";
	patch: SchedulePatch;
	preview: SchedulePatchPreview;
	curriculum?: CurriculumState;
}

function formatPct(value: number): string {
	return `${Math.round(value * 100)}%`;
}

function formatDeltaPct(delta: number): string {
	const pts = Math.round(delta * 100);
	if (pts > 0) return `+${pts}%`;
	return `${pts}%`;
}

function clampPct(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(100, Math.round(value * 100)));
}

function describePatchOp(op: SchedulePatchOp): string {
	switch (op.op) {
		case "set_course_lifecycle":
			return `Set course ${op.courseId} lifecycle → ${op.lifecycle}`;
		case "pin_chapter":
			return `${op.pinned ? "Pin" : "Unpin"} chapter ${op.chapterId}`;
		case "reschedule_chapter":
			return `Reschedule chapter ${op.chapterId} → ${op.targetDate}`;
		case "add_constraint":
			return `Add ${op.constraint.kind} constraint${op.constraint.courseId ? ` (${op.constraint.courseId})` : ""}`;
		case "remove_constraint":
			return `Remove constraint ${op.constraintId}`;
		case "triage_defer_nodes":
			return `Defer ${op.nodeIds.length} peripheral node(s) in ${op.courseId}: ${op.reason}`;
	}
}

export interface ScheduleNegotiateDrawerProps {
	open: boolean;
	onClose: () => void;
	onApplied?: (result: ScheduleNegotiateResult) => void;
	initialRequest?: string;
	initialPreview?: ScheduleNegotiateResult | null;
}

/**
 * AI Schedule Negotiation Drawer: accepts natural-language schedule requests,
 * calls `POST /api/schedule/negotiate` with `action: "preview"`, renders the
 * per-milestone readiness before/after diff, and only sends `action: "apply"`
 * after explicit user confirmation.
 */
export function ScheduleNegotiateDrawer({
	open,
	onClose,
	onApplied,
	initialRequest = "",
	initialPreview = null,
}: ScheduleNegotiateDrawerProps) {
	const controller = useOptionalInteractionLayers();
	const { appearance } = useAppearance();
	const telemetryMode = appearance.telemetryMode;
	const drawerRef = useRef<HTMLElement>(null);
	const [requestText, setRequestText] = useState(initialRequest);
	const [previewResult, setPreviewResult] = useState<ScheduleNegotiateResult | null>(
		initialPreview,
	);
	const [loadingPreview, setLoadingPreview] = useState(false);
	const [applying, setApplying] = useState(false);
	const [appliedSuccess, setAppliedSuccess] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (initialRequest) setRequestText(initialRequest);
	}, [initialRequest]);

	useEffect(() => {
		if (initialPreview !== undefined) setPreviewResult(initialPreview);
	}, [initialPreview]);

	useEffect(() => {
		if (!open) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				controller?.claimEscape(e);
				e.preventDefault();
				onClose();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [open, onClose, controller]);

	if (!open) return null;

	const handlePreview = async () => {
		const trimmed = requestText.trim();
		if (!trimmed || loadingPreview || applying) return;
		setLoadingPreview(true);
		setError(null);
		setAppliedSuccess(false);
		try {
			const res = await fetch("/api/schedule/negotiate", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "preview", userRequest: trimmed }),
			});
			const data = (await res.json().catch(() => ({}))) as ScheduleNegotiateResult & {
				error?: string;
			};
			if (!res.ok) {
				throw new Error(data.error || `Preview failed (${res.status})`);
			}
			setPreviewResult(data);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to preview schedule adjustment");
		} finally {
			setLoadingPreview(false);
		}
	};

	const handleApply = async () => {
		if (!previewResult || applying || loadingPreview) return;
		setApplying(true);
		setError(null);
		try {
			const res = await fetch("/api/schedule/negotiate", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "apply", patch: previewResult.patch }),
			});
			const data = (await res.json().catch(() => ({}))) as ScheduleNegotiateResult & {
				error?: string;
			};
			if (!res.ok) {
				throw new Error(data.error || `Apply failed (${res.status})`);
			}
			setPreviewResult(data);
			setAppliedSuccess(true);
			onApplied?.(data);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to apply schedule patch");
		} finally {
			setApplying(false);
		}
	};

	const preview = previewResult?.preview;

	return (
		<div className="fixed inset-0 z-50 flex justify-end font-ui">
			<div
				aria-hidden="true"
				data-testid="negotiate-backdrop"
				onClick={onClose}
				className="fixed inset-0 bg-background/70 backdrop-blur-xs"
			/>
			<aside
				ref={drawerRef}
				role="dialog"
				aria-modal="true"
				aria-label="Schedule Simulator"
				data-testid="schedule-negotiate-drawer"
				className="relative z-10 flex h-full w-full max-w-lg flex-col border-l border-border/80 bg-card text-card-foreground shadow-2xl"
			>
				<div className="flex items-center justify-between border-b border-border/80 px-5 py-3.5">
					<div className="flex items-center gap-2.5">
						<CalendarClockIcon className="size-4 text-[var(--lh-accent)]" />
						<div>
							<h2 className="font-title text-lg tracking-tight text-foreground">
								Schedule Simulator
							</h2>
						</div>
					</div>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label="Close schedule drawer"
						data-testid="negotiate-close-btn"
						onClick={onClose}
					>
						<XIcon className="size-4" />
					</Button>
				</div>

				<div className="flex-1 overflow-y-auto px-5 py-4">
					<label
						htmlFor="schedule-negotiate-input"
						className="mb-1.5 block text-[11px] font-medium uppercase tracking-wider text-muted-foreground"
					>
						Describe your schedule change
					</label>
					<textarea
						id="schedule-negotiate-input"
						data-testid="negotiate-input"
						rows={3}
						value={requestText}
						onChange={(e) => setRequestText(e.target.value)}
						placeholder="e.g. I only have 35 min/day until Friday — pause Physics and prioritize OS midterm."
						className="w-full resize-y rounded-xl border border-border/80 bg-background/70 px-3 py-2.5 text-sm outline-none transition-colors focus:border-[var(--lh-accent)]"
					/>

					{/* Quick-prompt suggestion chips */}
					<div className="mt-2.5 flex flex-wrap gap-1.5" aria-label="Quick schedule prompts">
						{QUICK_PROMPTS.map((prompt, idx) => (
							<button
								key={prompt}
								type="button"
								data-testid={`negotiate-quick-prompt-${idx}`}
								onClick={() => {
									setRequestText(prompt);
									setAppliedSuccess(false);
									setError(null);
								}}
								className={cn(
									"rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors",
									requestText.trim() === prompt
										? "border-[var(--lh-accent)]/60 bg-[var(--lh-accent)]/10 text-foreground"
										: "border-border/75 bg-background/50 text-muted-foreground hover:border-border hover:bg-accent/50 hover:text-foreground",
								)}
							>
								{prompt}
							</button>
						))}
					</div>

					<div className="mt-3 flex items-center justify-between gap-2">
						<span className="text-xs text-muted-foreground">
							Simulates milestone readiness before writing changes.
						</span>
						<Button
							type="button"
							size="sm"
							data-testid="negotiate-preview-btn"
							disabled={!requestText.trim() || loadingPreview || applying}
							onClick={() => void handlePreview()}
						>
							<SparklesIcon className="size-3.5" />
							{loadingPreview ? "Simulating…" : "Simulate Impact"}
						</Button>
					</div>

					{error && (
						<p
							role="alert"
							className="mt-3 rounded-xl border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive"
						>
							{error}
						</p>
					)}

					{appliedSuccess && (
						<div
							data-testid="negotiate-applied-banner"
							className="mt-3 flex items-center gap-2 rounded-xl border border-[var(--lh-success)]/40 bg-[var(--lh-success)]/10 px-3 py-2.5 text-xs text-foreground"
						>
							<CheckCircle2Icon className="size-4 shrink-0 text-[var(--lh-success)]" />
							<span>Schedule update applied and Today Queue refreshed.</span>
						</div>
					)}

					{previewResult && preview && (
						<div data-testid="negotiate-preview-panel" className="mt-4 flex flex-col gap-3.5">
							<div className="rounded-xl border border-border/80 bg-background/55 p-3.5">
								<div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
									<span className="font-mono text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
										{telemetryMode
											? `Proposed Patch (${preview.horizonDays}d MPC Horizon)`
											: `Simulation Window · ${preview.horizonDays} days`}
									</span>
									<StatusBadge
										text={preview.afterFeasible ? "Feasible" : "At Risk"}
										color={preview.afterFeasible ? "var(--lh-success)" : "var(--lh-warning)"}
									/>
								</div>
								<p className="text-sm font-medium text-foreground">{previewResult.patch.summary}</p>
								{previewResult.patch.reason && (
									<p className="mt-1 text-xs leading-relaxed text-muted-foreground">
										{previewResult.patch.reason}
									</p>
								)}
								{previewResult.patch.operations.length > 0 && (
									<ul className="mt-2.5 flex flex-col gap-1.5 border-t border-border/60 pt-2.5">
										{previewResult.patch.operations.map((op, idx) => (
											<li
												key={idx}
												className="flex items-start gap-2 rounded-lg border border-border/50 bg-card/70 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground"
											>
												<span className="text-[var(--lh-accent)]">→</span>
												<span className="text-foreground/90">{describePatchOp(op)}</span>
											</li>
										))}
									</ul>
								)}
							</div>

							<div className="grid grid-cols-2 gap-2.5 text-xs">
								<div className="rounded-xl border border-border/75 bg-background/50 p-3">
									<div className="text-[11px] uppercase tracking-wider text-muted-foreground">
										Study Budget
									</div>
									<div className="mt-1 font-mono text-sm font-medium text-foreground">
										{preview.beforeAvailableMinutes}m → {preview.afterAvailableMinutes}m
									</div>
								</div>
								<div className="rounded-xl border border-border/75 bg-background/50 p-3">
									<div className="text-[11px] uppercase tracking-wider text-muted-foreground">
										{telemetryMode ? "Forgetting Risk Nodes" : "At-Risk Concepts"}
									</div>
									<div className="mt-1 font-mono text-sm font-medium text-foreground">
										{preview.forgettingRiskBefore} → {preview.forgettingRiskAfter}
									</div>
								</div>
							</div>

							<div>
								<h3 className="mb-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
									Milestone Readiness Diff{" "}
									<span className="font-mono">({preview.milestoneDiffs.length})</span>
								</h3>
								{preview.milestoneDiffs.length === 0 ? (
									<p className="rounded-xl border border-border/60 bg-background/40 p-3 text-xs text-muted-foreground">
										No active milestones in the simulation horizon.
									</p>
								) : (
									<ul data-testid="negotiate-milestone-diffs" className="flex flex-col gap-2.5">
										{preview.milestoneDiffs.map((diff) => {
											const positive = diff.deltaReadiness > 0;
											const negative = diff.deltaReadiness < 0;
											const beforeWidth = clampPct(diff.beforeReadiness);
											const afterWidth = clampPct(diff.afterReadiness);
											return (
												<li
													key={diff.milestoneId}
													data-testid={`milestone-diff-${diff.milestoneId}`}
													className="rounded-xl border border-border/80 bg-background/60 p-3 text-xs"
												>
													<div className="flex flex-wrap items-center justify-between gap-2">
														<span className="font-medium text-foreground">
															{diff.title}
														</span>
														<StatusBadge
															text={diff.afterFeasible ? "On Track" : "At Risk"}
															color={
																diff.afterFeasible
																	? "var(--lh-success)"
																	: "var(--lh-warning)"
															}
														/>
													</div>
													<div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
														<span className="font-mono text-[11px]">
															{diff.courseId} · Due {diff.dueDate.slice(0, 10)}
														</span>
														<span className="inline-flex items-center gap-1.5 font-mono">
															<span>{formatPct(diff.beforeReadiness)}</span>
															<ArrowRightIcon className="size-3" />
															<span className="font-semibold text-foreground">
																{formatPct(diff.afterReadiness)}
															</span>
															<span
																className={cn(
																	"rounded px-1.5 py-0.5 text-[11px]",
																	positive && "bg-success/15 text-success",
																	negative && "bg-destructive/15 text-destructive",
																)}
															>
																{formatDeltaPct(diff.deltaReadiness)}
															</span>
														</span>
													</div>

													{/* Before / After readiness progress bars */}
													<div className="mt-2.5 grid gap-1.5">
														<div className="flex items-center gap-2">
															<span className="w-10 shrink-0 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
																Before
															</span>
															<div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
																<div
																	className="h-full rounded-full bg-muted-foreground/50 transition-all"
																	style={{ width: `${beforeWidth}%` }}
																/>
															</div>
														</div>
														<div className="flex items-center gap-2">
															<span className="w-10 shrink-0 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
																After
															</span>
															<div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
																<div
																	className="h-full rounded-full transition-all"
																	style={{
																		width: `${afterWidth}%`,
																		backgroundColor: diff.afterFeasible
																			? "var(--lh-success)"
																			: "var(--lh-warning)",
																	}}
																/>
															</div>
														</div>
													</div>
												</li>
											);
										})}
									</ul>
								)}
							</div>
						</div>
					)}
				</div>

				{previewResult && !appliedSuccess && (
					<div className="flex items-center justify-end gap-2 border-t border-border/80 bg-background/30 px-5 py-3">
						<Button
							type="button"
							variant="ghost"
							size="sm"
							data-testid="negotiate-discard-btn"
							disabled={applying}
							onClick={() => setPreviewResult(null)}
						>
							Discard
						</Button>
						<Button
							type="button"
							size="sm"
							data-testid="negotiate-apply-btn"
							disabled={applying || loadingPreview}
							onClick={() => void handleApply()}
						>
							{applying ? "Applying…" : "Apply Schedule Update"}
						</Button>
					</div>
				)}
			</aside>
		</div>
	);
}
