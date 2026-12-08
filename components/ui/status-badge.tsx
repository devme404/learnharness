import { cn } from "@/lib/utils";

/** Plain-text, noninteractive badge; callers supply any meaning and color. */
export function StatusBadge({ text, color }: { text: string; color?: string }) {
	return (
		<span
			data-slot="status-badge"
			className={cn(
				"inline-flex items-center rounded border px-1.5 py-0.5 font-ui text-xs font-medium uppercase tracking-wide",
				color === undefined ? "border-border/60 bg-muted text-muted-foreground" : "border-current/15",
			)}
			style={color === undefined ? undefined : {
				color,
				backgroundColor: `color-mix(in oklab, ${color} 15%, transparent)`,
			}}
		>
			{text}
		</span>
	);
}
