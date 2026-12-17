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
 * After a chapter-bound session finishes, the dialog keeps the handoff
 * explicit: recorded session facts stay separate from chapter state, and
 * manual completion never happens silently. When the course pointer still
 * names this chapter, the learner may complete and advance it; when no
 * pointer is set, they may mark this exact chapter done, set it current, or
 * open the course; once the pointer moved, advancing is not offered and the
 * pointer is never overwritten. Every write is re-read server-side under the
 * ledger lock, so a stale tab cannot advance a moved pointer.
 *
 * Sidecar sessions never write teaching evidence: when candidates await
 * promotion the dialog offers a jump to Studio instead, and finishing
 * still works as a plain record.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { SessionStarter } from "@/components/start-session";
import { SessionEvidenceSummary } from "@/components/session/session-evidence";
import { courseDisplayTitle, type LearningContext, type QuestionAnswerData } from "@/src/core";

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
	onOpenPromote?: () => void;
	onCompleted: (result: {
		completedAt: string;
		settledNodeIds: string[];
		extractionStarted: boolean;
	}) => void;
}

const CONFIDENCE_LABELS = ["Shaky", "Fragile", "Okay", "Solid", "Locked in"];

interface CurriculumCourseRow {
	courseId: string;
	title?: string;
	currentChapterId?: string;
}

interface CurriculumChapterRow {
	chapterId: string;
	courseId: string;
	order: number;
	title: string;
	completedAt?: string;
}

interface CurriculumPayload {
	courses?: CurriculumCourseRow[];
	chapters?: CurriculumChapterRow[];
}

type ChapterHandoff =
	| { status: "loading" }
	| { status: "error" }
	| {
			status: "ready";
			availability: "ok" | "course_missing" | "chapter_missing";
			courseTitle: string;
			chapterTitle: string;
			chapterCompleted: boolean;
			pointer: "matches" | "absent" | "moved";
			currentChapterTitle: string | null;
			nextChapter: { chapterId: string; title: string } | null;
	  };

type RecallOutcome = "saved" | "not_recorded" | "none" | null;
type PendingAction = "practice" | "complete" | "advance" | "current" | null;

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function deriveChapterHandoff(
	data: CurriculumPayload,
	courseId: string,
	chapterId: string,
): ChapterHandoff {
	const course = data.courses?.find((candidate) => candidate.courseId === courseId);
	const ownChapters = (data.chapters ?? [])
		.filter((chapter) => chapter.courseId === courseId)
		.sort((a, b) =>
			a.order !== b.order
				? a.order - b.order
				: a.chapterId < b.chapterId
					? -1
					: a.chapterId > b.chapterId
						? 1
						: 0,
		);
	if (!course) {
		return {
			status: "ready",
			availability: "course_missing",
			courseTitle: courseId,
			chapterTitle: chapterId,
			chapterCompleted: false,
			pointer: "absent",
			currentChapterTitle: null,
			nextChapter: null,
		};
	}
	const chapter = ownChapters.find((candidate) => candidate.chapterId === chapterId);
	if (!chapter) {
		return {
			status: "ready",
			availability: "chapter_missing",
			courseTitle: courseDisplayTitle(course),
			chapterTitle: chapterId,
			chapterCompleted: false,
			pointer: "absent",
			currentChapterTitle: null,
			nextChapter: null,
		};
	}
	const pointerChapter = course.currentChapterId
		? ownChapters.find((candidate) => candidate.chapterId === course.currentChapterId)
		: undefined;
	const pointer: "matches" | "absent" | "moved" = !course.currentChapterId
		? "absent"
		: course.currentChapterId === chapterId
			? "matches"
			: "moved";
	const nextChapter =
		ownChapters.find(
			(candidate) => candidate.order > chapter.order && !isNonEmptyString(candidate.completedAt),
		) ?? null;
	return {
		status: "ready",
		availability: "ok",
		courseTitle: courseDisplayTitle(course),
		chapterTitle: chapter.title,
		chapterCompleted: isNonEmptyString(chapter.completedAt),
		pointer,
		currentChapterTitle: course.currentChapterId
			? (pointerChapter?.title ?? course.currentChapterId)
			: null,
		nextChapter: nextChapter
			? { chapterId: nextChapter.chapterId, title: nextChapter.title }
			: null,
	};
}

async function postCurriculumAction(
	body: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; payload: Record<string, unknown> }> {
	const res = await fetch("/api/curriculum", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	return {
		ok: res.ok,
		status: res.status,
		payload: payload && typeof payload === "object" ? payload : {},
	};
}

function errorFromPayload(payload: Record<string, unknown>, fallback: string): string {
	return typeof payload.error === "string" && payload.error.trim()
		? payload.error
		: fallback;
}

export function FinishSessionDialog({
	open,
	onClose,
	chatId,
	kind,
	targetNodes,
	sidecarCandidateCount,
	learningContext,
	evidenceAnswers,
	onOpenPromote,
	onCompleted,
}: FinishSessionDialogProps) {
	const router = useRouter();
	const [summaryText, setSummaryText] = useState("");
	const [confidenceLevel, setConfidenceLevel] = useState<number | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [settled, setSettled] = useState(false);
	const [recallOutcome, setRecallOutcome] = useState<RecallOutcome>(null);
	const [handoff, setHandoff] = useState<ChapterHandoff | null>(null);
	const [pendingAction, setPendingAction] = useState<PendingAction>(null);
	const starterRef = useState(() => new SessionStarter())[0];
	const handoffRequestRef = useRef(0);

	const courseId = learningContext?.courseId;
	const chapterId = learningContext?.chapterId;
	const recallKind = kind === "teach" || kind === "practice";
	const showHandoff = recallKind && Boolean(courseId && chapterId);

	// A fresh open is a fresh form (no stale draft or snapshot from a cancelled finish).
	useEffect(() => {
		if (!open) return;
		setSummaryText("");
		setConfidenceLevel(null);
		setError(null);
		setSubmitting(false);
		setSettled(false);
		setRecallOutcome(null);
		setPendingAction(null);
		setHandoff(showHandoff ? { status: "loading" } : null);
	}, [open, showHandoff]);

	const loadHandoff = useCallback(async () => {
		if (!courseId || !chapterId) return;
		const requestId = ++handoffRequestRef.current;
		setHandoff({ status: "loading" });
		try {
			const res = await fetch("/api/curriculum", { cache: "no-store" });
			if (!res.ok) throw new Error("curriculum_unavailable");
			const data = (await res.json().catch(() => null)) as CurriculumPayload | null;
			if (!data || typeof data !== "object") throw new Error("curriculum_invalid");
			if (requestId !== handoffRequestRef.current) return;
			setHandoff(deriveChapterHandoff(data, courseId, chapterId));
		} catch {
			if (requestId !== handoffRequestRef.current) return;
			setHandoff({ status: "error" });
		}
	}, [courseId, chapterId]);

	// Load the chapter state while the dialog is open; refresh after finishing
	// and after writes so the handoff reflects the server's current pointer.
	useEffect(() => {
		if (!open || !showHandoff) return;
		void loadHandoff();
		return () => {
			handoffRequestRef.current += 1;
		};
	}, [open, showHandoff, loadHandoff]);

	const applyCurriculumPayload = useCallback(
		(payload: unknown): boolean => {
			if (!courseId || !chapterId) return false;
			if (!payload || typeof payload !== "object") return false;
			const data = payload as CurriculumPayload;
			if (!Array.isArray(data.courses) || !Array.isArray(data.chapters)) return false;
			setHandoff(deriveChapterHandoff(data, courseId, chapterId));
			return true;
		},
		[courseId, chapterId],
	);

	const showRecall = recallKind && targetNodes.length > 0;
	const showSidecar =
		(kind === "code_defense" || kind === "free_explore") && sidecarCandidateCount > 0;
	const hasSummary = summaryText.trim().length > 0;
	const busy = pendingAction !== null;
	const handoffReady = handoff?.status === "ready" ? handoff : null;
	const handoffOk = handoffReady?.availability === "ok" ? handoffReady : null;
	const showPractice =
		Boolean(courseId && chapterId) &&
		(!handoffReady || handoffReady.availability === "ok");

	async function finish() {
		if (submitting) return;
		setSubmitting(true);
		setError(null);
		try {
			const trimmed = summaryText.trim();
			const includeSummary = showRecall && trimmed.length > 0;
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
			if (showHandoff) {
				// Keep the dialog open for an explicit handoff; refetch the outline
				// so a pointer moved while the session was open is shown honestly.
				setSettled(true);
				const recordedEvents =
					typeof payload.summaryRecordedEvents === "number"
						? payload.summaryRecordedEvents
						: null;
				setRecallOutcome(
					includeSummary
						? recordedEvents === null || recordedEvents > 0
							? "saved"
							: "not_recorded"
						: "none",
				);
				void loadHandoff();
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
		if (!courseId || !chapterId || busy) return;
		setPendingAction("practice");
		setError(null);
		try {
			const title = handoffOk?.chapterTitle ?? "this chapter";
			const target = await starterRef.start(
				{
					title: `Practice: ${title}`,
					kind: "practice",
					learningContext: { courseId, chapterId },
				},
				fetch,
			);
			onClose();
			router.push(target);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not start practice");
			setPendingAction(null);
		}
	}, [busy, chapterId, courseId, handoffOk?.chapterTitle, onClose, router, starterRef]);

	const markChapterDone = useCallback(async () => {
		if (!courseId || !chapterId || busy) return;
		setPendingAction("complete");
		setError(null);
		try {
			const result = await postCurriculumAction({
				action: "completeChapter",
				courseId,
				chapterId,
				completed: true,
			});
			if (!result.ok) {
				setError(errorFromPayload(result.payload, "The chapter could not be marked done."));
				if (result.status === 404 || result.status === 409) void loadHandoff();
				return;
			}
			if (!applyCurriculumPayload(result.payload.curriculum)) {
				// Keep the row honest even if the response omitted the overview;
				// completeChapter clears a matching pointer and leaves an absent or
				// moved pointer untouched.
				setHandoff((previous) => {
					if (!previous || previous.status !== "ready" || previous.availability !== "ok") {
						return previous;
					}
					const clearedPointer = previous.pointer === "matches";
					return {
						...previous,
						chapterCompleted: true,
						pointer: clearedPointer ? "absent" : previous.pointer,
						currentChapterTitle: clearedPointer ? null : previous.currentChapterTitle,
					};
				});
				void loadHandoff();
			}
		} catch {
			setError("Could not reach the server — try again.");
		} finally {
			setPendingAction(null);
		}
	}, [applyCurriculumPayload, busy, chapterId, courseId, loadHandoff]);

	const completeAndAdvance = useCallback(async () => {
		if (!courseId || !chapterId || busy) return;
		setPendingAction("advance");
		setError(null);
		try {
			const result = await postCurriculumAction({
				action: "completeAndAdvance",
				courseId,
				chapterId,
			});
			if (!result.ok) {
				// The pointer moved (or the chapter is gone): refresh the snapshot
				// and let the course page be the place to sort it out.
				setError(errorFromPayload(result.payload, "The chapter could not be advanced from here."));
				if (result.status === 404 || result.status === 409) void loadHandoff();
				return;
			}
			onClose();
			router.push(`/courses?course=${encodeURIComponent(courseId)}`);
		} catch {
			setError("Could not reach the server — try again.");
		} finally {
			setPendingAction(null);
		}
	}, [busy, chapterId, courseId, loadHandoff, onClose, router]);

	const setSessionChapterCurrent = useCallback(async () => {
		if (!courseId || !chapterId || busy) return;
		setPendingAction("current");
		setError(null);
		try {
			const result = await postCurriculumAction({
				action: "setCurrentChapter",
				courseId,
				chapterId,
				// The button is offered only for an absent pointer; reject if it moved.
				expectedCurrentChapterId: null,
			});
			if (!result.ok) {
				setError(errorFromPayload(result.payload, "The chapter could not be set as current."));
				if (result.status === 404 || result.status === 409) void loadHandoff();
				return;
			}
			if (!applyCurriculumPayload(result.payload.curriculum)) {
				setHandoff((previous) =>
					previous && previous.status === "ready" && previous.availability === "ok"
						? {
								...previous,
								pointer: "matches",
								currentChapterTitle: previous.chapterTitle,
							}
						: previous,
				);
				void loadHandoff();
			}
		} catch {
			setError("Could not reach the server — try again.");
		} finally {
			setPendingAction(null);
		}
	}, [applyCurriculumPayload, busy, chapterId, courseId, loadHandoff]);

	const makeNextChapterCurrent = useCallback(async () => {
		if (!courseId || !handoffOk?.nextChapter || busy) return;
		setPendingAction("current");
		setError(null);
		try {
			const result = await postCurriculumAction({
				action: "setCurrentChapter",
				courseId,
				chapterId: handoffOk.nextChapter.chapterId,
				// Only fill an absent pointer; never override one that moved meanwhile.
				expectedCurrentChapterId: null,
			});
			if (!result.ok) {
				setError(errorFromPayload(result.payload, "The next chapter could not be set as current."));
				if (result.status === 404 || result.status === 409) void loadHandoff();
				return;
			}
			onClose();
			router.push(`/courses?course=${encodeURIComponent(courseId)}`);
		} catch {
			setError("Could not reach the server — try again.");
		} finally {
			setPendingAction(null);
		}
	}, [busy, courseId, handoffOk?.nextChapter, loadHandoff, onClose, router]);

	const goToCourse = useCallback(() => {
		onClose();
		const courseMissing =
			handoff?.status === "ready" && handoff.availability === "course_missing";
		router.push(
			courseId && !courseMissing
				? `/courses?course=${encodeURIComponent(courseId)}`
				: "/courses",
		);
	}, [courseId, handoff, onClose, router]);

	const chapterCopy = (() => {
		if (!handoff) return "Checking the course outline…";
		if (handoff.status === "loading") return "Checking the course outline…";
		if (handoff.status === "error") {
			return "Could not check the course outline. The session is saved.";
		}
		if (handoff.availability === "course_missing") {
			return "This course is no longer available. The session is saved.";
		}
		if (handoff.availability === "chapter_missing") {
			return "This chapter is no longer in the course outline. The session is saved.";
		}
		if (handoff.chapterCompleted) {
			if (handoff.pointer === "absent") {
				return "Chapter marked done. No current chapter is set for this course.";
			}
			if (handoff.pointer === "moved") {
				return `Chapter marked done. The current chapter is “${handoff.currentChapterTitle ?? "another chapter"}”.`;
			}
			return "Chapter marked done.";
		}
		if (handoff.pointer === "matches") {
			if (handoff.nextChapter) {
				return "This is the current chapter. Finishing the session did not mark it done — choose whether to complete it.";
			}
			return "This is the current and last remaining chapter. Completing it clears the current chapter pointer; the course stays active.";
		}
		if (handoff.pointer === "moved") {
			return "The course pointer moved, so advance it from the course page. Marking this chapter done will not change the pointer.";
		}
		return "No current chapter is set for this course. Finishing the session did not mark this chapter done; mark it done or set it as current.";
	})();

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

	const footer =
		settled && showHandoff ? (
			<div className="flex w-full flex-wrap items-center justify-end gap-2">
				<Button
					type="button"
					variant="ghost"
					data-testid="finish-next-later"
					disabled={busy}
					onClick={onClose}
				>
					Later
				</Button>
				{courseId && (
					<Button
						type="button"
						variant="ghost"
						data-testid="finish-next-course"
						disabled={busy}
						onClick={goToCourse}
					>
						Open course
					</Button>
				)}
				{showPractice && (
					<Button
						type="button"
						variant="outline"
						data-testid="finish-next-practice"
						disabled={busy}
						onClick={() => void continuePractice()}
					>
						{pendingAction === "practice" ? "Starting…" : "Continue practicing"}
					</Button>
				)}
				{handoff?.status === "error" && (
					<Button
						type="button"
						variant="outline"
						data-testid="finish-handoff-retry"
						disabled={busy}
						onClick={() => void loadHandoff()}
					>
						Retry outline check
					</Button>
				)}
				{handoffOk && !handoffOk.chapterCompleted && handoffOk.pointer === "absent" && (
					<>
						<Button
							type="button"
							variant="outline"
							data-testid="finish-next-set-current"
							disabled={busy}
							onClick={() => void setSessionChapterCurrent()}
						>
							{pendingAction === "current" ? "Setting current…" : "Set as current"}
						</Button>
						<Button
							type="button"
							data-testid="finish-next-complete"
							disabled={busy}
							onClick={() => void markChapterDone()}
						>
							{pendingAction === "complete" ? "Marking done…" : "Mark chapter done"}
						</Button>
					</>
				)}
				{handoffOk && !handoffOk.chapterCompleted && handoffOk.pointer === "moved" && (
					<Button
						type="button"
						variant="outline"
						data-testid="finish-next-complete"
						disabled={busy}
						onClick={() => void markChapterDone()}
					>
						{pendingAction === "complete" ? "Marking done…" : "Mark chapter done"}
					</Button>
				)}
				{handoffOk && !handoffOk.chapterCompleted && handoffOk.pointer === "matches" && (
					<>
						{handoffOk.nextChapter && (
							<Button
								type="button"
								variant="outline"
								data-testid="finish-next-complete"
								disabled={busy}
								onClick={() => void markChapterDone()}
							>
								{pendingAction === "complete" ? "Marking done…" : "Mark chapter done"}
							</Button>
						)}
						<Button
							type="button"
							data-testid="finish-next-advance"
							disabled={busy}
							onClick={() => void completeAndAdvance()}
						>
							{pendingAction === "advance"
								? "Advancing…"
								: handoffOk.nextChapter
									? "Mark done & make next current"
									: "Mark done & finish outline"}
						</Button>
					</>
				)}
				{handoffOk && handoffOk.chapterCompleted && handoffOk.pointer === "absent" && handoffOk.nextChapter && (
					<Button
						type="button"
						data-testid="finish-next-set-current"
						disabled={busy}
						onClick={() => void makeNextChapterCurrent()}
					>
						{pendingAction === "current" ? "Setting current…" : "Make next current"}
					</Button>
				)}
			</div>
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
		);

	return (
		<Dialog
			open={open}
			onClose={onClose}
			title="Finish session"
			description="Save your progress, update Today Queue, and wrap up this session. Finishing never marks a chapter complete — you choose the next step."
			testid="finish-session-dialog"
			width={520}
			footer={footer}
		>
			<div className="flex flex-col gap-4">
				<SessionEvidenceSummary answers={evidenceAnswers ?? []} />
				{settled && (
					<>
						<section
							data-testid="finish-session-facts"
							className="flex flex-col gap-1 border-l border-border-subtle pl-3"
						>
							<p className="font-ui text-sm font-medium text-ink-primary">Session saved</p>
							<p className="text-sm text-ink-secondary">
								{recallOutcome === "saved"
									? "Recall summary saved"
									: recallOutcome === "not_recorded"
										? "Recall summary not recorded"
										: "No recall summary"}
							</p>
							<p className="text-xs text-ink-tertiary">
								{targetNodes.length > 0
									? `${targetNodes.length} target concept${targetNodes.length === 1 ? "" : "s"} attached to this session.`
									: "No target concepts were attached to this session."}
							</p>
						</section>
						{showHandoff && (
							<section
								data-testid="finish-next-steps"
								className="flex flex-col gap-1.5 rounded-control border border-border-subtle bg-surface-subtle p-3"
							>
								<p className="font-ui text-xs text-ink-tertiary">
									{handoff?.status === "ready" && handoff.availability !== "course_missing"
										? `${handoff.courseTitle} · ${handoff.chapterTitle}`
										: courseId ?? "Course"}
								</p>
								<p className="font-ui text-sm font-medium text-ink-primary">
									Chapter completion is manual
								</p>
								<p
									data-testid="finish-next-status"
									className="text-sm text-ink-secondary"
								>
									{chapterCopy}
								</p>
								{handoffOk?.nextChapter && (
									<p className="text-xs text-ink-tertiary">
										Next incomplete chapter: “{handoffOk.nextChapter.title}”.
									</p>
								)}
								{handoffOk && handoffOk.pointer === "moved" && handoffOk.currentChapterTitle && (
									<p className="text-xs text-ink-tertiary">
										Current chapter: “{handoffOk.currentChapterTitle}”.
									</p>
								)}
							</section>
						)}
						{targetSection}
					</>
				)}

				{!settled && targetSection}

				{!settled && showSidecar && (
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

				{!settled && recallKind && targetNodes.length === 0 && (
					<p data-testid="finish-no-targets-note" className="text-xs text-ink-tertiary">
						This session has no map targets, so no recall summary is recorded. Finish still wraps the session up.
					</p>
				)}

				{!settled && showRecall && (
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
