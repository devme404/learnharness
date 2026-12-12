import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * SettingRow — the one settings row (design system v2).
 *
 * Left: the label at 14px/500 with a 13px explanation beneath. Right: the
 * control, vertically centered and right-aligned at a consistent height.
 * The old panels mixed 16px sans titles with 12px mono values inside the
 * same column; every settings surface now composes rows from here.
 */
export function SettingRow({
	label,
	description,
	hint,
	control,
	stacked = false,
	testid,
	className,
}: {
	label: string;
	description?: ReactNode;
	/** A single short value shown next to the label (e.g. the current size). */
	hint?: ReactNode;
	control: ReactNode;
	/** Long controls (sliders, textareas) drop below the label. */
	stacked?: boolean;
	testid?: string;
	className?: string;
}) {
	return (
		<div
			data-slot="setting-row"
			data-testid={testid}
			className={cn(
				"flex gap-4 border-b border-border-subtle py-3 last:border-0",
				stacked ? "flex-col" : "items-center justify-between",
				className,
			)}
		>
			<div className="min-w-0">
				<div className="flex items-baseline gap-2">
					<span data-slot="setting-row-label" className="text-base font-medium text-ink-primary">{label}</span>
					{hint !== undefined && (
						<span className="text-sm tabular-nums text-ink-tertiary">{hint}</span>
					)}
				</div>
				{description && (
					<p className="mt-0.5 text-sm leading-relaxed text-ink-secondary">{description}</p>
				)}
			</div>
			<div className={cn("shrink-0", stacked && "w-full")}>{control}</div>
		</div>
	);
}
