"use client";

/**
 * Dtudy graph + knowledge-table extensions seam.
 *
 * Keeps upstream `components/graph-view.tsx` and `components/chain-table.tsx`
 * as thin seams over LearnHarness: color lenses (memory/frontier overlays),
 * memory-strength badges, the shared KnowledgeTableContent/ChainTableOverlay
 * split, inline table mode, course filtering, workspace toolbar, node-card
 * quick-start actions, and practice/teach selection actions live here.
 */

import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BookOpenIcon, Loader2Icon, PlayIcon, WaypointsIcon } from "lucide-react";
import { SessionStarter } from "@/components/start-session";
import { DeleteSourceDialog } from "@/components/delete-source-dialog";
import { InteractionLayerOwner } from "@/components/interaction-layers";
import { PageSurfaceFrame, usePageSurfaceLayer } from "@/components/page-surface-frame";
import { useServerEvent, useServerResync } from "@/components/server-events";
import { TreeCell } from "@/components/tree-presentation";
import type { GraphCanvasRenderer } from "../graph-canvas.ts";
import {
	chainSourceDirectory,
	folderEntryCheck,
	toggleSourceEntries,
	type GraphChain,
	type GraphNode,
	type GraphNodeTelemetry,
	type GraphSnapshot,
	type SourceDirectory,
	type SourceEntry,
	type SourceEntrySelection,
	type SourceFolder,
} from "@/src/core";
import type { OrganizationChange } from "../source-folder-tree";
import type { ChainSort, ChainTableBody as ChainTableBodyComponent } from "../chain-table";

// ─── GraphView extensions ────────────────────────────────────────────────────

export type GraphColorLens = "clusters" | "memory" | "frontier";

const LENS_TOKENS = {
	unseen: "--ink-tertiary",
	strong: "--success-fg",
	steady: "--accent-solid",
	fading: "--warning-fg",
	critical: "--danger-fg",
} as const;

function memoryLensColor(telemetry: GraphNodeTelemetry | undefined): string {
	if (!telemetry || telemetry.grounding === "unseen" || telemetry.grounding === "imported_only") {
		return `var(${LENS_TOKENS.unseen})`;
	}
	if (telemetry.retrievability >= 0.8) return `var(${LENS_TOKENS.strong})`;
	if (telemetry.retrievability >= 0.55) return `var(${LENS_TOKENS.steady})`;
	if (telemetry.retrievability >= 0.3) return `var(${LENS_TOKENS.fading})`;
	return `var(${LENS_TOKENS.critical})`;
}

const LENS_FALLBACK_RGB: Record<string, string> = {
	[LENS_TOKENS.unseen]: "rgb(100, 112, 138)",
	[LENS_TOKENS.strong]: "rgb(62, 207, 142)",
	[LENS_TOKENS.steady]: "rgb(124, 140, 255)",
	[LENS_TOKENS.fading]: "rgb(242, 184, 75)",
	[LENS_TOKENS.critical]: "rgb(240, 100, 112)",
};

/** Resolve a theme token to a canvas paint color (no hardcoded hex tokens). */
function resolveCanvasToken(token: string, fallback: string): string {
	if (typeof document === "undefined" || typeof getComputedStyle !== "function") return fallback;
	const value = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
	if (!value) return fallback;
	if (value.startsWith("rgb") || value.startsWith("#")) return value;
	try {
		const canvas = document.createElement("canvas");
		canvas.width = 1;
		canvas.height = 1;
		const ctx = canvas.getContext("2d");
		if (!ctx) return fallback;
		ctx.fillStyle = value;
		ctx.fillRect(0, 0, 1, 1);
		const { data } = ctx.getImageData(0, 0, 1, 1);
		return `rgb(${data[0]}, ${data[1]}, ${data[2]})`;
	} catch {
		return fallback;
	}
}

function memoryStrengthMeta(telemetry: GraphNodeTelemetry): {
	label: string;
	percent: number;
	color: string;
	unseen: boolean;
} {
	if (telemetry.grounding === "unseen" || telemetry.grounding === "imported_only") {
		return {
			label: telemetry.isOuterFringe ? "Ready to learn" : "Unseen",
			percent: 0,
			color: telemetry.isOuterFringe ? `var(${LENS_TOKENS.steady})` : `var(${LENS_TOKENS.unseen})`,
			unseen: true,
		};
	}
	const percent = Math.max(0, Math.min(100, Math.round(telemetry.retrievability * 100)));
	const label =
		telemetry.retrievability >= 0.8
			? "Strong"
			: telemetry.retrievability >= 0.55
				? "Steady"
				: telemetry.retrievability >= 0.3
					? "Fading"
					: "Critical";
	return {
		label,
		percent,
		color: memoryLensColor(telemetry),
		unseen: false,
	};
}

/** Dtudy-only optional props layered onto the upstream GraphView props. */
export interface DtudyGraphViewExtProps {
	/** Workspace-owned canvas controls (sidebar toggle, view mode, lens,
	 *  folder filter slot). Rendered in the same wrapping toolbar row as the
	 *  graph actions so the two groups can never overlap. */
	leftControls?: ReactNode;
	/** Active canvas coloring lens ("clusters" | "memory" | "frontier"). */
	colorLens?: GraphColorLens;
	/** Optional callback invoked whenever the latest GraphSnapshot is fetched. */
	onSnapshot?: (snapshot: GraphSnapshot | null) => void;
	/** Optional CTAs in the empty-graph state (the workspace's import/start). */
	emptyActions?: ReactNode;
	/** Optional handler for node detail card Practice / Teach actions. */
	onStartNodeSession?: (node: GraphNode, mode: "practice" | "teach") => void | Promise<void>;
	/** Disables node detail quick-start buttons while a session is launching. */
	startingSession?: boolean;
	/** Courses → Knowledge: show only the nodes linked to this course's
	 *  chapters. Shared nodes stay visible because chapter membership is the
	 *  filter, not node ownership; edges follow the visible set. */
	courseNodeIds?: ReadonlySet<string> | null;
	/** Test/toolbar compatibility: optional pipeline rows rendered under actions. */
}

/** Course filter overlay on the upstream search + folder visible set. */
export function applyCourseNodeFilter(
	base: Set<string>,
	courseNodeIds: ReadonlySet<string> | null | undefined,
): Set<string> {
	if (!courseNodeIds) return base;
	return new Set([...base].filter((id) => courseNodeIds.has(id)));
}

export function useDtudyGraphColorLens(colorLens: GraphColorLens) {
	const colorLensRef = useRef<GraphColorLens>(colorLens);
	colorLensRef.current = colorLens;
	return colorLensRef;
}

export function useDtudyGraphOnSnapshot(onSnapshot?: (snapshot: GraphSnapshot | null) => void) {
	const onSnapshotRef = useRef(onSnapshot);
	onSnapshotRef.current = onSnapshot;
	return onSnapshotRef;
}

type GraphLensRenderer = {
	draw: () => void;
	markDirty: () => void;
	ctx: CanvasRenderingContext2D;
	data: { nodes: { id: string; x: number; y: number }[] } | null;
	transform: { x: number; y: number; k: number };
	world: { nodeR: number };
	visible: ReadonlySet<string> | null;
};

/** Memory/frontier color overlays painted over the upstream renderer's draw. */
export function installDtudyGraphLensOverlay(
	renderer: GraphCanvasRenderer,
	colorLensRef: { current: GraphColorLens },
	snapshotRef: { current: GraphSnapshot | null },
): void {
	const internals = renderer as unknown as GraphLensRenderer;
	const baseDraw = internals.draw.bind(renderer);
	internals.draw = () => {
		baseDraw();
		const lens = colorLensRef.current;
		const snap = snapshotRef.current;
		if (lens === "clusters" || !snap) return;
		const data = internals.data;
		const ctx = internals.ctx;
		if (!data || !ctx) return;
		const { x: tx, y: ty, k } = internals.transform;
		const nodeR = internals.world.nodeR;
		if (!nodeR || !k) return;
		const dpr = window.devicePixelRatio || 1;
		const visible = internals.visible;
		const coverR = nodeR + 0.5 / k;
		const lensPalette = {
			unseen: resolveCanvasToken(LENS_TOKENS.unseen, LENS_FALLBACK_RGB[LENS_TOKENS.unseen]!),
			strong: resolveCanvasToken(LENS_TOKENS.strong, LENS_FALLBACK_RGB[LENS_TOKENS.strong]!),
			steady: resolveCanvasToken(LENS_TOKENS.steady, LENS_FALLBACK_RGB[LENS_TOKENS.steady]!),
			fading: resolveCanvasToken(LENS_TOKENS.fading, LENS_FALLBACK_RGB[LENS_TOKENS.fading]!),
			critical: resolveCanvasToken(LENS_TOKENS.critical, LENS_FALLBACK_RGB[LENS_TOKENS.critical]!),
		};
		const accentColor = lensPalette.steady;
		const otherColor = resolveCanvasToken(LENS_TOKENS.unseen, "rgb(72, 76, 86)");
		const lensColor = (telemetry: GraphNodeTelemetry | undefined): string => {
			if (!telemetry || telemetry.grounding === "unseen" || telemetry.grounding === "imported_only") {
				return lensPalette.unseen;
			}
			if (telemetry.retrievability >= 0.8) return lensPalette.strong;
			if (telemetry.retrievability >= 0.55) return lensPalette.steady;
			if (telemetry.retrievability >= 0.3) return lensPalette.fading;
			return lensPalette.critical;
		};

		ctx.save();
		ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * tx, dpr * ty);
		for (const n of data.nodes) {
			if (n.id.startsWith("arg_")) continue;
			if (visible && !visible.has(n.id)) continue;
			const telemetry = snap.nodeTelemetry?.[n.id];
			if (lens === "memory") {
				ctx.fillStyle = lensColor(telemetry);
				ctx.beginPath();
				ctx.arc(n.x, n.y, coverR, 0, Math.PI * 2);
				ctx.fill();
			} else if (lens === "frontier") {
				if (telemetry?.isOuterFringe) {
					const haloOuter = nodeR * 2.25;
					const halo = ctx.createRadialGradient(n.x, n.y, nodeR * 0.75, n.x, n.y, haloOuter);
					halo.addColorStop(0, "rgba(124, 140, 255, 0.42)");
					halo.addColorStop(1, "rgba(124, 140, 255, 0)");
					ctx.fillStyle = halo;
					ctx.beginPath();
					ctx.arc(n.x, n.y, haloOuter, 0, Math.PI * 2);
					ctx.fill();

					ctx.fillStyle = accentColor;
					ctx.beginPath();
					ctx.arc(n.x, n.y, coverR, 0, Math.PI * 2);
					ctx.fill();
				} else {
					ctx.fillStyle = otherColor;
					ctx.beginPath();
					ctx.arc(n.x, n.y, coverR, 0, Math.PI * 2);
					ctx.fill();
				}
			}
		}
		ctx.restore();
	};
}

/** Feed #6 — color lens repaint without rebuilding simulation or camera. */
export function useDtudyGraphLensRepaint(
	rendererRef: { current: GraphCanvasRenderer | null },
	colorLens: GraphColorLens,
	snapshot: GraphSnapshot | null,
	isEmpty: boolean,
): void {
	useEffect(() => {
		const internals = rendererRef.current as unknown as { markDirty?: () => void } | null;
		internals?.markDirty?.();
	}, [colorLens, snapshot, isEmpty, rendererRef]);
}

export interface DtudyGraphToolbarRun {
	id: string;
	chatId: string;
	title: string;
	phase: string;
	startedAt: number;
}

/** One wrapping top toolbar for workspace controls + graph actions. */
export function DtudyGraphToolbar({
	leftControls,
	folderFilter,
	chromeRow,
	notesErrors,
	notesNotices,
	costControl,
	pipelineRuns,
}: {
	leftControls?: ReactNode;
	folderFilter: ReactNode;
	chromeRow: ReactNode;
	notesErrors: ReactNode;
	notesNotices: ReactNode;
	costControl: ReactNode;
	pipelineRuns: readonly DtudyGraphToolbarRun[];
}) {
	return (
		<div
			data-graph-top-toolbar=""
			className="pointer-events-none absolute inset-x-0 top-2 z-20 flex flex-wrap items-start justify-between gap-x-3 gap-y-2 pl-3 pr-2"
		>
			{leftControls ? (
				<div
					data-testid="graph-top-left-controls"
					className="lh-no-drag pointer-events-auto flex min-w-0 max-w-full flex-wrap items-center gap-2"
				>
					{leftControls}
				</div>
			) : null}
			{/* Right clearance mirrors lh-wco-floating: 0.5rem base (parent
			    pr-2), plus native overlay + companion-reveal offsets
			    (the custom properties are defined on this element). */}
			<div
				data-graph-right-chrome=""
				className="lh-no-drag pointer-events-auto ml-auto flex w-max min-w-0 max-w-[calc(100%_-_var(--lh-wco-right,0px)_-_var(--lh-panel-reveal-offset,0px))] shrink flex-col items-end gap-2 mr-[calc(var(--lh-wco-right,0px)_+_var(--lh-panel-reveal-offset,0px))]"
			>
				{/* z-20 (2026-09-20): the row paints above the cost number below
				    it — without this, the later-in-DOM cost control layered over
				    the settings/coverage dropdowns (owner report), still hoverable
				    and clickable on top of them. The row is a stacking context, so
				    its open dropdowns cover the number; clicks land on the panel. */}
				<div className="relative z-20 flex w-full min-w-0 flex-wrap items-start justify-end gap-2">
					{/* The actions row (empty-graph chrome wave, owner 2026-09-25):
					    Import Notes always — the empty graph's entry point; search +
					    settings only when nodes exist, fading in on their mount. */}
					{folderFilter}
					{chromeRow}
				</div>

				{notesErrors}
				{notesNotices}
				{/* Top-right tail (owner, 2026-09-20): the pipeline cost number —
				    just a number, hover-highlighted, dropdown breakdown — then
				    the running-pipeline pills under it. Lives BELOW the actions
				    row so narrow windows can never push it over the composer
				    the way the old bottom-left stack did; the whole top-right
				    cluster is one column, right-aligned. */}
				{costControl}
				{pipelineRuns.map((run) => (
					<div
						key={run.id}
						className="flex items-center gap-2 rounded-full border border-border-subtle bg-surface-elevated px-3 py-1.5 text-xs text-ink-secondary shadow-[var(--shadow-popover)]"
					>
						<Loader2Icon className="size-3.5 shrink-0 animate-spin" />
						<span className="capitalize">{run.phase}</span>
						<span className="max-w-48 truncate text-foreground">{run.title}</span>
						<span className="tabular-nums">{Math.max(0, Math.round((Date.now() - run.startedAt) / 1000))}s</span>
					</div>
				))}
			</div>
		</div>
	);
}

/** Node detail card memory panel + Practice/Teach quick-start actions. */
export function DtudyNodeCardExtension({
	node,
	telemetry,
	onStartNodeSession,
	startingSession = false,
}: {
	node: GraphNode;
	telemetry?: GraphNodeTelemetry;
	onStartNodeSession?: (node: GraphNode, mode: "practice" | "teach") => void | Promise<void>;
	startingSession?: boolean;
}) {
	const [localStarting, setLocalStarting] = useState(false);
	const starterRef = useRef<SessionStarter | null>(null);
	const memory = telemetry ? memoryStrengthMeta(telemetry) : null;
	const actionBusy = startingSession || localStarting;

	const triggerNodeSession = useCallback(
		async (mode: "practice" | "teach") => {
			if (onStartNodeSession) {
				await onStartNodeSession(node, mode);
				return;
			}
			if (localStarting) return;
			setLocalStarting(true);
			const fallbackHref = mode === "practice" ? "/chat/new?mode=practice" : "/chat/new";
			try {
				starterRef.current ??= new SessionStarter();
				const target = await starterRef.current.start(
					{
						title: mode === "practice" ? `Practice: ${node.name}` : `Learn: ${node.name}`,
						...(mode === "practice" ? { kind: "practice" as const } : {}),
						graphContext: {
							propositions: [{ id: node.id, name: node.name, statement: node.statement }],
						},
					},
					fetch,
				);
				window.location.assign(target);
			} catch {
				setLocalStarting(false);
				window.location.assign(fallbackHref);
			}
		},
		[node, onStartNodeSession, localStarting],
	);

	return (
		<>
			{memory && telemetry && (
				<div data-testid="node-card-memory" className="mt-3 rounded-card border border-border-subtle bg-background px-2.5 py-2">
					<div className="flex items-center justify-between gap-2 text-xs">
						<span className="font-medium text-muted-foreground">Memory Strength</span>
						<span className="inline-flex items-center gap-1.5 font-medium tabular-nums text-foreground">
							<span className="size-1.5 rounded-full" style={{ backgroundColor: memory.color }} />
							{memory.unseen ? memory.label : `${memory.percent}% · ${memory.label}`}
						</span>
					</div>
					<div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
						<div
							className="h-full rounded-full transition-all"
							style={{ width: `${memory.unseen ? 0 : memory.percent}%`, backgroundColor: memory.color }}
						/>
					</div>
					{!memory.unseen && telemetry.stability > 0 && (
						<div className="mt-1 text-xs tabular-nums text-muted-foreground">
							Stability {telemetry.stability.toFixed(1)}d
						</div>
					)}
				</div>
			)}
			<div className="mt-3 flex items-center gap-2">
				<button
					type="button"
					data-testid="node-card-practice"
					disabled={actionBusy}
					onClick={() => void triggerNodeSession("practice")}
					className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-card bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/85 disabled:opacity-50"
				>
					<PlayIcon className="size-3" />
					Practice
				</button>
				<button
					type="button"
					data-testid="node-card-teach"
					disabled={actionBusy}
					onClick={() => void triggerNodeSession("teach")}
					className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-card border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
				>
					<BookOpenIcon className="size-3" />
					Teach
				</button>
			</div>
		</>
	);
}

/** Dtudy empty-graph state with optional workspace CTAs. */
export function DtudyGraphEmptyState({ emptyActions }: { emptyActions?: ReactNode }) {
	return (
		<div className="flex h-full w-full items-center justify-center px-4">
			<div className="flex flex-col items-center gap-3 text-center text-muted-foreground">
				<span className="flex size-9 items-center justify-center rounded-full border border-border-subtle text-ink-tertiary">
					<WaypointsIcon className="size-4" strokeWidth={1.6} />
				</span>
				<div className="text-base font-medium text-ink-primary">Knowledge graph</div>
				<div className="max-w-sm text-sm leading-relaxed text-ink-secondary">
					<p>Start a session to begin learning.</p>
					<p className="mt-1 text-xs">Attach your material with the paperclip or drag and drop.</p>
				</div>
				{emptyActions && <div className="mt-2 flex flex-wrap items-center justify-center gap-2">{emptyActions}</div>}
			</div>
		</div>
	);
}

// ─── ChainTable extensions ───────────────────────────────────────────────────

export function memoryStrengthBadge(telemetry: GraphNodeTelemetry | undefined): {
	label: string;
	color: string;
} {
	if (!telemetry || telemetry.grounding === "unseen" || telemetry.grounding === "imported_only") {
		return telemetry?.isOuterFringe
			? { label: "Ready", color: "var(--accent-solid)" }
			: { label: "Unseen", color: "var(--ink-tertiary)" };
	}
	const pct = Math.round(telemetry.retrievability * 100);
	const color =
		telemetry.retrievability >= 0.8
			? "var(--success-fg)"
			: telemetry.retrievability >= 0.55
				? "var(--accent-solid)"
				: telemetry.retrievability >= 0.3
					? "var(--warning-fg)"
					: "var(--danger-fg)";
	return { label: `${pct}%`, color };
}

export function ChainMemoryDot({ telemetry }: { telemetry: GraphNodeTelemetry | undefined }) {
	const badge = telemetry ? memoryStrengthBadge(telemetry) : null;
	if (!badge) return null;
	return (
		<span
			aria-hidden="true"
			title={`Memory strength: ${badge.label}`}
			className="ml-1 inline-block size-1.5 shrink-0 rounded-full"
			style={{ backgroundColor: badge.color }}
		/>
	);
}

export function PropMemoryCell({
	nodeId,
	telemetry,
}: {
	nodeId: string;
	telemetry: GraphNodeTelemetry | undefined;
}) {
	const badge = telemetry ? memoryStrengthBadge(telemetry) : null;
	if (!badge) return <TreeCell widthClassName="w-20" />;
	return (
		<TreeCell widthClassName="w-20" align="right">
			<span
				data-testid={`prop-memory-${nodeId}`}
				className="inline-flex items-center gap-1.5 rounded-full border border-border-subtle bg-card px-1.5 py-0.5 text-xs font-medium tabular-nums text-muted-foreground"
			>
				<span className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: badge.color }} />
				<span>{badge.label}</span>
			</span>
		</TreeCell>
	);
}

export function ChainTablePracticeActions({
	selection,
	byId,
	onPracticeSelected,
	onTeachSelected,
	sessionLaunching,
}: {
	selection: ReadonlySet<string>;
	byId: ReadonlyMap<string, GraphNode>;
	onPracticeSelected?: (selectedNodes: GraphNode[]) => void;
	onTeachSelected?: (selectedNodes: GraphNode[]) => void;
	sessionLaunching: boolean;
}) {
	return (
		<div className="flex items-center gap-1.5">
			{onPracticeSelected && (
				<button
					type="button"
					data-testid="chain-practice-selected"
					disabled={sessionLaunching}
					onClick={() => {
						const picked = [...selection]
							.map((id) => byId.get(id))
							.filter((n): n is GraphNode => n !== undefined);
						onPracticeSelected(picked);
					}}
					className="flex items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/80 disabled:opacity-50"
				>
					Practice Selected ({selection.size})
				</button>
			)}
			{onTeachSelected && (
				<button
					type="button"
					data-testid="chain-teach-selected"
					disabled={sessionLaunching}
					onClick={() => {
						const picked = [...selection]
							.map((id) => byId.get(id))
							.filter((n): n is GraphNode => n !== undefined);
						onTeachSelected(picked);
					}}
					className="flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
				>
					Teach Selected ({selection.size})
				</button>
			)}
		</div>
	);
}

export interface KnowledgeTableContentProps {
	nodes: GraphNode[];
	chains: GraphChain[];
	sessions: Record<string, string>;
	fileSources: Record<string, string>;
	nodeTelemetry?: Record<string, GraphNodeTelemetry>;
	/** Active flag pauses directory reads/subscriptions when embedded in a closed overlay. */
	active?: boolean;
	/** Inline workspace mode removes the Close button and renders inside the page flow. */
	inline?: boolean;
	/** Optional leading controls placed inside the TopBar (e.g. view mode switch). */
	leadingBarControls?: ReactNode;
	onClose?: () => void;
	selectMode?: boolean;
	controlledSelection?: ReadonlySet<string>;
	onSelectionChange?: (next: ReadonlySet<string>) => void;
	onPracticeSelected?: (selectedNodes: GraphNode[]) => void;
	onTeachSelected?: (selectedNodes: GraphNode[]) => void;
	sessionLaunching?: boolean;
	keyboardActive?: boolean;
	pickerChrome?: boolean;
}

/**
 * Shared stateful Knowledge Table view (used both inline on `/graph` Table mode
 * and inside `ChainTableOverlay` on canvas/picker surfaces). The body component
 * is injected by `chain-table.tsx` to keep module dependencies acyclic.
 */
export function DtudyKnowledgeTableContent({
	Body,
	nodes,
	chains: storedChains,
	sessions,
	fileSources,
	nodeTelemetry,
	active = true,
	inline = false,
	leadingBarControls,
	onClose = () => {},
	selectMode,
	controlledSelection,
	onSelectionChange,
	onPracticeSelected,
	onTeachSelected,
	sessionLaunching = false,
	keyboardActive = true,
	pickerChrome = false,
}: KnowledgeTableContentProps & { Body: typeof ChainTableBodyComponent }) {
	const [query, setQuery] = useState("");
	const [sort, setSort] = useState<ChainSort>({ col: "name", dir: 1 });
	const [internalSelection, setInternalSelection] = useState<ReadonlySet<string>>(() => new Set());
	const [expandedClusters, setExpandedClusters] = useState<ReadonlySet<string>>(() => new Set());
	const [expandedChains, setExpandedChains] = useState<ReadonlySet<string>>(() => new Set());
	const [deletion, setDeletion] = useState<{ sources: SourceEntry[]; folders: SourceFolder[] } | null>(null);
	const deleteOpen = deletion !== null;
	const [directory, setDirectory] = useState<SourceDirectory>();
	const [directoryPending, setDirectoryPending] = useState(true);
	const visibleDirectory = useMemo(() => directory && chainSourceDirectory(directory), [directory]);
	const [directoryFailure, setDirectoryFailure] = useState("");
	const [entrySelection, setEntrySelection] = useState<SourceEntrySelection>(() => ({ sources: new Set(), folders: new Set() }));
	useEffect(() => {
		if (!visibleDirectory) return;
		setEntrySelection((previous) => {
			const sources = new Set([...previous.sources].filter((id) => visibleDirectory.sources.some((s) => s.id === id)));
			const folders = new Set([...previous.folders].filter((id) => visibleDirectory.organization.folders.some((f) => f.id === id)));
			return sources.size === previous.sources.size && folders.size === previous.folders.size ? previous : { sources, folders };
		});
	}, [visibleDirectory]);
	const requestVersion = useRef(0);
	const directoryOpening = useRef(0);
	const directoryRequest = useRef<AbortController | null>(null);
	const mutationTail = useRef<Promise<unknown>>(Promise.resolve());
	const readDirectory = useCallback(async () => {
		const version = ++requestVersion.current;
		directoryRequest.current?.abort();
		const request = new AbortController();
		directoryRequest.current = request;
		try {
			const response = await fetch("/api/graph/sources", { cache: "no-store", signal: request.signal });
			if (!response.ok) throw new Error("Could not read source organization.");
			const body = await response.json() as SourceDirectory;
			if (!request.signal.aborted && version === requestVersion.current) { setDirectory(body); setDirectoryPending(false); setDirectoryFailure(""); }
		} catch (error) { if (!request.signal.aborted && version === requestVersion.current) setDirectoryFailure(error instanceof Error ? error.message : String(error)); }
	}, []);
	useEffect(() => {
		if (active) void readDirectory();
		return () => {
			requestVersion.current++;
			directoryOpening.current++;
			directoryRequest.current?.abort();
			directoryRequest.current = null;
			// Keep cached organization, but require fresh source kinds on EACH opening.
			setDirectoryPending(true);
		};
	}, [active, readDirectory]);
	useServerEvent("sources-changed", () => { if (active) void readDirectory(); });
	useServerEvent("chats-changed", () => { if (active) void readDirectory(); });
	useServerResync(() => { if (active) void readDirectory(); });
	const changeOrganization: OrganizationChange = (action) => {
		const opening = directoryOpening.current;
		// Serialize this page's edits, and invalidate older notify-then-fetch reads.
		const operation = mutationTail.current.catch(() => {}).then(async () => {
			try {
				const response = await fetch("/api/graph/sources", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(action) });
				const body = await response.json();
				if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "Could not save source organization.");
				if (opening === directoryOpening.current) {
					requestVersion.current++;
					setDirectory(body as SourceDirectory); setDirectoryPending(false); setDirectoryFailure("");
				}
				if (action.action === "rename-source") {
					const entry = (body as SourceDirectory).sources.find((s) => s.id === action.id);
					window.dispatchEvent(new CustomEvent(entry?.kind === "chat" ? "lh:chat-renamed" : "lh:source-renamed", { detail: { id: action.id, title: action.name } }));
				}
				return typeof body.createdFolderId === "string" ? body.createdFolderId : undefined;
			} catch (error) { setDirectoryFailure(error instanceof Error ? error.message : String(error)); throw error; }
		});
		mutationTail.current = operation;
		return operation;
	};
	const selectedSources = new Set([...entrySelection.sources].filter((id) => visibleDirectory?.sources.some((s) => s.id === id)));
	const selectedFolders = new Set([...entrySelection.folders].filter((id) => directory?.organization.folders.some((f) => f.id === id)));
	const fullySelectedFolders = new Set([...selectedFolders].filter((id) => visibleDirectory && folderEntryCheck(visibleDirectory, id, { sources: selectedSources, folders: selectedFolders }).checked));
	const toggleEntries = (kind: "source" | "folder", id: string, checked: boolean) => {
		if (visibleDirectory) setEntrySelection((previous) => toggleSourceEntries(visibleDirectory, previous, kind, id, checked));
	};

	// Controlled when the caller lifts the selection (the practice pick
	// set); internal (uncontrolled) otherwise — the delete flow's own.
	const selection = controlledSelection ?? internalSelection;
	const applySelection = (next: ReadonlySet<string>) => {
		if (onSelectionChange) onSelectionChange(next);
		else setInternalSelection(next);
	};

	const toggleNodes = (ids: string[], next: boolean) => {
		const s = new Set(selection);
		for (const id of ids) {
			if (next) s.add(id);
			else s.delete(id);
		}
		applySelection(s);
	};
	const toggleIn = (set: ReadonlySet<string>, id: string) => {
		const s = new Set(set);
		if (s.has(id)) s.delete(id);
		else s.add(id);
		return s;
	};

	return (
		<>
			{directoryFailure && <p role="alert" className="px-3 py-1 text-xs text-error">{directoryFailure}</p>}
			<Body
				inline={inline}
				leadingBarControls={leadingBarControls}
				pickerChrome={pickerChrome}
				keyboardActive={keyboardActive && !deleteOpen}
				directory={directory}
				onOrganizationChange={directory ? changeOrganization : undefined}
				selectedFolders={selectedFolders}
				selectedSources={selectedSources}
				onToggleSource={(id, next) => toggleEntries("source", id, next)}
				onToggleFolder={(id, next) => toggleEntries("folder", id, next)}
				sourceInventoryPending={directoryPending}
				nodes={nodes}
				chains={storedChains}
				sessions={sessions}
				fileSources={fileSources}
				nodeTelemetry={nodeTelemetry}
				query={query}
				onQuery={setQuery}
				sort={sort}
				onSort={(col) =>
					setSort((prev) =>
						prev.col === col
							? { col, dir: prev.dir === 1 ? -1 : 1 }
							: { col, dir: col === "name" ? 1 : -1 },
					)
				}
				selection={selection}
				expandedClusters={expandedClusters}
				expandedChains={expandedChains}
				onToggleCluster={(key, open) => setExpandedClusters((prev) =>
					open !== undefined && prev.has(key) === open ? prev : toggleIn(prev, key))}
				onToggleChain={(id) => setExpandedChains((prev) => toggleIn(prev, id))}
				onToggleNodes={toggleNodes}
				onClear={() => { if (selectMode) applySelection(new Set()); else setEntrySelection({ sources: new Set(), folders: new Set() }); }}
				onDelete={() => setDeletion({
					sources: directory?.sources.filter((s) => selectedSources.has(s.id)) ?? [],
					folders: directory?.organization.folders.filter((f) => fullySelectedFolders.has(f.id)) ?? [],
				})}
				onClose={onClose}
				selectMode={selectMode}
				onSelect={onClose}
				onPracticeSelected={onPracticeSelected}
				onTeachSelected={onTeachSelected}
				sessionLaunching={sessionLaunching}
			/>
			{!selectMode && <DeleteSourceDialog open={deleteOpen}
				sources={deletion?.sources ?? []}
				folders={deletion?.folders ?? []}
				onClose={() => setDeletion(null)}
				onDelete={(deleteSessions) => {
					const opening = directoryOpening.current;
					const operation = mutationTail.current.catch(() => {}).then(async () => {
						let graphRevision: number | undefined;
						try {
							const response = await fetch("/api/graph/sources", { method: "DELETE", headers: { "Content-Type": "application/json" },
								body: JSON.stringify({ sourceIds: deletion?.sources.map((s) => s.id) ?? [], folderIds: deletion?.folders.map((f) => f.id) ?? [], deleteSessions }) });
							const body = await response.json();
							if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "Could not delete sources.");
							graphRevision = body.graphRevision;
							if (opening === directoryOpening.current) {
								requestVersion.current++; setDirectory(body as SourceDirectory); setDirectoryPending(false); setDirectoryFailure("");
							}
							setEntrySelection({ sources: new Set(), folders: new Set() });
						} finally {
							// A failed response can still follow partial disk writes.
							// Refresh graph content as well as the directory, in both home modes.
							void readDirectory();
							window.dispatchEvent(new CustomEvent("lh:graph-revision", { detail: { graphRevision } }));
						}
					});
					mutationTail.current = operation; return operation;
				}}
			/>}
		</>
	);
}

export interface ChainTableOverlayProps {
	open: boolean;
	/** Host knowledge picker has clearance, but no sidebar-reopen action. */
	pickerChrome?: boolean;
	/** A host knowledge picker registers once through its pane or modal shell. */
	registerInteraction?: boolean;
	/** Internal host ownership; ordinary practice keeps the existing default. */
	keyboardActive?: boolean;
	nodes: GraphNode[];
	chains: GraphChain[];
	sessions: Record<string, string>;
	fileSources: Record<string, string>;
	nodeTelemetry?: Record<string, GraphNodeTelemetry>;
	onClose: () => void;
	selectMode?: boolean;
	controlledSelection?: ReadonlySet<string>;
	onSelectionChange?: (next: ReadonlySet<string>) => void;
}

/** The graph view's overlay wrapper: owns query + sort + selection +
 *  expansion; mounts ABSOLUTE INSIDE the
 *  graph area, full-bleed (owner ruling: the translucent blurred surface
 *  IS the overlay — no inner card). Esc + the top-bar X dismiss (there
 *  is no backdrop margin to click anymore). Read-only toward the graph. */
export function DtudyChainTableOverlay({
	Body,
	open,
	nodes,
	chains: storedChains,
	sessions,
	fileSources,
	nodeTelemetry,
	onClose,
	/** PRACTICE SELECT (owner vision, 2026-10-04): the selection is
	 *  PERSISTENT and caller-owned — when these props are present the
	 *  table is CONTROLLED (every check/clear/delete-prune reports up
	 *  immediately; the composer-side chip reflects it live). selectMode
	 *  only changes the floating bar: Done instead of the delete fence
	 *  (deleting while picking is a footgun). */
	selectMode,
	controlledSelection,
	onSelectionChange,
	keyboardActive = true,
	registerInteraction = true,
	pickerChrome = false,
}: ChainTableOverlayProps & { Body: typeof ChainTableBodyComponent }) {
	const rootRef = useRef<HTMLDivElement>(null);
	const inheritedOwner = useContext(InteractionLayerOwner);
	const layer = usePageSurfaceLayer({
		enabled: open && keyboardActive && registerInteraction, rootRef,
		onClose: () => { onClose(); return "closed"; },
	});

	if (!open) return null;

	return (
		<InteractionLayerOwner.Provider value={registerInteraction && keyboardActive ? layer.id : inheritedOwner}>
			<PageSurfaceFrame ref={rootRef} data-testid="chain-table-overlay"
				zIndex={registerInteraction ? layer.zIndex : undefined}>
				<DtudyKnowledgeTableContent
					Body={Body}
					active={open}
					nodes={nodes}
					chains={storedChains}
					sessions={sessions}
					fileSources={fileSources}
					nodeTelemetry={nodeTelemetry}
					onClose={onClose}
					selectMode={selectMode}
					controlledSelection={controlledSelection}
					onSelectionChange={onSelectionChange}
					keyboardActive={keyboardActive}
					pickerChrome={pickerChrome}
				/>
			</PageSurfaceFrame>
		</InteractionLayerOwner.Provider>
	);
}
