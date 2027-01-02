import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Status, quiet by default (design system v2).
 *
 * A routine state is a 6px dot plus low-contrast text — no filled capsule,
 * no uppercase, no tracking. `attention` is reserved for the handful of
 * states that must interrupt (overdue, failure, a blocked action): it adds
 * the tinted background and a solid border in the same tone.
 */
export type StatusTone = "neutral" | "success" | "warning" | "danger" | "info";

const TONE_DOT: Record<StatusTone, string> = {
	neutral: "var(--ink-tertiary)",
	success: "var(--success-fg)",
	warning: "var(--warning-fg)",
	danger: "var(--danger-fg)",
	info: "var(--info-fg)",
};

const TONE_ATTENTION: Record<StatusTone, string> = {
	neutral: "bg-surface-hover text-ink-secondary border-border-subtle",
	success: "bg-success-subtle text-success-fg border-success-border",
	warning: "bg-warning-subtle text-warning-fg border-warning-border",
	danger: "bg-danger-subtle text-danger-fg border-danger-border",
	info: "bg-info-subtle text-info-fg border-info-border",
};

export function StatusDot({
	tone = "neutral",
	label,
	className,
}: {
	tone?: StatusTone;
	label: ReactNode;
	className?: string;
}) {
	return (
		<span
			data-slot="status-dot"
			data-tone={tone}
			className={cn("inline-flex min-w-0 items-center gap-1.5 text-xs text-ink-secondary", className)}
		>
			<span
				aria-hidden="true"
				className="size-1.5 shrink-0 rounded-full"
				style={{ backgroundColor: TONE_DOT[tone] }}
			/>
			<span className="truncate">{label}</span>
		</span>
	);
}

export function Badge({
	tone = "neutral",
	attention = false,
	className,
	children,
	...props
}: React.ComponentProps<"span"> & { tone?: StatusTone; attention?: boolean }) {
	return (
		<span
			data-slot="badge"
			data-tone={tone}
			data-attention={attention ? "true" : undefined}
			className={cn(
				"inline-flex items-center whitespace-nowrap rounded-control px-1.5 py-0.5 text-xs font-medium",
				attention
					? cn("border", TONE_ATTENTION[tone])
					: "text-ink-secondary",
				className,
			)}
			{...props}
		>
			{children}
		</span>
	);
}

/** A label-value chip: a quiet utility for counts and short metadata. */
export function CounterBadge({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<span
			data-slot="counter-badge"
			className={cn(
				"inline-flex items-center rounded-control bg-surface-hover px-1.5 py-0.5 text-xs tabular-nums text-ink-secondary",
				className,
			)}
		>
			{children}
		</span>
	);
}
