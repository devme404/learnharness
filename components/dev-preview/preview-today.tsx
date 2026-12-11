"use client";

/**
 * Today prototype (frontend-redesign P0): one Up Next card, a hairline
 * timeline, and a quiet right rail. No nested cards, no badge wall, no raw
 * course slugs — the course is named the way the user named it.
 */
import { useState } from "react";
import {
	ArrowRightIcon,
	CheckIcon,
	CircleIcon,
	PlayIcon,
	PlusIcon,
	TargetIcon,
} from "lucide-react";
import {
	PreviewButton,
	PreviewDot,
	PreviewPageHeader,
	PreviewProgress,
	PreviewSegmented,
} from "@/components/dev-preview/preview-shell";

type Energy = "recovery" | "steady" | "sprint";
type TodayState = "ready" | "first-run";

const UP_NEXT = {
	title: "Impedance matching with lossy lines",
	course: "Fundamentals of Analog Circuits",
	chapter: "Chapter 7 · Transmission lines",
	kind: "New concept",
	minutes: 25,
	memory: 0,
	reason: "Prerequisites satisfied — ready to learn",
};

const QUEUE = [
	{
		title: "Bode asymptote corner corrections",
		course: "Fundamentals of Analog Circuits",
		kind: "Recall review",
		minutes: 15,
		tone: "info" as const,
	},
	{
		title: "Region of convergence for two-sided transforms",
		course: "Signals & Systems",
		kind: "Interleaved practice",
		minutes: 20,
		tone: "info" as const,
	},
	{
		title: "Mutex lock ordering",
		course: "Operating Systems",
		kind: "Micro repair",
		minutes: 10,
		tone: "warning" as const,
	},
];

const MILESTONES = [
	{
		title: "Midterm exam",
		course: "Signals & Systems",
		due: "due 2 days ago",
		readiness: 68,
		target: 80,
		tone: "danger" as const,
		note: "2d overdue",
	},
	{
		title: "Problem set 6",
		course: "Fundamentals of Analog Circuits",
		due: "in 4 days",
		readiness: 84,
		target: 80,
		tone: "success" as const,
		note: "on track",
	},
	{
		title: "Final project checkpoint",
		course: "Linear Algebra",
		due: "in 12 days",
		readiness: 41,
		target: 75,
		tone: "warning" as const,
		note: "behind",
	},
];

const ONBOARDING = [
	{ label: "Connect an AI provider", done: true, detail: "Anthropic key added" },
	{ label: "Import a course syllabus", done: false, detail: "PDF or pasted outline" },
	{ label: "Start your first session", done: false, detail: "Pick the next concept" },
];

export function PreviewToday() {
	const [energy, setEnergy] = useState<Energy>("steady");
	const [state, setState] = useState<TodayState>("ready");

	return (
		<div className="flex h-full min-h-0 flex-col">
			<PreviewPageHeader
				title="Today"
				subtitle="Thursday, 11 December"
				actions={
					<>
						<PreviewButton>
							<TargetIcon className="size-3.5" strokeWidth={1.6} />
							Milestones
						</PreviewButton>
						<PreviewButton variant="ghost">⋯</PreviewButton>
					</>
				}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="mx-auto w-full max-w-[1120px] px-8 py-7">
					<div className="mb-6 flex items-center justify-between gap-3">
						<PreviewSegmented
							label="Preview state"
							value={state}
							onChange={setState}
							options={[
								{ value: "ready", label: "With queue" },
								{ value: "first-run", label: "First run" },
							]}
						/>
						<PreviewDot tone="success">On track for 3 of 4 milestones</PreviewDot>
					</div>

					{state === "first-run" ? <FirstRun /> : <FocusBrief energy={energy} onEnergy={setEnergy} />}
				</div>
			</div>
		</div>
	);
}

function FocusBrief({ energy, onEnergy }: { energy: Energy; onEnergy: (e: Energy) => void }) {
	return (
		<div className="grid grid-cols-1 gap-10 lg:grid-cols-[minmax(0,1fr)_300px]">
			<div className="min-w-0">
				<section
					data-testid="preview-up-next"
					className="rounded-[10px] border border-border-subtle bg-surface-elevated p-6"
				>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<span className="text-[11px] font-medium uppercase tracking-[0.08em] text-ink-tertiary">
							Up next
						</span>
						<span className="text-[12.5px] tabular-nums text-ink-secondary">
							{UP_NEXT.minutes} min
						</span>
					</div>
					<h2 className="mt-2 text-[24px] font-semibold leading-snug tracking-tight text-ink-primary">
						{UP_NEXT.title}
					</h2>
					<p className="mt-1 text-[13px] text-ink-secondary">
						{UP_NEXT.course} · {UP_NEXT.chapter}
					</p>

					<div className="mt-5 flex flex-wrap items-center gap-x-6 gap-y-2">
						<PreviewDot tone="info">{UP_NEXT.kind}</PreviewDot>
						<PreviewDot>{UP_NEXT.reason}</PreviewDot>
					</div>

					<div className="mt-5 flex items-end justify-between gap-4 border-t border-border-subtle pt-4">
						<div className="min-w-0 flex-1">
							<div className="mb-1.5 flex items-center justify-between text-[12px] text-ink-secondary">
								<span>Memory strength</span>
								<span className="tabular-nums">New · not yet encoded</span>
							</div>
							<PreviewProgress value={4} />
						</div>
						<PreviewButton variant="solid" className="h-8 px-3">
							<PlayIcon className="size-3.5" strokeWidth={1.6} />
							Start session
						</PreviewButton>
					</div>
				</section>

				<section className="mt-8">
					<div className="mb-2 flex items-baseline justify-between">
						<h3 className="text-[13px] font-medium text-ink-primary">Then</h3>
						<span className="text-[12.5px] tabular-nums text-ink-tertiary">
							45 min remaining
						</span>
					</div>
					<ol className="divide-y divide-border-subtle border-y border-border-subtle">
						{QUEUE.map((item, index) => (
							<li
								key={item.title}
								className="group flex min-h-11 items-center gap-4 py-2.5"
							>
								<span className="w-4 shrink-0 text-[12px] tabular-nums text-ink-tertiary">
									{index + 2}
								</span>
								<div className="min-w-0 flex-1">
									<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
										<span className="truncate text-[14px] text-ink-primary">
											{item.title}
										</span>
										<PreviewDot tone={item.tone}>{item.kind}</PreviewDot>
									</div>
									<p className="truncate text-[12.5px] text-ink-secondary">{item.course}</p>
								</div>
								<span className="shrink-0 text-[12.5px] tabular-nums text-ink-secondary">
									{item.minutes} min
								</span>
								<PreviewButton
									variant="ghost"
									className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
								>
									Start
								</PreviewButton>
							</li>
						))}
					</ol>
				</section>
			</div>

			<aside className="flex min-w-0 flex-col gap-7" aria-label="Daily context">
				<section>
					<div className="mb-2 flex items-baseline justify-between">
						<h3 className="text-[13px] font-medium text-ink-primary">Daily budget</h3>
						<span className="text-[12.5px] tabular-nums text-ink-secondary">70 / 90 min</span>
					</div>
					<PreviewProgress value={78} />
					<p className="mt-2 text-[12.5px] text-ink-secondary">
						One short block left after the queue.
					</p>
				</section>

				<section>
					<h3 className="mb-2 text-[13px] font-medium text-ink-primary">Energy</h3>
					<PreviewSegmented
						label="Energy pacing"
						value={energy}
						onChange={onEnergy}
						options={[
							{ value: "recovery", label: "Recovery" },
							{ value: "steady", label: "Steady" },
							{ value: "sprint", label: "Sprint" },
						]}
					/>
					<p className="mt-2 text-[12.5px] text-ink-secondary">
						Balanced encoding and practice.
					</p>
				</section>

				<section>
					<div className="mb-3 flex items-baseline justify-between">
						<h3 className="text-[13px] font-medium text-ink-primary">Milestones</h3>
						<a href="#" className="text-[12.5px] text-ink-secondary hover:text-ink-primary">
							Courses
						</a>
					</div>
					<ul className="flex flex-col gap-3">
						{MILESTONES.map((milestone) => (
							<li key={milestone.title} className="border-b border-border-subtle pb-3 last:border-0">
								<div className="flex items-start justify-between gap-2">
									<div className="min-w-0">
										<p className="truncate text-[13px] font-medium text-ink-primary">
											{milestone.title}
										</p>
										<p className="text-[12px] text-ink-secondary">
											{milestone.course} · <span className="tabular-nums">{milestone.due}</span>
										</p>
									</div>
									{milestone.tone === "danger" ? (
										<span className="shrink-0 whitespace-nowrap rounded-[4px] bg-danger-subtle px-1.5 py-0.5 text-[11.5px] font-medium text-danger-fg">
											{milestone.note}
										</span>
									) : (
										<span className="shrink-0 whitespace-nowrap">
											<PreviewDot tone={milestone.tone}>{milestone.note}</PreviewDot>
										</span>
									)}
								</div>
								<div className="mt-2 flex items-center gap-2">
									<PreviewProgress
										value={milestone.readiness}
										tone={milestone.tone === "success" ? "success" : milestone.tone === "danger" ? "warning" : "warning"}
										className="h-1"
									/>
									<span className="w-16 shrink-0 text-right text-[11.5px] tabular-nums text-ink-secondary">
										{milestone.readiness}% / {milestone.target}%
									</span>
								</div>
							</li>
						))}
					</ul>
				</section>
			</aside>
		</div>
	);
}

function FirstRun() {
	return (
		<div className="max-w-[560px]">
			<h2 className="text-[24px] font-semibold tracking-tight text-ink-primary">
				Set up your workbench
			</h2>
			<p className="mt-1 text-[13px] text-ink-secondary">
				Three steps before the first session.
			</p>
			<ol className="mt-6 flex flex-col">
				{ONBOARDING.map((step, index) => (
					<li
						key={step.label}
						className="flex items-center gap-3 border-b border-border-subtle py-3.5 last:border-0"
					>
						<span
							className={
								step.done
									? "flex size-5 items-center justify-center rounded-full bg-success-subtle text-success-fg"
									: "flex size-5 items-center justify-center rounded-full border border-border-default text-ink-tertiary"
							}
						>
							{step.done ? (
								<CheckIcon className="size-3" strokeWidth={2} />
							) : (
								<span className="text-[11.5px] tabular-nums">{index + 1}</span>
							)}
						</span>
						<div className="min-w-0 flex-1">
							<p
								className={
									step.done
										? "text-[14px] text-ink-tertiary line-through"
										: "text-[14px] font-medium text-ink-primary"
								}
							>
								{step.label}
							</p>
							<p className="text-[12.5px] text-ink-secondary">{step.detail}</p>
						</div>
						{!step.done && (
							<PreviewButton>
								<PlusIcon className="size-3.5" strokeWidth={1.6} />
								Add
							</PreviewButton>
						)}
					</li>
				))}
			</ol>
			<div className="mt-6 flex items-center gap-2 text-[12.5px] text-ink-secondary">
				<CircleIcon className="size-1.5 fill-current" />
				Or
				<a href="#" className="inline-flex items-center gap-1 text-accent-ink hover:underline">
					explore the knowledge graph
					<ArrowRightIcon className="size-3" strokeWidth={1.6} />
				</a>
			</div>
		</div>
	);
}
