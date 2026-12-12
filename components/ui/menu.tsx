"use client";

import type { ReactNode, RefObject } from "react";
import { MenuShell, type MenuAlign, type MenuSide } from "@/components/menu-shell";
import type { CloseOutcome, CloseReason } from "@/components/interaction-layers";
import { cn } from "@/lib/utils";

/**
 * Menu / MenuItem — the design-system v2 skin over MenuShell (C3).
 *
 * MenuShell stays the authority for placement, the interaction layer,
 * Escape ownership and re-placement. This wrapper only supplies the shared
 * surface tokens (card radius, subtle border, popover elevation), so every
 * new dropdown stops re-inventing width/border/shadow. Callers keep their
 * own outside-pointer policy, exactly as MenuShell requires.
 */
export function Menu({
	testid,
	preferredSide = "down",
	align = "right",
	anchorRef,
	anchorTestid,
	getAnchorRect,
	onClose,
	ownerId,
	className,
	menuProps,
	children,
}: {
	testid: string;
	preferredSide?: MenuSide;
	align?: MenuAlign;
	anchorRef?: RefObject<HTMLElement | null>;
	anchorTestid?: string;
	getAnchorRect?: () => { top: number; left: number; right: number; bottom: number } | null;
	onClose?: (reason: CloseReason) => CloseOutcome | void;
	ownerId?: string;
	className?: string;
	/** Extra menu-body attributes (role/aria-label/aria-describedby). */
	menuProps?: React.HTMLAttributes<HTMLDivElement>;
	children: ReactNode;
}) {
	return (
		<MenuShell
			menuProps={menuProps}
			testid={testid}
			preferredSide={preferredSide}
			align={align}
			anchorRef={anchorRef}
			anchorTestid={anchorTestid}
			getAnchorRect={getAnchorRect}
			onClose={onClose}
			ownerId={ownerId}
			menuClass={cn(
				"flex w-52 flex-col gap-0.5 rounded-card border border-border-subtle bg-surface-elevated p-1.5 text-sm shadow-[var(--shadow-popover)]",
				className,
			)}
		>
			{children}
		</MenuShell>
	);
}

export function MenuItem({
	children,
	onSelect,
	testid,
	disabled = false,
	danger = false,
	className,
}: {
	children: ReactNode;
	onSelect?: () => void;
	testid?: string;
	disabled?: boolean;
	/** Destructive items are the only red ink in a menu. */
	danger?: boolean;
	className?: string;
}) {
	return (
		<button
			type="button"
			role="menuitem"
			data-testid={testid}
			disabled={disabled}
			onClick={onSelect}
			className={cn(
				"flex items-center gap-2 rounded-control px-2 py-1.5 text-left text-sm transition-colors disabled:pointer-events-none disabled:opacity-50",
				danger
					? "text-danger-fg hover:bg-danger-subtle"
					: "text-ink-primary hover:bg-surface-hover",
				className,
			)}
		>
			{children}
		</button>
	);
}
