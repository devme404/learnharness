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

import { useLayoutEffect, useRef, type ReactNode } from "react";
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
}) {
	const header = useRef<HTMLElement>(null);
	useLayoutEffect(() => {
		if (sidebarToggle || !header.current) return;
		const element = header.current;
		let previous: number | undefined;
		const measure = () => {
			const left = element.getBoundingClientRect().left;
			if (left === previous) return;
			previous = left;
			element.style.setProperty("--lh-header-left", `${left}px`);
		};
		measure();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
		observer?.observe(element);
		window.addEventListener("resize", measure);
		window.addEventListener("scroll", measure, true);
		const offZoom = window.lh?.onZoom?.(measure);
		return () => {
			observer?.disconnect();
			offZoom?.();
			window.removeEventListener("resize", measure);
			window.removeEventListener("scroll", measure, true);
		};
	}, [sidebarToggle]);
	return (
		<header
			ref={header}
			onMouseDown={onMouseDown}
			className={`${drag ? "lh-drag " : ""}${sidebarToggle ? "" : "lh-native-window-clearance "}lh-wco-gutter flex h-14 shrink-0 select-none items-center gap-3 border-b border-border-subtle px-4 font-ui`}
		>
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
		</header>
	);
}
