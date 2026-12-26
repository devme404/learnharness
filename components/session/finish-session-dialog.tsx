"use client";

/**
 * Finish session (owner, 2026-12-12): the explicit end of a session.
 *
 * Everything is optional — the learner can close the session with one
 * click. The 30-second recall summary is an explicit opt-in input: writing
 * one records section_summary evidence for the bound nodes; leaving it blank
 * records no recall evidence and still settles the session through the
 * server's idempotent completion path. The confidence row is a 1–5
 * self-report mapped onto [0, 1] and rides the recall summary only.
 *
 * Finishing posts once and closes: the server reconciles evidence-backed
 * chapter progress and auto-completion, and the completed-session banner
 * reports the result (with a one-click Undo when a chapter was advanced).
 * Sidecar sessions never write teaching evidence: when candidates await
 * promotion the dialog offers a jump to Studio instead.
 */

import { useEffect, useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { SessionEvidenceSummary } from "@/components/session/session-evidence";
import type {
	AutoCompletedChapterInfo,
	ChapterProgress,
	DiagnosticBatchContext,
	LearningContext,
	QuestionAnswerData,
} from "@/src/core";

export interface FinishSessionDialogProps {
	open: boolean;
	onClose: () => void;
	chatId: string;
	kind: "teach" | "practice" | "code_defense" | "free_explore";
	/** The session's REAL graph-bound targets (readable names for the card). */
	targetNodes: ReadonlyArray<{ id: string; name: string }>;
	/** Pending sidecar promotion candidates (code_defense / free_explore). */
	sidecarCandidateCount: number;
	/** The course/chapter this session belongs to, when it has one. */
	learningContext?: LearningContext;
	/** Submitted native graded quiz answers from this session (no extra fetch). */
	evidenceAnswers?: readonly QuestionAnswerData[];
	/** A recall summary (section_summary) was already recorded for this session. */
	recallSummarySubmitted?: boolean;
	onOpenPromote?: () => void;
	onCompleted: (result: {
		completedAt: string;
		settledNodeIds: string[];
		extractionStarted: boolean;
		summaryRecordedEvents?: number;
		chapterProgress?: ChapterProgress;
		autoCompletedChapter?: AutoCompletedChapterInfo;
		diagnosticBatch?: DiagnosticBatchContext | null;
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
	evidenceAnswers,
	recallSummarySubmitted = false,
	onOpenPromote,
	onCompleted,
}: FinishSessionDialogProps) {
	const [summaryText, setSummaryText] = useState("");
	const [confidenceLevel, setConfidenceLevel] = useState<number | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const recallKind = kind === "teach" || kind === "practice";

	// A fresh open is a fresh form (no stale draft or error from a cancelled finish).
	useEffect(() => {
		if (!open) return;
		setSummaryText("");
		setConfidenceLevel(null);
		setError(null);
		setSubmitting(false);
	}, [open]);

	const showRecall = recallKind && targetNodes.length > 0;
	const showSidecar =
		(kind === "code_defense" || kind === "free_explore") && sidecarCandidateCount > 0;
	const hasSummary = summaryText.trim().length > 0;

	async function finish() {
		if (submitting) return;
		setSubmitting(true);
		setError(null);
		try {
			const trimmed = summaryText.trim();
			const includeSummary = showRecall && !recallSummarySubmitted && trimmed.length > 0;
			const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/complete`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					...(includeSummary ? { summaryText: trimmed } : {}),
					...(includeSummary && confidenceLevel !== null
						? { confidence: (confidenceLevel - 1) / 4 }
						: {}),
				}),
			});
			const payload = (await res.json().catch(() => ({}))) as {
				error?: string;
				completedAt?: string;
				settledNodeIds?: string[];
				extractionStarted?: boolean;
				summaryRecordedEvents?: number;
				chapterProgress?: ChapterProgress;
				autoCompletedChapter?: AutoCompletedChapterInfo;
				diagnosticBatch?: DiagnosticBatchContext | null;
			};
			if (!res.ok || typeof payload.completedAt !== "string") {
				setError(payload.error ?? `Could not finish the session (${res.status}).`);
				return;
			}
			onCompleted({
				completedAt: payload.completedAt,
				settledNodeIds: payload.settledNodeIds ?? [],
				extractionStarted: payload.extractionStarted === true,
				...(typeof payload.summaryRecordedEvents === "number"
					? { summaryRecordedEvents: payload.summaryRecordedEvents }
					: {}),
				...(payload.chapterProgress
					? { chapterProgress: payload.chapterProgress }
					: {}),
				...(payload.autoCompletedChapter
					? { autoCompletedChapter: payload.autoCompletedChapter }
					: {}),
				...(payload.diagnosticBatch !== undefined
					? { diagnosticBatch: payload.diagnosticBatch }
					: {}),
			});
			onClose();
		} catch {
			setError("Could not reach the server — try again.");
		} finally {
			setSubmitting(false);
		}
	}

	const targetSection =
		targetNodes.length > 0 ? (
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
		) : null;

	const footer = (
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
	);

	return (
		<Dialog
			open={open}
			onClose={onClose}
			title="Finish session"
			description="Save your progress and update Today."
			testid="finish-session-dialog"
			width={520}
			footer={footer}
		>
			<div className="flex flex-col gap-4">
				<SessionEvidenceSummary answers={evidenceAnswers ?? []} />
				{targetSection}

				{showSidecar && (
					<section
						data-testid="finish-sidecar-hint"
						className="rounded-control border border-border-subtle bg-surface-subtle p-3"
					>
						<p className="text-sm text-ink-secondary">
							{sidecarCandidateCount} candidate concept
							{sidecarCandidateCount === 1 ? "" : "s"} from this session{" "}
							{sidecarCandidateCount === 1 ? "is" : "are"} waiting to be promoted into your map.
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

				{showRecall && recallSummarySubmitted && (
					<p data-testid="finish-recall-already-recorded" className="text-xs text-ink-secondary">
						Recall summary already recorded for this session.
					</p>
				)}

				{showRecall && !recallSummarySubmitted && (
					<section className="flex flex-col gap-2">
						<div className="flex flex-wrap items-baseline justify-between gap-2">
							<label
								htmlFor="finish-recall-summary"
								className="font-ui text-sm font-medium text-ink-primary"
							>
								Recall summary{" "}
								<span className="font-normal text-ink-tertiary">(optional)</span>
							</label>
							<span className="text-xs text-ink-tertiary">Leave blank to skip</span>
						</div>
						<p
							id="finish-recall-summary-hint"
							className="text-xs text-ink-secondary"
						>
							Write 2–3 sentences in your own words. Adding a summary records a recall
							check on this session&apos;s targets; leaving it blank records no recall
							evidence.
						</p>
						<Textarea
							id="finish-recall-summary"
							data-testid="finish-recall-textarea"
							aria-describedby="finish-recall-summary-hint"
							value={summaryText}
							onChange={(event) => setSummaryText(event.target.value)}
							placeholder="Key idea, when it applies, and the step you would use…"
							rows={4}
						/>
						<fieldset className="flex flex-col gap-1.5" disabled={!hasSummary}>
							<legend className="font-ui text-xs font-medium text-ink-tertiary">
								How solid does this feel? (saved only with a summary)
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
											disabled={!hasSummary}
											onClick={() => setConfidenceLevel(selected ? null : level)}
											className={
												selected
													? "rounded-control border border-border-strong bg-surface-hover px-2 py-1 font-ui text-xs font-medium text-ink-primary disabled:cursor-not-allowed disabled:opacity-50"
													: "rounded-control border border-border-subtle bg-surface-elevated px-2 py-1 font-ui text-xs text-ink-secondary hover:bg-surface-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-50"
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
