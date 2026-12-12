"use client";

/**
 * Finish session (owner, 2026-12-12): the explicit end of a session.
 *
 * Everything is optional — the learner can close the session with one
 * click. The 30-second recall summary is the one high-value input (it
 * writes section_summary evidence for the bound nodes and lands the
 * session in Today Queue correctly); leaving it blank still settles the
 * session through the server's idempotent `session_complete` path. The
 * confidence row is a 1–5 self-report mapped onto [0, 1].
 *
 * Sidecar sessions never write teaching evidence: when candidates await
 * promotion the dialog offers a jump to Studio instead, and finishing
 * still works as a plain record.
 */

import { useEffect, useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

export interface FinishSessionDialogProps {
	open: boolean;
	onClose: () => void;
	chatId: string;
	kind: "teach" | "practice" | "code_defense" | "free_explore";
	/** The session's REAL graph-bound targets (readable names for the card). */
	targetNodes: ReadonlyArray<{ id: string; name: string }>;
	/** Pending sidecar promotion candidates (code_defense / free_explore). */
	sidecarCandidateCount: number;
	onOpenPromote?: () => void;
	onCompleted: (result: {
		completedAt: string;
		settledNodeIds: string[];
		extractionStarted: boolean;
	}) => void;
}

const CONFIDENCE_LABELS = ["Shaky", "Fragile", "Okay", "Solid", "Locked in"];

export function FinishSessionDialog({
	open,
	onClose,
	chatId,
	kind,
	targetNodes,
	sidecarCandidateCount,
	onOpenPromote,
	onCompleted,
}: FinishSessionDialogProps) {
	const [summaryText, setSummaryText] = useState("");
	const [confidenceLevel, setConfidenceLevel] = useState<number | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// A fresh open is a fresh form (no stale draft from a cancelled finish).
	useEffect(() => {
		if (!open) return;
		setSummaryText("");
		setConfidenceLevel(null);
		setError(null);
		setSubmitting(false);
	}, [open]);

	const recallKind = kind === "teach" || kind === "practice";
	// The summary is evaluated against the session's graph-bound targets. A
	// session without them (a free-prompt start) would silently lose the
	// text, so the field is unavailable and the reason is stated (review fix).
	const showRecall = recallKind && targetNodes.length > 0;
	const showSidecar = (kind === "code_defense" || kind === "free_explore") && sidecarCandidateCount > 0;

	async function finish() {
		if (submitting) return;
		setSubmitting(true);
		setError(null);
		try {
			const trimmed = summaryText.trim();
			const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/complete`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					...(trimmed ? { summaryText: trimmed } : {}),
					...(confidenceLevel !== null ? { confidence: (confidenceLevel - 1) / 4 } : {}),
				}),
			});
			const payload = (await res.json().catch(() => ({}))) as {
				error?: string;
				completedAt?: string;
				settledNodeIds?: string[];
				extractionStarted?: boolean;
			};
			if (!res.ok || typeof payload.completedAt !== "string") {
				setError(payload.error ?? `Could not finish the session (${res.status}).`);
				return;
			}
			onCompleted({
				completedAt: payload.completedAt,
				settledNodeIds: payload.settledNodeIds ?? [],
				extractionStarted: payload.extractionStarted === true,
			});
			onClose();
		} catch {
			setError("Could not reach the server — try again.");
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<Dialog
			open={open}
			onClose={onClose}
			title="Finish session"
			description="Save your progress, update Today Queue, and wrap up this session. You can reopen it anytime."
			testid="finish-session-dialog"
			width={520}
			footer={
				<>
					<Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
						Cancel
					</Button>
					<Button
						type="button"
						data-testid="finish-session-confirm"
						onClick={() => void finish()}
						disabled={submitting}
					>
						{submitting ? "Finishing…" : "Finish session"}
					</Button>
				</>
			}
		>
			<div className="flex flex-col gap-4">
				{targetNodes.length > 0 && (
					<section data-testid="finish-target-nodes" className="flex flex-col gap-1.5">
						<h3 className="font-ui text-xs font-medium text-ink-tertiary">
							This session&apos;s targets
						</h3>
						<div className="flex flex-wrap gap-1.5">
							{targetNodes.map((node) => (
								<span
									key={node.id}
									className="rounded-control border border-border-subtle bg-surface-subtle px-2 py-0.5 font-ui text-xs text-ink-secondary"
								>
									{node.name}
								</span>
							))}
						</div>
						<p className="text-xs text-ink-tertiary">
							Finishing syncs these concepts to your learning progress and Today Queue.
						</p>
					</section>
				)}

				{showSidecar && (
					<section data-testid="finish-sidecar-hint" className="rounded-control border border-border-subtle bg-surface-subtle p-3">
						<p className="text-sm text-ink-secondary">
							{sidecarCandidateCount} candidate concept{sidecarCandidateCount === 1 ? "" : "s"} from this
							session {sidecarCandidateCount === 1 ? "is" : "are"} waiting to be promoted into your map.
						</p>
						{onOpenPromote && (
							<Button
								type="button"
								variant="outline"
								size="sm"
								className="mt-2"
								onClick={() => {
									onClose();
									onOpenPromote();
								}}
							>
								Review candidates in Studio
							</Button>
						)}
						<p className="mt-2 text-xs text-ink-tertiary">
							You can also finish this session as a plain record and decide later.
						</p>
					</section>
				)}

				{recallKind && targetNodes.length === 0 && (
					<p data-testid="finish-no-targets-note" className="text-xs text-ink-tertiary">
						This session has no map targets, so no recall summary is recorded. Finish still wraps the session up.
					</p>
				)}

				{showRecall && (
					<section className="flex flex-col gap-2">
						<label htmlFor="finish-recall-summary" className="font-ui text-sm font-medium text-ink-primary">
							Quick recall summary (optional)
						</label>
						<Textarea
							id="finish-recall-summary"
							data-testid="finish-recall-textarea"
							value={summaryText}
							onChange={(event) => setSummaryText(event.target.value)}
							placeholder="In 2–3 sentences, summarize the key idea and when it applies (or leave blank to finish immediately)…"
							rows={4}
						/>
						<fieldset className="flex flex-col gap-1.5">
							<legend className="font-ui text-xs font-medium text-ink-tertiary">
								How solid does this feel? (optional)
							</legend>
							<div className="flex flex-wrap gap-1.5">
								{CONFIDENCE_LABELS.map((label, index) => {
									const level = index + 1;
									const selected = confidenceLevel === level;
									return (
										<button
											key={label}
											type="button"
											data-testid={`finish-confidence-${level}`}
											aria-pressed={selected}
											onClick={() => setConfidenceLevel(selected ? null : level)}
											className={
												selected
													? "rounded-control border border-border-strong bg-surface-hover px-2 py-1 font-ui text-xs font-medium text-ink-primary"
													: "rounded-control border border-border-subtle bg-surface-elevated px-2 py-1 font-ui text-xs text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
											}
										>
											{level} · {label}
										</button>
									);
								})}
							</div>
						</fieldset>
					</section>
				)}

				{error && (
					<p
						role="alert"
						className="rounded-control border border-danger-border bg-danger-subtle px-3 py-2 text-sm text-danger-fg"
					>
						{error}
					</p>
				)}
			</div>
		</Dialog>
	);
}
