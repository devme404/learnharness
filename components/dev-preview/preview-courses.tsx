"use client";

/**
 * Courses prototype (frontend-redesign P0): a single-line course overview
 * band, sticky module headings, and ~44px chapter rows so a 1440×900
 * window shows 14–16 chapters instead of 5. Actions appear on hover.
 */
import { ChevronRightIcon, GraduationCapIcon, MoreHorizontalIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/utils";
import {
	PreviewButton,
	PreviewDot,
	PreviewPageHeader,
	PreviewProgress,
} from "@/components/dev-preview/preview-shell";

const COURSES = [
	{ id: "analog", name: "Fundamentals of Analog Circuits", term: "Spring 2027", active: true },
	{ id: "signals", name: "Signals & Systems", term: "Spring 2027", active: false },
	{ id: "linalg", name: "Linear Algebra", term: "Autumn 2026", active: false },
];

const MODULES: Array<{
	title: string;
	chapters: Array<{
		title: string;
		status: "materialized" | "skeleton" | "in-progress";
		concepts: number;
	}>;
}> = [
	{
		title: "Module I · Devices and small signals",
		chapters: [
			{ title: "Amplifier fundamentals", status: "materialized", concepts: 14 },
			{ title: "BJT biasing and the hybrid-π model", status: "materialized", concepts: 11 },
			{ title: "MOSFET regions of operation", status: "materialized", concepts: 9 },
			{ title: "Small-signal equivalent circuits", status: "materialized", concepts: 12 },
			{ title: "Frequency response of a CE stage", status: "in-progress", concepts: 8 },
			{ title: "Feedback and stability", status: "skeleton", concepts: 0 },
		],
	},
	{
		title: "Module II · Distributed systems",
		chapters: [
			{ title: "Transmission line equations", status: "materialized", concepts: 10 },
			{ title: "Reflection and the Smith chart", status: "materialized", concepts: 13 },
			{ title: "Impedance matching", status: "materialized", concepts: 11 },
			{ title: "Lossy lines and attenuation", status: "in-progress", concepts: 6 },
			{ title: "S-parameters", status: "skeleton", concepts: 0 },
			{ title: "Crosstalk and shielding", status: "skeleton", concepts: 0 },
			{ title: "Noise in distributed circuits", status: "skeleton", concepts: 0 },
			{ title: "Practical lab: a matched load", status: "skeleton", concepts: 0 },
		],
	},
];

const STATUS_TEXT = {
	materialized: "Ready",
	"skeleton": "Outline",
	"in-progress": "In progress",
} as const;

export function PreviewCourses() {
	const [selected, setSelected] = useState("analog");
	const course = COURSES.find((c) => c.id === selected)!;

	return (
		<div className="flex h-full min-h-0 flex-col">
			<PreviewPageHeader
				title="Courses"
				actions={
					<>
						<PreviewButton>Import syllabus</PreviewButton>
						<PreviewButton variant="ghost" aria-label="More actions">
							<MoreHorizontalIcon className="size-4" strokeWidth={1.6} />
						</PreviewButton>
					</>
				}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="mx-auto w-full max-w-[1120px] px-8 py-6">
					{/* Course overview band: one line, one rule. */}
					<section data-testid="preview-course-band" className="pb-5">
						<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
							<h2 className="text-[20px] font-semibold tracking-tight text-ink-primary">
								{course.name}
							</h2>
							<PreviewDot>{course.term}</PreviewDot>
						</div>
						<div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 text-[12.5px] text-ink-secondary">
							<span className="inline-flex items-center gap-1.5">
								<GraduationCapIcon className="size-3.5" strokeWidth={1.6} />
								Midterm · in 18 days
							</span>
							<span>Target retention 85%</span>
							<span className="inline-flex items-center gap-2">
								<span>Progress</span>
								<PreviewProgress value={42} className="h-1 w-24" />
								<span className="tabular-nums">9 / 21 chapters</span>
							</span>
						</div>
					</section>

					{/* Course switcher for the narrow/collapsed case. */}
					<div className="-mx-1 mb-3 flex items-center gap-1 overflow-x-auto px-1 pb-1">
						{COURSES.map((item) => (
							<button
								key={item.id}
								type="button"
								onClick={() => setSelected(item.id)}
								className={cn(
									"shrink-0 rounded-[6px] px-2.5 py-1 text-[12.5px] transition-colors",
									item.id === selected
										? "bg-surface-hover font-medium text-ink-primary"
										: "text-ink-secondary hover:bg-surface-hover hover:text-ink-primary",
								)}
							>
								{item.name}
							</button>
						))}
					</div>

					<div className="border-t border-border-subtle">
						{MODULES.map((module) => (
							<section key={module.title}>
								<h3 className="sticky top-0 z-10 bg-surface-canvas py-2 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-tertiary">
									{module.title}
								</h3>
								<ul>
									{module.chapters.map((chapter, index) => (
										<li key={chapter.title} className="group">
											<div className="flex h-11 items-center gap-3 border-b border-border-subtle">
												<ChevronRightIcon
													className="size-3.5 shrink-0 text-ink-tertiary"
													strokeWidth={1.6}
												/>
												<span className="w-5 shrink-0 text-right text-[12px] tabular-nums text-ink-tertiary">
													{index + 1}
												</span>
												<span className="min-w-0 flex-1 truncate text-[14px] text-ink-primary">
													{chapter.title}
												</span>
												<PreviewDot
													tone={
														chapter.status === "materialized"
															? "success"
															: chapter.status === "in-progress"
																? "info"
																: "neutral"
													}
												>
													{STATUS_TEXT[chapter.status]}
												</PreviewDot>
												<span className="w-20 shrink-0 text-right text-[12.5px] tabular-nums text-ink-secondary">
													{chapter.concepts > 0 ? `${chapter.concepts} concepts` : "—"}
												</span>
												<span className="flex w-[150px] shrink-0 items-center justify-end gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
													<PreviewButton variant="ghost">Materialize</PreviewButton>
													<PreviewButton variant="quiet">Study</PreviewButton>
												</span>
											</div>
										</li>
									))}
								</ul>
							</section>
						))}
					</div>

					<p className="mt-4 text-[12.5px] text-ink-tertiary">
						14 rows visible at 1440×900 — hover a row for its actions.
					</p>
				</div>
			</div>
		</div>
	);
}
