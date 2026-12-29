import type { Phase3 } from "@/src/core";
import { CheckCircle2Icon } from "lucide-react";
import { TranscriptCut } from "@/components/transcript-entry";

const CHIP_LABEL: Record<Phase3, string> = {
	probe: "Probing",
	plan: "Planning",
	teach: "Teaching",
};

const DIVIDER_LABEL = {
	plan: "Planning",
	teach: "Teaching",
};

/** The header label: the phase as a quiet flat tag (owner,
 *  extraction-UX redesign 2026-09-24 — the UN-PILL round): no border, no
 *  pill chrome, no padding — the Plan chip is the only button-shaped thing
 *  in the top bar now. Still pure decoration (owner ask, 2026-09-17): no
 *  tooltip, not selectable, not interactive in any way — no pointer events
 *  at all, so it is part of the drag surface instead of a carved-out
 *  target. */
export function PhaseChip({ phase }: { phase: Phase3 }) {
	return (
		<span
			data-testid="phase-chip"
			data-phase={phase}
			aria-hidden="true"
			className="pointer-events-none flex shrink-0 select-none items-center text-xs font-medium text-ink-secondary"
		>
			{CHIP_LABEL[phase]}
		</span>
	);
}
/**
 * The transcript boundary: a monochrome dotted rule at the message where
 * the session enters `phase` (owner, minimal-color round — the label
 * carries the transition; the phase color never did). The plan seam
 * carries its node count ("Plan · 4 nodes"); teaching is just the label.
 * Null for probe (defensive — the fold never emits a probe transition
 * after the start).
 */
export function PhaseDivider({ phase, nodeCount }: { phase: Phase3; nodeCount?: number }) {
	if (phase === "probe") return null;
	const label =
		phase === "plan" && nodeCount
			? `Plan · ${nodeCount} node${nodeCount === 1 ? "" : "s"}`
			: DIVIDER_LABEL[phase];
	return <TranscriptCut testId={`phase-divider-${phase}`}>{label}</TranscriptCut>;
}

/**
 * The node count for a plan seam: the first plan-op tree output in the
 * message that carries the seam (the plan_init that made the phase flip).
 * Structural slice of a UI message, same shape-of-shapes as core/phases.ts.
 */
export function planNodeCount(
	message: { parts: ReadonlyArray<{ type: string; state?: string; output?: unknown; [k: string]: unknown }> },
): number | undefined {
	for (const part of message.parts) {
		if (!part.type.startsWith("tool-plan_") || part.state !== "output-available") continue;
		const tree = (part.output as { tree?: { nodes?: unknown[] } } | undefined)?.tree;
		if (tree && Array.isArray(tree.nodes) && tree.nodes.length > 0) return tree.nodes.length;
	}
	return undefined;
}

/**
 * The header's phase stepper (design system v2): Probing → Planning →
 * Teaching as quiet text on a hairline track, the current phase in primary
 * ink. It replaces the single uppercase chip in the session header; the
 * transcript's PhaseDivider still marks the seams.
 */
export function PhaseStepper({ phase, completed = false }: { phase: Phase3; completed?: boolean }) {
	const order: Phase3[] = ["probe", "plan", "teach"];
	const current = Math.max(0, order.indexOf(phase));
	if (completed) {
		// Finished (session lifecycle, 2026-12-12): the steps are history —
		// one quiet completed state replaces the track.
		return (
			<span
				data-testid="phase-stepper"
				data-phase="completed"
				data-completed="true"
				aria-label="Session phase: Completed"
				className="flex shrink-0 items-center gap-1.5 select-none text-ink-primary"
			>
				<CheckCircle2Icon aria-hidden="true" className="size-3.5" />
				<span className="text-xs font-medium text-ink-primary">Completed</span>
			</span>
		);
	}
	return (
		<span
			data-testid="phase-stepper"
			data-phase={phase}
			aria-label={`Session phase: ${CHIP_LABEL[phase]}`}
			className="flex shrink-0 items-center gap-1.5 select-none"
		>
			{/* Narrow headers get the same flat chip the old top bar used; the
			    three-step track returns once there is room for it. */}
			<span className="md:hidden">
				<PhaseChip phase={phase} />
			</span>
			<span className="hidden items-center gap-1.5 md:flex">
				{order.map((step, index) => (
					<span key={step} className="flex items-center gap-1.5">
						{index > 0 && <span aria-hidden="true" className="h-px w-3 bg-border-subtle" />}
						<span
							className={
								index === current
									? "text-xs font-medium text-ink-primary"
									: "text-xs text-ink-tertiary"
							}
						>
							{CHIP_LABEL[step]}
						</span>
					</span>
				))}
			</span>
		</span>
	);
}
