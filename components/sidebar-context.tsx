"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { PanelLeftOpenIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";
import { cn } from "@/lib/utils";
import { kbdEventForAction, type ThemeMode } from "@/src/core";
import { notifySettingsSaved } from "@/components/settings-signal";
import type { ChatGPTControlBridge, NativeSubscriptionControlBridge } from "@/src/core";
import type { UpdateState } from "@/components/settings/update-settings.tsx";
import type { StartupMessageOffer } from "@/components/startup-message";
import type { DesktopUIPreferences } from "@/components/ui-preferences";

const STORAGE_KEY = "lh:sidebar-open";
const SIDEBAR_COOKIE = "lh_sidebar_open";

function writeSidebarCookie(next: boolean) {
	if (typeof document === "undefined") return;
	document.cookie = `${SIDEBAR_COOKIE}=${next ? "1" : "0"}; path=/; max-age=31536000; SameSite=Lax`;
}

function persistSidebarPref(next: boolean) {
	localStorage.setItem(STORAGE_KEY, next ? "1" : "0");
	writeSidebarCookie(next);
}

/*
 * Narrow-window behavior (owner, 2026-09-17): below SIDEBAR_AUTOCLOSE the
 * sidebar would squeeze the page below the 640px window floor (the two
 * numbers compose: 640 + 288 sidebar = 928), so it auto-closes — and
 * auto-RESTORES when the window widens again (owner choice: the sidebar
 * pops back, not a manual re-open). The whole behavior is one expression:
 * rendered = pref && !narrow, where pref is the persisted user choice.
 * Manual closes persist and stay closed; auto-close does not touch the
 * preference. Opening the sidebar while narrow asks the Electron shell to
 * widen the window to the threshold (window.lh.expandWindow, IPC in
 * electron/main.cjs) — the resize listener flips `narrow` and the sidebar
 * appears. In the plain browser there is no window to widen and no
 * suppression — a narrow tab opens the sidebar if the user says so.
 *
 * Mirrors SIDEBAR_AUTOCLOSE in electron/main.cjs — keep in sync.
 */
const SIDEBAR_AUTOCLOSE = 928;

// Module scope, guarded for SSR (the server has no navigator).
const IS_ELECTRON = typeof navigator !== "undefined" && navigator.userAgent.includes("Electron");

declare global {
	interface Window {
		/** Preload bridge (electron/preload.cjs) — Electron only, absent in the browser. */
		lh?: {
			/** Read-only host OS; determines the native-control gutter. */
			platform?: string;
			/** Resolve an OS-backed File without copying/uploading its contents. */
			getPathForFile?: (file: File) => string;
			/** Choose one original directory path, without reading its contents. */
			chooseAttachmentFolder?: () => Promise<string | null>;
			/** Open only the app-owned community plugins directory. */
			openPluginsFolder?: () => Promise<void>;
			/** Host-owned device UI preferences. Not a plugin API. */
			uiPreferences?: DesktopUIPreferences;
			/** External Next desktop-dev uses the server's web connections. */
			subscriptionTransport?: "desktop" | "web";
			openSubscriptionBrowser?: (action: string) => Promise<void>;
			chatgpt?: ChatGPTControlBridge;
			subscriptions?: NativeSubscriptionControlBridge;
			/** Optional minimum viewport width in CSS pixels; no argument keeps the sidebar behavior. */
			expandWindow: (minimumCssWidth?: number) => void;
			/** Native chrome follows the active theme (theme wave): main sets
			 *  themeSource and repaints the window background / overlay. */
			setAppearance?: (a: { mode: ThemeMode; background: string }) => void;
			/** The zoom truth (owner round 7): subscribes to "lh:zoom" pushes; returns unsubscribe. */
			onZoom?: (cb: (factor: number) => void) => () => void;
			getZoom?: () => Promise<number>;
			/** Observational update events and a snapshot for late subscribers. */
			onUpdateStatus?: (cb: (status: UpdateState) => void) => () => void;
			getUpdateState?: () => Promise<UpdateState>;
			/** Explicit manual check also downloads and stages available updates. */
			checkForUpdates?: () => Promise<void>;
			installUpdate?: () => void;
			onOpenSettings?: (cb: (section: string) => void) => () => void;
			takeStartupMessage?: () => Promise<StartupMessageOffer | null>;
			dismissStartupMessage?: (id: string) => Promise<boolean>;
		};
	}
}

const SidebarContext = createContext<{
	open: boolean;
	/** The persisted/requested preference, before narrow-window auto-close. */
	requestedOpen: boolean;
	toggle: () => void;
	/** Temporary, non-persisted collapse (a focus surface asks for the rail). */
	setAutoCollapsed: (collapsed: boolean) => void;
	/** Plain-browser narrow viewport overlay drawer state. */
	drawerOpen: boolean;
	/** True in non-Electron environments when viewport width is below SIDEBAR_AUTOCLOSE. */
	isNarrowBrowser: boolean;
	/** Closes the narrow-browser overlay drawer without changing persisted pref. */
	closeDrawer: () => void;
}>({
	open: false,
	requestedOpen: false,
	toggle: () => {},
	setAutoCollapsed: () => {},
	drawerOpen: false,
	isNarrowBrowser: false,
	closeDrawer: () => {},
});

export function useSidebar() {
	return useContext(SidebarContext);
}

/** Focus surfaces (a drill round) collapse the shell without touching the
 *  user's persisted preference; leaving the surface restores it. */
export function useSidebarAutoCollapse(active: boolean) {
	const { setAutoCollapsed } = useContext(SidebarContext);
	useEffect(() => {
		setAutoCollapsed(active);
		return () => setAutoCollapsed(false);
	}, [active, setAutoCollapsed]);
}

export function SidebarProvider({
	children,
	initialOpen = false,
}: {
	children: React.ReactNode;
	initialOpen?: boolean;
}) {
	useEffect(() => {
		const bridge = window.lh?.chatgpt;
		if (!bridge) return;
		const off = bridge.onChange((notifyCatalogReaders) => {
			if (notifyCatalogReaders !== false) notifySettingsSaved("keys");
		});
		notifySettingsSaved("keys"); // cover changes missed before this root-lifetime subscription
		return off;
	}, []);
	// Server layout reads lh_sidebar_open cookie so SSR and first client render
	// agree without layout shift. Standalone callers default to closed.
	const [open, setOpen] = useState(initialOpen);
	const [narrow, setNarrow] = useState(false);
	const [drawerOpen, setDrawerOpen] = useState(false);
	const [autoCollapsed, setAutoCollapsed] = useState(false);
	const [mounted, setMounted] = useState(false);

	useEffect(() => {
		// Electron shell detection (merged chrome, 2026-09-17): keys the
		// .lh-electron CSS (app/globals.css) that turns the header bands
		// into the window's drag surface. Post-mount only — server HTML
		// and first client render must agree (no hydration mismatch),
		// and in the plain browser the class never appears.
		if (IS_ELECTRON) {
			document.documentElement.classList.add("lh-electron");
			document.documentElement.dataset.lhPlatform = window.lh?.platform ?? "";
		}

		// THE ZOOM TRUTH (owner round 7, 2026-10-05): ⌘±/⌘0 zoom the UI
		// (Electron zoomFactor) while the native traffic lights stay
		// physical-fixed — the CSS gutter lengths divide by this factor so
		// their RENDERED size never moves. getZoom covers the first-paint
		// race; every later change arrives as an lh:zoom push.
		const setZoomVar = (factor: number) =>
			document.documentElement.style.setProperty("--lh-zoom", String(factor));
		const off = window.lh?.onZoom?.(setZoomVar);
		void window.lh?.getZoom?.().then(setZoomVar);

		const stored = localStorage.getItem(STORAGE_KEY);
		if (stored !== null) {
			const next = stored === "1";
			setOpen(next);
			writeSidebarCookie(next);
		} else {
			setOpen(initialOpen);
		}
		setMounted(true);
		return () => off?.();
	}, [initialOpen]);

	// Narrow-window tracking across both Electron and plain browsers:
	// fires only on actual resizes — a boolean compare, no layout work.
	useEffect(() => {
		const onResize = () =>
			setNarrow(typeof window.innerWidth === "number" && window.innerWidth < SIDEBAR_AUTOCLOSE);
		onResize();
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);

	useEffect(() => {
		if (!narrow) setDrawerOpen(false);
	}, [narrow]);

	const isNarrowBrowser = !IS_ELECTRON && narrow;
	const closeDrawer = useCallback(() => setDrawerOpen(false), []);

	const toggle = useCallback(() => {
		if (isNarrowBrowser) {
			setDrawerOpen((v) => !v);
			return;
		}
		// Opening while narrow (auto-closed, or the user's own closed-at-
		// narrow): ask the shell to widen to the threshold — the resize
		// listener flips `narrow` and the sidebar appears. The preference
		// persists like any other open, so a restart at a narrow width
		// still auto-restores when widened.
		if (narrow && !open) {
			persistSidebarPref(true);
			setOpen(true);
			window.lh?.expandWindow();
			return;
		}
		setOpen((v) => {
			persistSidebarPref(!v);
			return !v;
		});
	}, [isNarrowBrowser, narrow, open]);

	// ⌘B: the global shortcut dispatches kbdEventForAction("toggle-sidebar")
	// and the context answers on exactly that name — the shared spelling
	// is the fix for the interlude bug (the listener sat on the pre-
	// convention name "lh:toggle-sidebar" while the dispatcher sent
	// "lh:kbd-toggle-sidebar", so ⌘B silently did nothing; owner
	// 2026-09-25).
	useEffect(() => {
		const event = kbdEventForAction("toggle-sidebar");
		const onToggle = () => toggle();
		window.addEventListener(event, onToggle);
		return () => window.removeEventListener(event, onToggle);
	}, [toggle]);

	const expanded = open && !narrow && !autoCollapsed;
	return (
		<SidebarContext.Provider
			value={{
				open: expanded,
				requestedOpen: open,
				toggle,
				setAutoCollapsed,
				drawerOpen: isNarrowBrowser && drawerOpen,
				isNarrowBrowser,
				closeDrawer,
			}}
		>
			{/* transitions gated on mount: no slide-in flash on page load */}
			<div className={cn("flex h-dvh", mounted && "[&_.sidebar-motion]:transition-[width,margin,opacity]")}>{children}</div>
		</SidebarContext.Provider>
	);
}

/** Hamburger for page headers — only visible when the sidebar is closed.
 *
 *  Owner, round 6c: the toggle is ALWAYS MOUNTED, owning a slot whose
 *  width+margin animate in LOCKSTEP with the sidebar's own width
 *  transition (same duration-200, same easing, both gated on mount) —
 *  before, it mounted/unmounted in one frame, so its 48px footprint
 *  (button + gap) popped and dragged the title and chips sideways while
 *  the sidebar was still mid-slide. When open the slot is exactly zero
 *  (w-0 -mr-3: width 0, the negative margin cancels the header's gap-3),
 *  so resting layouts are pixel-identical to the old conditional render.
 *  The icon fades with the slot and is clipped by it as it collapses —
 *  no popping in either direction. */
const sidebarToggleSlot = (open: boolean) => open ? "w-0 -mr-3" : "w-9 mr-0 lh-closed-toggle";

/** Reserve the toggle's animated width and native traffic-light gutter
 * in a separate paint layer without adding a second control or drag mask. */
export function SidebarToggleSpacer() {
	const { open } = useSidebar();
	return <span aria-hidden="true" className={cn("sidebar-motion h-9 shrink-0 duration-200", sidebarToggleSlot(open))} />;
}

export function SidebarToggle() {
	const { open, toggle } = useSidebar();
	return (
		<span
			className={cn(
				"sidebar-motion lh-no-drag relative flex h-9 shrink-0 overflow-hidden duration-200",
				sidebarToggleSlot(open),
			)}
		>
			<Hint label="Open sidebar" action="toggle-sidebar">
			<Button
				variant="ghost"
				size="icon"
				aria-label="Open sidebar"
				aria-hidden={open}
				tabIndex={open ? -1 : 0}
				onClick={toggle}
				className={cn("sidebar-motion duration-200", open ? "pointer-events-none opacity-0" : "opacity-100")}
			>
				{/* Owner, round 6: size-4, SAME as the close glyph — the toggle
				    must not grow when the sidebar is closed (it did: size-5 here).
				    The small look is the standard, both directions. */}
				<PanelLeftOpenIcon className="size-4" />
			</Button>
			</Hint>
		</span>
	);
}
