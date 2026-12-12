"use client";

import type { ReactNode } from "react";
import { Sheet } from "./sheet";

/**
 * Dialog — the centered sibling of Sheet (design system v2, C3).
 *
 * Identity: one shell for modal content that is not an inspector drawer.
 * It is intentionally a thin wrapper: HostDialog already owns Escape
 * ownership, focus return, background inertness and scroll lock, so a
 * "dialog" here is only the centered geometry and the shared header/body/
 * footer composition. Widths stay explicit at the call site.
 */
export function Dialog({
	open,
	onClose,
	title,
	description,
	children,
	footer,
	headerActions,
	width = 560,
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
	headerActions?: ReactNode;
	width?: number;
	testid?: string;
	closeTestid?: string;
	className?: string;
}) {
	return (
		<Sheet
			open={open}
			onClose={onClose}
			side="center"
			title={title}
			description={description}
			footer={footer}
			headerActions={headerActions}
			width={width}
			testid={testid}
			closeTestid={closeTestid}
			className={className}
		>
			{children}
		</Sheet>
	);
}
