"use client";

/**
 * The app frame: provider wiring lives in sidebar-context.tsx, the session
 * list in sidebar-sessions-panel.tsx, and the workspace/context panels in
 * sidebar-workspace-panels.tsx. This file keeps the composed AppSidebar,
 * AppShell, and the public re-exports every caller/tests already use.
 */
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { PanelLeftCloseIcon } from "lucide-react";
import { LhMark } from "@/components/lh-mark";
import { DeepLinkBridge } from "@/components/deep-link-bridge";
import { keepShortcutsAcrossLaunches } from "@/components/saved-shortcuts";
import { KeyboardShortcuts } from "@/components/keyboard-shortcuts";
import { CommandPalette } from "@/components/workspace/command-palette";
import { SettingsDialogProvider } from "@/components/settings/settings-dialog.tsx";
import { InteractionLayersProvider, useOptionalInteractionLayers } from "@/components/interaction-layers";
import { PluginWidgets } from "@/components/plugins";
import { StartupMessage } from "@/components/startup-message";
import { HostContentRootContext, HostRouteLifetimeProvider } from "@/components/host-content-root";
import { FilePathDropZone } from "@/components/file-path-drop-zone";
import { useSidebar } from "@/components/sidebar-context";
import { SessionsPanel } from "@/components/sidebar-sessions-panel";
import {
	DrillsContextPanel,
	GraphContextPanel,
	NewSessionControl,
	SidebarFooter,
	WorkspaceNav,
} from "@/components/sidebar-workspace-panels";
import { Hint } from "@/components/ui/hint";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export { SidebarProvider, useSidebar, useSidebarAutoCollapse, SidebarToggle, SidebarToggleSpacer } from "@/components/sidebar-context";
export { SessionRow, RenameRow, timeAgo } from "@/components/sidebar-session-rows";

/** Mirrors electron/main.cjs and sidebar-context (upstream right-panel uses it). */
export const SIDEBAR_AUTOCLOSE = 928;

// At module scope, so saved shortcuts are in place before anything takes a key.
if (typeof window !== "undefined") keepShortcutsAcrossLaunches(window);

export function AppSidebar() {
	const { open, toggle, drawerOpen, isNarrowBrowser, closeDrawer } = useSidebar();
	const interactionLayers = useOptionalInteractionLayers();
	const pathname = usePathname() ?? "/";
	const prevPathnameRef = useRef(pathname);
	const asDrawer = isNarrowBrowser && drawerOpen;
	const showExpanded = open || asDrawer;

	useEffect(() => {
		if (prevPathnameRef.current !== pathname) {
			prevPathnameRef.current = pathname;
			if (drawerOpen) closeDrawer();
		}
	}, [pathname, drawerOpen, closeDrawer]);

	useEffect(() => {
		if (!drawerOpen) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			if (interactionLayers?.getTopLayer() != null) return;
			event.preventDefault();
			closeDrawer();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [drawerOpen, closeDrawer, interactionLayers]);

	const context = !showExpanded ? null : pathname.startsWith("/graph") ? (
		<GraphContextPanel />
	) : pathname.startsWith("/drills") ? (
		<DrillsContextPanel />
	) : (
		<SessionsPanel />
	);
	return (
		<>
			{asDrawer && (
				<>
					<div aria-hidden="true" className="w-14 shrink-0" />
					<div
						aria-hidden="true"
						data-testid="sidebar-drawer-scrim"
						onClick={closeDrawer}
						className="fixed inset-0 z-30 bg-[rgb(0_0_0/0.28)]"
					/>
				</>
			)}
			<aside
				data-testid="app-sidebar"
				data-sidebar-state={showExpanded ? "open" : "collapsed"}
				aria-label="Workspace sidebar"
				role={asDrawer ? "dialog" : undefined}
				aria-modal={asDrawer ? true : undefined}
				className={cn(
					"sidebar-motion flex shrink-0 flex-col overflow-hidden border-r border-border-subtle bg-surface-subtle duration-200",
					asDrawer
						? "fixed inset-y-0 left-0 z-40 w-60 shadow-[var(--shadow-dialog)]"
						: cn("relative", showExpanded ? "w-60" : "w-14"),
				)}
			>
				<div className={cn("flex h-full flex-col", showExpanded ? "w-60" : "w-14")}>
					{showExpanded ? (
						<header className="lh-drag lh-lights-gutter flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3">
							<Link
								href="/"
								aria-label="Home"
								className="lh-no-drag flex min-w-0 items-center gap-2.5 rounded-control px-1 py-1 transition-colors hover:bg-surface-hover"
							>
								<span
									aria-hidden="true"
									className="flex size-7 shrink-0 items-center justify-center rounded-control border border-border-subtle bg-surface-elevated"
								>
									<LhMark className="size-4" />
								</span>
								<span className="min-w-0 truncate text-sm font-semibold tracking-tight text-ink-primary">Dtudy</span>
							</Link>
							<Hint label="Collapse sidebar" action="toggle-sidebar">
								<button
									type="button"
									aria-label="Collapse sidebar"
									data-testid="rail-sidebar-toggle"
									onClick={toggle}
									className="lh-no-drag flex size-7 shrink-0 items-center justify-center rounded-control text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
								>
									<PanelLeftCloseIcon className="size-4" strokeWidth={1.6} />
								</button>
							</Hint>
						</header>
					) : (
						<>
							<div aria-hidden="true" className="lh-drag lh-rail-top-clearance w-full shrink-0" />
							<div className="lh-drag flex h-10 shrink-0 items-center justify-center">
								<Link
									href="/"
									aria-label="Home"
									className="lh-no-drag flex size-8 items-center justify-center rounded-control border border-border-subtle bg-surface-elevated"
								>
									<LhMark className="size-4" />
								</Link>
							</div>
						</>
					)}
					<WorkspaceNav collapsed={!showExpanded} />
					<NewSessionControl collapsed={!showExpanded} />
					{context}
					<SidebarFooter collapsed={!showExpanded} />
				</div>
			</aside>
		</>
	);
}

/** The app frame: sidebar inline + content. Rendered once in the root layout. */
export function AppShell({ children }: { children: React.ReactNode }) {
	const [contentRoot, setContentRoot] = useState<HTMLElement | null>(null);
	const pathname = usePathname();
	return (
		<TooltipProvider>
			<HostRouteLifetimeProvider pathname={pathname}>
				<HostContentRootContext.Provider value={contentRoot}>
					<InteractionLayersProvider><SettingsDialogProvider>
						<AppSidebar />
						<FilePathDropZone className="relative isolate min-w-0 flex-1" onContentRoot={setContentRoot}>{children}</FilePathDropZone>
						{/* The single document-level keydown listener (keyboard wave A) —
						    after the content in the tree, but it's window-level so order only
						    matters for the events it dispatches, never for DOM priority. */}
						<KeyboardShortcuts />
						<CommandPalette />
						<PluginWidgets />
						<DeepLinkBridge />
						<StartupMessage />
					</SettingsDialogProvider></InteractionLayersProvider>
				</HostContentRootContext.Provider>
			</HostRouteLifetimeProvider>
		</TooltipProvider>
	);
}
