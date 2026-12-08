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
import type {
	CurriculumState,
	SchedulePatch,
	SchedulePatchOp,
	SchedulePatchPreview,
} from "@/src/core";
import { cn } from "@/lib/utils";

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
		<div className="fixed inset-0 z-50 flex justify-end">
			<div
				aria-hidden="true"
				data-testid="negotiate-backdrop"
				onClick={onClose}
				className="fixed inset-0 bg-background/60 backdrop-blur-xs"
			/>
			<aside
				ref={drawerRef}
				role="dialog"
				aria-modal="true"
				aria-label="Adjust Schedule"
				data-testid="schedule-negotiate-drawer"
				className="relative z-10 flex h-full w-full max-w-lg flex-col border-l border-border bg-card text-card-foreground shadow-2xl"
			>
				<div className="flex items-center justify-between border-b border-border px-4 py-3">
					<div className="flex items-center gap-2">
						<CalendarClockIcon className="size-4 text-primary" />
						<h2 className="text-sm font-semibold">Adjust Schedule</h2>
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

				<div className="flex-1 overflow-y-auto p-4">
					<label
						htmlFor="schedule-negotiate-input"
						className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-muted-foreground"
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
						className="w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary"
					/>

					<div className="mt-2.5 flex items-center justify-between gap-2">
						<span className="text-xs text-muted-foreground">
							Previews milestone readiness impact before writing changes.
						</span>
						<Button
							type="button"
							size="sm"
							data-testid="negotiate-preview-btn"
							disabled={!requestText.trim() || loadingPreview || applying}
							onClick={() => void handlePreview()}
						>
							<SparklesIcon className="size-3.5" />
							{loadingPreview ? "Simulating…" : "Preview Impact"}
						</Button>
					</div>

					{error && (
						<p role="alert" className="mt-3 rounded-lg border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive">
							{error}
						</p>
					)}

					{appliedSuccess && (
						<div
							data-testid="negotiate-applied-banner"
							className="mt-3 flex items-center gap-2 rounded-lg border border-success/40 bg-success/10 px-3 py-2 text-xs text-foreground"
						>
							<CheckCircle2Icon className="size-4 shrink-0 text-success" />
							<span>Schedule patch applied and Today Queue updated.</span>
						</div>
					)}

					{previewResult && preview && (
						<div data-testid="negotiate-preview-panel" className="mt-4 flex flex-col gap-3">
							<div className="rounded-xl border border-border bg-background/60 p-3">
								<div className="mb-1 flex flex-wrap items-center justify-between gap-2">
									<span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
										Proposed Patch ({preview.horizonDays}d MPC Horizon)
									</span>
									<StatusBadge
										text={preview.afterFeasible ? "Feasible" : "At Risk"}
										color={preview.afterFeasible ? "var(--lh-success)" : "var(--lh-warning)"}
									/>
								</div>
								<p className="text-sm font-medium">{previewResult.patch.summary}</p>
								{previewResult.patch.reason && (
									<p className="mt-1 text-xs text-muted-foreground">
										{previewResult.patch.reason}
									</p>
								)}
								{previewResult.patch.operations.length > 0 && (
									<ul className="mt-2 flex flex-col gap-1 border-t border-border/60 pt-2 text-xs text-muted-foreground">
										{previewResult.patch.operations.map((op, idx) => (
											<li key={idx}>• {describePatchOp(op)}</li>
										))}
									</ul>
								)}
							</div>

							<div className="grid grid-cols-2 gap-2 text-xs">
								<div className="rounded-lg border border-border/70 bg-background/50 p-2.5">
									<div className="text-muted-foreground">Horizon Budget</div>
									<div className="mt-0.5 font-mono text-sm font-medium">
										{preview.beforeAvailableMinutes}m → {preview.afterAvailableMinutes}m
									</div>
								</div>
								<div className="rounded-lg border border-border/70 bg-background/50 p-2.5">
									<div className="text-muted-foreground">Forgetting Risk Nodes</div>
									<div className="mt-0.5 font-mono text-sm font-medium">
										{preview.forgettingRiskBefore} → {preview.forgettingRiskAfter}
									</div>
								</div>
							</div>

							<div>
								<h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
									Milestone Readiness Diff ({preview.milestoneDiffs.length})
								</h3>
								{preview.milestoneDiffs.length === 0 ? (
									<p className="rounded-lg border border-border/60 bg-background/40 p-3 text-xs text-muted-foreground">
										No active milestones in the simulation horizon.
									</p>
								) : (
									<ul data-testid="negotiate-milestone-diffs" className="flex flex-col gap-2">
										{preview.milestoneDiffs.map((diff) => {
											const positive = diff.deltaReadiness > 0;
											const negative = diff.deltaReadiness < 0;
											return (
												<li
													key={diff.milestoneId}
													data-testid={`milestone-diff-${diff.milestoneId}`}
													className="rounded-lg border border-border/70 bg-background/60 p-2.5 text-xs"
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
														<span>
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
																	"rounded px-1 py-0.5 text-[11px]",
																	positive && "bg-success/15 text-success",
																	negative && "bg-destructive/15 text-destructive",
																)}
															>
																{formatDeltaPct(diff.deltaReadiness)}
															</span>
														</span>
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
					<div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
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
							{applying ? "Applying…" : "Confirm & Apply"}
						</Button>
					</div>
				)}
			</aside>
		</div>
	);
}
