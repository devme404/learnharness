"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
	ActivityIcon,
	BookOpenIcon,
	CalendarCheck2Icon,
	Code2Icon,
	NetworkIcon,
	PanelLeftIcon,
	SearchIcon,
	SettingsIcon,
	ZapIcon,
} from "lucide-react";
import { ActivitySection, useActivity } from "@/components/activity-dock";
import { BrailleSpinner } from "@/components/braille-spinner";
import { INTERACTION_LAYER_Z_BASE } from "@/components/host-dialog";
import {
	useInteractionLayer,
	useOptionalInteractionLayers,
	type InteractionLayersController,
} from "@/components/interaction-layers";
import { useNotifyHub } from "@/components/server-events";
import { useSettingsDialog } from "@/components/settings/settings-dialog.tsx";
import { useSidebar } from "@/components/sidebar";
import { Hint } from "@/components/ui/hint";
import { cn } from "@/lib/utils";
import { kbdEventForAction } from "@/src/core";

const RAIL_ITEMS = [
	{
		id: "today",
		label: "Today",
		href: "/",
		icon: CalendarCheck2Icon,
		isActive: (pathname: string) => pathname === "/",
	},
	{
		id: "courses",
		label: "Courses",
		href: "/courses",
		icon: BookOpenIcon,
		isActive: (pathname: string) => pathname.startsWith("/courses"),
	},
	{
		id: "graph",
		label: "Graph",
		href: "/graph",
		icon: NetworkIcon,
		isActive: (pathname: string) => pathname.startsWith("/graph"),
	},
	{
		id: "drills",
		label: "Drills",
		href: "/drills",
		icon: ZapIcon,
		isActive: (pathname: string) => pathname.startsWith("/drills"),
	},
	{
		id: "code",
		label: "Code",
		href: "/code",
		icon: Code2Icon,
		isActive: (pathname: string) => pathname.startsWith("/code"),
	},
] as const;

interface PopoverCoords {
	left: number;
	bottom: number;
}

function measurePopoverCoords(trigger: HTMLElement | null): PopoverCoords {
	if (!trigger || typeof window === "undefined") return { left: 64, bottom: 12 };
	const rect = trigger.getBoundingClientRect();
	return {
		left: Math.round(rect.right + 8),
		bottom: Math.max(12, Math.round(window.innerHeight - rect.bottom)),
	};
}

function ActivityPopoverFrame({
	popoverRef,
	triggerRef,
	zIndex,
}: {
	popoverRef: RefObject<HTMLDivElement | null>;
	triggerRef: RefObject<HTMLButtonElement | null>;
	zIndex: number;
}) {
	const [coords, setCoords] = useState<PopoverCoords>(() => measurePopoverCoords(triggerRef.current));

	useLayoutEffect(() => {
		const update = () => setCoords(measurePopoverCoords(triggerRef.current));
		update();
		window.addEventListener("resize", update);
		return () => window.removeEventListener("resize", update);
	}, [triggerRef]);

	return (
		<div
			ref={popoverRef}
			role="dialog"
			aria-label="Background activity"
			data-testid="rail-activity-popover"
			style={{ left: coords.left, bottom: coords.bottom, zIndex }}
			className="lh-no-drag fixed w-80 max-w-[calc(100vw-5rem)] overflow-hidden rounded-card border border-border bg-card shadow-[var(--shadow-popover)] [&>section]:border-t-0"
		>
			<ActivitySection />
		</div>
	);
}

function LayeredActivityPopover({
	controller,
	triggerRef,
	onClose,
}: {
	controller: InteractionLayersController;
	triggerRef: RefObject<HTMLButtonElement | null>;
	onClose: () => void;
}) {
	const popoverRef = useRef<HTMLDivElement>(null);
	const layer = useInteractionLayer({
		kind: "popup",
		enabled: true,
		rootRef: popoverRef,
		anchorRef: triggerRef,
		onClose: () => {
			onClose();
			return "closed";
		},
	});
	const portalTarget = controller.getPortalContainer(triggerRef.current);

	useEffect(() => {
		const onPointerDown = (e: PointerEvent) => {
			if (!controller.isElementEligible(popoverRef.current)) return;
			const target = e.target as Node;
			if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
			onClose();
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [controller, triggerRef, onClose]);

	if (!portalTarget) return null;
	return createPortal(
		<ActivityPopoverFrame
			popoverRef={popoverRef}
			triggerRef={triggerRef}
			zIndex={INTERACTION_LAYER_Z_BASE + layer.order}
		/>,
		portalTarget,
	);
}

function StandaloneActivityPopover({
	triggerRef,
	onClose,
}: {
	triggerRef: RefObject<HTMLButtonElement | null>;
	onClose: () => void;
}) {
	const popoverRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const onPointerDown = (e: PointerEvent) => {
			const target = e.target as Node;
			if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
			onClose();
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				onClose();
			}
		};
		document.addEventListener("pointerdown", onPointerDown);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [triggerRef, onClose]);

	return (
		<ActivityPopoverFrame
			popoverRef={popoverRef}
			triggerRef={triggerRef}
			zIndex={INTERACTION_LAYER_Z_BASE}
		/>
	);
}

/**
 * Fixed 56px workspace navigation rail on the far left of AppShell.
 */
export function AppRail() {
	const pathname = usePathname() ?? "/";
	const { open: sidebarOpen, toggle: toggleSidebar } = useSidebar();
	const { open: openSettings } = useSettingsDialog();
	const { feed } = useActivity();
	const controller = useOptionalInteractionLayers();
	const hub = useNotifyHub();

	const [pendingHotspots, setPendingHotspots] = useState(0);
	const [activityOpen, setActivityOpen] = useState(false);
	const activityTriggerRef = useRef<HTMLButtonElement>(null);

	const checkHotspots = useCallback(async () => {
		if (typeof fetch !== "function") return;
		try {
			const res = await fetch("/api/local-projects", { cache: "no-store" });
			if (!res.ok) return;
			const data = (await res.json()) as {
				dailySummary?: { pendingHotspots?: number };
			};
			const count = data.dailySummary?.pendingHotspots ?? 0;
			setPendingHotspots(Number.isFinite(count) ? count : 0);
		} catch {
			// Offline or test environment without backend
		}
	}, []);

	useEffect(() => {
		void checkHotspots();
	}, [checkHotspots]);

	useEffect(() => {
		if (!hub) return;
		const off = hub.subscribe("code-defense-changed", () => {
			void checkHotspots();
		});
		return () => {
			off();
		};
	}, [hub, checkHotspots]);

	const activeCount = feed.jobs.length + (feed.pluginWorkers?.length ?? 0) + feed.extractions.length;
	const hasActiveActivity = activeCount > 0;

	return (
		<aside
			data-testid="app-rail"
			className="flex w-14 shrink-0 flex-col items-center border-r border-border/60 bg-background/95"
		>
			<div aria-hidden="true" className="lh-drag lh-rail-top-clearance h-0 w-full shrink-0" />
			<div className="flex min-h-0 w-full flex-1 flex-col items-center justify-between py-3">
			<nav aria-label="Workspace navigation" className="flex flex-col items-center gap-1.5">
				{RAIL_ITEMS.map((item) => {
					const active = item.isActive(pathname);
					const showBadge = item.id === "code" && pendingHotspots > 0;
					return (
						<Hint key={item.id} label={item.label} side="right">
							<Link
								href={item.href}
								aria-label={item.label}
								aria-current={active ? "page" : undefined}
								data-testid={`rail-nav-${item.id}`}
								className={cn(
									"lh-no-drag relative flex size-10 items-center justify-center rounded-card transition-colors",
									active
										? "bg-accent text-foreground"
										: "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
								)}
							>
								{active && (
									<span
										aria-hidden="true"
										className="absolute -left-2 bottom-2 top-2 w-0.5 rounded-r bg-[var(--lh-accent)]"
									/>
								)}
								<item.icon className="size-[18px]" />
								{showBadge && (
									<span
										aria-label={`${pendingHotspots} pending code defense hotspots`}
										data-testid="rail-code-badge"
										className="absolute right-2 top-2 size-1.5 rounded-full bg-[var(--lh-accent)]"
									/>
								)}
							</Link>
						</Hint>
					);
				})}
			</nav>

			<div className="flex flex-col items-center gap-1.5">
				<Hint label="Command palette" action="open-command-palette" side="right">
					<button
						type="button"
						aria-label="Command palette"
						data-testid="rail-command-palette"
						onClick={() => window.dispatchEvent(new CustomEvent(kbdEventForAction("open-command-palette")))}
						className="lh-no-drag flex size-10 items-center justify-center rounded-card text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
					>
						<SearchIcon className="size-[18px]" />
					</button>
				</Hint>

				<Hint label="Sessions" action="toggle-sidebar" side="right">
					<button
						type="button"
						aria-label="Sessions"
						aria-pressed={sidebarOpen}
						data-testid="rail-sidebar-toggle"
						onClick={toggleSidebar}
						className={cn(
							"lh-no-drag flex size-10 items-center justify-center rounded-card transition-colors",
							sidebarOpen
								? "bg-accent/70 text-foreground"
								: "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
						)}
					>
						<PanelLeftIcon className="size-[18px]" />
					</button>
				</Hint>

				<Hint label="Background activity" side="right">
					<button
						ref={activityTriggerRef}
						type="button"
						aria-label="Background activity"
						aria-expanded={activityOpen}
						data-testid="rail-activity-trigger"
						onClick={() => setActivityOpen((prev) => !prev)}
						className={cn(
							"lh-no-drag relative flex size-10 items-center justify-center rounded-card transition-colors",
							activityOpen
								? "bg-accent text-foreground"
								: "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
						)}
					>
						<ActivityIcon className="size-[18px]" />
						{hasActiveActivity && (
							<span className="pointer-events-none absolute right-1.5 top-1.5 flex items-center justify-center">
								<BrailleSpinner className="h-2.5 text-[var(--lh-accent)]" label="Background activity running" />
							</span>
						)}
					</button>
				</Hint>

				<Hint label="Settings" action="open-settings" side="right">
					<button
						type="button"
						aria-label="Settings"
						data-testid="settings-entry"
						onClick={() => openSettings()}
						className="lh-no-drag flex size-10 items-center justify-center rounded-card text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
					>
						<SettingsIcon className="size-[18px]" />
					</button>
				</Hint>
			</div>
			</div>

			{activityOpen &&
				(controller ? (
					<LayeredActivityPopover
						controller={controller}
						triggerRef={activityTriggerRef}
						onClose={() => setActivityOpen(false)}
					/>
				) : (
					<StandaloneActivityPopover
						triggerRef={activityTriggerRef}
						onClose={() => setActivityOpen(false)}
					/>
				))}
		</aside>
	);
}
