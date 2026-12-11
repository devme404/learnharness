"use client";

/**
 * Session prototype (frontend-redesign P0): the transcript and the composer
 * share ONE 740px axis. User turns are soft right-aligned bubbles; tutor
 * prose is full-width, borderless lecture text. The composer is a single
 * rounded container with its action row inside; billing is a whisper below.
 */
import {
	ArrowUpIcon,
	BrainIcon,
	ChevronDownIcon,
	FlaskConicalIcon,
	GraduationCapIcon,
	MicIcon,
	PaperclipIcon,
	SparklesIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { PreviewButton, PreviewPageHeader } from "@/components/dev-preview/preview-shell";

export function PreviewSession() {
	return (
		<div className="flex h-full min-h-0 flex-col">
			<PreviewPageHeader
				title="Impedance matching with lossy lines"
				subtitle="Fundamentals of Analog Circuits"
				actions={
					<>
						<PreviewButton>
							<BrainIcon className="size-3.5" strokeWidth={1.6} />
							Plan
						</PreviewButton>
						<PreviewButton>
							<FlaskConicalIcon className="size-3.5" strokeWidth={1.6} />
							Recall
						</PreviewButton>
						<PreviewButton>
							<GraduationCapIcon className="size-3.5" strokeWidth={1.6} />
							Exam
						</PreviewButton>
						<PreviewButton variant="ghost" aria-label="Session tools">
							<ChevronDownIcon className="size-4" strokeWidth={1.6} />
						</PreviewButton>
					</>
				}
			/>

			{/* Phase stepper: quiet, text-first, no pills. */}
			<div className="flex shrink-0 items-center gap-2 border-b border-border-subtle px-6 py-2">
				<div className="mx-auto flex w-full max-w-[740px] items-center gap-2 text-[12px]">
					<Phase label="Probing" state="done" />
					<span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
					<Phase label="Planning" state="done" />
					<span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
					<Phase label="Teaching" state="current" />
				</div>
			</div>

			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="mx-auto flex w-full max-w-[740px] flex-col gap-7 px-2 py-7">
					{/* Tutor: a lecture paragraph, no bubble. */}
					<article className="font-prose text-[16px] leading-[1.65] text-ink-primary">
						<p>
							Let&apos;s pick up where the reflection coefficient left off. On a lossy line
							the propagation constant is complex,{" "}
							<span className="font-mono text-[0.9em] text-accent-ink">γ = α + jβ</span>, so
							the wave decays as it travels — the standing-wave ratio no longer saturates at
							a fixed peak.
						</p>
						<p className="mt-3">
							Before we derive the matching condition: what does{" "}
							<span className="font-mono text-[0.9em] text-accent-ink">α = 0</span> recover,
							and why does that make the Smith chart a circle?
						</p>
						<div className="mt-4 flex items-center gap-2 text-[12.5px] text-ink-secondary">
							<span className="rounded-[4px] border border-border-subtle px-1.5 py-0.5">
								Chapter 7 · Transmission lines
							</span>
							<span className="rounded-[4px] border border-border-subtle px-1.5 py-0.5">
								Adaptive probe
							</span>
						</div>
					</article>

					{/* The learner: soft right-aligned bubble, no label, no rule. */}
					<div className="flex justify-end">
						<div className="max-w-[75%] rounded-[10px] bg-surface-subtle px-4 py-2.5 text-[16px] leading-[1.5] text-ink-primary">
							It recovers the lossless line, so the reflection coefficient keeps unit
							magnitude and only rotates in phase — that&apos;s the circle.
						</div>
					</div>

					{/* A tool/disclosure row: one quiet line. */}
					<details className="group text-[12.5px] text-ink-secondary">
						<summary className="flex cursor-pointer list-none items-center gap-1.5 py-1">
							<ChevronDownIcon
								className="size-3.5 transition-transform group-open:rotate-180"
								strokeWidth={1.6}
							/>
							Checked the graph · 6 related concepts
						</summary>
						<p className="mt-1 pl-5 text-ink-secondary">
							Reflection coefficient, standing-wave ratio, attenuation constant.
						</p>
					</details>

					<article className="font-prose text-[16px] leading-[1.65] text-ink-primary">
						<p>
							Exactly right. With <span className="font-mono text-[0.9em]">α = 0</span> the
							Smith chart&apos;s unit circle is a constant-|Γ| locus. Now add loss:
						</p>
						<pre className="mt-3 overflow-x-auto rounded-[10px] border border-border-subtle bg-surface-subtle p-3 font-mono text-[13px] leading-relaxed">
							{`|Γ(d)| = |Γ_L| · e^(-2αd)
SWR(d) = (1 + |Γ(d)|) / (1 − |Γ(d)|)`}
						</pre>
						<p className="mt-3">
							The locus spirals inward. That is why a lossy match can look perfect at the
							load and still read badly at the source.
						</p>
					</article>
				</div>
			</div>

			{/* Composer: transcript axis, one container, action row inside. */}
			<div className="shrink-0 px-6 pb-4 pt-2">
				<div className="mx-auto w-full max-w-[740px]">
					<div className="rounded-[12px] border border-border-default bg-surface-elevated p-2 shadow-[0_1px_2px_rgb(0_0_0/0.04)]">
						<textarea
							aria-label="Message"
							rows={2}
							placeholder="Ask, answer, or paste a derivation…"
							className="block w-full resize-none bg-transparent px-2 py-1.5 text-[15px] leading-[1.5] text-ink-primary outline-none placeholder:text-ink-tertiary"
						/>
						<div className="mt-1 flex items-center gap-1">
							<IconAction label="Attach files">
								<PaperclipIcon className="size-4" strokeWidth={1.6} />
							</IconAction>
							<IconAction label="Dictate">
								<MicIcon className="size-4" strokeWidth={1.6} />
							</IconAction>
							<button
								type="button"
								className="ml-1 inline-flex h-6 items-center gap-1 rounded-[4px] px-1.5 text-[12px] text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
							>
								<SparklesIcon className="size-3.5" strokeWidth={1.6} />
								Strong slot
								<ChevronDownIcon className="size-3" strokeWidth={1.6} />
							</button>
							<div className="flex-1" />
							<span className="px-2 text-[11.5px] tabular-nums text-ink-tertiary">
								⌘↵ to send
							</span>
							<button
								type="button"
								aria-label="Send"
								className="flex size-8 items-center justify-center rounded-[8px] bg-accent-solid text-ink-on-accent transition-opacity hover:opacity-90"
							>
								<ArrowUpIcon className="size-4" strokeWidth={1.8} />
							</button>
						</div>
					</div>
					<p className="mt-1.5 text-center text-[11px] tabular-nums text-ink-tertiary">
						1,284 / 200,000 tokens · $0.014 this session
					</p>
				</div>
			</div>
		</div>
	);
}

function Phase({ label, state }: { label: string; state: "done" | "current" }) {
	return (
		<span
			className={cn(
				"shrink-0",
				state === "current" ? "font-medium text-ink-primary" : "text-ink-tertiary",
			)}
		>
			{label}
		</span>
	);
}

function IconAction({ label, children }: { label: string; children: React.ReactNode }) {
	return (
		<button
			type="button"
			aria-label={label}
			className="flex size-7 items-center justify-center rounded-[6px] text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
		>
			{children}
		</button>
	);
}
