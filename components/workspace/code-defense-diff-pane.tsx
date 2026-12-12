"use client";

import { useEffect, useMemo, useState } from "react";
import {
	AlertTriangleIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	Code2Icon,
	FileCode2Icon,
	GitBranchIcon,
	GitCommitIcon,
	TerminalIcon,
	XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { cn } from "@/lib/utils";

export interface CodeDefenseDiffSlice {
	filePath: string;
	diffText: string;
	addedLines?: number;
	removedLines?: number;
}

export interface CodeDefenseContext {
	projectName: string;
	branch?: string;
	commitSha?: string;
	questionMode: string;
	selectedSymbols: string[];
	diffSlices: CodeDefenseDiffSlice[];
	command?: string;
	stderrExcerpt?: string;
}

export interface CodeDefenseDiffPaneProps {
	context: CodeDefenseContext;
	/** When explicitly opened on mobile/narrow viewports, allow overlay display below `lg`. */
	mobileOpen?: boolean;
	onClose?: () => void;
	className?: string;
}

function formatQuestionMode(mode: string): string {
	switch (mode) {
		case "counterfactual_mutation":
			return "Counterfactual Mutation";
		case "failure_trace":
			return "Failure Trace";
		case "invariant_defense":
			return "Invariant Defense";
		case "boundary_probe":
			return "Boundary Probe";
		default:
			return mode
				.split(/[_-]+/)
				.filter(Boolean)
				.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
				.join(" ");
	}
}

function fileBasename(filePath: string): string {
	const parts = filePath.split(/[\\/]/).filter(Boolean);
	return parts.at(-1) ?? filePath;
}

type DiffLineKind = "add" | "remove" | "hunk" | "meta" | "context";

function classifyDiffLine(line: string): DiffLineKind {
	if (line.startsWith("@@")) return "hunk";
	if (
		line.startsWith("diff --git") ||
		line.startsWith("index ") ||
		line.startsWith("--- ") ||
		line.startsWith("+++ ") ||
		line.startsWith("\\ No newline")
	) {
		return "meta";
	}
	if (line.startsWith("+")) return "add";
	if (line.startsWith("-")) return "remove";
	return "context";
}

function countDiffLines(diffText: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of diffText.split("\n")) {
		const kind = classifyDiffLine(line);
		if (kind === "add") added += 1;
		else if (kind === "remove") removed += 1;
	}
	return { added, removed };
}

/**
 * Split-pane code defense diff viewer: renders repository metadata, hotspot
 * symbol chips, file selector tabs with +/- counts, semantic diff lines, and
 * optional collapsible test failure output.
 */
export function CodeDefenseDiffPane({
	context,
	mobileOpen = false,
	onClose,
	className,
}: CodeDefenseDiffPaneProps) {
	const [selectedIndex, setSelectedIndex] = useState(0);
	const [failureOpen, setFailureOpen] = useState(
		() => Boolean(context.stderrExcerpt?.trim()),
	);

	useEffect(() => {
		setSelectedIndex(0);
		setFailureOpen(Boolean(context.stderrExcerpt?.trim()));
	}, [context]);

	const safeIndex =
		context.diffSlices.length > 0
			? Math.min(selectedIndex, context.diffSlices.length - 1)
			: 0;
	const activeSlice = context.diffSlices[safeIndex] ?? null;

	const diffLines = useMemo(
		() => (activeSlice ? activeSlice.diffText.split("\n") : []),
		[activeSlice],
	);

	const hasFailurePanel = Boolean(context.stderrExcerpt?.trim() || context.command?.trim());
	const shortSha = context.commitSha ? context.commitSha.slice(0, 7) : undefined;

	return (
		<aside
			aria-label="Code defense diff viewer"
			data-testid="code-defense-diff-pane"
			className={cn(
				mobileOpen
					? "absolute inset-0 z-30 flex flex-col bg-surface-elevated lg:static lg:z-auto lg:w-[42%] lg:min-w-[320px] lg:max-w-[560px] lg:shrink-0 lg:border-r lg:border-border-subtle lg:bg-surface-subtle"
					: "hidden w-[42%] min-w-[320px] max-w-[560px] shrink-0 flex-col border-r border-border-subtle bg-surface-subtle lg:flex",
				"min-h-0",
				className,
			)}
		>
			{/* Repository & hotspot metadata header */}
			<div className="flex flex-col gap-2 border-b border-border-subtle bg-surface-subtle px-3.5 py-2.5">
				<div className="flex items-center justify-between gap-2">
					<div className="flex min-w-0 flex-wrap items-center gap-1.5">
						<Code2Icon className="size-3.5 shrink-0 text-primary" aria-hidden />
						<span className="truncate font-ui text-xs font-semibold text-ink-primary">
							{context.projectName}
						</span>
						{context.branch && (
							<span className="inline-flex items-center gap-1 rounded-full border border-border-subtle bg-surface-canvas px-2 py-0.5 font-mono text-xs text-ink-secondary">
								<GitBranchIcon className="size-2.5 shrink-0" aria-hidden />
								{context.branch}
							</span>
						)}
						{shortSha && (
							<span className="inline-flex items-center gap-1 rounded-full border border-border-subtle bg-surface-canvas px-2 py-0.5 font-mono text-xs text-ink-secondary">
								<GitCommitIcon className="size-2.5 shrink-0" aria-hidden />
								{shortSha}
							</span>
						)}
					</div>
					<div className="flex shrink-0 items-center gap-1.5">
						<StatusBadge
							text={formatQuestionMode(context.questionMode)}
							color="var(--lh-accent)"
						/>
						{onClose && (
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								aria-label="Hide code diff pane"
								data-testid="code-defense-diff-close"
								onClick={onClose}
							>
								<XIcon className="size-3.5" />
							</Button>
						)}
					</div>
				</div>

				{context.selectedSymbols.length > 0 && (
					<div className="flex flex-wrap items-center gap-1.5">
						<span className="font-ui text-xs font-medium text-ink-secondary">
							Hotspots
						</span>
						{context.selectedSymbols.map((sym) => (
							<span
								key={sym}
								className="inline-flex items-center rounded border border-accent-border bg-surface-hover-subtle px-1.5 py-0.5 font-mono text-xs font-medium text-ink-primary"
							>
								{sym}
							</span>
						))}
					</div>
				)}
			</div>

			{/* File selector tabs */}
			{context.diffSlices.length > 0 && (
				<div
					role="tablist"
					aria-label="Changed files"
					className="flex items-center gap-1 overflow-x-auto border-b border-border-subtle bg-surface-canvas px-2.5 py-1.5"
				>
					{context.diffSlices.map((slice, idx) => {
						const active = idx === safeIndex;
						const fallbackCounts =
							slice.addedLines === undefined || slice.removedLines === undefined
								? countDiffLines(slice.diffText)
								: null;
						const added = slice.addedLines ?? fallbackCounts?.added ?? 0;
						const removed = slice.removedLines ?? fallbackCounts?.removed ?? 0;
						return (
							<button
								key={`${slice.filePath}-${idx}`}
								type="button"
								role="tab"
								aria-selected={active}
								title={slice.filePath}
								data-testid={`diff-file-tab-${idx}`}
								onClick={() => setSelectedIndex(idx)}
								className={cn(
									"flex shrink-0 cursor-pointer items-center gap-1.5 rounded-control border px-2 py-1 font-ui text-xs transition-colors",
									active
										? "border-border-default bg-surface-elevated font-medium text-ink-primary"
										: "border-transparent text-ink-secondary hover:bg-surface-subtle hover:text-ink-primary",
								)}
							>
								<FileCode2Icon className="size-3 shrink-0 opacity-75" aria-hidden />
								<span className="max-w-[11rem] truncate">{fileBasename(slice.filePath)}</span>
								<span className="flex items-center gap-1 text-xs tabular-nums">
									<span className="text-success">+{added}</span>
									<span className="text-error">-{removed}</span>
								</span>
							</button>
						);
					})}
				</div>
			)}

			{/* Diff content */}
			<div className="min-h-0 flex-1 overflow-auto bg-surface-canvas">
				{activeSlice ? (
					<div className="flex flex-col">
						<div className="border-b border-border-subtle bg-surface-subtle px-3.5 py-1.5 font-mono text-xs text-ink-secondary">
							{activeSlice.filePath}
						</div>
						<div className="overflow-x-auto py-1 font-mono text-xs leading-5">
							{diffLines.map((line, idx) => {
								const kind = classifyDiffLine(line);
								return (
									<div
										key={idx}
										data-diff-line={kind}
										className={cn(
											"flex min-w-max items-baseline px-3 py-0.5 whitespace-pre",
											kind === "add" && "bg-success/10 text-ink-primary",
											kind === "remove" && "bg-error/10 text-ink-primary",
											kind === "hunk" && "border-y border-accent-border bg-surface-hover-subtle text-primary",
											kind === "meta" && "text-ink-tertiary",
											kind === "context" && "text-ink-primary",
										)}
									>
										<span className="mr-3 w-7 shrink-0 select-none text-right text-xs tabular-nums text-ink-tertiary">
											{idx + 1}
										</span>
										<span
											className={cn(
												"flex-1",
												kind === "add" && "text-success",
												kind === "remove" && "text-error",
											)}
										>
											{line.length > 0 ? line : " "}
										</span>
									</div>
								);
							})}
						</div>
					</div>
				) : (
					<div className="flex h-full items-center justify-center p-6 text-center font-ui text-xs text-ink-secondary">
						No diff slices captured for this defense snapshot.
					</div>
				)}
			</div>

			{/* Collapsible test failure / command output */}
			{hasFailurePanel && (
				<div className="border-t border-border-subtle bg-surface-subtle">
					<button
						type="button"
						aria-expanded={failureOpen}
						data-testid="diff-failure-toggle"
						onClick={() => setFailureOpen((v) => !v)}
						className="flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2 text-left font-ui text-xs font-medium text-ink-primary transition-colors hover:bg-surface-hover"
					>
						<span className="flex items-center gap-1.5">
							{context.stderrExcerpt ? (
								<AlertTriangleIcon className="size-3.5 text-error" aria-hidden />
							) : (
								<TerminalIcon className="size-3.5 text-ink-secondary" aria-hidden />
							)}
							<span>{context.stderrExcerpt ? "Test Failure Output" : "Captured Command"}</span>
						</span>
						{failureOpen ? (
							<ChevronDownIcon className="size-3.5 text-ink-secondary" />
						) : (
							<ChevronRightIcon className="size-3.5 text-ink-secondary" />
						)}
					</button>
					{failureOpen && (
						<div className="flex max-h-44 flex-col gap-1.5 overflow-auto border-t border-border-subtle bg-surface-canvas px-3.5 py-2.5">
							{context.command && (
								<div className="rounded border border-border-subtle bg-surface-subtle px-2.5 py-1 font-mono text-xs text-ink-primary">
									$ {context.command}
								</div>
							)}
							{context.stderrExcerpt && (
								<pre className="overflow-x-auto whitespace-pre-wrap rounded border border-danger-border bg-danger-subtle p-2.5 font-mono text-xs leading-4 text-ink-primary">
									{context.stderrExcerpt}
								</pre>
							)}
						</div>
					)}
				</div>
			)}
		</aside>
	);
}
