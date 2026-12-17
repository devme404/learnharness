"use client";

/**
 * THE TOP BAR — the shared header used by surfaces that still opt into the
 * pre-redesign geometry, chiefly the right panel companion and host picker
 * chrome. Main page/session surfaces use PageHeader (design system v2):
 * the same 56px height, drag band, no-drag carve-outs and sidebar reopen
 * contract, with the editorial title composition.
 *
 * Mechanics kept from the standardization ruling:
 * - h-14 (56px) — matches the sidebar's wordmark band, one border line.
 * - lh-drag — the window-drag band. Native interactive children carve out
 *   automatically in globals.css; manual lh-no-drag is only for clickable
 *   non-natives.
 * - select-none — dragging never highlights the chrome.
 * - SidebarToggle FIRST — the sidebar reopen when closed, with its
 *   Electron traffic-light gutter. Host pickers omit the action and
 *   reserve only the overlapping native gutter.
 * - The overlay twin of the mask law: a surface containing a TopBar that
 *   covers other content must be the LAST child of its container.
 *
 * Right-panel support: `companionReveal` is a sibling outside the
 * `data-top-bar-flow` rail, so a visible Show-right-panel button can never
 * be pushed out of the window by overflowing main controls. The rail gets
 * its bounded overflow treatment only while that reveal is actually shown.
 */

import { useLayoutEffect, useRef, type ReactNode } from "react";
import { SidebarToggle } from "@/components/sidebar-context";

export function TopBar({
	drag = true,
	onMouseDown,
	children,
	sidebarToggle = true,
	companionReveal,
}: {
	drag?: boolean;
	onMouseDown?: React.MouseEventHandler<HTMLElement>;
	children?: ReactNode;
	/** Picker/companion chrome: native clearance without another sidebar toggle. */
	sidebarToggle?: boolean;
	/** Optional host reveal, kept reachable ahead of overflowing main controls. */
	companionReveal?: ReactNode;
}) {
	const header = useRef<HTMLElement>(null);
	const flow = useRef<HTMLDivElement>(null);
	const hasCompanionReveal = !!companionReveal;
	useLayoutEffect(() => {
		if (!header.current) return;
		const element = header.current;
		const rail = flow.current;
		let previousLeft: number | undefined, previousRight: number | undefined;
		const measure = () => {
			// Only an actually scrollable rail needs a native no-drag island.
			// Ordinary-width blank chrome remains a window drag strip.
			if (rail) rail.toggleAttribute("data-top-bar-overflow", rail.clientWidth > 0 && rail.scrollWidth > rail.clientWidth);
			const { left, right } = element.getBoundingClientRect();
			if (left === previousLeft && right === previousRight) return;
			previousLeft = left; previousRight = right;
			element.style.setProperty("--lh-header-left", `${left}px`);
			element.style.setProperty("--lh-header-right", `${right}px`);
		};
		measure();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
		observer?.observe(element);
		const observedChildren = new Set<Element>();
		const observeRailChildren = () => {
			if (!rail || !observer) return;
			for (const child of observedChildren) if (child.parentElement !== rail) { observer.unobserve?.(child); observedChildren.delete(child); }
			for (const child of rail.children) if (!observedChildren.has(child)) { observer.observe(child); observedChildren.add(child); }
		};
		if (rail) observer?.observe(rail);
		observeRailChildren();
		const Mutation = element.ownerDocument.defaultView?.MutationObserver;
		const mutations = rail && Mutation ? new Mutation(() => { observeRailChildren(); measure(); }) : null;
		if (rail) mutations?.observe(rail, { childList: true });
		window.addEventListener("resize", measure);
		window.addEventListener("scroll", measure, true);
		const offZoom = window.lh?.onZoom?.(measure);
		return () => {
			observer?.disconnect(); mutations?.disconnect(); offZoom?.();
			window.removeEventListener("resize", measure);
			window.removeEventListener("scroll", measure, true);
		};
	}, [sidebarToggle, hasCompanionReveal]);
	return (
		<header
			ref={header}
			onMouseDown={onMouseDown}
			className={`${drag ? "lh-drag " : ""}${sidebarToggle ? "" : "lh-native-window-clearance "}lh-wco-gutter flex h-14 shrink-0 select-none items-center gap-3 border-b border-border-subtle px-4 font-ui${companionReveal ? " w-full min-w-0 max-w-full" : ""}`}
		>
			{companionReveal ? <>
				<div ref={flow} data-top-bar-flow="" className="contents">{sidebarToggle && <SidebarToggle />}{children}</div>
				{companionReveal}
			</> : <>{sidebarToggle && <SidebarToggle />}{children}</>}
		</header>
	);
}
