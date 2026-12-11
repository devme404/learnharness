"use client";

import { useEffect, useState } from "react";
import {
	AlertTriangleIcon,
	BookOpenIcon,
	CheckCircle2Icon,
	ChevronDownIcon,
	ChevronRightIcon,
	MessageSquareIcon,
	XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { useOptionalInteractionLayers } from "@/components/interaction-layers";
import { cn } from "@/lib/utils";

export interface ReadingSummaryDrawerProps {
	open: boolean;
	onClose: () => void;
	chatId?: string;
	defaultNodeIds?: string[];
	defaultCourseId?: string;
}

export interface ReadingSummaryEvaluation {
	mode: "llm" | "deterministic";
	coveredPoints: string[];
	missedPoints: string[];
	followUpPrompt: string | null;
}

export interface ReadingSummarySubmissionResult {
	ok: true;
	recordedEvents: number;
	nodeIds: string[];
	chapterId?: string;
	courseId?: string;
	summaryLength: number;
	recordedAt: string;
	evaluation?: ReadingSummaryEvaluation;
}

export type ReadingSummarySubmitResult = ReadingSummarySubmissionResult;

const CONFIDENCE_LEVELS = [1, 2, 3, 4, 5] as const;

function parseCommaList(raw: string): string[] {
	return raw
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
}

export interface ReadingSummaryFormProps {
	chatId?: string;
	defaultNodeIds?: string[];
	defaultCourseId?: string;
	/** Tuck raw `nodeIds` and `chapterId` inside an expandable `"Advanced / Telemetry"` disclosure. */
	collapsibleAdvanced?: boolean;
	/** Optional close callback for drawer hosts that render a footer Close button. */
	onClose?: () => void;
	className?: string;
}

/**
 * Reusable section-end recall summary form (`POST /api/reading/summarize`),
 * shared between `ReadingSummaryDrawer` and `SessionStudioPanel`.
 */
export function ReadingSummaryForm({
	chatId,
	defaultNodeIds,
	defaultCourseId,
	collapsibleAdvanced = false,
	onClose,
	className,
}: ReadingSummaryFormProps) {
	const [summaryText, setSummaryText] = useState("");
	const [keyPointsRaw, setKeyPointsRaw] = useState("");
	const [nodeIdsRaw, setNodeIdsRaw] = useState(() =>
		defaultNodeIds && defaultNodeIds.length > 0 ? defaultNodeIds.join(", ") : "",
	);
	const [nodeIdsEdited, setNodeIdsEdited] = useState(false);
	const [chapterId, setChapterId] = useState("");
	const [advancedOpen, setAdvancedOpen] = useState(!collapsibleAdvanced);
	const [confidenceLevel, setConfidenceLevel] = useState<number | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [result, setResult] = useState<ReadingSummarySubmissionResult | null>(null);

	const defaultNodeIdsKey = defaultNodeIds?.join(",") ?? "";

	useEffect(() => {
		if (nodeIdsEdited) return;
		if (defaultNodeIds && defaultNodeIds.length > 0) {
			setNodeIdsRaw(defaultNodeIds.join(", "));
		}
	}, [defaultNodeIdsKey, defaultNodeIds, nodeIdsEdited]);

	const trimmedSummary = summaryText.trim();
	const parsedNodeIds = parseCommaList(nodeIdsRaw);
	const parsedKeyPoints = parseCommaList(keyPointsRaw);
	const wordCount = trimmedSummary ? trimmedSummary.split(/\s+/).length : 0;

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!trimmedSummary || submitting) return;

		setSubmitting(true);
		setError(null);

		try {
			const payloadBody: Record<string, unknown> = {
				summaryText: trimmedSummary,
				...(chatId ? { chatId } : {}),
				...(defaultCourseId ? { courseId: defaultCourseId } : {}),
				...(parsedNodeIds.length > 0 ? { nodeIds: parsedNodeIds } : {}),
				...(chapterId.trim() ? { chapterId: chapterId.trim() } : {}),
				...(parsedKeyPoints.length > 0 ? { keyPoints: parsedKeyPoints } : {}),
				...(confidenceLevel !== null ? { confidence: (confidenceLevel - 1) / 4 } : {}),
			};

			const res = await fetch("/api/reading/summarize", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payloadBody),
			});
			const data = (await res.json().catch(() => ({}))) as Partial<ReadingSummarySubmissionResult> & {
				error?: string;
			};
			if (!res.ok) {
				throw new Error(data.error || `Failed to submit reading summary (${res.status})`);
			}

			const rawEval = data.evaluation;
			const evaluation: ReadingSummaryEvaluation | undefined =
				rawEval && typeof rawEval === "object"
					? {
							mode: rawEval.mode === "llm" ? "llm" : "deterministic",
							coveredPoints: Array.isArray(rawEval.coveredPoints)
								? rawEval.coveredPoints.filter((p): p is string => typeof p === "string")
								: [],
							missedPoints: Array.isArray(rawEval.missedPoints)
								? rawEval.missedPoints.filter((p): p is string => typeof p === "string")
								: [],
							followUpPrompt:
								typeof rawEval.followUpPrompt === "string" && rawEval.followUpPrompt.trim()
									? rawEval.followUpPrompt
									: null,
						}
					: undefined;

			setResult({
				ok: true,
				recordedEvents: typeof data.recordedEvents === "number" ? data.recordedEvents : 0,
				nodeIds: Array.isArray(data.nodeIds) ? data.nodeIds : parsedNodeIds,
				...(typeof data.chapterId === "string" ? { chapterId: data.chapterId } : {}),
				...(typeof data.courseId === "string" ? { courseId: data.courseId } : {}),
				summaryLength:
					typeof data.summaryLength === "number" ? data.summaryLength : trimmedSummary.length,
				recordedAt:
					typeof data.recordedAt === "string" ? data.recordedAt : new Date().toISOString(),
				...(evaluation ? { evaluation } : {}),
			});
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to submit reading summary");
		} finally {
			setSubmitting(false);
		}
	};

	const handleResetForNext = () => {
		setSummaryText("");
		setKeyPointsRaw("");
		setConfidenceLevel(null);
		setResult(null);
		setError(null);
	};

	const telemetryFields = (
		<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
			<div>
				<label
					htmlFor="reading-summary-nodeids"
					className="mb-1 block font-ui text-xs font-medium uppercase tracking-wide text-muted-foreground"
				>
					Target Node IDs
				</label>
				<input
					id="reading-summary-nodeids"
					type="text"
					data-testid="reading-summary-nodeids-input"
					value={nodeIdsRaw}
					disabled={submitting}
					onChange={(e) => {
						setNodeIdsEdited(true);
						setNodeIdsRaw(e.target.value);
					}}
					placeholder="n_abc123, n_def456"
					className="w-full rounded-card border border-border/75 bg-background px-3 py-1.5 font-mono text-xs text-foreground outline-none transition-colors focus:border-primary disabled:opacity-60"
				/>
			</div>
			<div>
				<label
					htmlFor="reading-summary-chapter"
					className="mb-1 block font-ui text-xs font-medium uppercase tracking-wide text-muted-foreground"
				>
					Chapter ID (optional)
				</label>
				<input
					id="reading-summary-chapter"
					type="text"
					data-testid="reading-summary-chapter-input"
					value={chapterId}
					disabled={submitting}
					onChange={(e) => setChapterId(e.target.value)}
					placeholder="ch_..."
					className="w-full rounded-card border border-border/75 bg-background px-3 py-1.5 font-mono text-xs text-foreground outline-none transition-colors focus:border-primary disabled:opacity-60"
				/>
			</div>
		</div>
	);

	return (
		<form onSubmit={(e) => void handleSubmit(e)} className={cn("flex flex-1 flex-col overflow-y-auto p-4", className)}>
			<div className="flex flex-1 flex-col gap-3.5">
				<div>
					<div className="mb-1.5 flex items-center justify-between gap-2">
						<label
							htmlFor="reading-summary-prose"
							className="font-ui text-xs font-medium uppercase tracking-wide text-muted-foreground"
						>
							Concise Recall Summary
						</label>
						<span className="font-mono text-xs tabular-nums text-muted-foreground">
							{wordCount} word{wordCount === 1 ? "" : "s"}
						</span>
					</div>
					<textarea
						id="reading-summary-prose"
						data-testid="reading-summary-input"
						rows={5}
						value={summaryText}
						disabled={submitting}
						onChange={(e) => setSummaryText(e.target.value)}
						placeholder="Without peeking at notes, recall the core mechanism, invariant, or conclusion in 2–4 concise sentences (30–60s)…"
						className="w-full resize-y rounded-card border border-border/75 bg-background px-3 py-2 text-sm text-foreground outline-none transition-colors focus:border-primary disabled:opacity-60"
					/>
				</div>

				<div>
					<label
						htmlFor="reading-summary-keypoints"
						className="mb-1.5 block font-ui text-xs font-medium uppercase tracking-wide text-muted-foreground"
					>
						Key Points (optional, comma-separated)
					</label>
					<input
						id="reading-summary-keypoints"
						type="text"
						data-testid="reading-summary-keypoints-input"
						value={keyPointsRaw}
						disabled={submitting}
						onChange={(e) => setKeyPointsRaw(e.target.value)}
						placeholder="e.g. invariant, boundary case, time complexity"
						className="w-full rounded-card border border-border/75 bg-background px-3 py-2 text-sm text-foreground outline-none transition-colors focus:border-primary disabled:opacity-60"
					/>
				</div>

				<div>
					<span className="mb-1.5 block font-ui text-xs font-medium uppercase tracking-wide text-muted-foreground">
						Recall Confidence (optional, 1–5)
					</span>
					<div className="flex items-center gap-1.5" role="group" aria-label="Confidence 1 to 5">
						{CONFIDENCE_LEVELS.map((level) => {
							const selected = confidenceLevel === level;
							return (
								<button
									key={level}
									type="button"
									disabled={submitting}
									data-testid={`reading-summary-confidence-${level}`}
									aria-pressed={selected}
									onClick={() =>
										setConfidenceLevel((prev) => (prev === level ? null : level))
									}
									className={cn(
										"size-8 cursor-pointer rounded-control border font-mono text-xs tabular-nums transition-colors disabled:opacity-60",
										selected
											? "border-primary bg-primary/15 font-semibold text-foreground"
											: "border-border/75 bg-background text-muted-foreground hover:border-primary/50 hover:text-foreground",
									)}
								>
									{level}
								</button>
							);
						})}
					</div>
				</div>

				{collapsibleAdvanced ? (
					<div className="rounded-card border border-border/70 bg-background/40">
						<button
							type="button"
							aria-expanded={advancedOpen}
							data-testid="reading-summary-advanced-toggle"
							onClick={() => setAdvancedOpen((prev) => !prev)}
							className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left font-ui text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
						>
							<span className="flex items-center gap-1.5">
								{advancedOpen ? (
									<ChevronDownIcon className="size-3.5" aria-hidden />
								) : (
									<ChevronRightIcon className="size-3.5" aria-hidden />
								)}
								<span>Advanced / Telemetry</span>
							</span>
							<span className="font-mono text-xs tabular-nums text-muted-foreground/80">
								{parsedNodeIds.length > 0
									? `${parsedNodeIds.length} node${parsedNodeIds.length === 1 ? "" : "s"} linked`
									: "Auto-linked"}
							</span>
						</button>
						<div className={cn("border-t border-border/60 p-3", !advancedOpen && "hidden")}>
							{telemetryFields}
						</div>
					</div>
				) : (
					telemetryFields
				)}

				{error && (
					<p
						role="alert"
						data-testid="reading-summary-error"
						className="rounded-card border border-error/40 bg-error/10 px-3 py-2 text-xs text-error"
					>
						{error}
					</p>
				)}

				{result && (
					<div
						data-testid="reading-summary-feedback"
						className="rounded-card border border-success/40 bg-success/10 p-3 text-xs text-foreground"
					>
						<div className="mb-1.5 flex items-center justify-between gap-2">
							<div className="flex items-center gap-1.5 font-ui font-medium">
								<CheckCircle2Icon className="size-4 text-success" aria-hidden />
								<span>Summary Recorded</span>
							</div>
							<StatusBadge
								text={`${result.recordedEvents} event${result.recordedEvents === 1 ? "" : "s"}`}
								color="var(--lh-success)"
							/>
						</div>
						<dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-muted-foreground">
							<div>
								<dt className="inline">Nodes: </dt>
								<dd className="inline font-mono text-foreground">
									{result.nodeIds.length > 0 ? result.nodeIds.join(", ") : "—"}
								</dd>
							</div>
							<div>
								<dt className="inline">Length: </dt>
								<dd className="inline font-mono tabular-nums text-foreground">
									{result.summaryLength} chars
								</dd>
							</div>
							{result.chapterId && (
								<div>
									<dt className="inline">Chapter: </dt>
									<dd className="inline font-mono text-foreground">{result.chapterId}</dd>
								</div>
							)}
							{result.courseId && (
								<div>
									<dt className="inline">Course: </dt>
									<dd className="inline font-mono text-foreground">{result.courseId}</dd>
								</div>
							)}
						</dl>
						{result.evaluation && (
							<div
								data-testid="reading-summary-evaluation"
								className="mt-3 flex flex-col gap-2.5 border-t border-border/70 pt-3"
							>
								<div
									data-testid="reading-summary-evaluation-mode"
									className="flex items-center justify-between gap-2"
								>
									<span className="font-ui text-xs font-medium uppercase tracking-wide text-muted-foreground">
										Recall Evaluation
									</span>
									<StatusBadge
										text={
											result.evaluation.mode === "llm"
												? "LLM Evaluation"
												: "Deterministic Check"
										}
										color={
											result.evaluation.mode === "llm" ? "var(--lh-accent)" : undefined
										}
									/>
								</div>

								{result.evaluation.coveredPoints.length > 0 && (
									<div
										data-testid="reading-summary-covered-points"
										className="rounded-card border border-success/30 bg-card/75 p-2.5"
									>
										<div className="mb-1 font-ui text-xs font-semibold uppercase tracking-wide text-success">
											Covered Points
										</div>
										<ul className="flex flex-col gap-1">
											{result.evaluation.coveredPoints.map((point, idx) => (
												<li key={idx} className="flex items-start gap-1.5 text-foreground">
													<CheckCircle2Icon
														className="mt-0.5 size-3.5 shrink-0 text-success"
														aria-hidden
													/>
													<span>{point}</span>
												</li>
											))}
										</ul>
									</div>
								)}

								{result.evaluation.missedPoints.length > 0 && (
									<div
										data-testid="reading-summary-missed-points"
										className="rounded-card border border-warning/40 bg-warning/10 p-2.5"
									>
										<div className="mb-1 font-ui text-xs font-semibold uppercase tracking-wide text-warning">
											Missed Points
										</div>
										<ul className="flex flex-col gap-1">
											{result.evaluation.missedPoints.map((point, idx) => (
												<li key={idx} className="flex items-start gap-1.5 text-foreground">
													<AlertTriangleIcon
														className="mt-0.5 size-3.5 shrink-0 text-warning"
														aria-hidden
													/>
													<span>{point}</span>
												</li>
											))}
										</ul>
									</div>
								)}

								{result.evaluation.followUpPrompt !== null && (
									<div
										data-testid="reading-summary-followup-prompt"
										className="rounded-card border border-border/75 bg-card p-2.5"
									>
										<div className="mb-1 flex items-center gap-1.5 font-ui text-xs font-semibold uppercase tracking-wide text-primary">
											<MessageSquareIcon className="size-3.5 shrink-0" aria-hidden />
											<span>Follow-Up Check</span>
										</div>
										<p className="text-foreground">{result.evaluation.followUpPrompt}</p>
									</div>
								)}
							</div>
						)}
						<div className="mt-2 flex justify-end">
							<Button
								type="button"
								variant="outline"
								size="xs"
								onClick={handleResetForNext}
							>
								Write Another
							</Button>
						</div>
					</div>
				)}
			</div>

			<div className="mt-4 flex items-center justify-end gap-2 border-t border-border/70 pt-3">
				{onClose && (
					<Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={submitting}>
						Close
					</Button>
				)}
				<Button
					type="submit"
					size="sm"
					data-testid="reading-summary-submit-btn"
					disabled={submitting || !trimmedSummary}
				>
					{submitting ? "Recording…" : "Record Summary"}
				</Button>
			</div>
		</form>
	);
}

/**
 * Reading Summary Drawer: captures a concise 30–60s recall summary,
 * optional comma-separated key points, and optional 1–5 confidence rating,
 * then posts to `POST /api/reading/summarize` to record `section_summary`
 * epistemic events.
 */
export function ReadingSummaryDrawer({
	open,
	onClose,
	chatId,
	defaultNodeIds,
	defaultCourseId,
}: ReadingSummaryDrawerProps) {
	const controller = useOptionalInteractionLayers();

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

	return (
		<div className="fixed inset-0 z-50 flex justify-end">
			<div
				aria-hidden="true"
				data-testid="reading-summary-backdrop"
				onClick={onClose}
				className="fixed inset-0 bg-background/60 backdrop-blur-xs"
			/>
			<aside
				role="dialog"
				aria-modal="true"
				aria-label="Reading Summary"
				data-testid="reading-summary-drawer"
				className="relative z-10 flex h-full w-full max-w-lg flex-col border-l border-border/75 bg-card text-card-foreground shadow-[var(--shadow-popover)]"
			>
				<div className="flex items-center justify-between border-b border-border/75 px-4 py-3">
					<div className="flex items-center gap-2">
						<BookOpenIcon className="size-4 text-primary" aria-hidden />
						<h2 className="font-ui text-sm font-semibold">Reading Summary</h2>
						<StatusBadge text="30–60s Recall" />
					</div>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label="Close reading summary drawer"
						data-testid="reading-summary-close-btn"
						onClick={onClose}
					>
						<XIcon className="size-4" />
					</Button>
				</div>

				<ReadingSummaryForm
					chatId={chatId}
					defaultNodeIds={defaultNodeIds}
					defaultCourseId={defaultCourseId}
					onClose={onClose}
				/>
			</aside>
		</div>
	);
}
