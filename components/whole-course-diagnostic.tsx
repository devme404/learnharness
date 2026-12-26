"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { useNotifyHub } from "@/components/server-events";
import { useAppearance } from "@/components/settings/appearance";
import {
	DIAGNOSTIC_CHAPTER_PROBE_BUDGET_OPTIONS,
	DIAGNOSTIC_CHAPTER_PROBE_DEFAULT_MINUTES,
	type DiagnosticActionResponse,
	type DiagnosticOverviewResponse,
	type DiagnosticSessionLaunch,
	type DiagnosticStat,
} from "@/src/core";

export interface WholeCourseDiagnosticProps {
	configured: boolean;
	onOpenSetup: () => void;
	/** Home owns the existing opening-prompt handoff + router navigation. */
	onOpenSession: (session: DiagnosticSessionLaunch) => void;
	/** Pin the diagnostic to one course and hide the course dropdown. */
	courseId?: string;
	/** Render inside a host surface without the page-level wrapper margins. */
	embedded?: boolean;
}

function formatCount(stat: DiagnosticStat): string {
	return `${stat.numerator} / ${stat.denominator}`;
}

function formatPercent(stat: DiagnosticStat): string {
	return stat.percent === null ? "—" : `${stat.percent}%`;
}

function StatRow({
	testId,
	label,
	stat,
	caption,
}: {
	testId: string;
	label: string;
	stat: DiagnosticStat;
	caption: string;
}) {
	return (
		<div data-testid={testId} className="flex flex-col gap-0.5 py-2">
			<dt className="text-xs font-medium text-ink-secondary">{label}</dt>
			<dd className="m-0 flex items-baseline gap-2 text-sm tabular-nums text-ink-primary">
				<span>{formatCount(stat)}</span>
				<span className="text-xs text-ink-tertiary">{formatPercent(stat)}</span>
			</dd>
			<p className="m-0 text-xs text-ink-tertiary">{caption}</p>
		</div>
	);
}

export function WholeCourseDiagnostic({
	configured,
	onOpenSetup,
	onOpenSession,
	courseId,
	embedded = false,
}: WholeCourseDiagnosticProps) {
	const notifyHub = useNotifyHub();
	const { appearance } = useAppearance();
	const telemetry = appearance.telemetryMode;
	const [data, setData] = useState<DiagnosticOverviewResponse | null>(null);
	const [selectedCourseId, setSelectedCourseId] = useState<string | undefined>(courseId);
	const [selectedChapterId, setSelectedChapterId] = useState<string>("");
	const [chapterProbeMinutes, setChapterProbeMinutes] = useState<number>(
		DIAGNOSTIC_CHAPTER_PROBE_DEFAULT_MINUTES,
	);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const requestSeq = useRef(0);
	const mountedRef = useRef(true);
	const activeCourseId = courseId ?? selectedCourseId;

	const load = useCallback(async (courseId?: string) => {
		const seq = ++requestSeq.current;
		try {
			const url = courseId
				? `/api/diagnostics?courseId=${encodeURIComponent(courseId)}`
				: "/api/diagnostics";
			const response = await fetch(url, { cache: "no-store" });
			if (!response.ok) throw new Error(`Diagnostic request failed (${response.status})`);
			const payload = (await response.json()) as DiagnosticOverviewResponse;
			if (!mountedRef.current || seq !== requestSeq.current) return;
			if (!payload || !Array.isArray(payload.courses)) {
				setData(null);
				return;
			}
			setData(payload);
			if (payload.selectedCourseId) setSelectedCourseId(payload.selectedCourseId);
		} catch {
			if (!mountedRef.current || seq !== requestSeq.current) return;
			// Today stays usable; an unreadable diagnostic panel simply stays hidden.
			setData(null);
		}
	}, []);

	useEffect(() => {
		if (courseId === undefined) return;
		setSelectedCourseId((current) => (current === courseId ? current : courseId));
		setSelectedChapterId("");
	}, [courseId]);

	useEffect(() => {
		mountedRef.current = true;
		void load(activeCourseId);
		return () => {
			mountedRef.current = false;
		};
	}, [load, activeCourseId]);

	useEffect(() => {
		if (!notifyHub) return;
		const refresh = () => void load(activeCourseId);
		const offs = [
			notifyHub.subscribe("epistemic-changed", refresh),
			notifyHub.subscribe("curriculum-changed", refresh),
			notifyHub.subscribe("chats-changed", refresh),
			notifyHub.subscribe("record-changed", refresh),
		];
		return () => {
			for (const off of offs) off();
		};
	}, [notifyHub, load, activeCourseId]);

	const overview = data?.overview ?? null;

	const runAction = useCallback(
		async (
			action:
				| "start"
				| "advance"
				| "start_mixed"
				| "start_delayed_retest"
				| "start_chapter_probe",
			options: { chapterId?: string; budgetMinutes?: number } = {},
		) => {
			if (!overview || busy) return;
			if (!configured) {
				onOpenSetup();
				return;
			}
			setBusy(action);
			setError(null);
			setNotice(null);
			try {
				const response = await fetch("/api/diagnostics", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						action,
						courseId: overview.courseId,
						...(options.chapterId ? { chapterId: options.chapterId } : {}),
						...(options.budgetMinutes !== undefined
							? { budgetMinutes: options.budgetMinutes }
							: {}),
					}),
				});
				const payload = (await response.json().catch(() => ({}))) as
					| DiagnosticActionResponse
					| { error?: string };
				if (!response.ok) {
					throw new Error(
						"error" in payload && typeof payload.error === "string"
							? payload.error
							: "Diagnostic action failed",
					);
				}
				const result = payload as DiagnosticActionResponse;
				if (!mountedRef.current) return;
				if (result.overview) {
					setData((current) => ({
						courses: current?.courses ?? [],
						selectedCourseId: result.overview?.courseId ?? current?.selectedCourseId,
						overview: result.overview,
					}));
				}
				if (result.message) setNotice(result.message);
				if (result.session) onOpenSession(result.session);
				else if (
					action === "advance" ||
					action === "start" ||
					action === "start_chapter_probe"
				) {
					void load(overview.courseId);
				}
			} catch (err) {
				if (!mountedRef.current) return;
				setError(err instanceof Error ? err.message : "Diagnostic action failed");
			} finally {
				if (mountedRef.current) setBusy(null);
			}
		},
		[busy, configured, load, onOpenSession, onOpenSetup, overview],
	);

	if (!data || !overview) return null;

	const run = overview.run;
	const activeRun = run?.status === "active";
	const currentBatch =
		activeRun && run && run.currentBatchIndex !== null
			? run.batches[run.currentBatchIndex] ?? null
			: null;
	const isLastBatch =
		activeRun && run ? run.currentBatchIndex === run.totalBatches - 1 : false;
	const courseById = new Map(data.courses.map((course) => [course.courseId, course]));
	const chapterTitle = new Map(overview.chapters.map((chapter) => [chapter.chapterId, chapter.title]));
	const chapterProbeId =
		selectedChapterId &&
		overview.chapters.some((chapter) => chapter.chapterId === selectedChapterId)
			? selectedChapterId
			: overview.chapters[0]?.chapterId ?? "";
	const selectedChapter =
		overview.chapters.find((chapter) => chapter.chapterId === chapterProbeId) ?? null;
	const pendingDelayed = overview.delayedRetestEntries.slice(0, 5);

	return (
		<section
			data-testid="whole-course-diagnostic"
			aria-labelledby="whole-course-diagnostic-heading"
			className={
				embedded
					? undefined
					: "mx-auto w-full max-w-[1240px] px-6 pt-5 sm:px-8"
			}
		>
			<div className="rounded-card border border-border-subtle bg-card px-4 py-4">
				<div className="mb-2 flex flex-wrap items-center justify-between gap-2">
					<div className="min-w-0">
						<h2
							id="whole-course-diagnostic-heading"
							className="m-0 text-sm font-semibold text-ink-primary"
						>
							Whole-course diagnostic
						</h2>
						<p className="m-0 mt-1 text-xs text-ink-tertiary">
							{telemetry
								? "Check a few concepts at a time, including chapters with only an outline."
								: "Check understanding across chapters, run timed chapter probes, or practice mixing methods."}
						</p>
					</div>
					{courseId === undefined && data.courses.length > 1 && (
						<select
							aria-label="Diagnostic course"
							data-testid="diagnostic-course-select"
							value={overview.courseId}
							onChange={(event) => {
								const next = event.target.value;
								setSelectedCourseId(next);
							}}
							className="h-8 max-w-[18rem] rounded-control border border-border-subtle bg-surface-elevated px-2 text-xs text-ink-primary"
						>
							{data.courses.map((course) => (
								<option key={course.courseId} value={course.courseId}>
									{courseById.get(course.courseId)?.title ?? course.title}
								</option>
							))}
						</select>
					)}
				</div>

				{error && (
					<p role="alert" className="mb-2 text-xs text-danger-fg">
						{error}
					</p>
				)}
				{notice && (
					<p role="status" className="mb-2 text-xs text-ink-secondary">
						{notice}
					</p>
				)}

				<div className="grid grid-cols-1 gap-4 border-t border-border-subtle pt-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
					<div data-testid="diagnostic-run" className="flex min-w-0 flex-col gap-2">
						{run && activeRun ? (
							<>
								<div className="flex flex-wrap items-center gap-2">
									<StatusBadge text="In progress" color="var(--lh-accent)" />
									<span
										data-testid="diagnostic-run-progress"
										className="text-xs tabular-nums text-ink-secondary"
									>
										Batch {(run.currentBatchIndex ?? 0) + 1} of {run.totalBatches}
									</span>
								</div>
								<p data-testid="diagnostic-coverage-progress" className="m-0 text-xs text-ink-secondary">
									{telemetry ? (
										<>
											Coverage progress: {run.assessedPlannedNodeCount} / {run.plannedNodeCount}{" "}
											planned nodes assessed
											{run.outlineChapterCount > 0
												? ` · ${run.assessedOutlineChapterCount} / ${run.outlineChapterCount} outline chapters assessed`
												: ""}
										</>
									) : (
										<>
											Coverage: {run.assessedPlannedNodeCount} / {run.plannedNodeCount} concepts checked
											{run.outlineChapterCount > 0
												? ` · ${run.assessedOutlineChapterCount} / ${run.outlineChapterCount} outline chapters checked`
												: ""}
										</>
									)}
								</p>
								<ul className="m-0 flex max-h-28 list-none flex-col gap-1 overflow-y-auto p-0">
									{run.batches.map((batch) => (
										<li
											key={batch.batchId}
											data-testid={`diagnostic-batch-${batch.index}`}
											className="flex flex-wrap items-center gap-2 text-xs text-ink-secondary"
										>
											<span className="tabular-nums">
												{batch.chapterIds.map((id) => chapterTitle.get(id) ?? id).join(" · ") ||
													overview.courseTitle}
											</span>
											{batch.outlineOnlyChapterIds.length > 0 && (
												<span className="text-ink-tertiary">
													{telemetry ? "skeleton/outline-only" : "Outline only"}
												</span>
											)}
											<span className="text-ink-tertiary">
												{batch.outlineOnlyChapterIds.length > 0
													? batch.outlineAssessed
														? "assessed"
														: "not assessed"
													: telemetry
														? `${batch.assessedNodeCount} / ${batch.nodeIds.length} nodes`
														: `${batch.assessedNodeCount} / ${batch.nodeIds.length} concepts`}
											</span>
											<span className="text-ink-tertiary">{batch.status.replace("_", " ")}</span>
										</li>
									))}
								</ul>
								<div className="flex flex-wrap gap-2">
									{currentBatch?.chatId && (
										<Button
											type="button"
											size="sm"
											variant="outline"
											data-testid="diagnostic-open-current"
											onClick={() =>
												onOpenSession({
													chatId: currentBatch.chatId!,
													title: `Diagnostic · ${overview.courseTitle}`,
												})
											}
										>
											Open current batch
										</Button>
									)}
									<Button
										type="button"
										size="sm"
										data-testid="diagnostic-advance"
										disabled={busy !== null}
										onClick={() => void runAction("advance")}
									>
										{busy === "advance"
											? "Advancing…"
											: isLastBatch
												? "Complete diagnostic"
												: "Complete batch & advance"}
									</Button>
								</div>
							</>
						) : run ? (
							<>
								<div className="flex flex-wrap items-center gap-2">
									<StatusBadge text="Complete" color="var(--lh-success)" />
									<span className="text-xs text-ink-secondary">
										{run.totalBatches} batch{run.totalBatches === 1 ? "" : "es"} ·{" "}
										{run.assessedPlannedNodeCount} / {run.plannedNodeCount}{" "}
										{telemetry ? "planned nodes assessed" : "concepts checked"}
									</span>
								</div>
								<div className="flex flex-wrap gap-2">
									<Button
										type="button"
										size="sm"
										data-testid="diagnostic-start"
										disabled={busy !== null}
										onClick={() => void runAction("start")}
									>
										{busy === "start" ? "Starting…" : "Start new diagnostic"}
									</Button>
								</div>
							</>
						) : (
							<>
								<p className="m-0 text-xs text-ink-secondary">
									{telemetry ? (
										<>
											No diagnostic run yet for {overview.courseTitle}. Bounded batches will cover{" "}
											{overview.chapters.length} chapter
											{overview.chapters.length === 1 ? "" : "s"}.
										</>
									) : (
										<>
											No diagnostic yet for {overview.courseTitle}. Short batches will cover{" "}
											{overview.chapters.length} chapter
											{overview.chapters.length === 1 ? "" : "s"}.
										</>
									)}
								</p>
								<div className="flex flex-wrap gap-2">
									<Button
										type="button"
										size="sm"
										data-testid="diagnostic-start"
										disabled={busy !== null || overview.chapters.length === 0}
										onClick={() => void runAction("start")}
									>
										{busy === "start" ? "Starting…" : "Start whole-course diagnostic"}
									</Button>
								</div>
							</>
						)}
					</div>

					<div className="flex min-w-0 flex-col gap-2">
						<div
							data-testid="diagnostic-chapter-probe"
							className="rounded-card border border-border-subtle bg-surface-subtle px-3 py-2"
						>
							<p className="m-0 text-xs font-medium text-ink-secondary">
								Extra chapter probe
							</p>
							<div className="mt-1.5 flex flex-wrap items-center gap-2">
								<select
									aria-label="Chapter to probe"
									data-testid="diagnostic-chapter-select"
									value={chapterProbeId}
									onChange={(event) => setSelectedChapterId(event.target.value)}
									className="h-8 max-w-[16rem] rounded-control border border-border-subtle bg-surface-elevated px-2 text-xs text-ink-primary"
								>
									{overview.chapters.map((chapter) => (
										<option key={chapter.chapterId} value={chapter.chapterId}>
											{chapter.title}
											{chapter.nodeCount === 0 ? " (outline only)" : ""}
										</option>
									))}
								</select>
								<select
									aria-label="Chapter probe time budget"
									data-testid="diagnostic-chapter-probe-budget"
									value={chapterProbeMinutes}
									onChange={(event) => setChapterProbeMinutes(Number(event.target.value))}
									className="h-8 rounded-control border border-border-subtle bg-surface-elevated px-2 text-xs text-ink-primary"
								>
									{DIAGNOSTIC_CHAPTER_PROBE_BUDGET_OPTIONS.map((option) => (
										<option key={option.minutes} value={option.minutes}>
											{option.label}
										</option>
									))}
								</select>
								<Button
									type="button"
									size="sm"
									variant="outline"
									data-testid="diagnostic-start-chapter-probe"
									disabled={
										busy !== null ||
										!chapterProbeId ||
										!selectedChapter ||
										selectedChapter.skeleton ||
										selectedChapter.nodeCount === 0
									}
									onClick={() =>
										void runAction("start_chapter_probe", {
											chapterId: chapterProbeId,
											budgetMinutes: chapterProbeMinutes,
										})
									}
								>
									{busy === "start_chapter_probe"
										? "Starting…"
										: "Start chapter probe"}
								</Button>
							</div>
							<p className="m-0 mt-1 text-xs text-ink-tertiary">
								{telemetry
									? "Voluntary timed probe over this chapter's gaps, independent of automatic caps. Choose short focused (6 min) or longer comprehensive (15/30 min); the time budget is enforced."
									: "Run a timed probe on this chapter's gaps. Choose short focused (6 min) or longer comprehensive (15/30 min); the time budget is enforced."}
							</p>
						</div>

						<div className="flex flex-wrap items-center gap-2">
							<Button
								type="button"
								size="sm"
								variant="outline"
								data-testid="diagnostic-start-mixed"
								disabled={busy !== null || !overview.hasNodes}
								onClick={() => void runAction("start_mixed")}
							>
								{busy === "start_mixed" ? "Starting…" : "Mixed cross-chapter practice"}
							</Button>
							{overview.mixed && (
								<Button
									type="button"
									size="sm"
									variant="ghost"
									data-testid="diagnostic-open-mixed"
									onClick={() => onOpenSession({ chatId: overview.mixed!.chatId, title: "Mixed practice" })}
								>
									Open last mixed
								</Button>
							)}
						</div>
						<p className="m-0 text-xs text-ink-tertiary">
							Practice across chapters without hints about which method to use.
						</p>

						{overview.delayedRetestEntries.length > 0 && (
							<div
								data-testid="delayed-retest-entry"
								className="mt-1 rounded-card border border-border-subtle bg-surface-subtle px-3 py-2"
							>
								<p className="m-0 text-xs font-medium text-ink-secondary">
									{telemetry
										? "Delayed high-confidence errors ready for retest"
										: "Mistakes ready to retest"}
								</p>
								<ul className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0 text-xs text-ink-tertiary">
									{pendingDelayed.map((entry) => (
										<li key={entry.eventId}>
											{entry.nodeName ?? entry.nodeId}
											{entry.chapterTitle ? ` · ${entry.chapterTitle}` : ""} ·{" "}
											{Math.round(entry.confidence * 100)}% confident miss
										</li>
									))}
								</ul>
								<div className="mt-2 flex flex-wrap gap-2">
									<Button
										type="button"
										size="sm"
										variant="outline"
										data-testid="diagnostic-start-delayed-retest"
										disabled={busy !== null}
										onClick={() => void runAction("start_delayed_retest")}
									>
										{busy === "start_delayed_retest" ? "Starting…" : "Retest delayed errors"}
									</Button>
									{overview.delayedRetest && (
										<Button
											type="button"
											size="sm"
											variant="ghost"
											data-testid="diagnostic-open-delayed-retest"
											onClick={() =>
												onOpenSession({
													chatId: overview.delayedRetest!.chatId,
													title: "Delayed error retest",
												})
											}
										>
											Open last retest
										</Button>
									)}
								</div>
							</div>
						)}
					</div>
				</div>

				<details className="mt-3 border-t border-border-subtle pt-2">
					<summary className="cursor-pointer text-xs font-medium text-ink-secondary">
						{telemetry
							? `Learning outcomes · ${overview.stats.assessedChapterCoverage.numerator} of ${overview.stats.assessedChapterCoverage.denominator} chapters assessed`
							: `Results · ${overview.stats.assessedChapterCoverage.numerator} of ${overview.stats.assessedChapterCoverage.denominator} chapters checked`}
					</summary>
					<dl
						data-testid="diagnostic-stats"
						className="m-0 grid grid-cols-1 gap-x-6 sm:grid-cols-2 lg:grid-cols-3"
					>
						<StatRow
							testId="diagnostic-stat-delayed-passes"
							label="Delayed independent passes"
							stat={overview.stats.delayedIndependentPasses}
							caption={
								telemetry
									? "Later unassisted passes / delayed retests (≥24h after an error)"
									: "Passed without help at a later retest"
							}
						/>
						<StatRow
							testId="diagnostic-stat-recurrence"
							label="High-confidence mistake recurrence"
							stat={overview.stats.highConfidenceMistakeRecurrence}
							caption={
								telemetry
									? "Recurred / high-confidence mistakes with later evidence"
									: "Missed again after a confident mistake"
							}
						/>
						<StatRow
							testId="diagnostic-stat-method-choice"
							label="Independent method choice (identifiable)"
							stat={overview.stats.independentMethodChoice}
							caption={
								telemetry
									? "Independent solved / independent practice outcomes with recorded method + per-problem target"
									: "Solved without help when a practice method was used"
							}
						/>
						<StatRow
							testId="diagnostic-stat-skipped"
							label="Known concepts skipped"
							stat={overview.stats.skippedPractice}
							caption={
								telemetry
									? "Known nodes skipped / course nodes in the latest diagnostic plan"
									: "Known concepts skipped in the latest diagnostic"
							}
						/>
						<StatRow
							testId="diagnostic-stat-dismissals"
							label="Dismissed practice problems"
							stat={overview.stats.dismissedProblems}
							caption={
								telemetry
									? "Dismissed problems / problems shown"
									: "Problems dismissed / problems shown"
							}
						/>
						<StatRow
							testId="diagnostic-stat-course-coverage"
							label="Assessed course coverage"
							stat={overview.stats.assessedCourseCoverage}
							caption={
								telemetry
									? "Course nodes with allowed evidence / all course nodes"
									: "Course concepts practiced / all course concepts"
							}
						/>
						<StatRow
							testId="diagnostic-stat-chapter-coverage"
							label="Assessed chapter coverage"
							stat={overview.stats.assessedChapterCoverage}
							caption={
								telemetry
									? `Chapters assessed / all chapters including skeleton (${overview.stats.skeletonChapters} skeleton/outline-only)`
									: `Chapters practiced / all chapters (${overview.stats.skeletonChapters} outline only)`
							}
						/>
					</dl>
					<p data-testid="diagnostic-evidence-note" className="m-0 mt-1 text-xs text-ink-tertiary">
						{telemetry
							? "These results use course answers. Lecture attendance, summaries and older text-matched drills are excluded."
							: "These results use your course answers. Lecture attendance, summaries and older drill types are excluded."}
					</p>
				</details>
			</div>
		</section>
	);
}
