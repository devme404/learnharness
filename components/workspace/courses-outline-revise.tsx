"use client";

import { AlertTriangleIcon, FileTextIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { StatusBadge } from "@/components/ui/status-badge";
import type { CoursesWorkspaceModel } from "@/components/workspace/use-courses-workspace";
import { OutlineImprovement } from "@/components/workspace/dtudy-outline-improvement";
import { OutlineVersionHistory } from "@/components/workspace/dtudy-outline-versions";
import { withOutlineContentGap } from "@/src/core";

/**
 * Shared preview for "append" and "replace" outline revisions. The preview is
 * built from the parsed text plus explicit retain choices; deletions are listed
 * by name and need a second confirmation before they are applied.
 */
export function CoursesOutlineRevise({ model }: { model: CoursesWorkspaceModel }) {
	const [generating, setGenerating] = useState(false);
	const [restoring, setRestoring] = useState(false);
	const {
		reviseOpen,
		reviseMode,
		reviseText,
		setReviseText,
		reviseRetainsCleared,
		reviseBaseline,
		revisionError,
		parsedRevision,
		reviseBusy,
		closeReviseOutline,
		revisionDraft,
		setRevisionRetain,
		applyRevision,
		selectedCourse,
		reviseChapters: selectedCourseChapters,
		courseSessions,
		refreshWorkspace,
		setNotice,
	} = model;

	if (!reviseOpen) return null;

	const hasDeletions = !revisionError && reviseMode === "replace" && revisionDraft.removed.length > 0;
	const renamedEntries = revisionDraft.entries.filter((entry) => {
		if (!entry.retainChapterId) return false;
		const original = selectedCourseChapters.find(
			(chapter) => chapter.chapterId === entry.retainChapterId,
		);
		return original ? original.title !== entry.title : false;
	});

	return (
		<div
			role="dialog"
			aria-modal="true"
			data-testid="course-revise-dialog"
			className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4"
		>
			<div className="mt-8 w-full max-w-3xl rounded-overlay border border-border-subtle bg-card p-5">
				<div className="flex items-start justify-between gap-3">
					<div>
						<h2 className="font-title text-lg tracking-tight text-foreground">
							{reviseMode === "append" ? "Append chapters" : "Revise the outline"}
						</h2>
						<p className="mt-1 text-xs text-muted-foreground">
							{reviseMode === "append"
								? "Parsed chapters are added after the current outline. Existing chapters keep their progress."
								: "Retained chapters keep progress, target dates, sources, concepts and prerequisites; only order, title, group and key points follow the new outline."}
						</p>
					</div>
					<Button
						type="button"
						size="icon-sm"
						variant="ghost"
						aria-label="Close preview"
						disabled={reviseBusy || restoring}
						onClick={closeReviseOutline}
					>
						<XIcon className="size-4" />
					</Button>
				</div>

				{reviseMode === "replace" && selectedCourse && (
					<>
						<OutlineImprovement key={selectedCourse.courseId} courseId={selectedCourse.courseId} baseline={reviseBaseline} sessions={courseSessions} busy={reviseBusy || restoring} candidate={reviseText} onCandidate={setReviseText} onGeneratingChange={setGenerating} />
						<OutlineVersionHistory key={`history:${selectedCourse.courseId}`} courseId={selectedCourse.courseId} disabled={reviseBusy || generating || restoring} onRestoringChange={setRestoring} onRestored={() => { closeReviseOutline(); setNotice("Restored the outline version."); void refreshWorkspace(true); }} />
					</>
				)}

				<label className="mt-4 block text-xs font-medium text-muted-foreground">
					{reviseMode === "replace" ? "Candidate outline" : "Outline text"}
					<textarea
						data-testid="course-revise-text"
						rows={10}
						value={reviseText}
						disabled={reviseBusy || generating || restoring}
						onChange={(event) => setReviseText(event.target.value)}
						placeholder={"## Module 1\n### 01 · Introduction\n- key point"}
						className="mt-1 w-full resize-y rounded-card border border-border-subtle bg-surface-canvas px-3 py-2 font-mono text-xs outline-none focus:border-[var(--lh-accent)]"
					/>
				</label>
				{revisionError && <p role="alert" data-testid="revision-parse-error" className="mt-2 text-xs text-danger-fg">{revisionError}</p>}
				{reviseRetainsCleared && (
					<p role="status" className="mt-2 text-xs text-muted-foreground">
						Manual chapter associations were cleared after editing the outline. Review the Keeps column again.
					</p>
				)}

				{!revisionError && <div className="mt-4 flex flex-wrap items-center gap-2 text-xs">
					<StatusBadge text={`${revisionDraft.entries.length} parsed`} />
					<StatusBadge text={`${revisionDraft.created} new`} color="var(--lh-accent)" />
					{reviseMode === "replace" && (
						<>
							<StatusBadge
								text={`${revisionDraft.retainedChapterIds.length} kept`}
								color="var(--lh-success)"
							/>
							<StatusBadge text={`${renamedEntries.length} renamed`} />
							<StatusBadge
								text={`${revisionDraft.removed.length} to delete`}
								color={hasDeletions ? "var(--lh-danger)" : undefined}
							/>
						</>
					)}
				</div>}

				{!revisionError && revisionDraft.entries.length > 0 && (
					<div className="mt-3 max-h-64 overflow-y-auto rounded-card border border-border-subtle">
						<table className="w-full text-left text-xs">
							<thead className="sticky top-0 bg-surface-elevated text-ink-tertiary">
								<tr>
									<th className="px-2 py-1.5 font-medium">#</th>
									<th className="px-2 py-1.5 font-medium">Chapter</th>
									{reviseMode === "replace" && (
										<th className="px-2 py-1.5 font-medium">Keeps</th>
									)}
								</tr>
							</thead>
							<tbody>
								{revisionDraft.entries.map((entry, index) => {
									const retained = entry.retainChapterId
										? selectedCourseChapters.find(
												(chapter) => chapter.chapterId === entry.retainChapterId,
											)
										: undefined;
									const changedGroup = retained && (retained.groupTitle ?? "") !== (entry.groupTitle ?? "");
									const changedPoints = retained && JSON.stringify(retained.keyPoints ?? []) !== JSON.stringify(entry.keyPoints);
									const moved = retained && selectedCourseChapters.indexOf(retained) !== index;
									const markedIdentity = parsedRevision.ok && Boolean(parsedRevision.entries[index]?.retainChapterId);
									const pendingPoints = retained ? withOutlineContentGap(retained, { ...retained, keyPoints: entry.keyPoints }).outlineUnmappedKeyPoints : undefined;
									return (
										<tr
											key={`${entry.title}-${index}`}
											className="border-t border-border-subtle"
											data-testid={`revision-row-${index}`}
										>
											<td className="px-2 py-1.5 tabular-nums text-ink-tertiary">
												{index + 1}
											</td>
											<td className="px-2 py-1.5">
												<div className="truncate text-ink-primary">{entry.title}</div>
												{entry.groupTitle && (
													<div className="truncate text-ink-tertiary">{entry.groupTitle}</div>
												)}
												{retained && retained.title !== entry.title && (
													<div className="truncate text-ink-tertiary">
														was “{retained.title}”
													</div>
												)}
												{(changedGroup || changedPoints || moved) && <div className="text-ink-secondary">{[moved && "Moved", changedGroup && "Module changed", changedPoints && "Key points changed"].filter(Boolean).join(" · ")}</div>}
												{Boolean(pendingPoints?.length) && <div className="text-warning-fg">{pendingPoints!.length} outline {pendingPoints!.length === 1 ? "point needs" : "points need"} concept extraction. Existing learning evidence is preserved.</div>}
												{(!retained || changedPoints) && entry.keyPoints.length > 0 && <details className="mt-1 text-ink-tertiary"><summary>Key points ({entry.keyPoints.length})</summary><ul className="ml-3 list-disc">{entry.keyPoints.map((point, i) => <li key={i}>{point}</li>)}</ul></details>}
											</td>
											{reviseMode === "replace" && (
												<td className="px-2 py-1.5">
													<Select
														aria-label={`Existing chapter for ${entry.title}`}
														data-testid={`revision-retain-${index}`}
														value={entry.retainChapterId ?? ""}
														disabled={reviseBusy || generating || restoring}
														onChange={(event) =>
															setRevisionRetain(index, event.target.value)
														}
														className="h-7 max-w-56 text-xs"
													>
														<option value="" disabled={markedIdentity}>Add as new</option>
														{selectedCourseChapters.map((chapter) => (
															<option
																key={chapter.chapterId}
																value={chapter.chapterId}
																disabled={revisionDraft.entries.some(
																	(other, otherIndex) =>
																		otherIndex !== index &&
																		other.retainChapterId === chapter.chapterId,
																)}
															>
																{chapter.title}
															</option>
														))}
													</Select>
												</td>
											)}
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
				)}

				{hasDeletions && (
					<div
						data-testid="revision-deletions"
						className="mt-3 rounded-card border border-danger-border bg-danger-subtle p-3 text-xs text-foreground"
					>
						<p className="flex items-center gap-1.5 font-medium">
							<AlertTriangleIcon className="size-3.5" />
							These chapters will be removed
						</p>
						<ul className="mt-1 list-disc pl-4">
							{revisionDraft.removed.map((chapter) => (
								<li key={chapter.chapterId}>{chapter.title}</li>
							))}
						</ul>
					</div>
				)}

				<div className="mt-4 flex flex-wrap items-center justify-between gap-2">
					<p className="text-xs text-ink-tertiary">
						<FileTextIcon className="mr-1 inline size-3" />
						{selectedCourse ? `Previewing against “${selectedCourse.title ?? selectedCourse.courseId}”.` : ""}
					</p>
					<div className="flex items-center gap-2">
						<Button
							type="button"
							size="sm"
							variant="ghost"
							disabled={reviseBusy || restoring}
							onClick={closeReviseOutline}
						>
							Cancel
						</Button>
						{hasDeletions ? (
							<Button
								type="button"
								size="sm"
								variant="destructive"
								data-testid="revision-apply-with-deletes"
								disabled={reviseBusy || generating || restoring || Boolean(revisionError) || revisionDraft.entries.length === 0}
								onClick={() => void applyRevision()}
							>
								{reviseBusy
									? "Applying…"
									: `Delete ${revisionDraft.removed.length} and apply`}
							</Button>
						) : (
							<Button
								type="button"
								size="sm"
								data-testid="revision-apply"
								disabled={reviseBusy || generating || restoring || Boolean(revisionError) || revisionDraft.entries.length === 0}
								onClick={() => void applyRevision()}
							>
								{reviseBusy ? "Applying…" : reviseMode === "append" ? "Append" : "Apply revision"}
							</Button>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
