"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";

type MetricState = "observed" | "no-denominator" | "missing";
type Role = "teacher" | "examiner";

interface RatioMetric {
	state: MetricState;
	numerator: number;
	denominator: number;
	value: number | null;
	missing: number;
	lowSample: boolean;
}

interface DurationSummary {
	state: MetricState;
	sampleSize: number;
	missing: number;
	meanMs: number | null;
	medianMs: number | null;
	minMs: number | null;
	maxMs: number | null;
	lowSample: boolean;
}

interface EffectivenessGroup {
	provider: string;
	model: string;
	role: Role;
	courseId: string | null;
	samples: {
		evidence: number;
		gradedTeachingQuiz: number;
		latency: number;
		followUp24h: number;
		followUp7d: number;
		highConfidenceErrorRecurrence: number;
		timedProblems: number;
	};
	gradedTeachingQuiz: {
		correct: number;
		incorrect: number;
		dontKnow: number;
		total: number;
		ratio: RatioMetric;
		ledgerRecorded: number;
		ledgerMissing: number;
		ledgerCoverage: RatioMetric;
	};
	latencyAnswerToTurnEndMs: DurationSummary;
	followUp24h: RatioMetric & { windowMs: number };
	followUp7d: RatioMetric & { windowMs: number };
	highConfidenceErrorRecurrence: RatioMetric & { initialHighConfidenceMisses: number };
	timedProblems: {
		submitted: number;
		measuredTime: DurationSummary;
		independentSolved: RatioMetric;
		independentSolvedCount: number;
		assistedSolvedCount: number;
		unsolvedCount: number;
		unresolvedOutcomeCount: number;
		timePerIndependentSolvedMs: DurationSummary;
	};
}

interface EffectivenessReport {
	minSampleSize: number;
	maxGroups: number;
	groups: EffectivenessGroup[];
	totals: {
		chatsRead: number;
		chatsFiltered: number;
		chatsMalformed: number;
		evidenceOccurrences: number;
		transcriptGradedQuizzes: number;
		ledgerRecordedQuizzes: number;
		ledgerOnlyEvidence: number;
		unattributedEvidence: number;
		groupsBeforeLimit: number;
		truncatedGroups: number;
		timingRows: number;
		timingRowsSubmitted: number;
		timingRowsMatched: number;
		timingRowsUnmatched: number;
	};
	coverage: {
		skippedChats: number;
		skippedEvents: number;
		timingErrors: number;
		complete: boolean;
	};
	limitations: string[];
}

function percent(value: number | null): string {
	return value === null ? "—" : `${Math.round(value * 1000) / 10}%`;
}

function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "—";
	if (ms < 1000) return `${Math.round(ms)} ms`;
	const seconds = ms / 1000;
	if (seconds < 60) return `${Math.round(seconds * 10) / 10} s`;
	const minutes = Math.floor(seconds / 60);
	const rest = Math.round(seconds % 60);
	return `${minutes}m ${rest}s`;
}

function humanizeCourseId(courseId: string | null): string {
	if (!courseId) return "No course";
	const words = courseId.replace(/[_\-]+/g, " ").trim();
	return words ? words.charAt(0).toUpperCase() + words.slice(1) : courseId;
}

function lowSampleTag(lowSample: boolean): string {
	return lowSample ? " · small sample" : "";
}

function RatioText({
	metric,
	observedLabel,
	missingLabel,
}: {
	metric: RatioMetric;
	observedLabel: string;
	missingLabel: string;
}) {
	if (metric.state === "missing") {
		return (
			<span>
				Missing data — {metric.missing} {missingLabel}
				{lowSampleTag(false)}
			</span>
		);
	}
	if (metric.state === "no-denominator") {
		return <span>No denominator</span>;
	}
	const suffix = metric.missing > 0 ? ` · ${metric.missing} missing` : "";
	return (
		<span>
			{metric.numerator} / {metric.denominator} {observedLabel} ({percent(metric.value)})
			{suffix}
			{lowSampleTag(metric.lowSample)}
		</span>
	);
}

function DurationText({
	summary,
	missingLabel,
}: {
	summary: DurationSummary;
	missingLabel: string;
}) {
	if (summary.state === "missing") {
		return (
			<span>
				Missing data — {summary.missing} {missingLabel}
			</span>
		);
	}
	if (summary.state === "no-denominator") {
		return <span>No denominator</span>;
	}
	const missing = summary.missing > 0 ? ` · ${summary.missing} missing` : "";
	return (
		<span>
			median {formatDuration(summary.medianMs ?? 0)} · mean {formatDuration(summary.meanMs ?? 0)} (n={summary.sampleSize}
			{missing}){lowSampleTag(summary.lowSample)}
		</span>
	);
}

function GroupCard({ group, index }: { group: EffectivenessGroup; index: number }) {
	const quiz = group.gradedTeachingQuiz;
	const timed = group.timedProblems;
	return (
		<article
			data-testid={`model-effectiveness-group-${index}`}
			className="rounded-card border border-border-subtle bg-surface-subtle px-3 py-3"
		>
			<header className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<h3 className="m-0 text-sm font-medium text-ink-primary">
					{group.provider}:{group.model}
				</h3>
				<p className="m-0 text-xs text-ink-tertiary">
					{group.role === "teacher" ? "Teacher" : "Examiner"} ·{" "}
					{humanizeCourseId(group.courseId)}
				</p>
			</header>
			<p className="m-0 mt-1 text-xs text-ink-tertiary">
				Observed samples: {group.samples.evidence} evidence · {group.samples.gradedTeachingQuiz} graded
				checks · {group.samples.latency} latency · {group.samples.timedProblems} timed
			</p>
			<dl className="m-0 mt-2 grid grid-cols-1 gap-x-5 gap-y-2 sm:grid-cols-2">
				<div className="min-w-0">
					<dt className="text-xs font-medium text-ink-secondary">Graded teaching checks</dt>
					<dd className="m-0 text-xs tabular-nums text-ink-primary">
						<RatioText
							metric={quiz.ratio}
							observedLabel="correct"
							missingLabel="checks unavailable"
						/>
					</dd>
					<dd className="m-0 text-xs text-ink-tertiary">
						{quiz.total > 0
							? `Ledger recorded ${quiz.ledgerRecorded}/${quiz.total}${
									quiz.ledgerMissing > 0 ? ` · ${quiz.ledgerMissing} missing from ledger` : ""
								}`
							: "No denominator"}
						{quiz.dontKnow > 0 ? ` · ${quiz.dontKnow} I-don’t-know` : ""}
					</dd>
				</div>
				<div className="min-w-0">
					<dt className="text-xs font-medium text-ink-secondary">
						Answer → turn end latency
					</dt>
					<dd className="m-0 text-xs tabular-nums text-ink-primary">
						<DurationText
							summary={group.latencyAnswerToTurnEndMs}
							missingLabel="answers without measured turn end"
						/>
					</dd>
				</div>
				<div className="min-w-0">
					<dt className="text-xs font-medium text-ink-secondary">
						Independent follow-up ≥24h
					</dt>
					<dd className="m-0 text-xs tabular-nums text-ink-primary">
						<RatioText
							metric={group.followUp24h}
							observedLabel="verified"
							missingLabel="checks awaiting independent follow-up"
						/>
					</dd>
				</div>
				<div className="min-w-0">
					<dt className="text-xs font-medium text-ink-secondary">
						Independent follow-up ≥7d
					</dt>
					<dd className="m-0 text-xs tabular-nums text-ink-primary">
						<RatioText
							metric={group.followUp7d}
							observedLabel="verified"
							missingLabel="checks awaiting independent follow-up"
						/>
					</dd>
				</div>
				<div className="min-w-0">
					<dt className="text-xs font-medium text-ink-secondary">
						High-confidence error recurrence
					</dt>
					<dd className="m-0 text-xs tabular-nums text-ink-primary">
						<RatioText
							metric={group.highConfidenceErrorRecurrence}
							observedLabel="recurred"
							missingLabel="misses without later evidence"
						/>
					</dd>
					{group.highConfidenceErrorRecurrence.initialHighConfidenceMisses > 0 && (
						<dd className="m-0 text-xs text-ink-tertiary">
							{group.highConfidenceErrorRecurrence.initialHighConfidenceMisses} high-confidence miss(es) on record
						</dd>
					)}
				</div>
				<div className="min-w-0">
					<dt className="text-xs font-medium text-ink-secondary">
						Submitted timed problems
					</dt>
					<dd className="m-0 text-xs tabular-nums text-ink-primary">
						{timed.submitted === 0 && timed.measuredTime.missing === 0 ? (
							<span>No denominator</span>
						) : (
							<DurationText
								summary={timed.measuredTime}
								missingLabel="submitted items without measured time"
							/>
						)}
					</dd>
					<dd className="m-0 text-xs tabular-nums text-ink-primary">
						<RatioText
							metric={timed.independentSolved}
							observedLabel="independently solved"
							missingLabel="resolved outcomes missing"
						/>
					</dd>
					{timed.submitted > 0 && (
						<dd className="m-0 text-xs text-ink-tertiary">
							{timed.independentSolvedCount} independent · {timed.assistedSolvedCount} assisted ·{" "}
							{timed.unsolvedCount} unsolved · {timed.unresolvedOutcomeCount} unresolved ·{" "}
							{timed.submitted} submitted
						</dd>
					)}
				</div>
			</dl>
		</article>
	);
}

export interface ModelEffectivenessPanelProps {
	embedded?: boolean;
}

/** Compact, expandable Today panel. Fetches only when opened; never carries
 *  raw transcript content — the API returns local aggregates only. */
export function ModelEffectivenessPanel({
	embedded = false,
}: ModelEffectivenessPanelProps) {
	const [open, setOpen] = useState(false);
	const [data, setData] = useState<EffectivenessReport | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState(false);
	const requestSeq = useRef(0);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const load = useCallback(async () => {
		const seq = ++requestSeq.current;
		setLoading(true);
		setError(false);
		try {
			const response = await fetch("/api/model-effectiveness", { cache: "no-store" });
			if (!response.ok) throw new Error(`Request failed (${response.status})`);
			const payload = (await response.json()) as EffectivenessReport;
			if (!mountedRef.current || seq !== requestSeq.current) return;
			if (!payload || !Array.isArray(payload.groups)) {
				setData(null);
				setError(true);
				return;
			}
			setData(payload);
		} catch {
			if (!mountedRef.current || seq !== requestSeq.current) return;
			setError(true);
		} finally {
			if (mountedRef.current && seq === requestSeq.current) setLoading(false);
		}
	}, []);

	const toggle = () => {
		const next = !open;
		setOpen(next);
		if (next && data === null && !loading) void load();
	};

	return (
		<section
			data-testid="model-effectiveness-panel"
			className={
				embedded
					? undefined
					: "mx-auto mt-4 w-full max-w-[1240px] px-6 sm:px-8"
			}
		>
			<div className="rounded-card border border-border-subtle bg-card px-4 py-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<button
						type="button"
						data-testid="model-effectiveness-toggle"
						aria-expanded={open}
						onClick={toggle}
						className="flex min-w-0 items-center gap-2 text-left text-sm font-medium text-ink-primary"
					>
						{open ? (
							<ChevronDownIcon className="size-3.5 shrink-0 text-ink-tertiary" aria-hidden />
						) : (
							<ChevronRightIcon className="size-3.5 shrink-0 text-ink-tertiary" aria-hidden />
						)}
						<span>Model effectiveness</span>
						<span className="text-xs font-normal text-ink-tertiary">
							local observed aggregates
						</span>
					</button>
					{open && (
						<button
							type="button"
							data-testid="model-effectiveness-refresh"
							onClick={() => void load()}
							className="text-xs text-ink-secondary hover:text-ink-primary"
						>
							Refresh
						</button>
					)}
				</div>
				{open && (
					<div data-testid="model-effectiveness-content" className="mt-3">
						{loading && <p className="m-0 text-xs text-ink-tertiary">Reading local observations…</p>}
						{error && !loading && (
							<p role="alert" className="m-0 text-xs text-danger-fg">
								Could not read local model observations.
							</p>
						)}
						{!loading && !error && data && (
							<>
								<p className="m-0 text-xs text-ink-tertiary">
									{data.groups.length === 0
										? "No attributed assistant-model observations yet. Nothing is inferred from missing data."
										: "Raw local observations only — no composite score and no causal ranking. Small samples stay flagged."}
									{data.totals.unattributedEvidence > 0
										? ` ${data.totals.unattributedEvidence} evidence item(s) lacked an attributable assistant turn.`
										: ""}
									{!data.coverage.complete
										? ` Coverage is partial (${data.coverage.skippedChats} skipped chats, ${data.coverage.skippedEvents} skipped events, ${data.coverage.timingErrors} timing read errors).`
										: ""}
									{data.totals.truncatedGroups > 0
										? ` ${data.totals.truncatedGroups} lower-volume group(s) hidden by the display limit.`
										: ""}
								</p>
								{data.groups.length > 0 && (
									<div className="mt-2 grid grid-cols-1 gap-2 lg:grid-cols-2">
										{data.groups.map((group, index) => (
											<GroupCard
												key={`${group.provider}\u0000${group.model}\u0000${group.role}\u0000${group.courseId ?? ""}`}
												group={group}
												index={index}
											/>
										))}
									</div>
								)}
								<ul className="m-0 mt-2 list-none p-0 text-xs text-ink-tertiary">
									{data.limitations.slice(0, 3).map((line) => (
										<li key={line}>{line}</li>
									))}
								</ul>
							</>
						)}
					</div>
				)}
			</div>
		</section>
	);
}
