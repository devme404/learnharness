import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * ListRow — the one dense row primitive (design system v2).
 *
 * Row heights are in whole 4px units: `sm` = 36px (sidebar-style nav),
 * `md` = 44px (the chapter/queue density target), `lg` = 56px. Rows draw a
 * single hairline separator (the list's parent supplies `divide-y`), never
 * a card border of their own.
 */
export function ListRow({
	as = "div",
	height = "md",
	selected = false,
	disabled = false,
	leading,
	children,
	trailing,
	className,
	...props
}: {
	as?: "div" | "button" | "a";
	height?: "sm" | "md" | "lg";
	selected?: boolean;
	disabled?: boolean;
	leading?: ReactNode;
	children?: ReactNode;
	trailing?: ReactNode;
	className?: string;
	href?: string;
	onClick?: () => void;
}) {
	const Tag = as as "div";
	return (
		<Tag
			data-slot="list-row"
			data-selected={selected ? "true" : undefined}
			aria-disabled={disabled || undefined}
			className={cn(
				"group flex w-full min-w-0 items-center gap-3 px-2 text-left transition-colors",
				height === "sm" && "min-h-9",
				height === "md" && "min-h-11",
				height === "lg" && "min-h-14",
				selected ? "bg-surface-hover" : "hover:bg-surface-hover",
				disabled && "pointer-events-none opacity-50",
				className,
			)}
			{...props}
		>
			{leading}
			<div className="min-w-0 flex-1">{children}</div>
			{trailing}
		</Tag>
	);
}

/** The row's primary line: one truncating 14px medium label. */
export function ListRowTitle({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<span className={cn("block truncate text-base text-ink-primary", className)}>{children}</span>
	);
}

/** The row's secondary line: 13px muted metadata. */
export function ListRowMeta({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<span className={cn("block truncate text-sm text-ink-secondary", className)}>{children}</span>
	);
}
