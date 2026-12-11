import { cn } from "@/lib/utils";

/**
 * Plain-text status (design system v2).
 *
 * `dot` (default): a 6px dot in the supplied tone plus 12px secondary ink.
 * No uppercase, no letter-spacing, no filled capsule.
 *
 * `chip`: the original tinted capsule. Two consumers only — the public
 * plugin badge API (`ctx.ui.mountBadge`, whose color/tint contract is
 * documented and tested) and states that must interrupt (overdue, failure,
 * blocked). Everything else uses the dot.
 */
export function StatusBadge({
	text,
	color,
	variant = "dot",
}: {
	text: string;
	color?: string;
	variant?: "dot" | "chip";
}) {
	if (variant === "chip") {
		return (
			<span
				data-slot="status-badge"
				data-variant="chip"
				className={cn(
					"inline-flex items-center rounded px-1.5 py-0.5 font-ui text-xs font-medium",
					color === undefined ? "bg-muted text-muted-foreground" : "border border-current/15",
				)}
				style={
					color === undefined
						? undefined
						: {
								color,
								backgroundColor: `color-mix(in oklab, ${color} 15%, transparent)`,
							}
				}
			>
				{text}
			</span>
		);
	}
	return (
		<span
			data-slot="status-badge"
			data-variant="dot"
			className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap text-xs text-ink-secondary"
		>
			<span
				aria-hidden="true"
				className="size-1.5 shrink-0 rounded-full"
				style={{ backgroundColor: color ?? "var(--ink-tertiary)" }}
			/>
			<span className="truncate">{text}</span>
		</span>
	);
}
