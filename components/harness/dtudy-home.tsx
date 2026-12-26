"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { CalendarClockIcon, KeyRoundIcon, SearchIcon, SparklesIcon } from "lucide-react";
import { SurfaceRegion, usePageSurfaceBoundary, useSurfaceChromeStyle } from "@/components/plugin-surfaces";
import { RightPanelRegion, RightPanelRevealButton } from "@/components/right-panel";
import {
	TodayQueueHome,
	type CodeDefenseSummary,
	type TodayQueueData,
} from "@/components/harness/today-queue-home";
import { ScheduleNegotiateDrawer } from "@/components/harness/schedule-negotiate-drawer";
import { useNotifyHub } from "@/components/server-events";
import { SetupDialog } from "@/components/setup-dialog";
import {
	useModelSetup,
	creationModelIdentity,
	creationModelUnavailable,
	openModelPicker,
	ZeroKeysPill,
} from "@/components/setup-cta";
import { OPENING_PROMPT_FAILURE } from "@/components/opening-prompt";
import { SessionStarter } from "@/components/start-session";
import { stashOpeningPrompt } from "@/components/opening-prompt";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { useLearningRollover } from "@/components/use-learning-rollover";
import type {
	DiagnosticActionResponse,
	EnergyLevel,
	QueueItem,
	TodayDiagnosticPrompt,
} from "@/src/core";
import { learningDateIso, queueItemLaunchPayload } from "@/src/core";

/**
 * Home (`/`) — strictly the Today Focus Brief: renders the editorial TopBar,
 * serene setup banner when unconfigured, TodayQueueHome, ScheduleNegotiateDrawer,
 * SetupDialog, and plugin surface boundary.
 */
export function DtudyHome({
	initialConfigured,
	rendering: _rendering = true,
	initialQueue,
}: {
	initialConfigured: boolean;
	/** Retained for backwards compatibility with callers; `/` always renders Today Focus Brief. */
	rendering?: boolean;
	/** Optional preloaded Today Queue (used by tests or SSR seeds). */
	initialQueue?: TodayQueueData | null;
}) {
	const notifyHub = useNotifyHub();
	const router = useRouter();
	const pathname = usePathname();
	const bodyRef = useRef<HTMLDivElement>(null);
	const frameRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLElement>(null);
	const surfaceTarget = usePageSurfaceBoundary({
		active: pathname === "/",
		viewKey: "/",
		bodyRef,
		frameRef,
		panelRef,
		panelView: ["home"],
	});
	const chromeStyle = useSurfaceChromeStyle(surfaceTarget);

	const [queueSnapshot, setQueueSnapshot] = useState<TodayQueueData | null>(initialQueue ?? null);
	const [negotiateOpen, setNegotiateOpen] = useState(false);
	const [codeDefenseNotice, setCodeDefenseNotice] = useState<string | null>(null);
	const [setupOpen, setSetupOpen] = useState(false);
	const [startError, setStartError] = useState(false);
	const [activityNotice, setActivityNotice] = useState<string | null>(null);

	const { catalog, configured, zeroKeys } = useModelSetup(initialConfigured);
	const startingRef = useRef(false);
	const starterRef = useRef(new SessionStarter());

	interface HomeQueueRequest {
		expectedDay?: string;
		energy?: EnergyLevel;
		throwOnError: boolean;
	}
	const queueRequestSeq = useRef(0);
	const queueLoopRef = useRef<{
		active: Promise<void> | null;
		pending: HomeQueueRequest | null;
		dirty: boolean;
	}>({ active: null, pending: null, dirty: false });
	const performHomeQueueFetchRef = useRef<
		(request: HomeQueueRequest) => Promise<void>
	>(async () => {});
	const mountedRef = useRef(true);
	const scheduledRefreshRef = useRef<(() => void) | null>(null);
	const refreshScheduledRef = useRef(false);

	const performHomeQueueFetch = useCallback(
		async (request: HomeQueueRequest): Promise<void> => {
			const seq = ++queueRequestSeq.current;
			const url =
				request.energy === undefined
					? "/api/queue"
					: `/api/queue?energyLevel=${encodeURIComponent(String(request.energy))}`;
			try {
				const res = await fetch(url, { cache: "no-store" });
				if (!res.ok) {
					if (request.throwOnError) {
						throw new Error(`Queue request failed (${res.status})`);
					}
					return;
				}
				const data = (await res.json()) as TodayQueueData;
				if (seq !== queueRequestSeq.current) return;
				if (request.expectedDay && learningDateIso() !== request.expectedDay) {
					return;
				}
				if (data && Array.isArray(data.items)) {
					setQueueSnapshot(data);
				}
			} catch (err) {
				if (request.throwOnError) throw err;
				/* Keep the current queue if the pacing refresh fails. */
			}
		},
		[],
	);
	performHomeQueueFetchRef.current = performHomeQueueFetch;

	const runHomeQueueRequest = useCallback(
		(request: HomeQueueRequest): Promise<void> => {
			const loop = queueLoopRef.current;
			if (loop.active) {
				loop.pending = request;
				loop.dirty = true;
				// A newer scope/update supersedes the in-flight response.
				queueRequestSeq.current += 1;
				return loop.active;
			}
			let run!: Promise<void>;
			run = (async () => {
				let current = request;
				let lastError: unknown;
				try {
					while (true) {
						loop.dirty = false;
						loop.pending = null;
						lastError = undefined;
						try {
							await performHomeQueueFetchRef.current(current);
						} catch (err) {
							lastError = err;
						}
						if (!loop.dirty && !loop.pending) {
							if (lastError !== undefined) throw lastError;
							return;
						}
						current = loop.pending ?? current;
					}
				} finally {
					if (loop.active === run) loop.active = null;
				}
			})();
			loop.active = run;
			return run;
		},
		[],
	);

	const fetchQueue = useCallback(
		(expectedDay?: string, force = false): Promise<void> => {
			if (initialQueue !== undefined && !expectedDay && !force) {
				return Promise.resolve();
			}
			return runHomeQueueRequest({
				expectedDay,
				throwOnError: true,
			});
		},
		[initialQueue, runHomeQueueRequest],
	);
	const reloadQueue = useCallback(async () => {
		try {
			await fetchQueue(undefined, true);
		} catch {
			/* Today keeps its locally resolved action state if refresh fails. */
		}
	}, [fetchQueue]);
	const fetchQueueForEnergy = useCallback(
		(energy: EnergyLevel): Promise<void> =>
			runHomeQueueRequest({
				energy,
				throwOnError: false,
			}),
		[runHomeQueueRequest],
	);
	const rollover = useLearningRollover({
		enabled: true,
		fetchQueue,
	});

	const scheduleRefresh = useCallback((action: () => void) => {
		scheduledRefreshRef.current = action;
		if (refreshScheduledRef.current) return;
		refreshScheduledRef.current = true;
		queueMicrotask(() => {
			refreshScheduledRef.current = false;
			const run = scheduledRefreshRef.current;
			scheduledRefreshRef.current = null;
			if (mountedRef.current) run?.();
		});
	}, []);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			refreshScheduledRef.current = false;
			scheduledRefreshRef.current = null;
		};
	}, []);

	useEffect(() => {
		void fetchQueue().catch(() => {});
	}, [fetchQueue]);

	useEffect(() => {
		if (!notifyHub) return;
		const refresh = () =>
			scheduleRefresh(() => {
				void fetchQueue(undefined, true).catch(() => {});
			});
		const offs = [
			notifyHub.subscribe("queue-changed", refresh),
			notifyHub.subscribe("curriculum-changed", refresh),
			notifyHub.subscribe("epistemic-changed", refresh),
			notifyHub.subscribe("code-defense-changed", refresh),
			notifyHub.subscribe("turn-settled", refresh),
			notifyHub.subscribe("chats-changed", refresh),
			notifyHub.onResync(refresh),
		];
		return () => {
			for (const off of offs) off();
		};
	}, [notifyHub, fetchQueue, scheduleRefresh]);

	const launchSession = async (opts: {
		title: string;
		kind?: "practice" | "code_defense" | "free_explore";
		graphContext?: { propositions: { id: string; name: string; statement: string }[] };
		learningContext?: { courseId: string; chapterId?: string; goal?: string };
	}) => {
		const t = opts.title.trim();
		if (!t || startingRef.current) return;
		if (!configured || zeroKeys) {
			setSetupOpen(true);
			return;
		}
		const kind = opts.kind ?? "teach";
		if (creationModelUnavailable(catalog, kind)) {
			openModelPicker();
			return;
		}
		startingRef.current = true;
		setStartError(false);
		try {
			const payload = {
				title: t,
				...(opts.kind ? { kind: opts.kind } : {}),
				...(opts.graphContext && opts.graphContext.propositions.length > 0
					? { graphContext: opts.graphContext }
					: {}),
				...(opts.learningContext ? { learningContext: opts.learningContext } : {}),
			};
			const target = await starterRef.current.start(
				payload as Parameters<SessionStarter["start"]>[0],
				fetch,
				creationModelIdentity(catalog, kind),
			);
			router.push(target);
		} catch {
			startingRef.current = false;
			setStartError(true);
		}
	};

	const startQueueItem = (item: QueueItem) => {
		const payload = queueItemLaunchPayload(item);
		if (!item.activityRef) {
			void launchSession({
				title: payload.title,
				...(payload.kind ? { kind: payload.kind } : {}),
				graphContext: payload.graphContext,
				...(payload.learningContext ? { learningContext: payload.learningContext } : {}),
			});
			return;
		}
		if (startingRef.current) return;
		if (!configured || zeroKeys) {
			setSetupOpen(true);
			return;
		}
		const kind = payload.kind === "practice" ? "practice" : "teach";
		if (creationModelUnavailable(catalog, kind)) {
			openModelPicker();
			return;
		}
		startingRef.current = true;
		setStartError(false);
		setActivityNotice(null);
		void fetch("/api/queue/start", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ activityRef: item.activityRef }),
		})
			.then(async (response) => {
				const data = (await response.json().catch(() => ({}))) as {
					status?: string;
					chatId?: string;
					title?: string;
					openingPrompt?: string;
					message?: string;
				};
				if (
					(data.status === "started" || data.status === "resumed") &&
					typeof data.chatId === "string" &&
					/^[A-Za-z0-9_-]+$/.test(data.chatId)
				) {
					if (
						!stashOpeningPrompt(
							data.chatId,
							data.openingPrompt ?? data.title ?? payload.title,
						)
					) {
						throw new Error("opening prompt");
					}
					router.push(`/chat/${data.chatId}`);
					return;
				}
				startingRef.current = false;
				const message =
					typeof data.message === "string" && data.message.trim()
						? data.message
						: OPENING_PROMPT_FAILURE;
				if (data.status === "unavailable" || !response.ok) {
					setActivityNotice(message);
				} else {
					setActivityNotice(message);
				}
				void fetchQueue(undefined, true).catch(() => {});
			})
			.catch(() => {
				startingRef.current = false;
				setStartError(true);
			});
	};
	const startCodeDefense = async (summary: CodeDefenseSummary) => {
		setCodeDefenseNotice(null);
		try {
			const bodyPayload = {
				...(summary.latestSnapshotId ? { snapshotId: summary.latestSnapshotId } : {}),
				...(summary.projects[0]?.projectId
					? { projectId: summary.projects[0].projectId }
					: {}),
			};
			const res = await fetch("/api/local-projects/defend", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(bodyPayload),
			});
			if (res.ok) {
				const data = (await res.json()) as {
					chatId?: string;
					chat?: { id?: string };
					id?: string;
				};
				const targetId = data.chatId ?? data.chat?.id ?? data.id;
				if (typeof targetId === "string" && targetId) {
					router.push(`/chat/${targetId}`);
					return;
				}
			}
		} catch {
			/* Fallback to sidecar session launch if local-project defend route fails */
		}
		setCodeDefenseNotice("No local snapshot found — launching sidecar Code Defense session.");
		const projectNames = summary.projects.map((p) => p.name).join(", ");
		await launchSession({
			title: `Code Defense: ${projectNames || "Recent local project changes"}`,
			kind: "code_defense",
		});
	};

	const openQuickAsk = () => {
		window.dispatchEvent(
			new CustomEvent("lh:open-command-palette", { detail: { mode: "ask" } }),
		);
	};

	const openDiagnosticSession = useCallback(
		(session: { chatId: string; title?: string; openingPrompt?: string }) => {
			if (session.openingPrompt) {
				if (!stashOpeningPrompt(session.chatId, session.openingPrompt, false)) {
					setActivityNotice(OPENING_PROMPT_FAILURE);
					return;
				}
			}
			router.push(`/chat/${session.chatId}`);
		},
		[router],
	);

	const openDiagnosticPrompt = useCallback(
		(prompt: TodayDiagnosticPrompt) => {
			if (prompt.kind === "active_batch" && prompt.chatId) {
				openDiagnosticSession({ chatId: prompt.chatId });
				return;
			}
			if (!configured || zeroKeys) {
				setSetupOpen(true);
				return;
			}
			setActivityNotice(null);
			void fetch("/api/diagnostics", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action:
						prompt.kind === "delayed_retest"
							? "start_delayed_retest"
							: "start",
					courseId: prompt.courseId,
				}),
			})
				.then(async (response) => {
					const payload = (await response.json().catch(() => ({}))) as
						| DiagnosticActionResponse
						| { error?: string };
					if (!response.ok) {
						throw new Error(
							"error" in payload && typeof payload.error === "string"
								? payload.error
								: "Diagnostic action failed",
						);
					}
					const result = payload as DiagnosticActionResponse;
					if (result.session) openDiagnosticSession(result.session);
					else if (result.message) setActivityNotice(result.message);
				})
				.catch((err: unknown) => {
					setActivityNotice(
						err instanceof Error ? err.message : "Diagnostic action failed",
					);
				});
		},
		[configured, zeroKeys, openDiagnosticSession],
	);

	return (
		<div ref={frameRef} data-page-frame="" className="flex h-dvh min-w-0">
			<div className="relative flex min-w-0 flex-1 flex-col">
				<PageHeader
					style={chromeStyle}
					title="Today"
					actions={
						<Button
							type="button"
							variant="outline"
							size="sm"
							data-testid="today-queue-adjust-schedule"
							onClick={() => setNegotiateOpen(true)}
						>
							<CalendarClockIcon className="size-3.5" />
							Negotiate schedule
						</Button>
					}
					companionReveal={<RightPanelRevealButton target={surfaceTarget} />}
				/>

			<div ref={bodyRef} data-page-main-body="" className="relative flex min-h-0 min-w-0 flex-1 flex-col">
				<main className="min-h-0 flex-1 overflow-y-auto">
					{(!configured || zeroKeys) && (queueSnapshot?.items.length ?? 0) > 0 && (
						<div className="mx-auto w-full max-w-[1240px] px-6 pt-5 sm:px-8">
							<div className="flex items-center gap-3 rounded-card border border-warning-border bg-warning-subtle px-4 py-2.5">
								<p className="flex min-w-0 flex-1 items-center gap-2 text-sm text-ink-secondary">
									{zeroKeys ? (
										<KeyRoundIcon className="size-4 shrink-0 text-warning-fg" strokeWidth={1.6} />
									) : (
										<SparklesIcon className="size-4 shrink-0 text-accent-ink" strokeWidth={1.6} />
									)}
									<span className="truncate">
										{zeroKeys
											? "Connect an AI provider key to unlock tutoring, drills and code defense."
											: "Finish assigning your strong, cheap and vision model slots."}
									</span>
								</p>
								<Button type="button" size="sm" variant="outline" data-testid="setup-cta" onClick={() => setSetupOpen(true)}>
									{zeroKeys ? "Add a provider key" : "Set up models"}
								</Button>
							</div>
						</div>
					)}

					{(codeDefenseNotice || startError || activityNotice) && (
						<div className="mx-auto flex w-full max-w-[1240px] flex-col gap-2 px-6 pt-4 sm:px-8">
							{activityNotice && (
								<p
									role="status"
									className="rounded-card border border-border bg-card px-4 py-2.5 text-xs text-muted-foreground"
								>
									{activityNotice}
								</p>
							)}
							{codeDefenseNotice && (
								<p
									role="status"
									className="border-l-2 border-border-strong bg-card px-4 py-2.5 text-xs text-ink-secondary"
								>
									{codeDefenseNotice}
								</p>
							)}
							{startError && (
								<p
									role="alert"
									className="rounded-card border border-danger-border bg-danger-subtle px-4 py-2.5 text-sm text-danger-fg"
								>
									{OPENING_PROMPT_FAILURE}
								</p>
							)}
						</div>
					)}

					<TodayQueueHome
						queue={queueSnapshot}
						onStartItem={startQueueItem}
						onOpenDiagnosticPrompt={openDiagnosticPrompt}
						onOpenNegotiate={() => setNegotiateOpen(true)}
						onFreeQuestion={openQuickAsk}
						onStartCodeDefense={(summary) => void startCodeDefense(summary)}
						onQueueUpdated={(next) => setQueueSnapshot(next)}
						onRefreshQueue={reloadQueue}
						onEnergyChange={fetchQueueForEnergy}
						configured={configured && !zeroKeys}
						onOpenSetup={() => setSetupOpen(true)}
						hasCourses={Object.keys(queueSnapshot?.courseTitles ?? {}).length > 0}
						showScheduleAction={false}
						showQuickAskAction={false}
						refreshOnFocusVisibility={false}
						refreshOnSignals={false}
						rolloverState={rollover.stale ? rollover.status : "idle"}
						rolloverError={rollover.error}
						onRetryRollover={rollover.retry}
					/>
				</main>
				<SurfaceRegion target={surfaceTarget} />
			</div>

			<ScheduleNegotiateDrawer
				open={negotiateOpen}
				onClose={() => setNegotiateOpen(false)}
				onApplied={() => {
					void fetchQueue(undefined, true);
				}}
			/>

			<SetupDialog
				open={setupOpen}
				onClose={() => setSetupOpen(false)}
				onDone={() => {
					setSetupOpen(false);
				}}
			/>
			</div>
			<RightPanelRegion regionRef={panelRef} />
		</div>
	);
}
