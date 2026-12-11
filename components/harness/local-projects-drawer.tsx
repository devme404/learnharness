"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	CheckCircle2Icon,
	CheckIcon,
	Code2Icon,
	CopyIcon,
	FolderGit2Icon,
	GitBranchIcon,
	PlusIcon,
	RefreshCwIcon,
	TerminalIcon,
	XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { useOptionalInteractionLayers } from "@/components/interaction-layers";
import type { LocalProjectRegistration, LocalProjectSnapshot } from "@/src/core";
import { cn } from "@/lib/utils";

export interface LocalProjectDailySummaryData {
	date: string;
	hasRecommendation: boolean;
	projectId?: string;
	projectName?: string;
	snapshotId?: string;
	commitCount: number;
	snapshotCount: number;
	hotspotCount: number;
	primarySymbol?: string;
	secondarySymbol?: string;
	questionMode?: string;
	suspicionScore?: number;
	recommendationText: string;
}

export interface LocalProjectsOverviewData {
	projects: LocalProjectRegistration[];
	snapshots: LocalProjectSnapshot[];
	dailySummary?: LocalProjectDailySummaryData;
	cliCommands: {
		hookInstall: string;
		capture: string;
	};
}

export interface LocalProjectsDrawerProps {
	open: boolean;
	onClose: () => void;
	onStartDefense?: (snapshotId: string, projectId: string) => void;
	initialData?: LocalProjectsOverviewData | null;
}

const DEFAULT_CLI_COMMANDS = {
	hookInstall: "npm run dtudy -- hook-install <repoPath>",
	capture: "npm run dtudy -- capture -- <command>",
};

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

/**
 * Local Projects & Code Defense Drawer: displays registered local repositories,
 * recent captured snapshots with one-click oral Code Defense launch, a directory-
 * verified repo registration form (`POST /api/local-projects`), and CLI quick-setup
 * commands with clipboard copy.
 */
export function LocalProjectsDrawer({
	open,
	onClose,
	onStartDefense,
	initialData,
}: LocalProjectsDrawerProps) {
	const controller = useOptionalInteractionLayers();
	const drawerRef = useRef<HTMLElement>(null);
	const [overview, setOverview] = useState<LocalProjectsOverviewData | null>(initialData ?? null);
	const [loading, setLoading] = useState(false);
	const [repoPath, setRepoPath] = useState("");
	const [projectName, setProjectName] = useState("");
	const [registering, setRegistering] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [copiedKey, setCopiedKey] = useState<"hookInstall" | "capture" | null>(null);

	useEffect(() => {
		if (initialData !== undefined) {
			setOverview(initialData);
		}
	}, [initialData]);

	const fetchOverview = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await fetch("/api/local-projects");
			const data = (await res.json().catch(() => ({}))) as LocalProjectsOverviewData & {
				error?: string;
			};
			if (!res.ok) {
				throw new Error(data.error || `Failed to load local projects (${res.status})`);
			}
			setOverview(data);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to load local projects");
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		if (!open) return;
		if (initialData === undefined) {
			void fetchOverview();
		}
	}, [open, initialData, fetchOverview]);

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

	const projectNameById = useMemo(() => {
		const map = new Map<string, string>();
		for (const p of overview?.projects ?? []) {
			map.set(p.projectId, p.name);
		}
		return map;
	}, [overview?.projects]);

	if (!open) return null;

	const projects = overview?.projects ?? [];
	const snapshots = overview?.snapshots ?? [];
	const cliCommands = overview?.cliCommands ?? DEFAULT_CLI_COMMANDS;

	const handleRegisterProject = async (e?: React.FormEvent) => {
		e?.preventDefault();
		const trimmedPath = repoPath.trim();
		if (!trimmedPath || registering) return;
		setRegistering(true);
		setError(null);
		setNotice(null);
		try {
			const trimmedName = projectName.trim();
			const res = await fetch("/api/local-projects", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					repoPath: trimmedPath,
					...(trimmedName ? { name: trimmedName } : {}),
				}),
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				project?: LocalProjectRegistration;
				error?: string;
			};
			if (!res.ok) {
				throw new Error(data.error || `Failed to register local project (${res.status})`);
			}
			setRepoPath("");
			setProjectName("");
			setNotice(
				data.project
					? `Registered "${data.project.name}" (${data.project.repoPath}).`
					: "Local repository registered.",
			);
			await fetchOverview();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to register local project");
		} finally {
			setRegistering(false);
		}
	};

	const handleCopyCommand = async (key: "hookInstall" | "capture", command: string) => {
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

	return (
		<div className="fixed inset-0 z-50 flex justify-end">
			<div
				aria-hidden="true"
				data-testid="local-projects-backdrop"
				onClick={onClose}
				className="fixed inset-0 bg-background/70 backdrop-blur-xs"
			/>
			<aside
				ref={drawerRef}
				role="dialog"
				aria-modal="true"
				aria-label="Local Projects & Code Defense"
				data-testid="local-projects-drawer"
				className="relative z-10 flex h-full w-full max-w-lg flex-col border-l border-border/80 bg-card text-card-foreground shadow-[var(--shadow-popover)]"
			>
				<div className="flex items-center justify-between border-b border-border/70 px-5 py-3.5">
					<div className="flex items-center gap-2.5">
						<FolderGit2Icon className="size-4 text-[var(--lh-accent)]" aria-hidden />
						<h2 className="font-title text-lg tracking-tight text-foreground">
							Local Projects &amp; Code Defense
						</h2>
					</div>
					<div className="flex items-center gap-1">
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label="Refresh local projects"
							data-testid="local-projects-refresh-btn"
							disabled={loading}
							onClick={() => void fetchOverview()}
						>
							<RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label="Close local projects drawer"
							data-testid="local-projects-close-btn"
							onClick={onClose}
						>
							<XIcon className="size-4" />
						</Button>
					</div>
				</div>

				<div className="flex-1 overflow-y-auto p-5">
					{error && (
						<p
							role="alert"
							data-testid="local-projects-error"
							className="mb-3.5 rounded-card border border-destructive/50 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
						>
							{error}
						</p>
					)}

					{notice && (
						<div
							data-testid="local-projects-notice"
							className="mb-3.5 flex items-center gap-2 rounded-card border border-[var(--lh-success)]/40 bg-[var(--lh-success)]/10 px-3.5 py-2.5 text-xs text-foreground"
						>
							<CheckCircle2Icon className="size-4 shrink-0 text-[var(--lh-success)]" aria-hidden />
							<span>{notice}</span>
						</div>
					)}

					{/* Register Local Repo Form */}
					<form
						data-testid="local-projects-register-form"
						onSubmit={(e) => void handleRegisterProject(e)}
						className="rounded-[8px] bg-surface-subtle mb-5 p-4 text-xs"
					>
						<div className="mb-3 flex items-center gap-2">
							<PlusIcon className="size-3.5 text-[var(--lh-accent)]" aria-hidden />
							<h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
								Register Local Repo
							</h3>
						</div>

						<div className="grid gap-2.5">
							<div>
								<label
									htmlFor="local-project-repo-path"
									className="mb-1 block text-xs text-muted-foreground"
								>
									Repository Path
								</label>
								<input
									id="local-project-repo-path"
									data-testid="local-project-repo-path"
									type="text"
									required
									value={repoPath}
									onChange={(e) => setRepoPath(e.target.value)}
									placeholder="/home/user/projects/my-repo"
									className="h-8 w-full rounded-control border border-border/80 bg-background/80 px-2.5 font-mono text-xs text-foreground outline-none transition-colors focus:border-[var(--lh-accent)]"
								/>
							</div>

							<div>
								<label
									htmlFor="local-project-name"
									className="mb-1 block text-xs text-muted-foreground"
								>
									Display Name (optional)
								</label>
								<input
									id="local-project-name"
									data-testid="local-project-name"
									type="text"
									value={projectName}
									onChange={(e) => setProjectName(e.target.value)}
									placeholder="Auto-detected from directory name"
									className="h-8 w-full rounded-control border border-border/80 bg-background/80 px-2.5 text-xs text-foreground outline-none transition-colors focus:border-[var(--lh-accent)]"
								/>
							</div>

							<div className="mt-1 flex justify-end">
								<Button
									type="button"
									size="xs"
									variant="outline"
									data-testid="local-project-register-submit"
									disabled={registering || !repoPath.trim()}
									onClick={() => void handleRegisterProject()}
								>
									<PlusIcon className="size-3" />
									{registering ? "Registering…" : "Register Local Repo"}
								</Button>
							</div>
						</div>
					</form>

					{/* Registered Projects */}
					<section data-testid="local-projects-list" className="mb-5">
						<div className="mb-2.5 flex items-center justify-between">
							<h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
								Registered Projects ({projects.length})
							</h3>
						</div>
						{projects.length === 0 ? (
							<p className="rounded-[8px] bg-surface-subtle p-3.5 text-xs text-muted-foreground">
								No local repositories registered yet. Add a repository path above to track
								commits and test runs.
							</p>
						) : (
							<ul className="flex flex-col gap-2">
								{projects.map((project) => (
									<li
										key={project.projectId}
										data-testid={`local-project-${project.projectId}`}
										className="rounded-[8px] bg-surface-subtle p-3.5 text-xs"
									>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<span className="font-semibold text-foreground">{project.name}</span>
											{project.courseId && (
												<StatusBadge text={project.courseId} color="var(--lh-accent)" />
											)}
										</div>
										<p className="mt-1 truncate font-mono text-xs text-muted-foreground">
											{project.repoPath}
										</p>
										{project.lastSnapshotAt && (
											<p className="mt-1 font-mono text-xs text-muted-foreground">
												Last snapshot: {formatTimestamp(project.lastSnapshotAt)}
											</p>
										)}
									</li>
								))}
							</ul>
						)}
					</section>

					{/* Recent Snapshots */}
					<section data-testid="local-snapshots-list" className="mb-5">
						<div className="mb-2.5 flex items-center justify-between">
							<h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
								Recent Snapshots ({snapshots.length})
							</h3>
						</div>
						{snapshots.length === 0 ? (
							<p className="rounded-[8px] bg-surface-subtle p-3.5 text-xs text-muted-foreground">
								No snapshots captured yet. Use the CLI commands below to capture a build or
								git hook snapshot.
							</p>
						) : (
							<ul className="flex flex-col gap-2">
								{snapshots.map((snapshot) => {
									const resolvedName =
										projectNameById.get(snapshot.projectId) ?? snapshot.projectId;
									const sha = shortSha(snapshot.commitSha);
									const hotspotCount = snapshot.diffSlices.length;

									return (
										<li
											key={snapshot.snapshotId}
											data-testid={`local-snapshot-${snapshot.snapshotId}`}
											className="rounded-[8px] bg-surface-subtle p-3.5 text-xs"
										>
											<div className="flex items-start justify-between gap-2">
												<div className="min-w-0 flex-1">
													<div className="flex flex-wrap items-center gap-1.5">
														<span className="font-semibold text-foreground">
															{resolvedName}
														</span>
														{snapshot.branch && (
															<span className="rounded-[4px] border border-border-subtle inline-flex items-center gap-1 px-2 py-0.5 font-mono text-xs text-muted-foreground">
																<GitBranchIcon className="size-3" />
																{snapshot.branch}
															</span>
														)}
														{sha && (
															<span className="rounded-[4px] border border-border-subtle px-2 py-0.5 font-mono text-xs text-foreground">
																{sha}
															</span>
														)}
														<StatusBadge
															text={`${hotspotCount} hotspot${hotspotCount === 1 ? "" : "s"}`}
															color={
																hotspotCount > 0
																	? "var(--lh-accent)"
																	: undefined
															}
														/>
													</div>
													<p className="mt-1 font-mono text-xs text-muted-foreground">
														{formatTimestamp(snapshot.capturedAt)}
													</p>
												</div>

												<Button
													type="button"
													size="xs"
													variant="outline"
													data-testid={`local-snapshot-defend-${snapshot.snapshotId}`}
													onClick={() =>
														onStartDefense?.(snapshot.snapshotId, snapshot.projectId)
													}
												>
													<Code2Icon className="size-3" />
													Defend
												</Button>
											</div>
										</li>
									);
								})}
							</ul>
						)}
					</section>

					{/* CLI Quick Setup */}
					<section
						data-testid="local-projects-cli-setup"
						className="rounded-[8px] bg-surface-subtle p-4 text-xs"
					>
						<div className="mb-2 flex items-center gap-2">
							<TerminalIcon className="size-3.5 text-[var(--lh-accent)]" aria-hidden />
							<h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
								CLI Quick Setup
							</h3>
						</div>
						<p className="mb-3 leading-relaxed text-muted-foreground">
							Capture zero-write-disk snapshots via git post-commit hooks or wrapped test/build runs:
						</p>
						<div className="flex flex-col gap-2">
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
								] as const
							).map((item) => (
								<div
									key={item.key}
									className="rounded-card border border-border/70 bg-background/60 px-3 py-2"
								>
									<div className="mb-1 flex items-center justify-between gap-2">
										<span className="font-medium text-muted-foreground">
											{item.label}
										</span>
										<Button
											type="button"
											size="xs"
											variant="ghost"
											data-testid={`local-cli-copy-${item.key}`}
											onClick={() => void handleCopyCommand(item.key, item.cmd)}
										>
											{copiedKey === item.key ? (
												<>
													<CheckIcon className="size-3 text-[var(--lh-success)]" />
													Copied
												</>
											) : (
												<>
													<CopyIcon className="size-3" />
													Copy
												</>
											)}
										</Button>
									</div>
									<code className="block overflow-x-auto font-mono text-xs text-foreground">
										{item.cmd}
									</code>
								</div>
							))}
						</div>
					</section>
				</div>
			</aside>
		</div>
	);
}
