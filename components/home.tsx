"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { CalendarClockIcon, KeyRoundIcon, SearchIcon, SparklesIcon } from "lucide-react";
import { SurfaceRegion, usePageSurfaceBoundary, useSurfaceChromeStyle } from "./plugin-surfaces";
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
	selectedModelUnavailable,
	openModelPicker,
	ZeroKeysPill,
} from "@/components/setup-cta";
import { OPENING_PROMPT_FAILURE } from "@/components/opening-prompt";
import { SessionStarter } from "@/components/start-session";
import { TopBar } from "@/components/top-bar";
import { Button } from "@/components/ui/button";
import type { QueueItem } from "@/src/core";

/**
 * Home (`/`) — strictly the Today Focus Brief: renders the editorial TopBar,
 * serene setup banner when unconfigured, TodayQueueHome, ScheduleNegotiateDrawer,
 * SetupDialog, and plugin surface boundary.
 */
export function Home({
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
	const surfaceTarget = usePageSurfaceBoundary({
		active: pathname === "/",
		viewKey: "/",
		bodyRef,
	});
	const chromeStyle = useSurfaceChromeStyle(surfaceTarget);

	const [queueSnapshot, setQueueSnapshot] = useState<TodayQueueData | null>(initialQueue ?? null);
	const [negotiateOpen, setNegotiateOpen] = useState(false);
	const [codeDefenseNotice, setCodeDefenseNotice] = useState<string | null>(null);
	const [setupOpen, setSetupOpen] = useState(false);
	const [startError, setStartError] = useState(false);

	const { catalog, configured, zeroKeys } = useModelSetup(initialConfigured);
	const startingRef = useRef(false);
	const starterRef = useRef(new SessionStarter());

	const fetchQueue = useCallback(async () => {
		if (initialQueue !== undefined) return;
		try {
			const res = await fetch("/api/queue");
			if (!res.ok) return;
			const data = (await res.json()) as TodayQueueData;
			if (data && Array.isArray(data.items)) {
				setQueueSnapshot(data);
			}
		} catch {
			/* Test / offline fallback: keep existing brief state */
		}
	}, [initialQueue]);

	useEffect(() => {
		void fetchQueue();
	}, [fetchQueue]);

	useEffect(() => {
		if (!notifyHub || initialQueue !== undefined) return;
		const offs = [
			notifyHub.subscribe("queue-changed", () => void fetchQueue()),
			notifyHub.subscribe("curriculum-changed", () => void fetchQueue()),
			notifyHub.subscribe("epistemic-changed", () => void fetchQueue()),
			notifyHub.subscribe("code-defense-changed", () => void fetchQueue()),
		];
		return () => {
			for (const off of offs) off();
		};
	}, [notifyHub, initialQueue, fetchQueue]);

	const launchSession = async (opts: {
		title: string;
		kind?: "practice" | "code_defense" | "free_explore";
		graphContext?: { propositions: { id: string; name: string; statement: string }[] };
	}) => {
		const t = opts.title.trim();
		if (!t || startingRef.current) return;
		if (!configured || zeroKeys) {
			setSetupOpen(true);
			return;
		}
		const strong = catalog?.slots.strong?.model;
		if (selectedModelUnavailable(catalog, strong ? `${strong.provider}:${strong.id}` : undefined)) {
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
			};
			const target = await starterRef.current.start(
				payload as Parameters<SessionStarter["start"]>[0],
				fetch,
				JSON.stringify(catalog?.slots.strong),
			);
			router.push(target);
		} catch {
			startingRef.current = false;
			setStartError(true);
		}
	};

	const startQueueItem = (item: QueueItem) => {
		const isPractice =
			item.actionKind === "practice_interleave" ||
			item.actionKind === "review_recall" ||
			item.actionKind === "micro_repair" ||
			item.actionKind === "closed_book_drill" ||
			item.actionKind === "warmup_review";
		void launchSession({
			title: `${item.title} (${item.actionKind.replace(/_/g, " ")})`,
			...(isPractice ? { kind: "practice" as const } : {}),
			graphContext: {
				propositions: [{ id: item.nodeId, name: item.title, statement: item.title }],
			},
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

	return (
		<div className="relative flex h-dvh flex-col">
			<div style={chromeStyle} className="shrink-0">
				<TopBar>
					<h1 className="font-title text-2xl tracking-tight text-foreground">Today</h1>
					<div className="min-w-4 flex-1" aria-hidden="true" />
					<div className="flex items-center gap-2">
						{zeroKeys ? (
							<ZeroKeysPill inline onOpen={() => setSetupOpen(true)} />
						) : (
							!configured && (
								<button
									type="button"
									onClick={() => setSetupOpen(true)}
									className="cursor-pointer rounded-control border border-border bg-card px-2.5 py-1 font-ui text-xs text-foreground transition-colors hover:border-muted-foreground/50 hover:bg-accent"
								>
									Set up your models
								</button>
							)
						)}
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() => setNegotiateOpen(true)}
						>
							<CalendarClockIcon className="size-3.5" />
							Negotiate Schedule
						</Button>
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={openQuickAsk}
						>
							<SearchIcon className="size-3.5" />
							Quick Ask
							<kbd className="ml-0.5 rounded border border-border/80 bg-muted px-1 font-mono text-xs text-muted-foreground">
								⌘K
							</kbd>
						</Button>
					</div>
				</TopBar>
			</div>

			<div ref={bodyRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
				<main className="min-h-0 flex-1 overflow-y-auto">
					{(!configured || zeroKeys) && (
						<div className="mx-auto w-full max-w-6xl px-6 pt-6">
							<section className="flex flex-wrap items-center justify-between gap-3 rounded-overlay border border-border/80 bg-card/90 px-5 py-4">
								<div className="flex items-start gap-3">
									<div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-card border border-border/70 bg-background text-muted-foreground">
										{zeroKeys ? (
											<KeyRoundIcon className="size-4" />
										) : (
											<SparklesIcon className="size-4" />
										)}
									</div>
									<div>
										<h2 className="text-sm font-semibold text-foreground">
											{zeroKeys
												? "Connect an AI provider key"
												: "Complete your model setup"}
										</h2>
										<p className="mt-0.5 text-xs text-muted-foreground">
											{zeroKeys
												? "Add a provider key to unlock tutoring sessions, adaptive drills, and oral code defense."
												: "Assign your strong, cheap, and vision model slots to launch study sessions."}
										</p>
									</div>
								</div>
								<Button
									type="button"
									size="sm"
									variant="outline"
									data-testid="setup-cta"
									onClick={() => setSetupOpen(true)}
								>
									{zeroKeys ? "Add a provider key" : "Set up your models"}
								</Button>
							</section>
						</div>
					)}

					{(codeDefenseNotice || startError) && (
						<div className="mx-auto flex w-full max-w-6xl flex-col gap-2 px-6 pt-5">
							{codeDefenseNotice && (
								<p
									role="status"
									className="rounded-card border border-border/80 bg-card px-4 py-2.5 text-xs text-muted-foreground"
								>
									{codeDefenseNotice}
								</p>
							)}
							{startError && (
								<p
									role="alert"
									className="rounded-card border border-destructive/50 bg-destructive/10 px-4 py-2.5 text-sm text-destructive"
								>
									{OPENING_PROMPT_FAILURE}
								</p>
							)}
						</div>
					)}

					<TodayQueueHome
						queue={queueSnapshot}
						onStartItem={startQueueItem}
						onOpenNegotiate={() => setNegotiateOpen(true)}
						onFreeQuestion={openQuickAsk}
						onStartCodeDefense={(summary) => void startCodeDefense(summary)}
						onQueueUpdated={(next) => setQueueSnapshot(next)}
					/>
				</main>
				<SurfaceRegion target={surfaceTarget} />
			</div>

			<ScheduleNegotiateDrawer
				open={negotiateOpen}
				onClose={() => setNegotiateOpen(false)}
				onApplied={() => {
					void fetchQueue();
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
	);
}
