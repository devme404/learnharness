import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** A keyboard chord (design system v2): mono, small, quiet — the ONLY place
 *  beside code where the mono face is welcome in chrome. */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<kbd
			data-slot="kbd"
			className={cn(
				"inline-flex h-4 items-center rounded-control border border-border-subtle bg-surface-subtle px-1 font-mono text-xs leading-none text-ink-tertiary",
				className,
			)}
		>
			{children}
		</kbd>
	);
}

/** A quiet progress rule. Tone follows the semantic status layer. */
export function ProgressBar({
	value,
	tone = "accent",
	label,
	className,
}: {
	value: number;
	/** 0–100. Out-of-range values clamp; the width never overflows. */
	tone?: "accent" | "success" | "warning" | "danger";
	label: string;
	className?: string;
}) {
	const color =
		tone === "success"
			? "var(--success-fg)"
			: tone === "warning"
				? "var(--warning-fg)"
				: tone === "danger"
					? "var(--danger-fg)"
					: "var(--accent-solid)";
	const pct = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
	return (
		<div
			role="progressbar"
			aria-label={label}
			aria-valuenow={Math.round(pct)}
			aria-valuemin={0}
			aria-valuemax={100}
			className={cn("h-1.5 w-full overflow-hidden rounded-full bg-surface-hover", className)}
		>
			<div
				className="h-full rounded-full transition-[width] duration-300"
				style={{ width: `${pct}%`, backgroundColor: color }}
			/>
		</div>
	);
}

/** A label + tabular value pair for rails and overview bands. */
export function Stat({
	label,
	value,
	hint,
	className,
}: {
	label: string;
	value: ReactNode;
	hint?: ReactNode;
	className?: string;
}) {
	return (
		<div data-slot="stat" className={cn("min-w-0", className)}>
			<p className="text-xs text-ink-secondary">{label}</p>
			<p className="text-base font-medium tabular-nums text-ink-primary">{value}</p>
			{hint && <p className="text-xs text-ink-tertiary">{hint}</p>}
		</div>
	);
}
