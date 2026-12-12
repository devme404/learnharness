import { ChevronDownIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Select — the one native select skin (design system v2).
 *
 * Native is deliberate: the OS dropdown keeps keyboard, type-ahead and
 * accessibility behaviour for free; only the closed control is styled. The
 * indicator is our own chevron so the closed control looks the same on every
 * platform (Windows/Linux Chrome draw a beveled native arrow otherwise), and
 * `appearance-none` removes the native one.
 * `className` runs through twMerge, so callers can adjust height/width
 * without forking the token set; `wrapperClassName` positions the shell
 * (e.g. hide the whole control, arrow included).
 */
export function Select({
	className,
	wrapperClassName,
	children,
	...props
}: React.ComponentProps<"select"> & { wrapperClassName?: string }) {
	return (
		<div className={cn("relative inline-flex items-center", wrapperClassName)}>
			<select
				{...props}
				className={cn(
					"h-8 w-full appearance-none rounded-control border border-border-default bg-surface-elevated pl-2.5 pr-7 text-sm text-ink-primary outline-none transition-colors hover:border-border-strong focus:border-[var(--lh-accent)] disabled:cursor-not-allowed disabled:opacity-50",
					className,
				)}
			>
				{children}
			</select>
			<ChevronDownIcon
				aria-hidden="true"
				className="pointer-events-none absolute right-2 size-3.5 text-ink-tertiary"
				strokeWidth={1.7}
			/>
		</div>
	);
}
