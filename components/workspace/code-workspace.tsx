"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
	CheckCircle2Icon,
	CheckIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	Code2Icon,
	CopyIcon,
	FileCode2Icon,
	FolderGit2Icon,
	GitBranchIcon,
	GitCommitHorizontalIcon,
	PlusIcon,
	RefreshCwIcon,
	ShieldAlertIcon,
	TerminalIcon,
} from "lucide-react";
import type { LocalProjectsOverviewData } from "@/components/harness/local-projects-types";
import { useNotifyHub } from "@/components/server-events";
import { useAppearance } from "@/components/settings/appearance";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { StatusBadge } from "@/components/ui/status-badge";
import { cn } from "@/lib/utils";
import {
	formatCodeDefenseCliCommands,
	type LocalProjectRegistration,
	type LocalProjectSnapshot,
} from "@/src/core";

export interface CodeWorkspaceProps {
	initialData?: LocalProjectsOverviewData | null;
}

const DEFAULT_CLI_COMMANDS = formatCodeDefenseCliCommands();

function formatTimestamp(iso: string): string {
	const parsed = Date.parse(iso);
	if (!Number.isFinite(parsed)) return iso;
	return new Date(parsed).toISOString().replace("T", " ").slice(0, 19) + "Z";
}

function shortSha(sha?: string): string | null {
	if (!sha) return null;
	const trimmed = sha.trim();
	return trimmed ? trimmed.slice(0, 7) : null;
}

function questionModeLabel(mode: string | undefined, telemetryMode: boolean): string | null {
	if (!mode) return null;
	if (telemetryMode) return mode;
	switch (mode) {
		case "interleaving_walkthrough":
			return "Concurrency Walkthrough";
		case "adversarial_input":
			return "Edge-Case Probe";
		case "constraint_justification":
			return "Invariant Justification";
		case "counterfactual_mutation":
			return "Counterfactual Probe";
		default:
			return "Oral Defense";
	}
}

function suspicionMetrics(score: number | undefined): {
	pct: number;
	label: string;
	color: string;
} {
	if (typeof score !== "number" || !Number.isFinite(score) || score <= 0) {
		return { pct: 24, label: "Review Suggested", color: "var(--lh-accent)" };
	}
	const pct =
		score <= 1
			? Math.max(12, Math.min(100, Math.round(score * 100)))
			: Math.max(16, Math.min(100, Math.round((score / 10) * 100)));

	if ((score <= 1 && score >= 0.7) || score >= 5) {
		return { pct, label: "High Priority Hotspot", color: "var(--lh-error)" };
	}
	if ((score <= 1 && score >= 0.4) || score >= 2) {
		return { pct, label: "Moderate Priority", color: "var(--lh-warning)" };
	}
	return { pct, label: "Review Suggested", color: "var(--lh-accent)" };
}

function renderDiffLines(diffText: string) {
	const lines = diffText.split(/\r?\n/);
	return lines.map((line, idx) => {
		const isAdd = line.startsWith("+") && !line.startsWith("+++");
		const isDel = line.startsWith("-") && !line.startsWith("---");
		const isHunk = line.startsWith("@@");

		return (
			<div
				key={idx}
				className={cn(
					"whitespace-pre px-3 py-0.5 font-mono text-xs leading-relaxed",
					isHunk && "text-[var(--lh-accent)]",
				)}
				style={
					isAdd
						? {
								color: "var(--lh-success)",
								backgroundColor: "color-mix(in oklab, var(--lh-success) 10%, transparent)",
							}
						: isDel
							? {
									color: "var(--lh-error)",
									backgroundColor: "color-mix(in oklab, var(--lh-error) 10%, transparent)",
								}
							: isHunk
								? {
										backgroundColor: "color-mix(in oklab, var(--lh-accent) 8%, transparent)",
									}
								: undefined
				}
			>
				{line || " "}
			</div>
		);
	});
}

/**
 * Full-page Code Defense workspace (`GET/POST /api/local-projects`,
 * `POST /api/local-projects/defend`): displays the daily defense hotspot hero,
 * registered local repositories, collapsible repo connection form, CLI setup,
 * and captured snapshot timeline with expandable monospace diff previews.
 */
export function CodeWorkspace({ initialData = null }: CodeWorkspaceProps) {
	const router = useRouter();
	const notifyHub = useNotifyHub();
	const { appearance } = useAppearance();
	const telemetryMode = appearance.telemetryMode;

	const [overview, setOverview] = useState<LocalProjectsOverviewData | null>(initialData);
	const [loading, setLoading] = useState<boolean>(initialData === null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const [connectOpen, setConnectOpen] = useState<boolean>(
		() => (initialData?.projects.length ?? 0) === 0,
	);
	const [repoPath, setRepoPath] = useState("");
	const [projectName, setProjectName] = useState("");
	const [courseId, setCourseId] = useState("");
	const [registering, setRegistering] = useState(false);

	const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
	const [expandedSnapshots, setExpandedSnapshots] = useState<Record<string, boolean>>(() => {
		const firstId = initialData?.snapshots[0]?.snapshotId;
		return firstId ? { [firstId]: true } : {};
	});
	const [defendingKey, setDefendingKey] = useState<string | null>(null);
	const [copiedKey, setCopiedKey] = useState<"hookInstall" | "capture" | "defend" | null>(null);

	const fetchOverview = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await fetch("/api/local-projects", { cache: "no-store" });
			const data = (await res.json().catch(() => ({}))) as LocalProjectsOverviewData & {
				error?: string;
			};
			if (!res.ok) {
				throw new Error(data.error || `Failed to load code defense overview (${res.status})`);
			}
			setOverview(data);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to load local projects");
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		if (initialData === null) {
			void fetchOverview();
		}
	}, [initialData, fetchOverview]);

	useEffect(() => {
		if (!notifyHub) return;
		const off = notifyHub.subscribe("code-defense-changed", () => void fetchOverview());
		return () => {
			off();
		};
	}, [notifyHub, fetchOverview]);

	const projects = useMemo(() => overview?.projects ?? [], [overview?.projects]);
	const snapshots = useMemo(() => overview?.snapshots ?? [], [overview?.snapshots]);
	const dailySummary = overview?.dailySummary;
	const selectedProject = useMemo(
		() =>
			selectedProjectId
				? projects.find((p) => p.projectId === selectedProjectId) ?? null
				: null,
		[projects, selectedProjectId],
	);
	const cliCommands = useMemo(() => {
		if (selectedProject) {
			return formatCodeDefenseCliCommands({
				repoPath: selectedProject.repoPath,
				dataDir: overview?.dataDir,
			});
		}
		if (overview?.cliCommands) {
			const fallback = formatCodeDefenseCliCommands({ dataDir: overview.dataDir });
			return {
				hookInstall: overview.cliCommands.hookInstall,
				capture: overview.cliCommands.capture,
				defend: overview.cliCommands.defend ?? fallback.defend,
			};
		}
		return DEFAULT_CLI_COMMANDS;
	}, [selectedProject, overview?.cliCommands, overview?.dataDir]);

	const projectNameById = useMemo(() => {
		const map = new Map<string, string>();
		for (const p of projects) {
			map.set(p.projectId, p.name);
		}
		return map;
	}, [projects]);

	const visibleSnapshots = useMemo(() => {
		if (!selectedProjectId) return snapshots;
		return snapshots.filter((snap) => snap.projectId === selectedProjectId);
	}, [snapshots, selectedProjectId]);

	const handleRegisterProject = async (e: React.FormEvent) => {
		e.preventDefault();
		const trimmedPath = repoPath.trim();
		if (!trimmedPath || registering) return;
		setRegistering(true);
		setError(null);
		setNotice(null);
		try {
			const trimmedName = projectName.trim();
			const trimmedCourse = courseId.trim();
			const res = await fetch("/api/local-projects", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					repoPath: trimmedPath,
					...(trimmedName ? { name: trimmedName } : {}),
					...(trimmedCourse ? { courseId: trimmedCourse } : {}),
				}),
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				project?: LocalProjectRegistration;
				error?: string;
			};
			if (!res.ok) {
				throw new Error(data.error || `Failed to connect repository (${res.status})`);
			}
			setRepoPath("");
			setProjectName("");
			setCourseId("");
			setConnectOpen(false);
			setNotice(
				data.project
					? `Connected "${data.project.name}" (${data.project.repoPath}).`
					: "Local repository connected.",
			);
			await fetchOverview();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to connect local repository");
		} finally {
			setRegistering(false);
		}
	};

	const handleStartDefense = async (params: {
		snapshotId?: string;
		projectId?: string;
		symbolName?: string;
		key: string;
	}) => {
		if (defendingKey) return;
		setDefendingKey(params.key);
		setError(null);
		try {
			const res = await fetch("/api/local-projects/defend", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					...(params.snapshotId ? { snapshotId: params.snapshotId } : {}),
					...(params.projectId ? { projectId: params.projectId } : {}),
					...(params.symbolName ? { symbolName: params.symbolName } : {}),
				}),
			});
			const data = (await res.json().catch(() => ({}))) as {
				chatId?: string;
				error?: string;
			};
			if (!res.ok || !data.chatId) {
				throw new Error(data.error || `Failed to start oral defense (${res.status})`);
			}
			router.push(`/chat/${data.chatId}`);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to launch code defense");
			setDefendingKey(null);
		}
	};

	const handleCopyCommand = async (key: "hookInstall" | "capture" | "defend", command: string) => {
		try {
			await navigator.clipboard?.writeText(command);
			setCopiedKey(key);
			setTimeout(() => {
				setCopiedKey((current) => (current === key ? null : current));
			}, 1500);
		} catch {
			/* Clipboard unavailable in non-secure / test environments */
		}
	};

	const toggleSnapshotDiff = (snapshotId: string) => {
		setExpandedSnapshots((prev) => ({
			...prev,
			[snapshotId]: !prev[snapshotId],
		}));
	};

	const suspicion = suspicionMetrics(dailySummary?.suspicionScore);
	const heroModeLabel = questionModeLabel(dailySummary?.questionMode, telemetryMode);

	return (
		<div
			data-testid="code-workspace"
			className="flex h-dvh min-h-0 flex-col bg-background font-ui text-foreground"
		>
			<PageHeader
				title="Code Defense"
				actions={
					<>

					{projects.length > 0 && (
						<Button
							type="button"
							size="sm"
							variant={connectOpen ? "secondary" : "outline"}
							data-testid="code-connect-toggle-btn"
							onClick={() => setConnectOpen((prev) => !prev)}
						>
							<PlusIcon className="size-3.5" aria-hidden />
							Connect repository
						</Button>
					)}
					<Hint label="Refresh" side="bottom">
						<Button
							type="button"
							size="icon-sm"
							variant="ghost"
							aria-label="Refresh code defense"
							data-testid="code-refresh-btn"
							disabled={loading}
							onClick={() => void fetchOverview()}
						>
							<RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} aria-hidden />
						</Button>
					</Hint>
					</>
				}
			/>

			<div className="flex-1 overflow-y-auto px-5 py-6 md:px-8">
				<div className="mx-auto flex w-full max-w-[1120px] flex-col gap-6">
					{error && (
						<p
							role="alert"
							data-testid="code-error"
							className="rounded-card border border-danger-border bg-danger-subtle px-4 py-2.5 text-xs text-danger-fg"
						>
							{error}
						</p>
					)}

					{notice && (
						<div
							data-testid="code-notice"
							className="flex items-center gap-2 rounded-card border border-success-border bg-success-subtle px-4 py-2.5 text-xs text-foreground"
						>
							<CheckCircle2Icon className="size-4 shrink-0 text-[var(--lh-success)]" aria-hidden />
							<span>{notice}</span>
						</div>
					)}

					{/* Daily Recommendation Hero Banner */}
					{dailySummary?.hasRecommendation && (
						<section
							data-testid="code-daily-hero"
							className="rounded-card border border-border-subtle bg-surface-elevated relative overflow-hidden p-6 shadow-[var(--shadow-card)]"
						>
							<div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
								<div className="flex min-w-0 flex-1 flex-col gap-3">
									<div className="flex flex-wrap items-center gap-2">
										<span className="inline-flex items-center gap-1.5 text-xs font-medium text-warning-fg">
											<ShieldAlertIcon className="size-3.5" aria-hidden />
											Daily Oral Defense
										</span>
										{dailySummary.projectName && (
											<StatusBadge text={dailySummary.projectName} color="var(--lh-accent)" />
										)}
										{heroModeLabel && <StatusBadge text={heroModeLabel} />}
									</div>

									<div className="flex flex-wrap items-baseline gap-2">
										<h2 className="font-title text-2xl tracking-tight text-foreground">
											{dailySummary.primarySymbol
												? `Defend ${dailySummary.primarySymbol}`
												: "Hotspot Ready for Defense"}
										</h2>
										{dailySummary.secondarySymbol && (
											<span className="text-xs text-ink-secondary">
												+ {dailySummary.secondarySymbol}
											</span>
										)}
									</div>

									<p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">
										{dailySummary.recommendationText}
									</p>

									<div className="flex flex-wrap items-center gap-4 pt-1">
										<div className="flex min-w-[200px] flex-col gap-1.5">
											<div className="flex items-center justify-between gap-3 text-xs">
												<span className="text-muted-foreground">
													{telemetryMode ? "Suspicion Score" : suspicion.label}
												</span>
												{telemetryMode && typeof dailySummary.suspicionScore === "number" && (
													<span className="font-semibold tabular-nums text-ink-primary">
														{Number.isInteger(dailySummary.suspicionScore)
															? dailySummary.suspicionScore
															: dailySummary.suspicionScore.toFixed(2)}
													</span>
												)}
											</div>
											<div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
												<div
													className="h-full rounded-full transition-all"
													style={{
														width: `${suspicion.pct}%`,
														backgroundColor: suspicion.color,
													}}
												/>
											</div>
										</div>

										<div className="flex items-center gap-3 text-xs tabular-nums text-ink-secondary">
											<span>{dailySummary.commitCount} commit(s)</span>
											<span>·</span>
											<span>{dailySummary.hotspotCount} hotspot(s)</span>
										</div>
									</div>
								</div>

								<div className="flex shrink-0 items-center">
									<Button
										type="button"
										size="lg"
										data-testid="code-hero-defend-btn"
										disabled={Boolean(defendingKey)}
										onClick={() =>
											void handleStartDefense({
												snapshotId: dailySummary.snapshotId,
												projectId: dailySummary.projectId,
												symbolName: dailySummary.primarySymbol,
												key: "hero",
											})
										}
									>
										<Code2Icon className="size-4" aria-hidden />
										{defendingKey === "hero" ? "Starting Defense…" : "Start Oral Defense"}
									</Button>
								</div>
							</div>
						</section>
					)}

					{/* With no repository bound, this is a single centered guidance
					    column: one bind form plus the copyable CLI setup. With
					    repositories, the list/timeline split returns. */}
					<div className={cn("grid grid-cols-1 gap-6", projects.length > 0 && "lg:grid-cols-[320px_1fr]")}>
						{/* Left Column */}
						<aside className={cn("flex flex-col gap-5", projects.length === 0 && "mx-auto w-full max-w-[620px]")}>
							{projects.length === 0 && (
								<div>
									<h2 className="text-xl font-semibold tracking-tight text-ink-primary">
										Connect a local repository
									</h2>
									<p className="mt-1 text-sm text-ink-secondary">
										Bind a project once; snapshots and oral defense follow your commits.
									</p>
								</div>
							)}
							{(connectOpen || projects.length === 0) && (
								<Card tone="elevated" padding="md">
								<form
									data-testid="code-connect-form"
									onSubmit={(e) => void handleRegisterProject(e)}
									className="flex flex-col gap-3 text-xs"
								>
									<div className="flex items-center justify-between border-b border-border-subtle pb-2.5">
										<div className="flex items-center gap-2">
											<FolderGit2Icon className="size-4 text-ink-tertiary" aria-hidden />
											<h2 className="text-sm font-medium text-ink-primary">Repository details</h2>
										</div>
									</div>

									<div>
										<label
											htmlFor="code-repo-path"
											className="mb-1 block text-xs text-muted-foreground"
										>
											Repository Path
										</label>
										<Input
											id="code-repo-path"
											data-testid="code-repo-path"
											type="text"
											required
											value={repoPath}
											onChange={(e) => setRepoPath(e.target.value)}
											placeholder="/home/user/projects/my-repo"
											className="font-mono text-xs"
										/>
									</div>

									<div>
										<label
											htmlFor="code-repo-name"
											className="mb-1 block text-xs text-muted-foreground"
										>
											Display Name (optional)
										</label>
										<Input
											id="code-repo-name"
											data-testid="code-repo-name"
											type="text"
											value={projectName}
											onChange={(e) => setProjectName(e.target.value)}
											placeholder="Auto-detected from folder"
											className="text-xs"
										/>
									</div>

									<div>
										<label
											htmlFor="code-repo-course"
											className="mb-1 block text-xs text-muted-foreground"
										>
											Course ID (optional)
										</label>
										<Input
											id="code-repo-course"
											data-testid="code-repo-course"
											type="text"
											value={courseId}
											onChange={(e) => setCourseId(e.target.value)}
											placeholder="e.g. cs162"
											className="text-xs"
										/>
									</div>

									<div className="mt-1 flex items-center justify-end gap-2">
										{projects.length > 0 && (
											<Button
												type="button"
												size="xs"
												variant="ghost"
												onClick={() => setConnectOpen(false)}
											>
												Cancel
											</Button>
										)}
										<Button
											type="submit"
											size="sm"
											data-testid="code-connect-submit"
											disabled={registering || !repoPath.trim()}
										>
											{registering ? "Connecting…" : "Connect Repo"}
										</Button>
									</div>
								</form>
								</Card>
							)}

							{/* Registered Local Repositories */}
							{projects.length > 0 && (
							<section data-testid="code-repos-list" className="rounded-card border border-border-subtle bg-surface-elevated flex flex-col gap-3 p-4">
								<div className="flex items-center justify-between gap-2">
									<div className="flex items-center gap-2">
										<FolderGit2Icon className="size-3.5 text-[var(--lh-accent)]" aria-hidden />
										<h2 className="text-sm font-medium text-ink-primary">
											Repositories <span className="tabular-nums text-ink-tertiary">({projects.length})</span>
										</h2>
									</div>
									{selectedProjectId && (
										<button
											type="button"
											onClick={() => setSelectedProjectId(null)}
											className="cursor-pointer text-xs text-accent-ink hover:underline"
										>
											Show all
										</button>
									)}
								</div>

								{(
									<ul className="flex flex-col gap-2">
										{projects.map((project) => {
											const isSelected = selectedProjectId === project.projectId;
											return (
												<li key={project.projectId}>
													<button
														type="button"
														data-testid={`code-repo-${project.projectId}`}
														onClick={() =>
															setSelectedProjectId((prev) =>
																prev === project.projectId ? null : project.projectId,
															)
														}
														className={cn(
															"w-full cursor-pointer rounded-card border p-3 text-left text-xs transition-colors",
															isSelected
																? "border-[var(--lh-accent)] bg-accent-subtle"
																: "border-border-subtle bg-surface-canvas hover:border-border-subtle",
														)}
													>
														<div className="flex flex-wrap items-center justify-between gap-2">
															<span className="font-semibold text-foreground">
																{project.name}
															</span>
															{project.courseId && (
																<StatusBadge text={project.courseId} color="var(--lh-accent)" />
															)}
														</div>
														<p className="mt-1 truncate font-mono text-xs text-ink-secondary">
															{project.repoPath}
														</p>
														{project.lastSnapshotAt && (
															<p className="mt-1 text-xs tabular-nums text-ink-secondary">
																Last snapshot: {formatTimestamp(project.lastSnapshotAt)}
															</p>
														)}
													</button>
												</li>
											);
										})}
									</ul>
								)}
							</section>
							)}

							{/* Quick CLI Setup Card */}
							<Card
								tone="elevated"
								padding="md"
								data-testid="code-cli-setup"
								className="flex flex-col gap-3 text-xs"
							>
								<div className="flex items-center gap-2">
									<TerminalIcon className="size-3.5 text-[var(--lh-accent)]" aria-hidden />
									<h2 className="text-sm font-medium text-ink-primary">Quick CLI setup</h2>
								</div>
								<p className="leading-relaxed text-ink-secondary">
									Capture snapshots from git post-commit hooks or wrapped test/build runs without modifying your workspace:
								</p>
								{(selectedProject || overview?.dataDir) && (
									<div
										data-testid="code-cli-context"
										className="flex flex-col gap-1 text-xs text-ink-tertiary"
									>
										{selectedProject && (
											<p className="truncate">
												Target: <span className="font-medium text-ink-secondary">{selectedProject.name}</span>
											</p>
										)}
										{overview?.dataDir && (
											<p className="truncate">
												Data dir: {overview.dataDir}
											</p>
										)}
									</div>
								)}
								<div className="flex flex-col gap-2.5">
									{(
										[
											{
												key: "hookInstall",
												label: "Install post-commit hook",
												cmd: cliCommands.hookInstall,
											},
											{
												key: "capture",
												label: "Capture command run",
												cmd: cliCommands.capture,
											},
											{
												key: "defend",
												label: "Queue manual defense",
												cmd: cliCommands.defend,
											},
										] as const
									).map((item) => (
										<div key={item.key} className="rounded-card border border-border-subtle bg-surface-subtle px-3 py-2.5">
											<div className="mb-1 flex items-center justify-between gap-2">
												<span className="font-medium text-ink-secondary">{item.label}</span>
												<Button
													type="button"
													size="xs"
													variant="ghost"
													data-testid={`code-cli-copy-${item.key}`}
													onClick={() => void handleCopyCommand(item.key, item.cmd)}
												>
													{copiedKey === item.key ? (
														<>
															<CheckIcon className="size-3 text-[var(--lh-success)]" aria-hidden />
															Copied
														</>
													) : (
														<>
															<CopyIcon className="size-3" aria-hidden />
															Copy
														</>
													)}
												</Button>
											</div>
											<code className="block overflow-x-auto font-mono text-xs text-ink-primary">
												{item.cmd}
											</code>
										</div>
									))}
								</div>
							</Card>
						</aside>

						{/* Right Column: Captured Snapshots Timeline */}
						{projects.length > 0 && (
						<section data-testid="code-snapshots-timeline" className="flex flex-col gap-4">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<h2 className="text-lg font-semibold tracking-tight text-ink-primary">
									Snapshots
									<span className="ml-2 text-sm font-normal tabular-nums text-ink-tertiary">
										({visibleSnapshots.length})
									</span>
								</h2>
								{selectedProjectId && (
									<StatusBadge
										text={`Filtered: ${projectNameById.get(selectedProjectId) ?? selectedProjectId}`}
										color="var(--lh-accent)"
									/>
								)}
							</div>

							{loading && snapshots.length === 0 ? (
								<div className="rounded-card border border-border-subtle bg-surface-elevated px-6 py-12 text-center text-sm text-muted-foreground">
									Loading captured snapshots…
								</div>
							) : visibleSnapshots.length === 0 ? (
								<div
									data-testid="code-snapshots-empty"
									className="rounded-card border border-border-subtle bg-surface-elevated flex flex-col items-center px-6 py-14 text-center"
								>
									<FileCode2Icon className="mb-3 size-8 text-ink-tertiary" aria-hidden />
									<p className="font-title text-lg tracking-tight text-foreground">
										No Snapshots Captured Yet
									</p>
									<p className="mt-1.5 max-w-md text-xs leading-relaxed text-muted-foreground">
										Connect a local repository and install the git post-commit hook or wrap a build/test command with the CLI on the left.
									</p>
								</div>
							) : (
								<ul className="flex flex-col gap-4">
									{visibleSnapshots.map((snapshot: LocalProjectSnapshot) => {
										const resolvedName =
											projectNameById.get(snapshot.projectId) ?? snapshot.projectId;
										const sha = shortSha(snapshot.commitSha);
										const isExpanded = Boolean(expandedSnapshots[snapshot.snapshotId]);
										const totalAdded = snapshot.diffSlices.reduce(
											(sum, s) => sum + s.addedLines,
											0,
										);
										const totalRemoved = snapshot.diffSlices.reduce(
											(sum, s) => sum + s.removedLines,
											0,
										);

										return (
											<li
												key={snapshot.snapshotId}
												data-testid={`code-snapshot-${snapshot.snapshotId}`}
												className="rounded-card border border-border-subtle bg-surface-elevated flex flex-col gap-3.5 p-5"
											>
												<div className="flex flex-wrap items-start justify-between gap-3">
													<div className="min-w-0 flex-1">
														<div className="flex flex-wrap items-center gap-2">
															<span className="font-title text-lg tracking-tight text-foreground">
																{resolvedName}
															</span>
															{sha && (
																<span className="rounded-control border border-border-subtle inline-flex items-center gap-1 px-2 py-0.5 font-mono text-xs text-ink-primary">
																	<GitCommitHorizontalIcon className="size-3" aria-hidden />
																	{sha}
																</span>
															)}
															{snapshot.branch && (
																<span className="rounded-control border border-border-subtle inline-flex items-center gap-1 px-2 py-0.5 tabular-nums text-xs text-ink-secondary">
																	<GitBranchIcon className="size-3" aria-hidden />
																	{snapshot.branch}
																</span>
															)}
															{snapshot.courseId && (
																<StatusBadge text={snapshot.courseId} color="var(--lh-accent)" />
															)}
														</div>

														<div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs tabular-nums text-ink-secondary">
															<span>{formatTimestamp(snapshot.capturedAt)}</span>
															{snapshot.diffSlices.length > 0 && (
																<span>
																	<span className="text-[var(--lh-success)]">+{totalAdded}</span>
																	{" / "}
																	<span className="text-[var(--lh-error)]">-{totalRemoved}</span>
																</span>
															)}
															{snapshot.command && (
																<span className="truncate text-muted-foreground">
																	$ {snapshot.command}
																</span>
															)}
														</div>
													</div>

													<Button
														type="button"
														size="sm"
														data-testid={`code-snapshot-defend-${snapshot.snapshotId}`}
														disabled={Boolean(defendingKey)}
														onClick={() =>
															void handleStartDefense({
																snapshotId: snapshot.snapshotId,
																projectId: snapshot.projectId,
																key: snapshot.snapshotId,
															})
														}
													>
														<Code2Icon className="size-3.5" aria-hidden />
														{defendingKey === snapshot.snapshotId
															? "Launching…"
															: "Launch Code Defense"}
													</Button>
												</div>

												{/* File list with +added / -removed mono counts */}
												{snapshot.diffSlices.length > 0 && (
													<div className="flex flex-col gap-2 border-t border-border-subtle pt-3">
														<div className="flex flex-wrap items-center justify-between gap-2">
															<span className="text-xs font-medium text-muted-foreground">
																Changed Files ({snapshot.diffSlices.length})
															</span>
															<button
																type="button"
																data-testid={`code-snapshot-diff-toggle-${snapshot.snapshotId}`}
																onClick={() => toggleSnapshotDiff(snapshot.snapshotId)}
																className="inline-flex cursor-pointer items-center gap-1 text-xs text-accent-ink hover:underline"
															>
																{isExpanded ? (
																	<>
																		<ChevronDownIcon className="size-3.5" aria-hidden />
																		Hide Diff Preview
																	</>
																) : (
																	<>
																		<ChevronRightIcon className="size-3.5" aria-hidden />
																		Preview Diff
																	</>
																)}
															</button>
														</div>

														<ul className="grid gap-1.5 sm:grid-cols-2">
															{snapshot.diffSlices.map((slice, idx) => (
																<li
																	key={`${slice.filePath}-${idx}`}
																	className="rounded-card bg-surface-subtle flex items-center justify-between gap-2 px-2.5 py-1.5 font-mono text-xs"
																>
																	<span className="min-w-0 truncate text-foreground">
																		{slice.filePath}
																	</span>
																	<span className="shrink-0 tabular-nums">
																		<span className="text-[var(--lh-success)]">
																			+{slice.addedLines}
																		</span>
																		<span className="mx-1 text-muted-foreground">/</span>
																		<span className="text-[var(--lh-error)]">
																			-{slice.removedLines}
																		</span>
																	</span>
																</li>
															))}
														</ul>

														{isExpanded && (
															<div
																data-testid={`code-snapshot-diff-${snapshot.snapshotId}`}
																className="mt-1 flex flex-col gap-2.5"
															>
																{snapshot.diffSlices.map((slice, idx) => (
																	<div
																		key={`${slice.filePath}-diff-${idx}`}
																		className="overflow-hidden rounded-card border border-border-subtle bg-surface-canvas"
																	>
																		<div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-surface-elevated px-3 py-1.5 font-mono text-xs">
																			<span className="truncate font-medium text-foreground">
																				{slice.filePath}
																			</span>
																			{slice.hunkHeader && (
																				<span className="truncate text-muted-foreground">
																					{slice.hunkHeader}
																				</span>
																			)}
																		</div>
																		<div className="overflow-x-auto py-1">
																			{renderDiffLines(slice.diffText)}
																		</div>
																	</div>
																))}
															</div>
														)}
													</div>
												)}
											</li>
										);
									})}
								</ul>
							)}
						</section>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
