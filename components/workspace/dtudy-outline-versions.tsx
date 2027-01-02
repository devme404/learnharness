"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, HistoryIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import {
	compareCourseOutlines,
	outlineSnapshotKey,
	type CourseOutlineDifference,
	type CourseOutlineSnapshot,
	type OutlineRestorePreview,
	type OutlineVersionList,
} from "@/src/core";

function Difference({ before, after, diff }: { before: CourseOutlineSnapshot; after: CourseOutlineSnapshot; diff: CourseOutlineDifference }) {
	const hasChanges = diff.titleChanged || diff.goalChanged || diff.added.length || diff.removed.length || diff.changed.length;
	return (
		<div className="space-y-2 text-xs">
			<p className="font-medium">{diff.added.length} added · {diff.removed.length} removed · {diff.changed.length} changed</p>
			{!hasChanges && <p className="text-muted-foreground">These outlines have the same content.</p>}
			{diff.titleChanged && <p>Course title: {before.title ?? before.courseId} → {after.title ?? after.courseId}</p>}
			{diff.goalChanged && <p>Course goal: {before.goal ?? "Not set"} → {after.goal ?? "Not set"}</p>}
			{diff.added.length > 0 && <div><p className="font-medium text-success-fg">Added chapters</p><ul className="ml-4 list-disc">{diff.added.map((chapter) => <li key={chapter.chapterId}>{chapter.title}{chapter.groupTitle ? ` · ${chapter.groupTitle}` : ""}{chapter.keyPoints.length > 0 && <ul className="ml-4 list-disc text-muted-foreground">{chapter.keyPoints.map((point, index) => <li key={index}>{point}</li>)}</ul>}</li>)}</ul></div>}
			{diff.removed.length > 0 && <div><p className="font-medium text-danger-fg">Removed chapters</p><ul className="ml-4 list-disc">{diff.removed.map((chapter) => <li key={chapter.chapterId}>{chapter.title}{chapter.groupTitle ? ` · ${chapter.groupTitle}` : ""}</li>)}</ul></div>}
			{diff.changed.length > 0 && <div><p className="font-medium">Changed chapters</p><ul className="space-y-2">{diff.changed.map((change) => (
				<li key={change.chapterId} className="rounded-control border border-border-subtle p-2">
					<p className="font-medium">{change.before.title}{change.before.title !== change.after.title ? ` → ${change.after.title}` : ""}</p>
					{change.changes.includes("module") && <p>Module: {change.before.groupTitle ?? "Ungrouped"} → {change.after.groupTitle ?? "Ungrouped"}</p>}
					{change.changes.includes("order") && <p>Position: {change.before.order} → {change.after.order}</p>}
					{change.addedKeyPoints.length > 0 && <ul className="ml-4 list-disc text-success-fg">{change.addedKeyPoints.map((point, index) => <li key={index}>Added: {point}</li>)}</ul>}
					{change.removedKeyPoints.length > 0 && <ul className="ml-4 list-disc text-danger-fg">{change.removedKeyPoints.map((point, index) => <li key={index}>Removed: {point}</li>)}</ul>}
					{change.changes.includes("keyPoints") && change.addedKeyPoints.length === 0 && change.removedKeyPoints.length === 0 && <p>Key point order or formatting changed.</p>}
				</li>
			))}</ul></div>}
		</div>
	);
}

export function OutlineVersionHistory({ courseId, disabled, onRestoringChange, onRestored }: {
	courseId: string;
	disabled: boolean;
	onRestoringChange: (busy: boolean) => void;
	onRestored: () => void;
}) {
	const [open, setOpen] = useState(false);
	const [list, setList] = useState<OutlineVersionList | null>(null);
	const [from, setFrom] = useState("current");
	const [to, setTo] = useState("current");
	const [preview, setPreview] = useState<OutlineRestorePreview | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const controllerRef = useRef<AbortController | null>(null);
	useEffect(() => () => { controllerRef.current?.abort(); onRestoringChange(false); }, [onRestoringChange]);

	async function load() {
		controllerRef.current?.abort();
		const controller = new AbortController();
		controllerRef.current = controller;
		setBusy(true);
		setError("");
		setPreview(null);
		try {
			const response = await fetch(`/api/curriculum/outline-versions?courseId=${encodeURIComponent(courseId)}`, { cache: "no-store", signal: controller.signal });
			const result = await response.json() as OutlineVersionList & { error?: string };
			if (!response.ok || !Array.isArray(result.versions) || !result.current) throw new Error(result.error ?? "Could not load outline versions.");
			if (controller.signal.aborted) return;
			setList(result);
			setFrom(result.versions.find((version) => outlineSnapshotKey(version) !== outlineSnapshotKey(result.current))?.versionId ?? result.versions[0]?.versionId ?? "current");
			setTo("current");
		} catch (err) {
			if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Could not load outline versions.");
		} finally { if (!controller.signal.aborted) setBusy(false); }
	}

	async function requestRestore(apply: boolean) {
		if (from === "current" || busy || disabled || (apply && !preview)) return;
		const controller = new AbortController();
		controllerRef.current = controller;
		setBusy(true);
		setError("");
		if (apply) onRestoringChange(true);
		else setPreview(null);
		try {
			const response = await fetch("/api/curriculum/outline-versions", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: apply ? "restore" : "preview", courseId, versionId: from, ...(apply ? { previewToken: preview!.previewToken } : {}) }),
				signal: controller.signal,
			});
			const result = await response.json() as OutlineRestorePreview & { error?: string };
			if (!response.ok || result.versionId !== from || !result.previewToken) throw new Error(result.error ?? "Could not restore the outline.");
			if (!controller.signal.aborted) {
				if (apply) onRestored();
				else setPreview(result);
			}
		} catch (err) {
			if (!controller.signal.aborted) {
				setError(err instanceof Error ? err.message : "Could not restore the outline.");
				setPreview(null);
			}
		} finally {
			if (!controller.signal.aborted) { setBusy(false); if (apply) onRestoringChange(false); }
		}
	}

	const previous = from === "current" ? list?.current : list?.versions.find((version) => version.versionId === from);
	const following = to === "current" ? list?.current : list?.versions.find((version) => version.versionId === to);
	const difference = previous && following ? compareCourseOutlines(previous, following) : null;
	const refreshDisabled = busy || disabled;
	const options = list?.versions.map((version, index) => ({ id: version.versionId, label: `Version ${list.versions.length - index} · ${new Date(version.createdAt).toLocaleString()} · ${version.kind === "restore" ? "Restored" : version.kind === "initial" ? "Initial" : "Revision"}` })) ?? [];

	return (
		<section className="mt-3 rounded-card border border-border-subtle bg-surface-elevated p-3" data-testid="outline-versions">
			<button type="button" className="flex w-full items-center gap-2 text-left text-sm font-medium" aria-expanded={open} disabled={refreshDisabled} data-testid="outline-versions-toggle" onClick={() => { setOpen(!open); if (!open) void load(); }}>
				{open ? <ChevronDownIcon className="size-4" /> : <ChevronRightIcon className="size-4" />}<HistoryIcon className="size-4" />Outline versions
			</button>
			{open && <div className="mt-3 space-y-3">
				{error && <p role="alert" className="text-xs text-danger-fg">{error}</p>}
				{busy && <p role="status" className="text-xs text-muted-foreground">Working…</p>}
				{list && list.versions.length === 0 && <p className="text-xs text-muted-foreground">No saved revisions yet. The current outline will be recorded when it is first revised.</p>}
				{list && list.versions.length > 0 && <>
					<p className="text-xs text-muted-foreground">Outline changes are saved locally. Restore previews keep chapters that contain later learning or active references.</p>
					<div className="flex flex-wrap gap-2 text-xs">
						<label className="flex flex-col gap-1">From<Select data-testid="outline-version-from" value={from} disabled={refreshDisabled} onChange={(event) => { setFrom(event.target.value); setPreview(null); }}><option value="current">Current outline</option>{options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}</Select></label>
						<label className="flex flex-col gap-1">To<Select data-testid="outline-version-to" value={to} disabled={refreshDisabled} onChange={(event) => setTo(event.target.value)}><option value="current">Current outline</option>{options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}</Select></label>
					</div>
					{previous && following && difference && <div data-testid="outline-version-comparison" className="max-h-60 overflow-y-auto rounded-control border border-border-subtle p-2"><Difference before={previous} after={following} diff={difference} /></div>}
					<div className="flex flex-wrap gap-2"><Button type="button" size="xs" variant="outline" disabled={refreshDisabled || from === "current"} data-testid="outline-restore-preview" onClick={() => void requestRestore(false)}>Preview restore of selected version</Button><Button type="button" size="xs" variant="ghost" disabled={refreshDisabled} onClick={() => void load()}>Refresh versions</Button></div>
					{preview && <div data-testid="outline-restore-plan" className="space-y-2 rounded-control border border-border-subtle p-3 text-xs">
						<p className="font-medium">Restore preview against the current outline</p>
						<Difference before={preview.before} after={preview.after} diff={preview.difference} />
						{preview.protectedChapters.length > 0 && <div><p className="font-medium">Later chapters preserved</p><ul className="ml-4 list-disc">{preview.protectedChapters.map((chapter) => <li key={chapter.chapterId}>{chapter.title}</li>)}</ul></div>}
						{preview.revivedChapterIds.length > 0 && <p>{preview.revivedChapterIds.length} historical chapter {preview.revivedChapterIds.length === 1 ? "identity" : "identities"} will be restored.</p>}
						{preview.pendingContent.length > 0 && <div className="text-warning-fg"><p className="font-medium">Outline points still needing concept extraction</p><ul className="ml-4 list-disc">{preview.pendingContent.map((chapter) => <li key={chapter.chapterId}>{chapter.title}: {chapter.keyPoints.join(", ")}</li>)}</ul></div>}
						<p className="text-muted-foreground">Restore applies this reviewed plan and closes the candidate editor. Existing learning records and knowledge evidence are preserved.</p>
						<Button type="button" size="sm" variant={preview.difference.removed.length ? "destructive" : "default"} disabled={refreshDisabled || outlineSnapshotKey(preview.before) === outlineSnapshotKey(preview.after)} data-testid="outline-restore-confirm" onClick={() => void requestRestore(true)}>{preview.difference.removed.length ? `Remove ${preview.difference.removed.length} unstudied ${preview.difference.removed.length === 1 ? "chapter" : "chapters"} and restore` : "Confirm restore"}</Button>
					</div>}
				</>}
			</div>}
		</section>
	);
}
