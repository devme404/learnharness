"use client";

import type { ComponentProps } from "react";

/** The core and controlled plugin pickers share the very same trigger renderer. */
export function ModelPickerPill({ children, ...props }: ComponentProps<"button">) {
	return <button type="button" {...props}
		className="inline-flex h-6 shrink-0 items-center gap-1 rounded-control border border-transparent px-1.5 font-ui text-xs text-ink-secondary transition-colors hover:border-border-subtle hover:bg-surface-hover hover:text-ink-primary">
		<span className="text-ink-primary">{children}</span>
		<span aria-hidden className="text-xs text-ink-tertiary">▾</span>
	</button>;
}
