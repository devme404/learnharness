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

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { SessionStarter } from "@/components/start-session";
import type { LearningContext } from "@/src/core";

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
	learningContext,
	onOpenPromote,
	onCompleted,
}: FinishSessionDialogProps) {
	const router = useRouter();
	const [summaryText, setSummaryText] = useState("");
	const [confidenceLevel, setConfidenceLevel] = useState<number | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// After a chapter session settles, the dialog offers the next step instead
	// of closing: practice again, advance the outline, or leave it for later.
	const [nextStep, setNextStep] = useState<{
		chapterTitle: string;
		canAdvance: boolean;
		nextChapterTitle: string | null;
	} | null>(null);
	const [advancing, setAdvancing] = useState(false);
	const [settled, setSettled] = useState(false);
	const starterRef = useState(() => new SessionStarter())[0];

	// A fresh open is a fresh form (no stale draft from a cancelled finish).
	useEffect(() => {
		if (!open) return;
		setSummaryText("");
		setConfidenceLevel(null);
		setError(null);
		setSubmitting(false);
		setNextStep(null);
		setAdvancing(false);
		setSettled(false);
	}, [open]);

	// The chapter context the next-step panel needs: its title, whether the
	// course pointer still names it (only then may advancing run), and the
	// chapter that would follow.
	useEffect(() => {
		if (!open || !learningContext?.chapterId) return;
		let cancelled = false;
		fetch("/api/curriculum", { cache: "no-store" })
			.then((res) => (res.ok ? res.json() : null))
			.then(
				(data: {
					courses?: Array<{ courseId: string; currentChapterId?: string }>;
					chapters?: Array<{
						chapterId: string;
						courseId: string;
						title: string;
						order: number;
						completedAt?: string;
					}>;
				} | null) => {
					if (cancelled || !data?.chapters) return;
					const course = data.courses?.find((c) => c.courseId === learningContext.courseId);
					const chapter = data.chapters.find(
						(c) => c.chapterId === learningContext.chapterId,
					);
					if (!chapter) return;
					const next =
						[...data.chapters]
							.filter(
								(c) =>
									c.courseId === chapter.courseId &&
									c.order > chapter.order &&
									!c.completedAt,
							)
							.sort((a, b) => a.order - b.order)[0] ?? null;
					setNextStep({
						chapterTitle: chapter.title,
						canAdvance: course?.currentChapterId === chapter.chapterId,
						nextChapterTitle: next?.title ?? null,
					});
				},
			)
			.catch(() => {
				/* the plain finish path still works */
			});
		return () => {
			cancelled = true;
		};
	}, [open, learningContext?.chapterId, learningContext?.courseId]);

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
			if (learningContext?.chapterId && nextStep && recallKind) {
				// Keep the dialog open for the explicit next step.
				setSettled(true);
				return;
			}
			onClose();
		} catch {
			setError("Could not reach the server — try again.");
		} finally {
			setSubmitting(false);
		}
	}

	const continuePractice = useCallback(async () => {
		if (!learningContext?.chapterId || advancing) return;
		setAdvancing(true);
		setError(null);
		try {
			const target = await starterRef.start(
				{
					title: `Practice: ${nextStep?.chapterTitle ?? "this chapter"}`,
					kind: "practice",
					learningContext: {
						courseId: learningContext.courseId!,
						chapterId: learningContext.chapterId,
					},
				},
				fetch,
			);
			onClose();
			router.push(target);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not start practice");
			setAdvancing(false);
		}
	}, [advancing, learningContext, nextStep?.chapterTitle, onClose, router, starterRef]);

	const completeAndAdvance = useCallback(async () => {
		if (!learningContext?.chapterId || advancing) return;
		setAdvancing(true);
		setError(null);
		try {
			const res = await fetch("/api/curriculum", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "completeAndAdvance",
					courseId: learningContext.courseId,
					chapterId: learningContext.chapterId,
				}),
			});
			const data = (await res.json().catch(() => ({}))) as { error?: string };
			if (!res.ok) {
				// The pointer moved (or the chapter is gone): the course page is the
				// honest place to sort it out.
				setError(data.error ?? "The chapter could not be advanced from here.");
				setAdvancing(false);
				return;
			}
			onClose();
			router.push(`/courses?course=${encodeURIComponent(learningContext.courseId ?? "")}`);
		} catch {
			setError("Could not reach the server — try again.");
			setAdvancing(false);
		}
	}, [advancing, learningContext, onClose, router]);

	return (
		<Dialog
			open={open}
			onClose={onClose}
			title="Finish session"
			description="Save your progress, update Today Queue, and wrap up this session. You can reopen it anytime."
			testid="finish-session-dialog"
			width={520}
			footer={
				settled && nextStep ? (
					<>
						<Button
							type="button"
							variant="outline"
							data-testid="finish-next-practice"
							disabled={advancing}
							onClick={() => void continuePractice()}
						>
							Continue practicing
						</Button>
						{nextStep.canAdvance ? (
							<Button
								type="button"
								data-testid="finish-next-advance"
								disabled={advancing}
								onClick={() => void completeAndAdvance()}
							>
								{advancing
									? "Advancing…"
									: nextStep.nextChapterTitle
										? `Complete and open “${nextStep.nextChapterTitle}”`
										: "Complete the outline"}
							</Button>
						) : (
							<Button type="button" data-testid="finish-next-later" onClick={onClose}>
								Later
							</Button>
						)}
						{nextStep.canAdvance && (
							<Button
								type="button"
								variant="ghost"
								data-testid="finish-next-later"
								onClick={onClose}
							>
								Later
							</Button>
						)}
					</>
				) : (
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
				)
			}
		>
			<div className="flex flex-col gap-4">
				{settled && nextStep && (
					<section
						data-testid="finish-next-steps"
						className="rounded-control border border-border-subtle bg-surface-subtle p-3 text-sm text-ink-secondary"
					>
						<p>Session finished. “{nextStep.chapterTitle}” was not marked complete.</p>
						<p className="mt-1 text-xs text-ink-tertiary">
							{nextStep.canAdvance
								? nextStep.nextChapterTitle
									? `Advancing completes it and makes “${nextStep.nextChapterTitle}” current.`
									: "Advancing completes the outline; the course stays active."
								: "The course pointer moved, so advance it from the course page."}
						</p>
					</section>
				)}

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
