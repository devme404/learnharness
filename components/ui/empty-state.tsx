import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * EmptyState — one layout for every "nothing here yet" surface (design
 * system v2). The old app had four different empty-state layouts (serif
 * titles, circular icon badges, no icon at all); a centered, quiet block
 * with an optional icon, one sentence, and at most two actions is enough.
 */
export function EmptyState({
	icon: Icon,
	title,
	description,
	actions,
	className,
	testid,
}: {
	icon?: React.ComponentType<{ className?: string; strokeWidth?: number }>;
	title: string;
	description?: ReactNode;
	actions?: ReactNode;
	className?: string;
	testid?: string;
}) {
	return (
		<div
			data-slot="empty-state"
			data-testid={testid}
			className={cn("flex flex-col items-center justify-center px-6 py-14 text-center", className)}
		>
			{Icon && (
				<span className="mb-4 flex size-9 items-center justify-center rounded-full border border-border-subtle text-ink-tertiary">
					<Icon className="size-4" strokeWidth={1.6} />
				</span>
			)}
			<h2 className="text-base font-medium text-ink-primary">{title}</h2>
			{description && (
				<p className="mt-1.5 max-w-sm text-sm leading-relaxed text-ink-secondary">{description}</p>
			)}
			{actions && <div className="mt-5 flex flex-wrap items-center justify-center gap-2">{actions}</div>}
		</div>
	);
}
