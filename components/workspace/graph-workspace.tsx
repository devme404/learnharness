"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { KnowledgeTableContent } from "@/components/chain-table";
import { GraphView, type GraphColorLens } from "@/components/graph-view";
import { SurfaceRegion, usePageSurfaceBoundary } from "@/components/plugin-surfaces";
import { useServerEvent, useServerResync } from "@/components/server-events";
import { selectedModelUnavailable, useModelSetup } from "@/components/setup-cta";
import { SidebarToggle } from "@/components/sidebar";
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
			const strong = catalog?.slots.strong?.model;
			if (
				selectedModelUnavailable(
					catalog,
					strong ? `${strong.provider}:${strong.id}` : undefined,
				)
			) {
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
					JSON.stringify(catalog?.slots.strong),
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
		<div
			role="group"
			aria-label="View mode"
			className={`lh-no-drag flex shrink-0 items-center rounded-card border border-border/80 bg-card/85 p-0.5 ${
				floating ? "shadow-[var(--shadow-popover)] backdrop-blur" : ""
			}`}
		>
			<button
				type="button"
				data-testid="graph-mode-canvas"
				aria-pressed={viewMode === "canvas"}
				onClick={() => setViewMode("canvas")}
				className={`rounded-card px-2.5 py-1 text-xs font-medium transition-colors ${
					viewMode === "canvas"
						? "bg-primary text-primary-foreground"
						: "text-muted-foreground hover:bg-accent hover:text-foreground"
				}`}
			>
				Canvas
			</button>
			<button
				type="button"
				data-testid="graph-mode-table"
				aria-pressed={viewMode === "table"}
				onClick={() => setViewMode("table")}
				className={`rounded-card px-2.5 py-1 text-xs font-medium transition-colors ${
					viewMode === "table"
						? "bg-primary text-primary-foreground"
						: "text-muted-foreground hover:bg-accent hover:text-foreground"
				}`}
			>
				Table
			</button>
		</div>
	);

	return (
		<div ref={bodyRef} className="relative h-dvh w-full overflow-hidden">
			{viewMode === "canvas" ? (
				<>
					{/* Dedicated top drag strip first in DOM so later lh-no-drag controls carve out */}
					<div className="lh-drag absolute inset-x-0 top-0 h-14" aria-hidden="true" />

					<GraphView
						colorLens={colorLens}
						folderFilterSlot={folderFilterSlot}
						onSnapshot={setSnapshot}
						onStartNodeSession={(node, mode) => startNodesSession([node], mode)}
						startingSession={launching}
					/>

					{/* Floating top-left editorial control bar */}
					<div
						data-testid="graph-top-left-controls"
						className="lh-no-drag absolute left-3 top-2.5 z-20 flex max-w-[calc(100%-1.5rem)] flex-wrap items-center gap-2"
					>
						<SidebarToggle />
						{renderViewModeSwitch(true)}
						<div
							role="group"
							aria-label="Color lens"
							className="flex shrink-0 items-center rounded-card border border-border/80 bg-card/85 p-0.5 shadow-[var(--shadow-popover)] backdrop-blur"
						>
							{(
								[
									{ id: "clusters", label: "Clusters" },
									{ id: "memory", label: "Memory" },
									{ id: "frontier", label: "Frontier" },
								] as const
							).map((lens) => (
								<button
									key={lens.id}
									type="button"
									data-testid={`graph-lens-${lens.id}`}
									aria-pressed={colorLens === lens.id}
									onClick={() => setColorLens(lens.id)}
									className={`rounded-card px-2.5 py-1 text-xs font-medium transition-colors ${
										colorLens === lens.id
											? "bg-primary text-primary-foreground"
											: "text-muted-foreground hover:bg-accent hover:text-foreground"
									}`}
								>
									{lens.label}
								</button>
							))}
						</div>
						<div ref={setFolderFilterSlot} className="flex items-center" />
					</div>

					{/* Bottom-left editorial legend when a telemetry lens is active */}
					{colorLens !== "clusters" && (
						<div
							data-testid="graph-lens-legend"
							className="lh-no-drag pointer-events-none absolute bottom-3 left-3 z-10 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-card border border-border/80 bg-card/90 px-3 py-2 text-xs text-muted-foreground shadow-[var(--shadow-popover)] backdrop-blur"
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
						leadingBarControls={renderViewModeSwitch(false)}
						nodes={snapshot?.propositions ?? []}
						chains={snapshot?.chains ?? []}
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
