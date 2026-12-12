"use client";

import { cn } from "@/lib/utils";

/**
 * SegmentedControl — the app's one two-to-four-way switch (design system v2).
 *
 * The preview pages used three hand-rolled variants (energy pacing, view
 * mode, drill filters); this replaces them with one quiet pill group:
 * selected segment gets the elevated surface, everything else only ink.
 * `aria-pressed` keeps it readable as a group of toggles to assistive tech.
 */
export function SegmentedControl<T extends string>({
	options,
	value,
	onChange,
	label,
	size = "md",
	fullWidth = false,
	testid,
	className,
}: {
	options: ReadonlyArray<{ value: T; label: string; title?: string; disabled?: boolean; testid?: string }>;
	value: T;
	onChange: (value: T) => void;
	label: string;
	size?: "sm" | "md";
	/** Fill the container: one equal segment per option (rail widths). */
	fullWidth?: boolean;
	/** The container's own data-testid (options carry their own). */
	testid?: string;
	className?: string;
}) {
	return (
		<div
			role="group"
			aria-label={label}
			data-slot="segmented-control"
			data-testid={testid}
			className={cn(
				"items-center gap-0.5 rounded-control bg-surface-hover p-0.5",
				fullWidth ? "flex w-full" : "inline-flex",
				className,
			)}
		>
			{options.map((option) => (
				<button
					key={option.value}
					type="button"
					title={option.title}
					disabled={option.disabled}
					data-testid={option.testid}
					aria-pressed={value === option.value}
					onClick={() => onChange(option.value)}
					className={cn(
						"rounded-control font-medium transition-colors disabled:cursor-default disabled:opacity-50",
						size === "sm" ? "h-5 px-1.5 text-xs" : "h-6 px-2 text-xs",
						fullWidth && "flex-1",
						value === option.value
							? "bg-surface-elevated text-ink-primary shadow-[var(--shadow-card)]"
							: "text-ink-secondary hover:text-ink-primary",
					)}
				>
					{option.label}
				</button>
			))}
		</div>
	);
}
