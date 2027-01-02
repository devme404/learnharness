"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
	ActivityIcon,
	BookOpenIcon,
	CalendarCheck2Icon,
	ChevronDownIcon,
	Code2Icon,
	CompassIcon,
	DumbbellIcon,
	NetworkIcon,
	PlusIcon,
	SearchIcon,
	SettingsIcon,
	ZapIcon,
} from "lucide-react";
import { ActivitySection, useActivity } from "@/components/activity-dock";
import { BrailleSpinner } from "@/components/braille-spinner";
import { INTERACTION_LAYER_Z_BASE } from "@/components/host-dialog";
import { useInteractionLayer, useOptionalInteractionLayers, type InteractionLayersController } from "@/components/interaction-layers";
import { useNotifyHub } from "@/components/server-events";
import { useSettingsDialog } from "@/components/settings/settings-dialog.tsx";
import { requestNotesImport } from "@/components/notes-import";
import { OverlayScrollArea } from "@/components/overlay-scroll";
import { useSidebar } from "@/components/sidebar-context";
import { Hint } from "@/components/ui/hint";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/primitives";
import { cn } from "@/lib/utils";
import { bindingForAction, formatBinding, kbdEventForAction } from "@/src/core";

/* ── The single context sidebar (design system v2, P2) ────────────────────
 *
 * The old shell stacked a 56px workspace rail and a 288px session list for
 * 344px of permanent chrome (24% of a 1440px window). One sidebar now does
 * both jobs: the five workspaces at the top, ONE contextual panel in the
 * middle (sessions / courses / repositories / a quiet canvas note), and the
 * app tools at the bottom. It collapses to the 56px icon rail; the header's
 * SidebarToggle is the reopen path, exactly as before.
 *
 * Electron mechanics are unchanged: the brand band keeps `.lh-drag` and
 * `.lh-lights-gutter`, the collapsed rail keeps `.lh-rail-top-clearance`,
 * every control is native (automatic no-drag carve-out), and the zoom
 * division still happens in globals.css.
 */

export const WORKSPACE_NAV = [
	{ id: "today", label: "Today", href: "/", icon: CalendarCheck2Icon, isActive: (p: string) => p === "/" },
	{ id: "courses", label: "Courses", href: "/courses", icon: BookOpenIcon, isActive: (p: string) => p.startsWith("/courses") },
	{ id: "graph", label: "Graph", href: "/graph", icon: NetworkIcon, isActive: (p: string) => p.startsWith("/graph") },
	{ id: "drills", label: "Drills", href: "/drills", icon: ZapIcon, isActive: (p: string) => p.startsWith("/drills") },
	{ id: "code", label: "Code", href: "/code", icon: Code2Icon, isActive: (p: string) => p.startsWith("/code") },
] as const;

/** Pending code-defense hotspots: the rail badge's one source. */
function usePendingHotspots(): number {
	const hub = useNotifyHub();
	const [count, setCount] = useState(0);
	const check = useCallback(async () => {
		if (typeof fetch !== "function") return;
		try {
			const res = await fetch("/api/local-projects", { cache: "no-store" });
			if (!res.ok) return;
			const data = (await res.json()) as { dailySummary?: { pendingHotspots?: number } };
			const pending = data.dailySummary?.pendingHotspots ?? 0;
			setCount(Number.isFinite(pending) ? pending : 0);
		} catch {
			/* offline or a test environment without a backend */
		}
	}, []);
	useEffect(() => {
		void check();
	}, [check]);
	useEffect(() => {
		if (!hub) return;
		const off = hub.subscribe("code-defense-changed", () => void check());
		return () => {
			off();
		};
	}, [hub, check]);
	return count;
}

interface PopoverCoords {
	left: number;
	bottom: number;
}

function measurePopoverCoords(trigger: HTMLElement | null): PopoverCoords {
	if (!trigger || typeof window === "undefined") return { left: 60, bottom: 12 };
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
			className="lh-no-drag fixed w-80 max-w-[calc(100vw-5rem)] overflow-hidden rounded-card border border-border-subtle bg-surface-elevated shadow-[var(--shadow-dialog)] [&>section]:border-t-0"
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
		<ActivityPopoverFrame popoverRef={popoverRef} triggerRef={triggerRef} zIndex={INTERACTION_LAYER_Z_BASE + layer.order} />,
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
	return <ActivityPopoverFrame popoverRef={popoverRef} triggerRef={triggerRef} zIndex={INTERACTION_LAYER_Z_BASE} />;
}

function ActivityTool({ collapsed }: { collapsed: boolean }) {
	const { feed } = useActivity();
	const controller = useOptionalInteractionLayers();
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const running = feed.jobs.length + (feed.pluginWorkers?.length ?? 0) + feed.extractions.length > 0;
	const button = (
		<button
			ref={triggerRef}
			type="button"
			aria-label="Background activity"
			aria-expanded={open}
			data-testid="rail-activity-trigger"
			onClick={() => setOpen((previous) => !previous)}
			className={cn(
				"lh-no-drag group relative flex h-8 items-center gap-2.5 rounded-control text-sm transition-colors",
				collapsed ? "w-10 justify-center px-0" : "w-full px-2",
				open ? "bg-surface-hover text-ink-primary" : "text-ink-secondary hover:bg-surface-hover hover:text-ink-primary",
			)}
		>
			<ActivityIcon className="size-4 shrink-0 text-ink-tertiary group-hover:text-ink-primary" strokeWidth={1.6} />
			{!collapsed && <span className="flex-1 text-left">Activity</span>}
			{running && (
				<span className="pointer-events-none absolute right-1.5 top-1.5 flex items-center justify-center">
					<BrailleSpinner className="h-2.5 text-accent-ink" label="Background activity running" />
				</span>
			)}
		</button>
	);
	return (
		<>
			{collapsed ? <Hint label="Background activity" side="right">{button}</Hint> : button}
			{open &&
				(controller ? (
					<LayeredActivityPopover controller={controller} triggerRef={triggerRef} onClose={() => setOpen(false)} />
				) : (
					<StandaloneActivityPopover triggerRef={triggerRef} onClose={() => setOpen(false)} />
				))}
		</>
	);
}

export function WorkspaceNav({ collapsed }: { collapsed: boolean }) {
	const pathname = usePathname() ?? "/";
	const pendingHotspots = usePendingHotspots();
	return (
		<nav
			aria-label="Workspace navigation"
			className={cn("flex shrink-0 flex-col gap-0.5 px-2 pb-2 pt-2", collapsed && "items-center")}
		>
			{WORKSPACE_NAV.map((item) => {
				const active = item.isActive(pathname);
				const link = (
					<Link
						key={item.id}
						href={item.href}
						aria-label={item.label}
						aria-current={active ? "page" : undefined}
						data-testid={`rail-nav-${item.id}`}
						className={cn(
							"lh-no-drag lh-sidebar-nav group relative flex h-8 items-center rounded-control border text-sm transition-colors",
							collapsed ? "w-10 justify-center px-0" : "gap-2.5 px-2",
							active
								? "border-border-subtle bg-surface-elevated font-medium text-ink-primary shadow-[var(--shadow-card)]"
								: "border-transparent text-ink-secondary hover:bg-surface-hover hover:text-ink-primary",
						)}
					>
						<item.icon
							className={cn(
								"size-4 shrink-0",
								active ? "text-accent-ink" : "text-ink-tertiary group-hover:text-ink-primary",
							)}
							strokeWidth={1.6}
						/>
						{!collapsed && <span className="truncate">{item.label}</span>}
						{item.id === "code" && pendingHotspots > 0 && (
							<span
								aria-label={`${pendingHotspots} pending code defense hotspots`}
								data-testid="rail-code-badge"
								className={cn(
									"flex items-center justify-center rounded-full border border-accent-border bg-accent-subtle font-medium leading-none text-accent-ink tabular-nums",
									collapsed
										? "absolute -right-0.5 -top-0.5 h-4 min-w-4 px-0.5 text-xs"
										: "ml-auto h-4 min-w-4 px-1 text-xs",
								)}
							>
								{pendingHotspots > 99 ? "99+" : pendingHotspots}
							</span>
						)}
					</Link>
				);
				return collapsed ? (
					<Hint key={item.id} label={item.label} side="right">
						{link}
					</Hint>
				) : (
					link
				);
			})}
		</nav>
	);
}

/** One primary door; the mode menu is the old three-button row folded in. */
export function NewSessionControl({ collapsed }: { collapsed: boolean }) {
	const router = useRouter();
	const [menuOpen, setMenuOpen] = useState(false);
	const rootRef = useRef<HTMLDivElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);
	const menuButtonRef = useRef<HTMLButtonElement>(null);
	const go = (href: string) => {
		setMenuOpen(false);
		router.push(href);
	};
	useEffect(() => {
		if (!menuOpen) return;
		const menuItems = () =>
			Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
		menuItems()[0]?.focus?.();
		const onPointerDown = (event: PointerEvent) => {
			if (rootRef.current?.contains(event.target as Node)) return;
			setMenuOpen(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				setMenuOpen(false);
				menuButtonRef.current?.focus?.();
				return;
			}
			if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
			const items = menuItems();
			if (items.length === 0) return;
			event.preventDefault();
			const current = items.indexOf(document.activeElement as HTMLButtonElement);
			const delta = event.key === "ArrowDown" ? 1 : -1;
			const next = current < 0 ? (delta === 1 ? 0 : items.length - 1) : (current + delta + items.length) % items.length;
			items[next]?.focus?.();
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [menuOpen]);
	if (collapsed) {
		return (
			<div className="flex shrink-0 justify-center px-2 py-2">
				<Hint label="New session" side="right">
					<button
						type="button"
						data-testid="new-session"
						aria-label="New session"
						onClick={() => go("/chat/new")}
						className="lh-no-drag flex size-8 items-center justify-center rounded-control bg-primary text-primary-foreground transition-opacity hover:opacity-90"
					>
						<PlusIcon className="size-4" strokeWidth={1.8} />
					</button>
				</Hint>
			</div>
		);
	}
	return (
		<div ref={rootRef} className="relative shrink-0 px-2 py-2">
			<div className="flex h-8 w-full items-stretch overflow-hidden rounded-control bg-primary text-primary-foreground">
				<button
					type="button"
					data-testid="new-session"
					onClick={() => go("/chat/new")}
					className="flex min-w-0 flex-1 items-center gap-2 px-2.5 text-sm font-medium transition-opacity hover:opacity-90"
				>
					<PlusIcon className="size-4 shrink-0" strokeWidth={1.8} />
					<span className="truncate">New session</span>
				</button>
				<span aria-hidden="true" className="my-1.5 w-px shrink-0 bg-primary-foreground/20" />
				<button
					ref={menuButtonRef}
					type="button"
					data-testid="new-session-menu"
					aria-label="New session mode"
					aria-haspopup="menu"
					aria-expanded={menuOpen}
					onClick={() => setMenuOpen((previous) => !previous)}
					className="flex w-8 shrink-0 items-center justify-center transition-opacity hover:opacity-85"
				>
					<ChevronDownIcon className="size-4" strokeWidth={1.6} />
				</button>
			</div>
			{menuOpen && (
				<div
					ref={menuRef}
					role="menu"
					aria-label="New session mode"
					className="absolute left-2 right-2 top-full z-30 mt-0.5 flex flex-col gap-0.5 rounded-card border border-border-subtle bg-surface-elevated p-1 shadow-[var(--shadow-popover)]"
				>
					<button type="button" role="menuitem" data-testid="new-session-teach" onClick={() => go("/chat/new")} className="flex h-7 items-center gap-2 rounded-control px-2 text-left text-sm text-ink-secondary hover:bg-surface-hover hover:text-ink-primary">
						<PlusIcon className="size-3.5" strokeWidth={1.6} /> Teach
					</button>
					<button type="button" role="menuitem" data-testid="new-session-practice" onClick={() => go("/chat/new?mode=practice")} className="flex h-7 items-center gap-2 rounded-control px-2 text-left text-sm text-ink-secondary hover:bg-surface-hover hover:text-ink-primary">
						<DumbbellIcon className="size-3.5" strokeWidth={1.6} /> Practice
					</button>
					<button type="button" role="menuitem" data-testid="new-session-explore" onClick={() => go("/chat/new?mode=free_explore")} className="flex h-7 items-center gap-2 rounded-control px-2 text-left text-sm text-ink-secondary hover:bg-surface-hover hover:text-ink-primary">
						<CompassIcon className="size-3.5" strokeWidth={1.6} /> Explore
					</button>
				</div>
			)}
		</div>
	);
}

export function SidebarFooter({ collapsed }: { collapsed: boolean }) {
	const { open: openSettings } = useSettingsDialog();
	const items = [
		{
			id: "command-palette",
			label: "Command palette",
			icon: SearchIcon,
			hint: formatBinding(bindingForAction("open-command-palette")),
			onClick: () => window.dispatchEvent(new CustomEvent(kbdEventForAction("open-command-palette"))),
		},
		{
			id: "settings",
			label: "Settings",
			icon: SettingsIcon,
			hint: formatBinding(bindingForAction("open-settings")),
			onClick: () => openSettings(),
		},
	] as const;
	return (
		<div className="mt-auto flex shrink-0 flex-col gap-0.5 border-t border-border-subtle p-2">
			<ActivityTool collapsed={collapsed} />
			{items.map((item) => {
				const button = (
					<button
						key={item.id}
						type="button"
						aria-label={item.label}
						data-testid={item.id === "command-palette" ? "rail-command-palette" : "settings-entry"}
						onClick={item.onClick}
						className={cn(
							"lh-no-drag group flex h-8 items-center gap-2.5 rounded-control text-sm text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary",
							collapsed ? "w-10 justify-center px-0" : "w-full px-2",
						)}
					>
						<item.icon className="size-4 shrink-0 text-ink-tertiary group-hover:text-ink-primary" strokeWidth={1.6} />
						{!collapsed && <span className="flex-1 text-left">{item.label}</span>}
						{!collapsed && item.hint && (
							<Kbd>
								<span suppressHydrationWarning>{item.hint}</span>
							</Kbd>
						)}
					</button>
				);
				return collapsed ? (
					<Hint key={item.id} label={item.label} side="right">
						{button}
					</Hint>
				) : (
					button
				);
			})}
		</div>
	);
}

function PanelHeader({ label, action }: { label: string; action?: ReactNode }) {
	return (
		<div className="flex shrink-0 items-center justify-between gap-2 px-3 pb-1 pt-2">
			<span className="text-xs font-medium text-ink-secondary">{label}</span>
			{action}
		</div>
	);
}

function PanelError({ message, onRetry }: { message: string; onRetry: () => void }) {
	return (
		<div role="alert" className="flex flex-col items-start gap-1.5">
			<p className="text-xs leading-relaxed text-ink-secondary">{message}</p>
			<Button type="button" size="xs" variant="outline" onClick={onRetry}>
				Retry
			</Button>
		</div>
	);
}

interface SidebarCourse {
	courseId: string;
	title: string;
	termId?: string;
}
interface SidebarTerm {
	termId: string;
	name: string;
}

/** Courses context: the course list + its terms, so the page keeps full width. */
export function CoursesContextPanel() {
	const router = useRouter();
	const [data, setData] = useState<{ courses: SidebarCourse[]; terms: SidebarTerm[] } | null>(null);
	const [failed, setFailed] = useState(false);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let cancelled = false;
		setFailed(false);
		setData(null);
		void fetch("/api/curriculum", { cache: "no-store" })
			.then(async (res) => {
				if (!res.ok) throw new Error("curriculum read failed");
				return (await res.json()) as { courses?: SidebarCourse[]; terms?: SidebarTerm[] };
			})
			.then((body) => {
				if (!cancelled) setData({ courses: body.courses ?? [], terms: body.terms ?? [] });
			})
			.catch(() => {
				if (!cancelled) setFailed(true);
			});
		return () => {
			cancelled = true;
		};
	}, [attempt]);
	const terms = data?.terms ?? [];
	const courses = data?.courses ?? [];
	const grouped = [
		...terms.map((term) => ({ term, courses: courses.filter((course) => course.termId === term.termId) })),
		{
			term: null,
			courses: courses.filter((course) => !course.termId || !terms.some((term) => term.termId === course.termId)),
		},
	].filter((group) => group.courses.length > 0);
	return (
		<div className="flex min-h-0 flex-1 flex-col border-t border-border-subtle">
			<PanelHeader
				label="Courses"
				action={<Link href="/courses?tab=new" className="text-xs text-ink-secondary hover:text-ink-primary">Import</Link>}
			/>
			<OverlayScrollArea className="flex min-h-0 flex-1 flex-col">
				{failed ? (
					<div className="px-3 py-2">
						<PanelError message="Courses could not be loaded." onRetry={() => setAttempt((n) => n + 1)} />
					</div>
				) : data === null ? (
					<p role="status" className="px-3 py-2 text-sm text-ink-secondary">Loading…</p>
				) : courses.length === 0 ? (
					<p className="px-3 py-2 text-sm text-ink-secondary">No courses yet.</p>
				) : (
					<div className="flex flex-col pb-2">
						{grouped.map((group) => (
							<div key={group.term?.termId ?? "unfiled"}>
								<p className="px-3 pb-1 pt-2 text-xs font-medium text-ink-tertiary">
									{group.term?.name ?? "Unfiled"}
								</p>
								<ul className="flex flex-col gap-0.5 px-2">
									{group.courses.map((course) => (
										<li key={course.courseId}>
											<button
												type="button"
												onClick={() => router.push(`/courses?course=${encodeURIComponent(course.courseId)}`)}
												className="group flex h-8 w-full items-center gap-2 rounded-control px-2 text-left text-sm text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
											>
												<BookOpenIcon className="size-3.5 shrink-0 text-ink-tertiary group-hover:text-ink-primary" strokeWidth={1.6} />
												<span className="min-w-0 flex-1 truncate">{course.title}</span>
											</button>
										</li>
									))}
								</ul>
							</div>
						))}
					</div>
				)}
			</OverlayScrollArea>
		</div>
	);
}

/** Code context: the connected repositories, mirroring the page's left rail. */
export function CodeContextPanel() {
	const router = useRouter();
	const [projects, setProjects] = useState<Array<{ projectId: string; name: string }> | null>(null);
	const [failed, setFailed] = useState(false);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let cancelled = false;
		setFailed(false);
		setProjects(null);
		void fetch("/api/local-projects", { cache: "no-store" })
			.then(async (res) => {
				if (!res.ok) throw new Error("projects read failed");
				return (await res.json()) as { projects?: Array<{ projectId: string; name: string }> };
			})
			.then((body) => {
				if (!cancelled) setProjects(body.projects ?? []);
			})
			.catch(() => {
				if (!cancelled) setFailed(true);
			});
		return () => {
			cancelled = true;
		};
	}, [attempt]);
	return (
		<div className="flex min-h-0 flex-1 flex-col border-t border-border-subtle">
			<PanelHeader
				label="Repositories"
				action={<Link href="/code" className="text-xs text-ink-secondary hover:text-ink-primary">Code</Link>}
			/>
			<OverlayScrollArea className="flex min-h-0 flex-1 flex-col">
				{failed ? (
					<div className="px-3 py-2">
						<PanelError message="Repositories could not be loaded." onRetry={() => setAttempt((n) => n + 1)} />
					</div>
				) : projects === null ? (
					<p role="status" className="px-3 py-2 text-sm text-ink-secondary">Loading…</p>
				) : projects.length === 0 ? (
					<p className="px-3 py-2 text-sm leading-relaxed text-ink-secondary">
						No repositories connected. Bind one from the Code workspace.
					</p>
				) : (
					<ul className="flex flex-col gap-0.5 px-2 pb-2">
						{projects.map((project) => (
							<li key={project.projectId}>
								<button
									type="button"
									onClick={() => router.push("/code")}
									className="group flex h-8 w-full items-center gap-2 rounded-control px-2 text-left text-sm text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
								>
									<Code2Icon className="size-3.5 shrink-0 text-ink-tertiary group-hover:text-ink-primary" strokeWidth={1.6} />
									<span className="min-w-0 flex-1 truncate">{project.name}</span>
								</button>
							</li>
						))}
					</ul>
				)}
			</OverlayScrollArea>
		</div>
	);
}

/** Graph/Drills: kept for callers that still import it; the two routes now
 *  mount real context panels below. */
export function CanvasContextPanel({ label }: { label: string }) {
	return (
		<div className="flex min-h-0 flex-1 flex-col border-t border-border-subtle">
			<PanelHeader label={label} />
			<p className="px-3 py-2 text-sm leading-relaxed text-ink-secondary">
				Full-canvas workspace.
			</p>
		</div>
	);
}

/** Graph context: a quiet size read plus the two ways into the graph. */
export function GraphContextPanel() {
	const [summary, setSummary] = useState<{ propositions: number; clusters: number } | null>(null);
	const load = useCallback(async () => {
		if (typeof fetch !== "function") return;
		try {
			// The counts facet, not the snapshot: the canvas already reads the
			// full graph, and this panel only prints its size.
			const res = await fetch("/api/graph/counts", { cache: "no-store" });
			if (!res.ok) return;
			const body = (await res.json()) as { propositions?: unknown; clusters?: unknown };
			setSummary({
				propositions: typeof body.propositions === "number" ? body.propositions : 0,
				clusters: typeof body.clusters === "number" ? body.clusters : 0,
			});
		} catch {
			/* offline or a test environment without a backend — stay quiet */
		}
	}, []);
	useEffect(() => {
		void load();
	}, [load]);
	useEffect(() => {
		const onRevision = () => void load();
		window.addEventListener("lh:graph-revision", onRevision);
		return () => window.removeEventListener("lh:graph-revision", onRevision);
	}, [load]);
	const empty = summary !== null && summary.propositions === 0;
	return (
		<div className="flex min-h-0 flex-1 flex-col border-t border-border-subtle">
			<PanelHeader
				label="Graph"
				action={
					summary !== null ? (
						<span className="text-xs tabular-nums text-ink-tertiary">
							{summary.propositions} {summary.propositions === 1 ? "node" : "nodes"}
						</span>
					) : undefined
				}
			/>
			<OverlayScrollArea className="flex min-h-0 flex-1 flex-col">
				{summary === null ? null : empty ? (
					<div className="flex flex-col items-start gap-2 px-3 py-2">
						<p className="text-sm leading-relaxed text-ink-secondary">
							Import notes or start a session to grow your knowledge graph.
						</p>
						<Button
							type="button"
							size="xs"
							variant="outline"
							onClick={() => requestNotesImport()}
						>
							Import notes
						</Button>
					</div>
				) : (
					<div className="flex flex-col gap-3 px-3 py-2">
						<dl className="flex items-center gap-5 text-xs">
							<div className="flex flex-col gap-0.5">
								<dt className="text-ink-tertiary">Concepts</dt>
								<dd className="tabular-nums text-ink-primary">{summary.propositions}</dd>
							</div>
							<div className="flex flex-col gap-0.5">
								<dt className="text-ink-tertiary">Clusters</dt>
								<dd className="tabular-nums text-ink-primary">{summary.clusters}</dd>
							</div>
						</dl>
						<p className="text-xs leading-relaxed text-ink-tertiary">
							Drag the canvas to pan. Click a node to inspect it or start learning from it.
						</p>
					</div>
				)}
			</OverlayScrollArea>
		</div>
	);
}

/** Drills context: the course shortcuts the drill queue can be scoped to. */
export function DrillsContextPanel() {
	const [courses, setCourses] = useState<SidebarCourse[] | null>(null);
	/** A failed read is NOT an empty one: "no courses yet" off a broken read
	 *  would tell the learner to re-import material they already have. */
	const [failed, setFailed] = useState(false);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let cancelled = false;
		setFailed(false);
		setCourses(null);
		void fetch("/api/curriculum", { cache: "no-store" })
			.then((res) => (res.ok ? (res.json() as Promise<{ courses?: SidebarCourse[] }>) : null))
			.then((body) => {
				if (cancelled) return;
				if (body === null) {
					setFailed(true);
					return;
				}
				setCourses(body.courses ?? []);
			})
			.catch(() => {
				if (!cancelled) setFailed(true);
			});
		return () => {
			cancelled = true;
		};
	}, [attempt]);
	return (
		<div className="flex min-h-0 flex-1 flex-col border-t border-border-subtle">
			<PanelHeader
				label="Drills"
				action={<Link href="/drills" className="text-xs text-ink-secondary hover:text-ink-primary">All courses</Link>}
			/>
			<OverlayScrollArea className="flex min-h-0 flex-1 flex-col">
				{failed ? (
					<div className="px-3 py-2">
						<PanelError message="Courses could not be loaded." onRetry={() => setAttempt((n) => n + 1)} />
					</div>
				) : courses === null ? (
					<p role="status" className="px-3 py-2 text-sm text-ink-secondary">Loading…</p>
				) : courses.length === 0 ? (
					<p className="px-3 py-2 text-sm leading-relaxed text-ink-secondary">
						No courses yet. Import a syllabus to drill its chapters.
					</p>
				) : (
					<ul className="flex flex-col gap-0.5 px-2 pb-2">
						{courses.map((course) => (
							<li key={course.courseId}>
								<Link
									href={`/drills?course=${encodeURIComponent(course.courseId)}`}
									className="flex h-8 w-full items-center gap-2 rounded-control px-2 text-left text-sm text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
								>
									<ZapIcon className="size-3.5 shrink-0" strokeWidth={1.6} />
									<span className="min-w-0 flex-1 truncate">{course.title || course.courseId}</span>
								</Link>
							</li>
						))}
					</ul>
				)}
			</OverlayScrollArea>
			<div className="shrink-0 px-3 pb-1 pt-2">
				<div className="flex flex-col gap-1 rounded-control bg-surface-canvas px-2.5 py-2 text-xs text-ink-secondary">
					<span className="flex items-center gap-1.5">
						<Kbd>1–5</Kbd> Confidence
					</span>
					<span className="flex items-center gap-1.5">
						<Kbd>↵</Kbd> Submit / Next
					</span>
				</div>
			</div>
		</div>
	);
}

/** The one sidebar: workspace nav + route context + app tools. */
