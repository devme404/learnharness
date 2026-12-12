import { cn } from "@/lib/utils";

/**
 * Select — the one native select skin (design system v2).
 *
 * Native is deliberate: the OS dropdown keeps keyboard, type-ahead and
 * accessibility behaviour for free; only the closed control is styled.
 * `className` runs through twMerge, so callers can adjust height/width
 * without forking the token set.
 */
export function Select({ className, children, ...props }: React.ComponentProps<"select">) {
	return (
		<select
			{...props}
			className={cn(
				"h-8 rounded-control border border-border-default bg-surface-elevated px-2.5 text-sm text-ink-primary outline-none transition-colors focus:border-[var(--lh-accent)]",
				className,
			)}
		>
			{children}
		</select>
	);
}
