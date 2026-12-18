"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";

/** Preview returned by GET /api/chats/[id]/recover-skipped-answer. */
interface SkippedAnswerPreview {
	chatId: string;
	problemCallId: string;
	answerMessageId: string;
	statement: string;
	answerText: string;
	targetIds?: string[];
}

type LinkedRecovery = {
	chatId: string;
	kind: "created" | "already_recovered";
	canRetryGrading: boolean;
};

type GradingTriggerResult =
	| { kind: "accepted" }
	| { kind: "rejected"; message: string; canRetry: boolean };

function examShieldActive(): boolean {
	if (typeof document === "undefined") return false;
	return document.querySelector('[data-exam-shield="active"]') !== null;
}

/**
 * Trigger the normal practice turn for an already-created linked session.
 * A definite HTTP rejection (other than 409) is safe to retry against the
 * same linked chat; a network failure or 409 could mean the turn already
 * started, so the learner is directed to open the linked chat instead.
 */
async function triggerGrading(chatId: string): Promise<GradingTriggerResult> {
	let response: Response;
	try {
		response = await fetch("/api/chat", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ chatId, input: { type: "continue" } }),
		});
	} catch {
		return {
			kind: "rejected",
			canRetry: false,
			message:
				"The recovered session was created, but grading could not be confirmed. Open the linked session to check whether grading started.",
		};
	}
	if (response.ok) return { kind: "accepted" };
	const failure = (await response.json().catch(() => null)) as { error?: unknown } | null;
	const detail =
		typeof failure?.error === "string" && failure.error.trim().length > 0 ? ` ${failure.error.trim()}` : "";
	if (response.status === 409) {
		return {
			kind: "rejected",
			canRetry: false,
			message: `The recovered session was created, but grading may already be running. Open the linked session to check.${detail}`,
		};
	}
	return {
		kind: "rejected",
		canRetry: true,
		message: `The recovered session was created, but grading could not start.${detail}`,
	};
}

/**
 * Explicit recovery surface for ordinary text submitted after a skipped
 * native practice problem. Mounted by Chat; never grades automatically:
 * 1. GET preview only (read-only, no writes, no model turn).
 * 2. On explicit confirm, POST creates a linked practice session carrying the
 *    exact original problem, committed answer and target ids.
 * 3. The normal practice turn is triggered through POST /api/chat, then the
 *    learner is navigated to the linked session where grading settles.
 *
 * If creation succeeded but grading could not start, the linked chat is kept
 * and the learner can open it or safely retry grading on the same session
 * without creating another linked chat. A 409 already_recovered response
 * offers the existing linked chat without triggering grading again.
 *
 * Hidden while a closed-book exam shield is active; plugin, restricted and
 * non-practice records are excluded server-side.
 */
export function RecoverSkippedAnswer({ chatId }: { chatId: string }) {
	const router = useRouter();
	const [preview, setPreview] = useState<SkippedAnswerPreview | null>(null);
	const [linked, setLinked] = useState<LinkedRecovery | null>(null);
	const [busy, setBusy] = useState<"confirm" | "retry" | null>(null);
	const actionLock = useRef(false);
	const [dismissed, setDismissed] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		if (!chatId || examShieldActive()) {
			setPreview(null);
			return;
		}
		setError(null);
		const readPreview = async () => {
			try {
				const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/recover-skipped-answer`, { cache: "no-store" });
				if (!res.ok) return null;
				const body = (await res.json().catch(() => null)) as { candidate?: SkippedAnswerPreview | null } | null;
				const candidate = body?.candidate ?? null;
				if (
					!candidate ||
					typeof candidate.chatId !== "string" ||
					typeof candidate.problemCallId !== "string" ||
					typeof candidate.answerMessageId !== "string" ||
					typeof candidate.statement !== "string" ||
					typeof candidate.answerText !== "string"
				) {
					return null;
				}
				return candidate;
			} catch {
				return null;
			}
		};
		void readPreview().then((candidate) => {
			if (cancelled) return;
			setPreview(candidate);
		});
		return () => {
			cancelled = true;
		};
	}, [chatId]);

	if (dismissed || examShieldActive() || (!preview && !linked)) return null;

	const openLinked = (linkedChatId: string) => {
		if (examShieldActive()) {
			setPreview(null);
			setLinked(null);
			return;
		}
		setPreview(null);
		router.push(`/chat/${encodeURIComponent(linkedChatId)}`);
	};

	const confirm = async () => {
		if (actionLock.current || !preview) return;
		if (examShieldActive()) {
			setPreview(null);
			return;
		}
		actionLock.current = true;
		setBusy("confirm");
		setError(null);
		let createdChatId: string | null = null;
		try {
			const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/recover-skipped-answer`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					problemCallId: preview.problemCallId,
					answerMessageId: preview.answerMessageId,
				}),
			});
			const body = (await response.json().catch(() => null)) as {
				chatId?: unknown;
				code?: unknown;
				error?: unknown;
			} | null;
			const responseChatId = typeof body?.chatId === "string" && body.chatId.length > 0 ? body.chatId : null;
			if (response.status === 409 && body?.code === "already_recovered" && responseChatId) {
				setLinked({ chatId: responseChatId, kind: "already_recovered", canRetryGrading: false });
				setError(null);
				setPreview(null);
				return;
			}
			if (!response.ok || !responseChatId) {
				setError(typeof body?.error === "string" ? body.error : "Could not recover this answer.");
				return;
			}
			createdChatId = responseChatId;
			// Trigger normal practice grading through the existing chat input
			// mechanism; the linked record already carries the committed answer.
			const outcome = await triggerGrading(createdChatId);
			if (outcome.kind === "accepted") {
				setPreview(null);
				router.push(`/chat/${encodeURIComponent(createdChatId)}`);
				return;
			}
			setLinked({ chatId: createdChatId, kind: "created", canRetryGrading: outcome.canRetry });
			setPreview(null);
			setError(outcome.message);
		} catch {
			if (createdChatId) {
				setLinked({ chatId: createdChatId, kind: "created", canRetryGrading: false });
				setPreview(null);
				setError(
					"The recovered session was created, but grading could not be confirmed. Open the linked session to check whether grading started.",
				);
			} else {
				setError("Could not recover this answer.");
			}
		} finally {
			actionLock.current = false;
			setBusy(null);
		}
	};

	const retryGrading = async () => {
		if (!linked || linked.kind !== "created" || !linked.canRetryGrading) return;
		if (actionLock.current) return;
		if (examShieldActive()) {
			setPreview(null);
			setLinked(null);
			return;
		}
		actionLock.current = true;
		setBusy("retry");
		setError(null);
		try {
			const outcome = await triggerGrading(linked.chatId);
			if (outcome.kind === "accepted") {
				setPreview(null);
				router.push(`/chat/${encodeURIComponent(linked.chatId)}`);
				return;
			}
			if (!outcome.canRetry) {
				setLinked({ ...linked, canRetryGrading: false });
			}
			setError(outcome.message);
		} catch {
			setLinked({ ...linked, canRetryGrading: false });
			setError(
				"The recovered session was created, but grading could not be confirmed. Open the linked session to check whether grading started.",
			);
		} finally {
			actionLock.current = false;
			setBusy(null);
		}
	};

	return (
		<section
			data-testid="recover-skipped-answer"
			className="rounded-card border border-border-subtle bg-surface-elevated p-4 text-sm text-ink-primary shadow-[var(--shadow-card)]"
		>
			<div className="mb-1 font-ui text-xs font-medium uppercase tracking-wide text-ink-secondary">
				Recover skipped answer
			</div>
			{!linked && preview && (
				<>
					<p className="mb-3 text-ink-secondary">
						Your plain text after a skipped practice problem looks like an answer. Recover it into a linked
						practice session for normal grading? The original session stays unchanged.
					</p>
					<div className="mb-2 rounded-card bg-surface-subtle p-3">
						<div className="mb-1 text-xs font-medium text-ink-secondary">Skipped problem</div>
						<div
							data-testid="recover-skipped-answer-statement"
							className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-ink-primary"
						>
							{preview.statement}
						</div>
					</div>
					<div className="mb-3 rounded-card bg-surface-subtle p-3">
						<div className="mb-1 text-xs font-medium text-ink-secondary">Your submitted text</div>
						<div
							data-testid="recover-skipped-answer-text"
							className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-ink-primary"
						>
							{preview.answerText}
						</div>
					</div>
				</>
			)}
			{linked && (
				<p
					role="status"
					data-testid="recover-skipped-answer-status"
					className="mb-2 text-ink-secondary"
				>
					{linked.kind === "already_recovered"
						? "This skipped answer was already recovered in a linked session."
						: "A linked practice session was created for this answer."}
				</p>
			)}
			{error && (
				<p role="alert" data-testid="recover-skipped-answer-error" className="mb-2 text-danger-fg">
					{error}
				</p>
			)}
			<div className="flex flex-wrap items-center justify-end gap-2">
				<Button
					type="button"
					variant="ghost"
					size="sm"
					data-testid="recover-skipped-answer-dismiss"
					disabled={busy !== null}
					onClick={() => {
						setDismissed(true);
						setPreview(null);
						setLinked(null);
					}}
				>
					Not now
				</Button>
				{!linked && (
					<Button
						type="button"
						size="sm"
						data-testid="recover-skipped-answer-confirm"
						disabled={busy !== null}
						onClick={() => void confirm()}
					>
						{busy === "confirm" ? "Recovering…" : "Recover as answer"}
					</Button>
				)}
				{linked && linked.kind === "created" && linked.canRetryGrading && (
					<Button
						type="button"
						variant="secondary"
						size="sm"
						data-testid="recover-skipped-answer-retry"
						disabled={busy !== null}
						onClick={() => void retryGrading()}
					>
						{busy === "retry" ? "Retrying grading…" : "Retry grading"}
					</Button>
				)}
				{linked && (
					<Button
						type="button"
						size="sm"
						data-testid="recover-skipped-answer-open"
						disabled={busy !== null}
						onClick={() => openLinked(linked.chatId)}
					>
						Open linked chat
					</Button>
				)}
			</div>
		</section>
	);
}
