"use client";

import { useRef, useState } from "react";
import { RefreshCwIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet } from "@/components/ui/sheet";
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
	const refreshTriggerRef = useRef<(() => Promise<void>) | null>(null);
	const [loading, setLoading] = useState(false);


	if (!open) return null;

	return (
		<Sheet
			open={open}
			onClose={onClose}
			title="Maintenance & Local Engine"
			width={512}
			testid="maintenance-panel-drawer"
			closeTestid="maintenance-close-btn"
			headerActions={
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					aria-label="Refresh maintenance status"
					data-testid="maintenance-refresh-btn"
					disabled={loading}
					onClick={() => void refreshTriggerRef.current?.()}
				>
					<RefreshCwIcon className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
				</Button>
			}
		>
				<div className="flex-1 overflow-y-auto p-4">
					<LocalEngineSection
						initialStatus={initialStatus}
						showHeaderRefresh={false}
						refreshTriggerRef={refreshTriggerRef}
						onLoadingChange={setLoading}
					/>
				</div>
		</Sheet>
	);
}
