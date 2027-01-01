"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, CopyIcon, EyeIcon, SparklesIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { copyText } from "@/components/harness/syllabus-prompt-helper";
import {
	OUTLINE_HISTORY_EXCERPT_LENGTH,
	OUTLINE_HISTORY_LIMIT,
	OUTLINE_MATERIAL_EXCERPT_LENGTH,
	OUTLINE_MATERIAL_LIMIT,
	type ChatListItem,
	type MaterialItem,
	type MaterialList,
	type OutlineImprovementContext,
	type OutlineImprovementRequest,
	type OutlineGenerationResult,
} from "@/src/core";

function materialKey(item: MaterialItem): string { return `${item.kind}:${item.id}`; }

export function OutlineImprovement({ courseId, baseline, sessions, busy: revisionBusy, candidate, onCandidate, onGeneratingChange }: {
	courseId: string;
	baseline: string | null;
	sessions: readonly ChatListItem[];
	busy: boolean;
	candidate: string;
	onCandidate: (text: string) => void;
	onGeneratingChange: (busy: boolean) => void;
}) {
	const [open, setOpen] = useState(false);
	const [intent, setIntent] = useState("");
	const [showHistory, setShowHistory] = useState(false);
	const [showMaterials, setShowMaterials] = useState(false);
	const [sessionIds, setSessionIds] = useState<string[]>([]);
	const [materials, setMaterials] = useState<MaterialItem[] | null>(null);
	const [selectedMaterials, setSelectedMaterials] = useState<MaterialItem[]>([]);
	const [nextOffsets, setNextOffsets] = useState({ local: null as number | null, insights: null as number | null });
	const [moreCanvas, setMoreCanvas] = useState(false);
	const [materialBusy, setMaterialBusy] = useState(false);
	const [materialError, setMaterialError] = useState("");
	const [preview, setPreview] = useState<{ key: string; context: OutlineImprovementContext } | null>(null);
	const [previewBusy, setPreviewBusy] = useState(false);
	const [generating, setGenerating] = useState(false);
	const [suggested, setSuggested] = useState(false);
	const [error, setError] = useState("");
	const [copyStatus, setCopyStatus] = useState("");
	const previewController = useRef<AbortController | null>(null);
	const materialController = useRef<AbortController | null>(null);
	const generationController = useRef<AbortController | null>(null);
	useEffect(() => () => { previewController.current?.abort(); materialController.current?.abort(); generationController.current?.abort(); onGeneratingChange(false); }, [onGeneratingChange]);

	const request: OutlineImprovementRequest = {
		courseId,
		baseline: baseline ?? "",
		intent: intent.trim(),
		materials: selectedMaterials.map((item) => ({ kind: item.kind, sourceId: item.id })),
		sessionIds,
	};
	const key = JSON.stringify(request);
	const currentPreview = preview?.key === key ? preview.context.text : null;
	const disabled = revisionBusy || previewBusy || generating;

	async function loadMaterials(more = false) {
		materialController.current?.abort();
		const controller = new AbortController();
		materialController.current = controller;
		setMaterialBusy(true);
		setMaterialError("");
		try {
			const params = new URLSearchParams();
			if (more && nextOffsets.local !== null) params.set("localOffset", String(nextOffsets.local));
			if (more && nextOffsets.insights !== null) params.set("insightOffset", String(nextOffsets.insights));
			const response = await fetch(`/api/materials/${encodeURIComponent(courseId)}?${params}`, { cache: "no-store", signal: controller.signal });
			if (!response.ok) throw new Error("Could not load course materials.");
			const list = await response.json() as MaterialList;
			if (controller.signal.aborted) return;
			const items = [
				...list.personalSystem.items,
				...list.personalSystem.mineru,
				...(!more || nextOffsets.insights !== null ? list.insights.items : []),
				...(!more || nextOffsets.local !== null ? list.local.items : []),
			];
			setMaterials((previous) => [...new Map([...(more ? previous ?? [] : []), ...items].map((item) => [materialKey(item), item])).values()]);
			setNextOffsets({
				local: more && nextOffsets.local === null ? null : list.local.nextOffset,
				insights: more && nextOffsets.insights === null ? null : list.insights.nextOffset,
			});
			setMoreCanvas(list.personalSystem.truncated);
		} catch (err) {
			if (!controller.signal.aborted) setMaterialError(err instanceof Error ? err.message : "Could not load course materials.");
		} finally {
			if (!controller.signal.aborted) setMaterialBusy(false);
		}
	}

	async function previewContext() {
		if (!baseline || !intent.trim() || disabled) return;
		previewController.current?.abort();
		const controller = new AbortController();
		previewController.current = controller;
		setPreviewBusy(true);
		setError("");
		setCopyStatus("");
		setPreview(null);
		try {
			const response = await fetch("/api/curriculum/improve-outline/context", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(request),
				signal: controller.signal,
			});
			const result = await response.json() as Partial<OutlineImprovementContext> & { error?: string };
			if (!response.ok || typeof result.text !== "string" || result.baseline !== baseline) throw new Error(result.error ?? "Could not preview the outline context.");
			if (!controller.signal.aborted) setPreview({ key, context: { text: result.text, baseline: result.baseline } });
		} catch (err) {
			if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Could not preview the outline context.");
		} finally {
			if (!controller.signal.aborted) setPreviewBusy(false);
		}
	}

	async function generateCandidate() {
		if (!currentPreview || !baseline || disabled) return;
		const controller = new AbortController();
		generationController.current = controller;
		setGenerating(true);
		onGeneratingChange(true);
		setError("");
		try {
			const response = await fetch("/api/curriculum/improve-outline/generate", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ ...request, previewText: currentPreview, candidate }),
				signal: controller.signal,
			});
			const result = await response.json() as Partial<OutlineGenerationResult> & { error?: string };
			if (!response.ok || typeof result.candidate !== "string" || result.baseline !== baseline) throw new Error(result.error ?? "Could not improve the outline.");
			if (!controller.signal.aborted) {
				onCandidate(result.candidate);
				setSuggested(true);
			}
		} catch (err) {
			if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Could not improve the outline.");
		} finally {
			if (!controller.signal.aborted) {
				setGenerating(false);
				onGeneratingChange(false);
			}
		}
	}

	function cancelGeneration() {
		generationController.current?.abort();
		setGenerating(false);
		onGeneratingChange(false);
	}

	return (
		<section className="mt-4 rounded-card border border-border-subtle bg-surface-elevated p-3" data-testid="improve-outline">
			<button type="button" className="flex w-full items-center gap-2 text-left text-sm font-medium" aria-expanded={open} data-testid="improve-outline-toggle" onClick={() => setOpen(!open)}>
				{open ? <ChevronDownIcon className="size-4" /> : <ChevronRightIcon className="size-4" />}
				Improve Outline
			</button>
			{open && (
				<div className="mt-3 flex flex-col gap-3">
					<p className="text-xs text-muted-foreground">Preview the context, then use your configured Strong model or copy it to an external AI. The course goal, full outline, progress and weak concepts are included by default.</p>
					<label className="block text-xs font-medium text-muted-foreground">
						Improvement intent
						<textarea rows={3} value={intent} disabled={disabled} data-testid="improve-outline-intent" onChange={(event) => { setIntent(event.target.value); setCopyStatus(""); }} placeholder="e.g. Merge overlapping chapters and focus on exam gaps" className="mt-1 w-full resize-y rounded-card border border-border-subtle bg-surface-canvas px-3 py-2 text-sm outline-none focus:border-[var(--lh-accent)]" />
					</label>
					<div className="flex flex-wrap items-center gap-2">
						<Button type="button" size="xs" variant="outline" disabled={disabled || materialBusy} data-testid="improve-outline-materials" aria-expanded={showMaterials} onClick={() => { setShowMaterials(!showMaterials); if (!showMaterials && !materials) void loadMaterials(); }}>{materialBusy ? "Loading…" : `Choose materials (${selectedMaterials.length})`}</Button>
						<Button type="button" size="xs" variant="outline" disabled={disabled} data-testid="improve-outline-history" aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)}>Recent sessions ({sessionIds.length})</Button>
					</div>
					{materialError && <p role="alert" className="text-xs text-danger-fg">{materialError}</p>}
					{showMaterials && materials && (
						<div className="rounded-control border border-border-subtle p-2 text-xs">
							<p className="mb-2 text-muted-foreground">Choose up to {OUTLINE_MATERIAL_LIMIT} sources. The preview includes the first {OUTLINE_MATERIAL_EXCERPT_LENGTH.toLocaleString()} characters of each chosen source, with omissions marked.</p>
							<div className="max-h-40 space-y-1 overflow-y-auto">
								{materials.length === 0 && <p className="text-muted-foreground">No course materials found.</p>}
								{materials.map((item) => {
									const selected = selectedMaterials.some((entry) => materialKey(entry) === materialKey(item));
									return <label key={materialKey(item)} className="flex items-center gap-2"><input type="checkbox" checked={selected} disabled={disabled || (!selected && selectedMaterials.length >= OUTLINE_MATERIAL_LIMIT)} onChange={() => { setSelectedMaterials((previous) => selected ? previous.filter((entry) => materialKey(entry) !== materialKey(item)) : [...previous, item]); setCopyStatus(""); }} /><span>{item.title} <span className="text-muted-foreground">({item.kind.replaceAll("_", " ")})</span></span></label>;
								})}
							</div>
							{(nextOffsets.local !== null || nextOffsets.insights !== null) && <Button type="button" variant="ghost" size="xs" disabled={disabled || materialBusy} onClick={() => void loadMaterials(true)}>Load more materials</Button>}
							{moreCanvas && <p className="text-muted-foreground">The Canvas material catalog is truncated.</p>}
							{selectedMaterials.length > 0 && <Button type="button" variant="ghost" size="xs" disabled={disabled} onClick={() => { setSelectedMaterials([]); setCopyStatus(""); }}>Clear materials</Button>}
						</div>
					)}
					{showHistory && (
						<div className="rounded-control border border-border-subtle p-2 text-xs">
							<p className="mb-2 text-muted-foreground">Choose up to {OUTLINE_HISTORY_LIMIT} of the latest 10 course sessions. The preview includes up to {OUTLINE_HISTORY_EXCERPT_LENGTH.toLocaleString()} recent characters from each selected main conversation, including learner messages.</p>
							<div className="max-h-36 space-y-1 overflow-y-auto">
								{sessions.length === 0 && <p className="text-muted-foreground">No course sessions yet.</p>}
								{sessions.slice(0, 10).map((session) => <label key={session.id} className="flex items-center gap-2"><input type="checkbox" checked={sessionIds.includes(session.id)} disabled={disabled || (!sessionIds.includes(session.id) && sessionIds.length >= OUTLINE_HISTORY_LIMIT)} onChange={() => { setSessionIds((previous) => previous.includes(session.id) ? previous.filter((id) => id !== session.id) : [...previous, session.id]); setCopyStatus(""); }} /><span>{session.title} <span className="text-muted-foreground">{session.updatedAt.slice(0, 10)}</span></span></label>)}
							</div>
							{sessionIds.length > 0 && <Button type="button" variant="ghost" size="xs" disabled={disabled} onClick={() => { setSessionIds([]); setCopyStatus(""); }}>Clear sessions</Button>}
						</div>
					)}
					<div className="flex flex-wrap items-center gap-2">
						<Button type="button" size="sm" variant="outline" data-testid="improve-outline-preview-btn" disabled={disabled || !intent.trim() || !baseline} onClick={() => void previewContext()}><EyeIcon className="size-3.5" />{previewBusy ? "Preparing…" : "Preview Context"}</Button>
						<Button type="button" size="sm" data-testid="improve-outline-copy-btn" disabled={disabled || !currentPreview} onClick={() => { if (currentPreview) void copyText(currentPreview).then((ok) => setCopyStatus(ok ? "Copied" : "Copy failed. Select the preview text and copy it manually.")); }}><CopyIcon className="size-3.5" />Copy Context</Button>
						<Button type="button" size="sm" data-testid="improve-outline-ai-btn" disabled={disabled || !currentPreview} onClick={() => void generateCandidate()}><SparklesIcon className="size-3.5" />{generating ? "Improving…" : suggested ? "Refine with AI" : "Improve with AI"}</Button>
						{generating && <Button type="button" size="sm" variant="outline" onClick={cancelGeneration}>Cancel AI request</Button>}
						{copyStatus && <span role="status" className="text-xs text-muted-foreground">{copyStatus}</span>}
					</div>
					<p className="text-xs text-muted-foreground">Improve with AI sends the previewed context and the current candidate to your configured model. Review the result in the editor before applying it.</p>
					{suggested && <p role="status" className="text-xs text-muted-foreground">A candidate is ready below. Edit the improvement intent and preview again to refine it, or edit the candidate directly.</p>}
					{error && <p role="alert" className="text-xs text-danger-fg">{error}</p>}
					{currentPreview && <label className="text-xs font-medium text-muted-foreground">Exact text to copy<textarea readOnly rows={10} value={currentPreview} data-testid="improve-outline-context-preview" className="mt-1 w-full resize-y rounded-card border border-border-subtle bg-surface-canvas px-3 py-2 text-xs" /></label>}
				</div>
			)}
		</section>
	);
}
