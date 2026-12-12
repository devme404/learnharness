"use client";

import type { RefObject } from "react";
import { MenuShell } from "@/components/menu-shell";
import { CoverageMenuBlock } from "@/components/extraction-coverage";
import type { ChatListItem } from "@/src/core";

/**
 * The sidebar's two row context menus (C5 split): extracted from
 * SessionsPanel so the session list stays a manageable view module. The
 * caller owns which row is anchored; the menus own placement, focus/arrow
 * cycling and the action buttons. Every test id is unchanged.
 */
export function SessionContextMenu({
	chatId,
	anchorRef,
	chats,
	onClose,
	onRename,
	onDelete,
	onToggleComplete,
}: {
	chatId: string;
	anchorRef: RefObject<HTMLElement | null>;
	chats: ChatListItem[] | null;
	onClose: () => void;
	onRename: () => void;
	onDelete: (chat: ChatListItem) => void;
	/** Session lifecycle (2026-12-12): finish or reopen from the menu. */
	onToggleComplete?: (chat: ChatListItem) => void;
}) {
	return (
		<MenuShell
			onClose={() => {
				onClose();
				return "closed";
			}}
			anchorRef={anchorRef}
			testid="session-context-menu"
			preferredSide="down"
			menuClass="flex w-52 flex-col gap-0.5 rounded-card border border-border-subtle bg-surface-elevated p-2 text-sm shadow-[var(--shadow-popover)]"
		>
			{/* The two management actions first, then the extraction block
			    (owner refinement round, 2026-09-24): Rename/Delete stay at the
			    top, the coverage numbers + Extract affordance sit below the
			    hairline — the block is info + a stateful affordance, the
			    actions above it. Fetched on menu open (the block mounts WITH
			    the menu); 409 = benign. Renders nothing on a failed read. */}
			<button
				type="button"
				data-testid="ctx-rename"
				onClick={onRename}
				className="flex items-center rounded-control px-2.5 py-1.5 text-left text-ink-primary transition-colors hover:bg-surface-hover"
			>
				Rename
			</button>
			{/* Export as Markdown (owner, release polish 2026-10-06): the
			    session-markdown engine's user-facing debut — same-origin
			    anchor download; the route's Content-Disposition names the
			    file. Sits with the management actions, above Delete (the
			    destructive action stays last — the danger-fence law). */}
			{onToggleComplete && (
				<button
					type="button"
					data-testid="ctx-toggle-complete"
					onClick={() => {
						const target = chats?.find((c) => c.id === chatId);
						if (!target) return;
						onToggleComplete(target);
						onClose();
					}}
					className="flex items-center rounded-control px-2.5 py-1.5 text-left text-ink-primary transition-colors hover:bg-surface-hover"
				>
					{chats?.find((c) => c.id === chatId)?.completedAt ? "Reopen session" : "Mark completed"}
				</button>
			)}
			<button
				type="button"
				data-testid="ctx-export-md"
				onClick={() => {
					onClose();
					const a = document.createElement("a");
					a.href = `/api/chats/${chatId}/markdown`;
					a.download = ""; // the route's filename wins
					document.body.appendChild(a);
					a.click();
					a.remove();
				}}
				className="flex items-center rounded-control px-2.5 py-1.5 text-left text-ink-primary transition-colors hover:bg-surface-hover"
			>
				Export as Markdown…
			</button>
			<button
				type="button"
				data-testid="ctx-delete"
				onClick={() => {
					const target = chats?.find((c) => c.id === chatId);
					if (target) onDelete(target);
				}}
				className="flex items-center rounded-control px-2.5 py-1.5 text-left text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
			>
				Delete…
			</button>
			{chats?.some((c) => c.id === chatId && c.kind !== "practice") && (
				<>
					<div className="my-0.5 border-t border-border-subtle" aria-hidden="true" />
					<CoverageMenuBlock chatId={chatId} />
				</>
			)}
		</MenuShell>
	);
}

export function FolderContextMenu({
	folderId,
	anchorRef,
	onClose,
	onRename,
	onNewSubfolder,
	onDelete,
}: {
	folderId: string;
	anchorRef: RefObject<HTMLElement | null>;
	onClose: () => void;
	onRename: () => void;
	onNewSubfolder: () => void;
	onDelete: () => void;
}) {
	return (
		<MenuShell
			onClose={() => {
				onClose();
				return "closed";
			}}
			anchorRef={anchorRef}
			testid="folder-context-menu"
			preferredSide="down"
			menuClass="flex w-52 flex-col gap-0.5 rounded-card border border-border-subtle bg-surface-elevated p-2 text-sm shadow-[var(--shadow-popover)]"
		>
			<button
				type="button"
				data-testid="folder-ctx-rename"
				onClick={onRename}
				className="flex items-center rounded-control px-2.5 py-1.5 text-left text-ink-primary transition-colors hover:bg-surface-hover"
			>
				Rename
			</button>
			<button
				type="button"
				data-testid="folder-ctx-new-subfolder"
				onClick={onNewSubfolder}
				className="flex items-center rounded-control px-2.5 py-1.5 text-left text-ink-primary transition-colors hover:bg-surface-hover"
			>
				New subfolder
			</button>
			<button
				type="button"
				data-testid="folder-ctx-delete"
				onClick={onDelete}
				className="flex items-center rounded-control px-2.5 py-1.5 text-left text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
			>
				Delete
			</button>
		</MenuShell>
	);
}
