"use client";

import type { ReactNode } from "react";
import { XIcon } from "lucide-react";
import { HostDialog } from "@/components/host-dialog";
import { cn } from "@/lib/utils";

/**
 * Sheet — the one drawer shell (design system v2).
 *
 * Built on HostDialog, so it inherits the app's interaction contract for
 * free: Escape ownership (topmost surface only), focus trap/return, remove
 * scroll on the page behind, inert background, and the shared backdrop
 * dismissal. The old harness drawers each hand-rolled their own portal,
 * backdrop, z-index and Esc listener; this is the replacement.
 *
 * Layout: header (title + quiet close), scrollable body, optional footer
 * action bar. `side="right"` is the default inspector/drawer; `center`
 * turns the same shell into a dialog.
 */
export function Sheet({
	open,
	onClose,
	title,
	description,
	children,
	footer,
	headerActions,
	side = "right",
	width = 460,
	testid,
	closeTestid,
	className,
}: {
	open: boolean;
	onClose: () => void;
	title: string;
	description?: ReactNode;
	children: ReactNode;
	footer?: ReactNode;
	/** Extra header controls before the close button (refresh, export, …). */
	headerActions?: ReactNode;
	side?: "right" | "center";
	width?: number;
	testid?: string;
	/** Test hook for the header close button (surface-specific tests). */
	closeTestid?: string;
	className?: string;
}) {
	return (
		<HostDialog
			open={open}
			onClose={() => {
				onClose();
				return "closed";
			}}
			aria-label={title}
			backdropProps={{
				className: "fixed inset-0 z-[0] bg-[rgb(0_0_0/0.28)]",
				"data-testid": testid ? `${testid}-backdrop` : undefined,
			}}
			frame={
				<div
					data-slot="sheet"
					data-testid={testid}
					className={cn(
						"fixed z-[1] flex max-h-full flex-col overflow-hidden border-border-subtle bg-surface-canvas",
						side === "right"
							? "inset-y-0 right-0 w-full border-l shadow-[var(--shadow-dialog)]"
							: "left-1/2 top-1/2 max-h-[calc(100dvh-4rem)] -translate-x-1/2 -translate-y-1/2 rounded-overlay border shadow-[var(--shadow-dialog)]",
						className,
					)}
					style={{ width: side === "right" ? `min(${width}px, 100vw)` : `min(${width}px, calc(100vw - 2rem))` }}
				/>
			}
		>
			<header className="flex shrink-0 items-start gap-3 border-b border-border-subtle px-5 py-4">
				<div className="min-w-0 flex-1">
					<h2 className="text-base font-semibold text-ink-primary">{title}</h2>
					{description && <p className="mt-0.5 text-sm text-ink-secondary">{description}</p>}
				</div>
				{headerActions && <div className="flex shrink-0 items-center gap-1">{headerActions}</div>}
				<button
					type="button"
					aria-label="Close"
					data-testid={closeTestid}
					onClick={onClose}
					className="flex size-7 shrink-0 items-center justify-center rounded-control text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
				>
					<XIcon className="size-4" strokeWidth={1.6} />
				</button>
			</header>
			<div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
			{footer && (
				<footer className="flex shrink-0 items-center justify-end gap-2 border-t border-border-subtle px-5 py-3">
					{footer}
				</footer>
			)}
		</HostDialog>
	);
}
