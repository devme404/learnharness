"use client";

import { useEffect, useMemo, useState } from "react";
import { ArchiveIcon, CheckCircle2Icon, GitBranchPlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import type { LhViewMessage } from "@/src/core";
import { cn } from "@/lib/utils";

export interface SidecarPromoteCandidate {
	canonicalKey: string;
	name: string;
	statement: string;
	bearerEntity?: string;
	regime?: string[];
	kliType?: "fact" | "procedure" | "principle" | "strategy";
	reason?: string;
}

function isCandidate(raw: unknown): raw is SidecarPromoteCandidate {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
	const obj = raw as Record<string, unknown>;
	return (
		typeof obj.canonicalKey === "string" &&
		obj.canonicalKey.trim().length > 0 &&
		typeof obj.name === "string" &&
		obj.name.trim().length > 0 &&
		typeof obj.statement === "string" &&
		obj.statement.trim().length > 0
	);
}

/**
 * Pure helper: extracts the latest 1–3 candidate propositions proposed via
 * `promote_session_candidates` in a projected session transcript.
 */
export function extractPromoteCandidatesFromMessages(
	messages: ReadonlyArray<LhViewMessage>,
): SidecarPromoteCandidate[] {
	let latest: SidecarPromoteCandidate[] = [];
	for (const msg of messages) {
		if (msg.role !== "assistant") continue;
		for (const part of msg.parts) {
			if (part.type !== "tool-promote_session_candidates") continue;
			const outputObj =
				typeof part.output === "object" && part.output !== null
					? (part.output as Record<string, unknown>)
					: undefined;
			const detailsObj =
				typeof part.result?.details === "object" && part.result.details !== null
					? (part.result.details as Record<string, unknown>)
					: undefined;
			const inputObj =
				typeof part.input === "object" && part.input !== null
					? (part.input as Record<string, unknown>)
					: undefined;
			const rawList =
				(Array.isArray(outputObj?.candidates) && outputObj.candidates) ||
				(Array.isArray(detailsObj?.candidates) && detailsObj.candidates) ||
				(Array.isArray(inputObj?.candidates) && inputObj.candidates) ||
				[];
			const parsed = rawList.filter(isCandidate).slice(0, 3);
			if (parsed.length > 0) {
				latest = parsed;
			}
		}
	}
	return latest;
}

export interface SidecarPromoteCardProps {
	chatId: string;
	sessionKind: "free_explore" | "code_defense";
	candidates: ReadonlyArray<SidecarPromoteCandidate>;
	initialResolution?: "pending" | "promoted" | "kept_local";
	onPromote?: (selected: SidecarPromoteCandidate[]) => Promise<void> | void;
	onKeepAsRecord?: () => Promise<void> | void;
	className?: string;
}

/**
 * End-of-session confirmation card for `free_explore` and `code_defense`
 * sessions: presents 1–3 candidate concepts with checkboxes so the learner
 * explicitly chooses which concepts enter the persistent knowledge graph vs.
 * keeping the session as a local record only.
 */
export function SidecarPromoteCard({
	chatId,
	sessionKind,
	candidates,
	initialResolution = "pending",
	onPromote,
	onKeepAsRecord,
	className,
}: SidecarPromoteCardProps) {
	const visibleCandidates = useMemo(() => candidates.slice(0, 3), [candidates]);
	const candidateKeysSignature = useMemo(
		() => visibleCandidates.map((c) => c.canonicalKey).join("|"),
		[visibleCandidates],
	);

	const [selectedKeys, setSelectedKeys] = useState<Set<string>>(
		() => new Set(visibleCandidates.map((c) => c.canonicalKey)),
	);
	const [resolution, setResolution] = useState<"pending" | "promoted" | "kept_local">(
		initialResolution,
	);
	const [promotedCount, setPromotedCount] = useState(0);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		setSelectedKeys(new Set(visibleCandidates.map((c) => c.canonicalKey)));
		setResolution(initialResolution);
		setError(null);
	}, [candidateKeysSignature, initialResolution, visibleCandidates]);

	if (visibleCandidates.length === 0) return null;

	const toggleKey = (key: string) => {
		setSelectedKeys((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	const handlePromote = async () => {
		const chosen = visibleCandidates.filter((c) => selectedKeys.has(c.canonicalKey));
		if (chosen.length === 0 || busy) return;
		setBusy(true);
		setError(null);
		try {
			if (onPromote) {
				await onPromote(chosen);
			} else {
				const res = await fetch("/api/graph/coverage/extract", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId, candidates: chosen }),
				});
				if (!res.ok) {
					const payload = (await res.json().catch(() => ({}))) as { error?: string };
					throw new Error(payload.error || `Promotion failed (${res.status})`);
				}
			}
			setPromotedCount(chosen.length);
			setResolution("promoted");
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to promote selected concepts");
		} finally {
			setBusy(false);
		}
	};

	const handleKeepLocal = async () => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			await onKeepAsRecord?.();
			setResolution("kept_local");
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to update session preference");
		} finally {
			setBusy(false);
		}
	};

	const kindLabel = sessionKind === "code_defense" ? "Code Defense" : "Free Explore";

	return (
		<section
			data-testid="sidecar-promote-card"
			className={cn(
				"my-3 rounded-xl border border-border/75 bg-card p-4 text-card-foreground shadow-sm",
				className,
			)}
		>
			<div className="mb-2 flex flex-wrap items-center justify-between gap-2">
				<div className="flex items-center gap-2">
					<GitBranchPlusIcon className="size-4 text-primary" />
					<h3 className="font-ui text-sm font-semibold">
						End-of-Session Concept Promotion
					</h3>
					<StatusBadge text={kindLabel} color="var(--lh-accent)" />
				</div>
				<span className="font-mono text-xs tabular-nums text-muted-foreground">
					{visibleCandidates.length} candidate{visibleCandidates.length === 1 ? "" : "s"}
				</span>
			</div>

			{resolution === "promoted" ? (
				<div
					data-testid="sidecar-promote-resolved"
					className="flex items-center gap-2 rounded-lg border border-success/40 bg-success/10 px-3 py-2.5 text-sm"
				>
					<CheckCircle2Icon className="size-4 shrink-0 text-success" />
					<span>
						Promoted {promotedCount} concept{promotedCount === 1 ? "" : "s"} to your knowledge
						graph &amp; Today Queue.
					</span>
				</div>
			) : resolution === "kept_local" ? (
				<div
					data-testid="sidecar-promote-resolved"
					className="flex items-center gap-2 rounded-lg border border-border/75 bg-background/60 px-3 py-2.5 text-sm text-muted-foreground"
				>
					<ArchiveIcon className="size-4 shrink-0" />
					<span>Kept as session record only — knowledge graph unchanged.</span>
				</div>
			) : (
				<>
					<p className="mb-3 font-ui text-xs leading-relaxed text-muted-foreground">
						Choose which concepts from this {kindLabel.toLowerCase()} session should be formally
						promoted into your persistent graph and future review schedule, or keep everything as
						a session record only.
					</p>

					<ul className="mb-3 flex flex-col gap-2">
						{visibleCandidates.map((cand) => {
							const checked = selectedKeys.has(cand.canonicalKey);
							return (
								<li key={cand.canonicalKey}>
									<label
										className={cn(
											"flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 transition-colors",
											checked
												? "border-primary/50 bg-primary/8"
												: "border-border/75 bg-background/55 hover:bg-accent/25",
										)}
									>
										<input
											type="checkbox"
											checked={checked}
											disabled={busy}
											data-testid={`sidecar-candidate-check-${cand.canonicalKey}`}
											onChange={() => toggleKey(cand.canonicalKey)}
											className="mt-1 size-4 shrink-0 accent-primary"
										/>
										<div className="min-w-0 flex-1">
											<div className="flex flex-wrap items-center gap-1.5">
												<span className="font-ui text-sm font-medium">{cand.name}</span>
												<code className="rounded border border-border/60 bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
													{cand.canonicalKey}
												</code>
												{cand.kliType && <StatusBadge text={cand.kliType} />}
											</div>
											<p className="mt-1 text-xs leading-relaxed text-muted-foreground">{cand.statement}</p>
											{cand.reason && (
												<p className="mt-1 text-[11px] text-muted-foreground/80">
													Why: {cand.reason}
												</p>
											)}
										</div>
									</label>
								</li>
							);
						})}
					</ul>

					{error && (
						<p role="alert" className="mb-2 text-xs text-error">
							{error}
						</p>
					)}

					<div className="flex flex-wrap items-center justify-end gap-2">
						<Button
							type="button"
							variant="ghost"
							size="sm"
							data-testid="sidecar-keep-local"
							disabled={busy}
							onClick={() => void handleKeepLocal()}
						>
							Keep as Session Record Only
						</Button>
						<Button
							type="button"
							size="sm"
							data-testid="sidecar-promote-confirm"
							disabled={busy || selectedKeys.size === 0}
							onClick={() => void handlePromote()}
						>
							Promote Selected ({selectedKeys.size})
						</Button>
					</div>
				</>
			)}
		</section>
	);
}
