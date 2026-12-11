"use client";

import { useEffect, useRef, useState } from "react";
import { RefreshCwIcon, WrenchIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useOptionalInteractionLayers } from "@/components/interaction-layers";
import {
	LocalEngineSection,
	type LlamaDetectedEnvironmentData,
	type LlamaEmbedConfigData,
	type LlamaEmbedModeClient,
	type LlamaResolvedTargetsData,
	type MaintenanceConfigData,
	type MaintenanceLastRunEntryData,
	type MaintenanceStatusData,
	type MaintenanceTaskKindClient,
} from "@/components/settings/local-engine-section";
import { cn } from "@/lib/utils";

export type {
	LlamaDetectedEnvironmentData,
	LlamaEmbedConfigData,
	LlamaEmbedModeClient,
	LlamaResolvedTargetsData,
	MaintenanceConfigData,
	MaintenanceLastRunEntryData,
	MaintenanceStatusData,
	MaintenanceTaskKindClient,
};

export interface MaintenancePanelDrawerProps {
	open: boolean;
	onClose: () => void;
	/** Optional SSR/test seed; when omitted, fetches `GET /api/maintenance` on open. */
	initialStatus?: MaintenanceStatusData | null;
}

/**
 * Maintenance Panel Drawer: displays system maintenance status (`drillCount`,
 * `unmaterializedChapters`, `llamaConfigured`), manages Night Window settings,
 * and allows manually triggering maintenance tasks via `/api/maintenance`.
 */
export function MaintenancePanelDrawer({
	open,
	onClose,
	initialStatus,
}: MaintenancePanelDrawerProps) {
	const controller = useOptionalInteractionLayers();
	const drawerRef = useRef<HTMLElement>(null);
	const refreshTriggerRef = useRef<(() => Promise<void>) | null>(null);
	const [loading, setLoading] = useState(false);

	useEffect(() => {
		if (!open) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				controller?.claimEscape(e);
				e.preventDefault();
				onClose();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [open, onClose, controller]);

	if (!open) return null;

	return (
		<div className="fixed inset-0 z-50 flex justify-end">
			<div
				aria-hidden="true"
				data-testid="maintenance-backdrop"
				onClick={onClose}
				className="fixed inset-0 bg-[rgb(0_0_0/0.28)]"
			/>
			<aside
				ref={drawerRef}
				role="dialog"
				aria-modal="true"
				aria-label="Maintenance Panel"
				data-testid="maintenance-panel-drawer"
				className="relative z-10 flex h-full w-full max-w-lg flex-col border-l border-border-subtle bg-surface-canvas text-ink-primary shadow-[var(--shadow-dialog)]"
			>
				<div className="flex items-center justify-between border-b border-border-subtle px-4 py-3">
					<div className="flex items-center gap-2">
						<WrenchIcon className="size-4 text-primary" />
						<h2 className="text-base font-semibold text-ink-primary">Maintenance &amp; Local Engine</h2>
					</div>
					<div className="flex items-center gap-1">
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label="Refresh maintenance status"
							data-testid="maintenance-refresh-btn"
							disabled={loading}
							onClick={() => void refreshTriggerRef.current?.()}
						>
							<RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label="Close maintenance drawer"
							data-testid="maintenance-close-btn"
							onClick={onClose}
						>
							<XIcon className="size-4" />
						</Button>
					</div>
				</div>

				<div className="flex-1 overflow-y-auto p-4">
					<LocalEngineSection
						initialStatus={initialStatus}
						showHeaderRefresh={false}
						refreshTriggerRef={refreshTriggerRef}
						onLoadingChange={setLoading}
					/>
				</div>
			</aside>
		</div>
	);
}
