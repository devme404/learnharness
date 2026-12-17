"use client";

/**
 * THE PAGE HEADER (design system v2, refactored from TopBar).
 *
 * One element, every surface. The mechanics from the standardization ruling
 * are kept byte-for-byte: 56px height, `.lh-drag` window-drag band, native
 * interactive children carving out automatically (globals.css), SidebarToggle
 * first for the reopen path, `select-none`, and the `drag={false}` escape
 * hatch for rename mode.
 *
 * What changed is the composition rule: pass `title` (one line, UI sans
 * 20px/600) and an optional `subtitle`; `actions` holds at most one primary
 * action plus up to two light ones — anything beyond that belongs in a `⋯`
 * menu. `children` stays for surfaces that own a custom title control (the
 * session header's inline rename), and those surfaces must keep the same
 * 20px/600 title geometry.
 *
 * DOM order is part of the contract: when this header overlays other content,
 * the containing surface must be the LAST child, or later no-drag elements
 * punch dead zones through the drag band.
 */

import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { SidebarToggle } from "@/components/sidebar-context";

export function PageHeader({
	title,
	subtitle,
	leading,
	actions,
	children,
	drag = true,
	onMouseDown,
	sidebarToggle = true,
	companionReveal,
	style,
}: {
	/** The one page/session title. Omit when `children` renders its own. */
	title?: ReactNode;
	subtitle?: ReactNode;
	/** Left-side controls after the sidebar toggle (back buttons, pickers). */
	leading?: ReactNode;
	/** Right-side controls: at most one primary + two light. */
	actions?: ReactNode;
	/** Custom title content (inline rename, plugin view headings). */
	children?: ReactNode;
	drag?: boolean;
	onMouseDown?: React.MouseEventHandler<HTMLElement>;
	/** Host picker chrome: native clearance without changing sidebar state. */
	sidebarToggle?: boolean;
	/** Optional host reveal, kept reachable ahead of overflowing main controls. */
	companionReveal?: ReactNode;
	/** Optional inline positioning/stacking style for the header itself. */
	style?: CSSProperties;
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
	const content = <>
		{sidebarToggle && <SidebarToggle />}
		{leading}
		{title !== undefined && (
			<div className="min-w-0">
				<h1 className="font-title truncate text-xl tracking-tight text-ink-primary">{title}</h1>
				{subtitle !== undefined && (
					<p className="truncate text-sm leading-tight text-ink-secondary">{subtitle}</p>
				)}
			</div>
		)}
		{children}
		<div className="min-w-4 flex-1" aria-hidden="true" />
		{actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
	</>;
	return (
		<header
			ref={header}
			style={style}
			onMouseDown={onMouseDown}
			className={`${drag ? "lh-drag " : ""}${sidebarToggle ? "" : "lh-native-window-clearance "}lh-wco-gutter flex h-14 shrink-0 select-none items-center gap-3 border-b border-border-subtle px-4 font-ui${companionReveal ? " w-full min-w-0 max-w-full" : ""}`}
		>
			{companionReveal ? <>
				<div ref={flow} data-top-bar-flow="" className="contents">{content}</div>
				{companionReveal}
			</> : content}
		</header>
	);
}
