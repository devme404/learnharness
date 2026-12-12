import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * The one card container (design system v2).
 *
 * Tones map to the semantic surface layer, never to literals:
 * - `elevated`: the primary page card (surface-elevated + hairline).
 * - `subtle`:   a well/grouping inside the page (surface-subtle, no border).
 * - `plain`:    a borderless block for content that needs no surface at all.
 *
 * The nesting law lives with the caller: page content gets at most ONE
 * bordered container deep. `data-nested` is not enforced by CSS — reviewers
 * and scripts/check-ui-tokens.mjs flag nested bordered cards instead.
 */
export function Card({
	tone = "elevated",
	padding = "md",
	className,
	children,
	...props
}: React.ComponentProps<"div"> & {
	tone?: "elevated" | "subtle" | "plain";
	padding?: "none" | "sm" | "md" | "lg";
}) {
	return (
		<div
			data-slot="card"
			className={cn(
				"min-w-0",
				tone === "elevated" && "rounded-card border border-border-subtle bg-surface-elevated shadow-[var(--shadow-card)]",
				tone === "subtle" && "rounded-card bg-surface-subtle",
				padding === "sm" && "p-3",
				padding === "md" && "p-4",
				padding === "lg" && "p-6",
				className,
			)}
			{...props}
		>
			{children}
		</div>
	);
}

export function CardTitle({ className, children }: { className?: string; children: ReactNode }) {
	return (
		<h3 className={cn("text-sm font-medium text-ink-primary", className)}>{children}</h3>
	);
}
