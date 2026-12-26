"use client";

import { useCallback, useEffect, useState, type MutableRefObject } from "react";
import {
	CheckCircle2Icon,
	CpuIcon,
	DatabaseIcon,
	MoonIcon,
	PlayIcon,
	PlugIcon,
	RefreshCwIcon,
	ShieldCheckIcon,
	ZapIcon,
} from "lucide-react";
import { SettingsGroup } from "@/components/settings/controls";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { cn } from "@/lib/utils";

export type MaintenanceTaskKindClient =
	| "llama_embed_batch"
	| "consolidation_batch"
	| "chapter_materialize"
	| "drill_precompile"
	| "reconcile_epistemic"
	| "migrate_v1";

export type LlamaEmbedModeClient = "auto" | "managed" | "endpoint";

export interface LlamaEmbedConfigData {
	mode: LlamaEmbedModeClient;
	endpointUrl?: string;
	serverBinaryPath?: string;
	modelPath?: string;
	extraArgs?: string[];
	batchSize?: number;
}

export interface LlamaDetectedEnvironmentData {
	binaryPath: string | null;
	modelPath: string | null;
	candidateModels: string[];
}

export interface LlamaResolvedTargetsData {
	mode: LlamaEmbedModeClient;
	endpointUrl: string | null;
	binaryPath: string | null;
	modelPath: string | null;
}

export interface MaintenanceConfigData {
	nightWindowEnabled: boolean;
	startHour: number;
	endHour: number;
	llamaEmbed?: LlamaEmbedConfigData;
}

export interface MaintenanceLastRunEntryData {
	at: string;
	ok: boolean;
	summary?: unknown;
	error?: string;
}

export interface MaintenanceStatusData {
	config: MaintenanceConfigData;
	runningKind: MaintenanceTaskKindClient | null;
	lastRuns: Partial<Record<MaintenanceTaskKindClient, MaintenanceLastRunEntryData>>;
	drillCount: number;
	unmaterializedChapters: number;
	llamaConfigured: boolean;
	llamaDetected?: LlamaDetectedEnvironmentData;
	llamaResolved?: LlamaResolvedTargetsData;
}

export interface LocalEngineSectionProps {
	/** Optional SSR/test seed; when omitted, fetches `GET /api/maintenance` on mount. */
	initialStatus?: MaintenanceStatusData | null;
	/** Render an inline refresh button above the metrics grid (true in Settings, false in Drawer header). */
	showHeaderRefresh?: boolean;
	/** Optional ref populated with the status refresh callback for host headers. */
	refreshTriggerRef?: MutableRefObject<(() => Promise<void>) | null>;
	/** Optional callback notifying a host header of loading state changes. */
	onLoadingChange?: (loading: boolean) => void;
}

interface MaintenanceActionSpec {
	kind: Extract<
		MaintenanceTaskKindClient,
		| "consolidation_batch"
		| "llama_embed_batch"
		| "drill_precompile"
		| "reconcile_epistemic"
		| "migrate_v1"
	>;
	title: string;
	description: string;
	icon: typeof MoonIcon;
	payload?: Record<string, unknown>;
}

const ACTION_SPECS: readonly MaintenanceActionSpec[] = [
	{
		kind: "consolidation_batch",
		title: "Night Consolidation",
		description: "Runs FSRS stability decay, priority triage updates, and refreshes Today Queue.",
		icon: MoonIcon,
	},
	{
		kind: "llama_embed_batch",
		title: "Local Embedding (/data/llama.cpp)",
		description: "Computes local vector embeddings for scoped hypergraph nodes and source passages.",
		icon: CpuIcon,
	},
	{
		kind: "drill_precompile",
		title: "Precompile Q6 Drills",
		description: "Precompiles Q6 recall, discrimination, application, and transfer drills for active scoped concepts.",
		icon: ZapIcon,
		payload: { deterministic: true },
	},
	{
		kind: "reconcile_epistemic",
		title: "Reconcile Epistemic Sync",
		description: "Replays any pending chat-to-epistemic ledger writes and updates derived mastery state.",
		icon: ShieldCheckIcon,
	},
	{
		kind: "migrate_v1",
		title: "v1 Data Migration",
		description: "Lazily upgrades legacy v1 graph nodes and flashcards into Cognitive Harness 2.0.",
		icon: DatabaseIcon,
	},
];

function formatTimestamp(iso: string): string {
	const parsed = Date.parse(iso);
	if (!Number.isFinite(parsed)) return iso;
	return new Date(parsed).toISOString().replace("T", " ").slice(0, 19) + "Z";
}

const SUMMARY_LABELS: Readonly<Record<string, string>> = {
	model: "Model",
	targetsFound: "Targets",
	embeddedCount: "Embedded",
	upsertedCount: "Upserted",
	skippedReason: "Skipped reason",
	disposed: "Disposed",
	sccCliqueCount: "SCC cliques",
	crossCourseCandidateCount: "Cross-course candidates",
	crossCourseCandidateDiscoverySkipped: "Candidate discovery",
	appliedCrossEdgeCount: "Applied cross-edges",
	appliedTombstoneCount: "Applied tombstones",
	appliedEnrichedNodeCount: "Enriched nodes",
	rejectedProposalCount: "Rejected proposals",
	skippedLockedTombstoneCount: "Locked tombstones skipped",
	indexReady: "Index ready",
	indexNodeCount: "Index nodes",
	indexPassageCount: "Index passages",
	materialized: "Materialized",
	stale: "Stale",
	staleCode: "Stale code",
	staleReason: "Stale reason",
	chapterId: "Chapter",
	status: "Status",
	candidateHitCount: "Candidate hits",
	addedNodeCount: "Added nodes",
	linkedNodeCount: "Linked nodes",
	addedChainCount: "Added chains",
	addedCrossEdgeCount: "Added cross-edges",
	violationCount: "Violations",
	attempted: "Attempted",
	acceptedCount: "Accepted",
	rejectedCount: "Rejected",
	appendedCount: "Appended",
	chatsScanned: "Chats scanned",
	appendedEvents: "Appended events",
	appendedErrors: "Appended errors",
	totalNodeLines: "Total node lines",
	upgradedNodeLines: "Upgraded node lines",
	pendingEnrichmentNodeCount: "Pending enrichment",
	flashcardCandidatesFound: "Flashcard candidates",
	importedFlashcardEvents: "Imported flashcards",
	importedNodeCount: "Imported nodes",
};

const SUMMARY_VALUE_MAX_CHARS = 96;

function summaryKeyLabel(key: string): string {
	const known = SUMMARY_LABELS[key];
	if (known) return known;
	const words = key
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_-]+/g, " ")
		.trim()
		.toLowerCase();
	if (!words) return key;
	return words.charAt(0).toUpperCase() + words.slice(1);
}

function formatSummaryValue(key: string, value: unknown): string | null {
	if (typeof value === "boolean") {
		if (key === "crossCourseCandidateDiscoverySkipped") {
			return value ? "Skipped" : "Completed";
		}
		return value ? "Yes" : "No";
	}
	if (typeof value === "number") {
		return Number.isFinite(value) ? String(value) : null;
	}
	if (typeof value === "string") {
		if (!value) return null;
		if (value.length <= SUMMARY_VALUE_MAX_CHARS) return value;
		const clipped = value
			.slice(0, SUMMARY_VALUE_MAX_CHARS - 1)
			.replace(/[\uD800-\uDBFF]$/, "");
		return `${clipped}…`;
	}
	return null;
}

interface SummaryStat {
	key: string;
	label: string;
	value: string;
}

/** Render compact scalar summary fields directly; never stringify nested or
 *  oversized payloads. Unknown scalar keys still render for synthetic/legacy
 *  initialStatus seeds. */
function summaryStats(summary: unknown): SummaryStat[] {
	if (summary == null) return [];
	if (typeof summary !== "object" || Array.isArray(summary)) {
		const value = formatSummaryValue("summary", summary);
		return value ? [{ key: "summary", label: "Result", value }] : [];
	}
	const stats: SummaryStat[] = [];
	for (const [key, rawValue] of Object.entries(summary as Record<string, unknown>)) {
		const value = formatSummaryValue(key, rawValue);
		if (value === null) continue;
		stats.push({ key, label: summaryKeyLabel(key), value });
	}
	return stats;
}

function clampHour(val: number): number {
	if (!Number.isFinite(val)) return 0;
	return Math.min(23, Math.max(0, Math.trunc(val)));
}

/**
 * Local Engine & Maintenance settings section: overview metrics, Night Window
 * schedule, `llama.cpp` configuration + probe, and manual maintenance actions
 * backed by `/api/maintenance`.
 */
export function LocalEngineSection({
	initialStatus,
	showHeaderRefresh = true,
	refreshTriggerRef,
	onLoadingChange,
}: LocalEngineSectionProps) {
	const [status, setStatus] = useState<MaintenanceStatusData | null>(initialStatus ?? null);
	const [nightWindowEnabled, setNightWindowEnabled] = useState<boolean>(
		initialStatus?.config.nightWindowEnabled ?? true,
	);
	const [startHour, setStartHour] = useState<number>(initialStatus?.config.startHour ?? 0);
	const [endHour, setEndHour] = useState<number>(initialStatus?.config.endHour ?? 6);
	const [llamaMode, setLlamaMode] = useState<LlamaEmbedModeClient>(
		initialStatus?.config.llamaEmbed?.mode ?? "auto",
	);
	const [llamaBinaryPath, setLlamaBinaryPath] = useState<string>(
		initialStatus?.config.llamaEmbed?.serverBinaryPath ?? "",
	);
	const [llamaModelPath, setLlamaModelPath] = useState<string>(
		initialStatus?.config.llamaEmbed?.modelPath ?? "",
	);
	const [llamaEndpointUrl, setLlamaEndpointUrl] = useState<string>(
		initialStatus?.config.llamaEmbed?.endpointUrl ?? "",
	);
	const [llamaExtraArgs, setLlamaExtraArgs] = useState<string>(
		initialStatus?.config.llamaEmbed?.extraArgs
			? initialStatus.config.llamaEmbed.extraArgs.join(" ")
			: "-ngl all",
	);
	const [loading, setLoading] = useState(false);
	const [savingConfig, setSavingConfig] = useState(false);
	const [savingLlama, setSavingLlama] = useState(false);
	const [testingLlama, setTestingLlama] = useState(false);
	const [probeResult, setProbeResult] = useState<{
		dimensions: number;
		latencyMs: number;
	} | null>(null);
	const [probeError, setProbeError] = useState<string | null>(null);
	const [runningAction, setRunningAction] = useState<MaintenanceTaskKindClient | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const syncFromStatus = useCallback((next: MaintenanceStatusData) => {
		setStatus(next);
		setNightWindowEnabled(next.config.nightWindowEnabled);
		setStartHour(next.config.startHour);
		setEndHour(next.config.endHour);
		if (next.config.llamaEmbed) {
			setLlamaMode(next.config.llamaEmbed.mode ?? "auto");
			setLlamaBinaryPath(next.config.llamaEmbed.serverBinaryPath ?? "");
			setLlamaModelPath(next.config.llamaEmbed.modelPath ?? "");
			setLlamaEndpointUrl(next.config.llamaEmbed.endpointUrl ?? "");
			setLlamaExtraArgs(
				next.config.llamaEmbed.extraArgs
					? next.config.llamaEmbed.extraArgs.join(" ")
					: "-ngl all",
			);
		}
	}, []);

	useEffect(() => {
		if (initialStatus) {
			syncFromStatus(initialStatus);
		}
	}, [initialStatus, syncFromStatus]);

	const fetchStatus = useCallback(async () => {
		setLoading(true);
		onLoadingChange?.(true);
		setError(null);
		try {
			const res = await fetch("/api/maintenance");
			const data = (await res.json().catch(() => ({}))) as MaintenanceStatusData & {
				error?: string;
			};
			if (!res.ok) {
				throw new Error(data.error || `Failed to load maintenance status (${res.status})`);
			}
			syncFromStatus(data);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to load maintenance status");
		} finally {
			setLoading(false);
			onLoadingChange?.(false);
		}
	}, [syncFromStatus, onLoadingChange]);

	useEffect(() => {
		if (refreshTriggerRef) {
			refreshTriggerRef.current = fetchStatus;
			return () => {
				refreshTriggerRef.current = null;
			};
		}
	}, [refreshTriggerRef, fetchStatus]);

	useEffect(() => {
		if (initialStatus === undefined) {
			void fetchStatus();
		}
	}, [initialStatus, fetchStatus]);

	const handleSaveConfig = async (e?: React.FormEvent) => {
		e?.preventDefault();
		if (savingConfig) return;
		setSavingConfig(true);
		setError(null);
		setNotice(null);
		try {
			const normalizedStart = clampHour(startHour);
			const normalizedEnd = clampHour(endHour);
			const res = await fetch("/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "update_config",
					nightWindowEnabled,
					startHour: normalizedStart,
					endHour: normalizedEnd,
				}),
			});
			const data = (await res.json().catch(() => ({}))) as {
				error?: string;
				config?: MaintenanceConfigData;
			};
			if (!res.ok) {
				throw new Error(data.error || `Failed to update config (${res.status})`);
			}
			setNotice("Night window configuration saved.");
			await fetchStatus();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to update maintenance config");
		} finally {
			setSavingConfig(false);
		}
	};

	const buildLlamaEmbedPayload = (): LlamaEmbedConfigData => ({
		mode: llamaMode,
		endpointUrl: llamaEndpointUrl.trim(),
		serverBinaryPath: llamaBinaryPath.trim(),
		modelPath: llamaModelPath.trim(),
		extraArgs: llamaExtraArgs
			.trim()
			.split(/\s+/)
			.filter((token) => token.length > 0),
	});

	const handleSaveLlamaConfig = async (e?: React.FormEvent) => {
		e?.preventDefault();
		if (savingLlama) return;
		setSavingLlama(true);
		setError(null);
		setNotice(null);
		try {
			const llamaEmbed = buildLlamaEmbedPayload();
			const res = await fetch("/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "update_config",
					llamaEmbed,
				}),
			});
			const data = (await res.json().catch(() => ({}))) as {
				error?: string;
				config?: MaintenanceConfigData;
			};
			if (!res.ok) {
				throw new Error(data.error || `Failed to save embedding config (${res.status})`);
			}
			setNotice("Local embedding (llama.cpp) configuration saved.");
			await fetchStatus();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to save embedding config");
		} finally {
			setSavingLlama(false);
		}
	};

	const handleTestLlama = async () => {
		if (testingLlama) return;
		setTestingLlama(true);
		setProbeResult(null);
		setProbeError(null);
		try {
			const llamaEmbed = buildLlamaEmbedPayload();
			const res = await fetch("/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "test_llama",
					llamaEmbed,
				}),
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				dimensions?: number;
				latencyMs?: number;
				error?: string;
			};
			if (!res.ok || !data.ok) {
				throw new Error(data.error || `Embedding probe failed (${res.status})`);
			}
			setProbeResult({
				dimensions: data.dimensions ?? 0,
				latencyMs: data.latencyMs ?? 0,
			});
		} catch (err) {
			setProbeError(err instanceof Error ? err.message : "Embedding probe failed");
		} finally {
			setTestingLlama(false);
		}
	};

	const handleRunTask = async (spec: MaintenanceActionSpec) => {
		if (runningAction || status?.runningKind) return;
		setRunningAction(spec.kind);
		setError(null);
		setNotice(null);
		try {
			const res = await fetch("/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "run",
					kind: spec.kind,
					summary: true,
					...(spec.payload ?? {}),
				}),
			});
			const data = (await res.json().catch(() => ({}))) as {
				error?: string;
				result?: unknown;
			};
			if (!res.ok) {
				throw new Error(data.error || `${spec.title} failed (${res.status})`);
			}
			setNotice(`${spec.title} completed.`);
			await fetchStatus();
		} catch (err) {
			setError(err instanceof Error ? err.message : `Failed to run ${spec.title}`);
			await fetchStatus().catch(() => {});
		} finally {
			setRunningAction(null);
		}
	};

	const candidateModels = status?.llamaDetected?.candidateModels ?? [];
	const anyRunning = Boolean(runningAction || status?.runningKind);

	return (
		<div className="flex flex-col gap-4">
			{error && (
				<p
					role="alert"
					data-testid="maintenance-error"
					className="rounded-card border border-danger-border bg-danger-subtle px-3 py-2 text-xs text-danger-fg"
				>
					{error}
				</p>
			)}

			{notice && (
				<div
					data-testid="maintenance-notice"
					className="flex items-center gap-2 rounded-card border border-success/40 bg-success/10 px-3 py-2 text-xs text-foreground"
				>
					<CheckCircle2Icon className="size-4 shrink-0 text-success" />
					<span>{notice}</span>
				</div>
			)}

			{/* Overview Metrics */}
			<section className="flex flex-col gap-2">
				{showHeaderRefresh && (
					<div className="flex items-center justify-between">
						<span className="text-xs uppercase tracking-widest text-muted-foreground">Status</span>
						<Button
							type="button"
							variant="ghost"
							size="xs"
							aria-label="Refresh maintenance status"
							data-testid="maintenance-refresh-btn"
							disabled={loading}
							onClick={() => void fetchStatus()}
						>
							<RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
							<span>Refresh</span>
						</Button>
					</div>
				)}
				<div data-testid="maintenance-metrics" className="grid grid-cols-3 gap-2.5 text-xs">
					<div className="rounded-card border border-border/70 bg-background/60 p-3">
						<div className="text-xs text-muted-foreground">Drills Bank</div>
						<div
							data-testid="maintenance-drill-count"
							className="mt-1 font-mono text-base font-semibold tabular-nums text-foreground"
						>
							{status ? status.drillCount : "—"}
						</div>
					</div>
					<div className="rounded-card border border-border/70 bg-background/60 p-3">
						<div className="text-xs text-muted-foreground">Unmaterialized</div>
						<div
							data-testid="maintenance-unmaterialized-count"
							className="mt-1 font-mono text-base font-semibold tabular-nums text-foreground"
						>
							{status ? status.unmaterializedChapters : "—"}
						</div>
					</div>
					<div className="rounded-card border border-border/70 bg-background/60 p-3">
						<div className="text-xs text-muted-foreground">llama.cpp</div>
						<div data-testid="maintenance-llama-status" className="mt-1.5">
							{status ? (
								<StatusBadge
									text={status.llamaConfigured ? "Connected" : "Offline"}
									color={
										status.llamaConfigured
											? "var(--lh-success)"
											: "var(--lh-warning)"
									}
								/>
							) : (
								<span className="font-mono text-muted-foreground">—</span>
							)}
						</div>
					</div>
				</div>
			</section>

			<SettingsGroup label="Night Window Schedule" testid="group-night-window">
				<form
					data-testid="maintenance-config-form"
					onSubmit={(e) => void handleSaveConfig(e)}
					className="rounded-card border border-border/70 bg-background/60 p-3.5"
				>
					<div className="mb-2.5 flex items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<MoonIcon className="size-3.5 text-primary" />
							<span className="text-xs font-medium text-foreground">
								Overnight Consolidation Window
							</span>
						</div>
						<label className="flex items-center gap-1.5 text-xs text-foreground">
							<input
								type="checkbox"
								data-testid="maintenance-night-enabled"
								checked={nightWindowEnabled}
								onChange={(e) => setNightWindowEnabled(e.target.checked)}
							/>
							Enabled
						</label>
					</div>

					<div className="flex flex-wrap items-end justify-between gap-3">
						<div className="flex items-center gap-3">
							<div>
								<label
									htmlFor="maintenance-start-hour"
									className="mb-1 block text-xs text-muted-foreground"
								>
									Start Hour (0–23)
								</label>
								<input
									id="maintenance-start-hour"
									data-testid="maintenance-start-hour"
									type="number"
									min={0}
									max={23}
									value={startHour}
									onChange={(e) => setStartHour(clampHour(Number(e.target.value)))}
									className="h-8 w-20 rounded-control border border-border bg-background px-2 font-mono text-xs outline-none focus:border-primary"
								/>
							</div>
							<div>
								<label
									htmlFor="maintenance-end-hour"
									className="mb-1 block text-xs text-muted-foreground"
								>
									End Hour (0–23)
								</label>
								<input
									id="maintenance-end-hour"
									data-testid="maintenance-end-hour"
									type="number"
									min={0}
									max={23}
									value={endHour}
									onChange={(e) => setEndHour(clampHour(Number(e.target.value)))}
									className="h-8 w-20 rounded-control border border-border bg-background px-2 font-mono text-xs outline-none focus:border-primary"
								/>
							</div>
						</div>

						<Button
							type="button"
							size="xs"
							variant="outline"
							data-testid="maintenance-save-config"
							disabled={savingConfig}
							onClick={() => void handleSaveConfig()}
						>
							{savingConfig ? "Saving…" : "Save Window"}
						</Button>
					</div>
				</form>
			</SettingsGroup>

			<SettingsGroup label="Local Embedding (llama.cpp)" testid="group-llama-embed">
				<form
					data-testid="maintenance-llama-form"
					onSubmit={(e) => void handleSaveLlamaConfig(e)}
					className="rounded-card border border-border/70 bg-background/60 p-3.5 text-xs"
				>
					<div className="mb-2.5 flex items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<CpuIcon className="size-3.5 text-primary" />
							<span className="text-xs font-medium text-foreground">
								Local Embedding (llama.cpp) Configuration
							</span>
						</div>
						{status?.llamaResolved && (
							<StatusBadge
								text={status.llamaResolved.mode}
								color="var(--lh-accent)"
							/>
						)}
					</div>

					<div className="grid gap-2.5">
						<div>
							<label
								htmlFor="maintenance-llama-mode"
								className="mb-1 block text-xs text-muted-foreground"
							>
								Mode
							</label>
							<select
								id="maintenance-llama-mode"
								data-testid="maintenance-llama-mode"
								value={llamaMode}
								onChange={(e) => setLlamaMode(e.target.value as LlamaEmbedModeClient)}
								className="h-8 w-full rounded-control border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
							>
								<option value="auto">auto</option>
								<option value="managed">managed</option>
								<option value="endpoint">endpoint</option>
							</select>
						</div>

						<div>
							<label
								htmlFor="maintenance-llama-binary"
								className="mb-1 block text-xs text-muted-foreground"
							>
								Server Binary Path
							</label>
							<input
								id="maintenance-llama-binary"
								data-testid="maintenance-llama-binary"
								type="text"
								value={llamaBinaryPath}
								onChange={(e) => setLlamaBinaryPath(e.target.value)}
								placeholder="/data/llama.cpp/build/bin/llama-server"
								className="h-8 w-full rounded-control border border-border bg-background px-2 font-mono text-xs text-foreground outline-none focus:border-primary"
							/>
							{status?.llamaDetected?.binaryPath && (
								<p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
									Detected: {status.llamaDetected.binaryPath}
								</p>
							)}
						</div>

						<div>
							<label
								htmlFor="maintenance-llama-model"
								className="mb-1 block text-xs text-muted-foreground"
							>
								Model GGUF Path
							</label>
							<input
								id="maintenance-llama-model"
								data-testid="maintenance-llama-model"
								type="text"
								value={llamaModelPath}
								onChange={(e) => setLlamaModelPath(e.target.value)}
								placeholder="/data/models/bge-m3-q4_k_m.gguf"
								className="h-8 w-full rounded-control border border-border bg-background px-2 font-mono text-xs text-foreground outline-none focus:border-primary"
							/>
							{candidateModels.length > 0 && (
								<select
									aria-label="Quick-pick detected GGUF model"
									data-testid="maintenance-llama-model-select"
									value={candidateModels.includes(llamaModelPath) ? llamaModelPath : ""}
									onChange={(e) => {
										if (e.target.value) {
											setLlamaModelPath(e.target.value);
										}
									}}
									className="mt-1.5 h-8 w-full rounded-control border border-border bg-background px-2 font-mono text-xs text-foreground outline-none focus:border-primary"
								>
									<option value="">Quick-pick detected model…</option>
									{candidateModels.map((model) => (
										<option key={model} value={model}>
											{model}
										</option>
									))}
								</select>
							)}
						</div>

						<div>
							<label
								htmlFor="maintenance-llama-endpoint"
								className="mb-1 block text-xs text-muted-foreground"
							>
								Endpoint URL
							</label>
							<input
								id="maintenance-llama-endpoint"
								data-testid="maintenance-llama-endpoint"
								type="url"
								value={llamaEndpointUrl}
								onChange={(e) => setLlamaEndpointUrl(e.target.value)}
								placeholder="http://127.0.0.1:8080/embedding"
								className="h-8 w-full rounded-control border border-border bg-background px-2 font-mono text-xs text-foreground outline-none focus:border-primary"
							/>
						</div>

						<div>
							<label
								htmlFor="maintenance-llama-args"
								className="mb-1 block text-xs text-muted-foreground"
							>
								Extra CLI Args
							</label>
							<input
								id="maintenance-llama-args"
								data-testid="maintenance-llama-args"
								type="text"
								value={llamaExtraArgs}
								onChange={(e) => setLlamaExtraArgs(e.target.value)}
								placeholder="-ngl all"
								className="h-8 w-full rounded-control border border-border bg-background px-2 font-mono text-xs text-foreground outline-none focus:border-primary"
							/>
						</div>
					</div>

					{probeResult && (
						<div
							data-testid="maintenance-llama-probe-result"
							className="mt-2.5 flex items-center gap-2 rounded-card border border-border bg-muted/60 px-2.5 py-1.5 text-xs text-foreground"
						>
							<StatusBadge
								text={`OK · ${probeResult.dimensions}-dim · ${probeResult.latencyMs}ms`}
								color="var(--lh-success)"
							/>
						</div>
					)}

					{probeError && (
						<p
							role="alert"
							data-testid="maintenance-llama-probe-error"
							className="mt-2.5 rounded-card border border-danger-border bg-danger-subtle px-2.5 py-1.5 text-xs text-danger-fg"
						>
							{probeError}
						</p>
					)}

					<div className="mt-3 flex flex-wrap items-center justify-end gap-2">
						<Button
							type="button"
							size="xs"
							variant="outline"
							data-testid="maintenance-test-llama"
							disabled={testingLlama}
							onClick={() => void handleTestLlama()}
						>
							<PlugIcon className="size-3" />
							{testingLlama ? "Probing…" : "Test Embedding Probe"}
						</Button>
						<Button
							type="button"
							size="xs"
							variant="outline"
							data-testid="maintenance-save-llama"
							disabled={savingLlama}
							onClick={() => void handleSaveLlamaConfig()}
						>
							{savingLlama ? "Saving…" : "Save Embedding Config"}
						</Button>
					</div>
				</form>
			</SettingsGroup>

			<SettingsGroup label="Maintenance Tasks" testid="group-maintenance-tasks">
				<div className="flex flex-col gap-2.5">
					{ACTION_SPECS.map((spec) => {
						const Icon = spec.icon;
						const lastRun = status?.lastRuns?.[spec.kind];
						const isThisRunning =
							runningAction === spec.kind || status?.runningKind === spec.kind;
						const summaryEntries = lastRun?.ok ? summaryStats(lastRun.summary) : [];

						return (
							<div
								key={spec.kind}
								data-testid={`maintenance-card-${spec.kind}`}
								className="rounded-card border border-border/70 bg-background/60 p-3 text-xs"
							>
								<div className="flex items-start justify-between gap-2">
									<div className="min-w-0 flex-1">
										<div className="flex flex-wrap items-center gap-2">
											<Icon className="size-3.5 shrink-0 text-primary" />
											<span className="font-semibold text-foreground">
												{spec.title}
											</span>
											{lastRun ? (
												<StatusBadge
													text={lastRun.ok ? "OK" : "Error"}
													color={
														lastRun.ok
															? "var(--lh-success)"
															: "var(--lh-warning)"
													}
												/>
											) : (
												<StatusBadge text="Never Run" />
											)}
										</div>
										<p className="mt-1 text-muted-foreground">{spec.description}</p>
									</div>

									<Button
										type="button"
										size="xs"
										variant="outline"
										data-testid={`maintenance-run-${spec.kind}`}
										disabled={anyRunning}
										onClick={() => void handleRunTask(spec)}
									>
										<PlayIcon className="size-3" />
										{isThisRunning ? "Running…" : "Run"}
									</Button>
								</div>

								{lastRun && (
									<div className="mt-2 border-t border-border/60 pt-1.5 text-xs text-muted-foreground">
										<span className="font-mono">Last run: {formatTimestamp(lastRun.at)}</span>
										{lastRun.error && (
											<p className="mt-0.5 text-destructive">{lastRun.error}</p>
										)}
										{summaryEntries.length > 0 && (
											<dl
												data-testid={`maintenance-summary-${spec.kind}`}
												className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-muted-foreground"
											>
												{summaryEntries.map((entry) => (
													<div key={entry.key} className="flex items-baseline gap-1">
														<dt>{entry.label}:</dt>
														<dd className="text-foreground">{entry.value}</dd>
													</div>
												))}
											</dl>
										)}
									</div>
								)}
							</div>
						);
					})}
				</div>
			</SettingsGroup>
		</div>
	);
}
