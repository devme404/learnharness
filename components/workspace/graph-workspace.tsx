"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { KnowledgeTableContent } from "@/components/chain-table";
import { GraphView, type GraphColorLens } from "@/components/graph-view";
import { SurfaceRegion, usePageSurfaceBoundary } from "@/components/plugin-surfaces";
import { useServerEvent, useServerResync } from "@/components/server-events";
import { creationModelIdentity, creationModelUnavailable, useModelSetup } from "@/components/setup-cta";
import { SidebarToggle } from "@/components/sidebar-context";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { NetworkIcon, XIcon } from "lucide-react";
import { SessionStarter } from "@/components/start-session";
import type { GraphNode, GraphSnapshot } from "@/src/core";

export type GraphViewMode = "canvas" | "table";

export interface GraphWorkspaceProps {
	initialRendering?: boolean;
	initialConfigured?: boolean;
}

const MEMORY_LEGEND_ITEMS = [
	{ label: "Strong (≥80%)", color: "var(--success-fg)" },
	{ label: "Steady (55–79%)", color: "var(--accent-solid)" },
	{ label: "Fading (30–54%)", color: "var(--warning-fg)" },
	{ label: "Critical (<30%)", color: "var(--danger-fg)" },
	{ label: "Unseen", color: "var(--ink-tertiary)" },
] as const;

export function GraphWorkspace({
	initialRendering = true,
	initialConfigured = true,
}: GraphWorkspaceProps) {
	const router = useRouter();
	const pathname = usePathname();
	const bodyRef = useRef<HTMLDivElement>(null);
	const surfaceTarget = usePageSurfaceBoundary({
		active: pathname === "/graph",
		viewKey: "/graph",
		bodyRef,
	});

	const [viewMode, setViewMode] = useState<GraphViewMode>(() =>
		initialRendering ? "canvas" : "table",
	);
	const [colorLens, setColorLens] = useState<GraphColorLens>("clusters");
	const [folderFilterSlot, setFolderFilterSlot] = useState<HTMLDivElement | null>(null);
	const [snapshot, setSnapshot] = useState<GraphSnapshot | null>(null);
	const [launching, setLaunching] = useState(false);
	// Courses → Knowledge: `/graph?course=<id>` filters the view to the nodes
	// linked to that course's chapters. The filter is view-only; the graph
	// itself is never copied or scoped.
	const [courseFilter, setCourseFilter] = useState<{ courseId: string; title: string } | null>(
		null,
	);
	const [courseNodeIds, setCourseNodeIds] = useState<ReadonlySet<string> | null>(null);

	useEffect(() => {
		if (typeof window === "undefined" || !window.location) return;
		const courseId = new URLSearchParams(window.location.search).get("course");
		if (!courseId) return;
		let cancelled = false;
		fetch("/api/curriculum", { cache: "no-store" })
			.then((res) => (res.ok ? res.json() : null))
			.then(
				(data: {
					courses?: Array<{ courseId: string; title?: string }>;
					chapters?: Array<{ courseId: string; nodeIds: string[] }>;
				} | null) => {
					if (cancelled || !data?.courses) return;
					const course = data.courses.find((candidate) => candidate.courseId === courseId);
					const ids = new Set<string>();
					for (const chapter of data.chapters ?? []) {
						if (chapter.courseId !== courseId) continue;
						for (const nodeId of chapter.nodeIds) ids.add(nodeId);
					}
					setCourseFilter({
						courseId,
						title: course?.title?.trim() || courseId,
					});
					setCourseNodeIds(ids);
				},
			)
			.catch(() => {
				/* an offline read just leaves the unfiltered graph */
			});
		return () => {
			cancelled = true;
		};
	}, []);

	const clearCourseFilter = useCallback(() => {
		setCourseFilter(null);
		setCourseNodeIds(null);
		router.replace("/graph");
	}, [router]);

	const filteredPropositions = useMemo(
		() =>
			courseNodeIds
				? (snapshot?.propositions ?? []).filter((node) => courseNodeIds.has(node.id))
				: snapshot?.propositions ?? [],
		[courseNodeIds, snapshot],
	);
	const visibleNodeIdSet = useMemo(
		() => new Set(filteredPropositions.map((node) => node.id)),
		[filteredPropositions],
	);
	const filteredChains = useMemo(
		() =>
			courseNodeIds
				? (snapshot?.chains ?? []).filter(
						(chain) =>
							visibleNodeIdSet.has(chain.conclusion) &&
							chain.premises.every((premise) => visibleNodeIdSet.has(premise)),
					)
				: snapshot?.chains ?? [],
		[courseNodeIds, snapshot, visibleNodeIdSet],
	);

	const { catalog, configured, zeroKeys } = useModelSetup(initialConfigured);
	const starterRef = useRef(new SessionStarter());

	const fetchGraphSnapshot = useCallback(async () => {
		try {
			const res = await fetch("/api/graph", { cache: "no-store" });
			if (!res.ok) return;
			const data = (await res.json()) as GraphSnapshot;
			setSnapshot(data);
		} catch {
			/* ignore offline / test fallback */
		}
	}, []);

	useEffect(() => {
		if (viewMode === "table" && snapshot === null) {
			void fetchGraphSnapshot();
		}
	}, [viewMode, snapshot, fetchGraphSnapshot]);

	useEffect(() => {
		const onRevision = () => {
			if (viewMode === "table") void fetchGraphSnapshot();
		};
		window.addEventListener("lh:graph-revision", onRevision);
		return () => window.removeEventListener("lh:graph-revision", onRevision);
	}, [viewMode, fetchGraphSnapshot]);

	useServerEvent("activity-changed", () => {
		if (viewMode === "table") void fetchGraphSnapshot();
	});
	useServerResync(() => {
		if (viewMode === "table") void fetchGraphSnapshot();
	});

	const startNodesSession = useCallback(
		async (selectedNodes: readonly GraphNode[], mode: "practice" | "teach") => {
			if (selectedNodes.length === 0 || launching) return;
			const fallbackHref = mode === "practice" ? "/chat/new?mode=practice" : "/chat/new";
			if (!configured || zeroKeys) {
				router.push(fallbackHref);
				return;
			}
			if (creationModelUnavailable(catalog, mode)) {
				router.push(fallbackHref);
				return;
			}

			const first = selectedNodes[0]!;
			const label =
				selectedNodes.length === 1
					? first.name
					: `${first.name} (+${selectedNodes.length - 1})`;
			const title = mode === "practice" ? `Practice: ${label}` : `Learn: ${label}`;
			const propositions = selectedNodes.map((n) => ({
				id: n.id,
				name: n.name,
				statement: n.statement,
			}));

			setLaunching(true);
			try {
				const target = await starterRef.current.start(
					{
						title,
						...(mode === "practice" ? { kind: "practice" as const } : {}),
						graphContext: { propositions },
					},
					fetch,
					creationModelIdentity(catalog, mode),
				);
				router.push(target);
			} catch {
				setLaunching(false);
				router.push(fallbackHref);
			}
		},
		[launching, configured, zeroKeys, catalog, router],
	);

	const renderViewModeSwitch = (floating: boolean) => (
		<SegmentedControl
			label="View mode"
			value={viewMode}
			onChange={setViewMode}
			className={floating ? "lh-no-drag" : undefined}
			options={[
				{ value: "canvas", label: "Canvas", testid: "graph-mode-canvas" },
				{ value: "table", label: "Table", testid: "graph-mode-table" },
			]}
		/>
	);

	const courseFilterBadge = courseFilter ? (
		<span
			data-testid="graph-course-filter"
			className="inline-flex items-center gap-1.5 rounded-control border border-accent-border bg-accent-subtle px-2 py-1 text-xs font-medium text-accent-ink"
		>
			<NetworkIcon className="size-3 shrink-0" aria-hidden />
			<span>{courseFilter.title}</span>
			<button
				type="button"
				onClick={clearCourseFilter}
				aria-label={`Clear course filter: ${courseFilter.title}`}
				data-testid="graph-course-filter-clear"
				className="inline-flex cursor-pointer items-center rounded-control opacity-80 transition-opacity hover:opacity-100"
			>
				<XIcon className="size-3" aria-hidden />
			</button>
		</span>
	) : null;

	// The canvas toolbar is laid out by GraphView as one wrapping row with
	// its right-side actions, so the switches and folder filter can never
	// overlap search/chains/extract/settings at any pane width.
	const canvasLeftControls = (
		<>
			<SidebarToggle />
			{renderViewModeSwitch(true)}
			<SegmentedControl
				label="Color lens"
				/* An empty graph has nothing to color: the switch stays
				   usable but recedes until there is something to read. */
				className={cn(
					snapshot !== null && snapshot.propositions.length === 0 && "opacity-60 transition-opacity hover:opacity-100",
				)}
				value={colorLens}
				onChange={setColorLens}
				options={[
					{ value: "clusters", label: "Clusters", testid: "graph-lens-clusters" },
					{ value: "memory", label: "Memory", testid: "graph-lens-memory" },
					{ value: "frontier", label: "Frontier", testid: "graph-lens-frontier" },
				]}
			/>
			<div ref={setFolderFilterSlot} className="flex items-center" />
			{courseFilterBadge}
		</>
	);

	return (
		<div ref={bodyRef} className="relative h-dvh w-full overflow-hidden">
			{viewMode === "canvas" ? (
				<>
					{/* Dedicated top drag strip first in DOM so later lh-no-drag controls carve out */}
					<div className="lh-drag absolute inset-x-0 top-0 h-14" aria-hidden="true" />

					<GraphView
						colorLens={colorLens}
						courseNodeIds={courseNodeIds}
						folderFilterSlot={folderFilterSlot}
						leftControls={canvasLeftControls}
						onSnapshot={setSnapshot}
						onStartNodeSession={(node, mode) => startNodesSession([node], mode)}
						startingSession={launching}
						emptyActions={
							<>
								<Button
									type="button"
									size="sm"
									variant="outline"
									onClick={() => {
										const event = new CustomEvent("lh:open-notes-import", { cancelable: true });
										window.dispatchEvent(event);
										if (!event.defaultPrevented) {
											document.querySelector<HTMLButtonElement>('[data-testid="import-notes"]')?.click();
										}
									}}
								>
									Import notes
								</Button>
								<Button type="button" size="sm" onClick={() => router.push("/chat/new")}>
									Start a session
								</Button>
							</>
						}
					/>

					{/* Bottom-left editorial legend when a telemetry lens is active */}
					{colorLens !== "clusters" && (
						<div
							data-testid="graph-lens-legend"
							className="lh-no-drag pointer-events-none absolute bottom-3 left-3 z-10 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-card border border-border-subtle bg-surface-elevated px-3 py-2 text-xs text-ink-secondary"
						>
							{colorLens === "memory" ? (
								MEMORY_LEGEND_ITEMS.map((item) => (
									<span key={item.label} className="inline-flex items-center gap-1.5">
										<span
											className="size-2 shrink-0 rounded-full"
											style={{ backgroundColor: item.color }}
										/>
										<span>{item.label}</span>
									</span>
								))
							) : (
								<>
									<span className="inline-flex items-center gap-1.5 text-foreground">
										<span
											className="size-2 shrink-0 rounded-full ring-2 ring-accent-border"
											style={{ backgroundColor: "var(--accent-solid)" }}
										/>
										<span>Ready to Learn (Outer Fringe)</span>
									</span>
									<span className="inline-flex items-center gap-1.5">
										<span
											className="size-2 shrink-0 rounded-full"
											style={{ backgroundColor: "var(--ink-tertiary)" }}
										/>
										<span>Other Concepts</span>
									</span>
								</>
							)}
						</div>
					)}
				</>
			) : (
				<div className="flex h-full min-h-0 flex-col bg-background">
					<KnowledgeTableContent
						inline
						active
						selectMode
						leadingBarControls={
							<div className="flex flex-wrap items-center gap-2">
								{renderViewModeSwitch(false)}
								{courseFilterBadge}
							</div>
						}
						nodes={filteredPropositions}
						chains={filteredChains}
						sessions={snapshot?.sessions ?? {}}
						fileSources={snapshot?.fileSources ?? {}}
						nodeTelemetry={snapshot?.nodeTelemetry}
						onPracticeSelected={(nodes) => void startNodesSession(nodes, "practice")}
						onTeachSelected={(nodes) => void startNodesSession(nodes, "teach")}
						sessionLaunching={launching}
					/>
				</div>
			)}

			<SurfaceRegion target={surfaceTarget} />
		</div>
	);
}
