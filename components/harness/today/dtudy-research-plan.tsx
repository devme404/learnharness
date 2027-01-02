"use client";

import Link from "next/link";
import { Button } from "@/components/ui/button";
import type { ResearchCoursePlan, ResearchRecommendation, TodayResearchPlan } from "@/src/core";

const REASON: Record<ResearchCoursePlan["status"], string> = {
	ready: "Research time available",
	disabled: "Daily research limit is set to 0 minutes.",
	"limit-reached": "Fewer than 5 minutes remain within the daily research limit.",
	"deadline-risk": "Time is reserved for courses with deadline risk.",
	constraints: "Course time or scheduling constraints prevent new research today.",
	"no-spare-time": "The ready queue and follow-on study use today's available time.",
	"no-work": "No new research work is eligible today. Check your open activities and topics.",
};

export function TodayResearch({
	plan,
	courseName,
	onStart,
	onEditBudget,
	onReviewSchedule,
}: {
	plan?: TodayResearchPlan;
	courseName: (id: string) => string;
	onStart?: (item: ResearchRecommendation) => void;
	onEditBudget: () => void;
	onReviewSchedule?: () => void;
}) {
	if (!plan?.courses.length) return null;
	return (
		<section
			data-testid="today-research"
			className="min-w-0 border-t border-border-subtle pt-5"
			aria-labelledby="today-research-heading"
		>
			<h2 id="today-research-heading" className="text-base font-semibold text-ink-primary">
				Research
			</h2>
			<p className="mt-1 text-xs text-ink-secondary">
				{plan.totalMinutes > 0
					? `${plan.totalMinutes} min reserved after your regular study plan.`
					: "Research uses available time after your regular study plan."}
			</p>
			{plan.items.length > 0 && (
				<ul className="mt-2 divide-y divide-border-subtle border-y border-border-subtle">
					{plan.items.map((item) => (
						<li
							key={item.activityRef}
							className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2.5"
							data-testid={`research-recommendation-${item.workId}`}
						>
							<div className="min-w-0 flex-1 basis-48">
								<p className="break-words text-sm font-medium text-ink-primary">{item.title}</p>
								<p className="break-words text-xs text-ink-secondary">
									{courseName(item.courseId)} · {item.estimatedMinutes} min · {item.reason}
								</p>
							</div>
							<Button type="button" size="xs" variant="outline" disabled={!onStart} onClick={() => onStart?.(item)}>
								Start research
							</Button>
						</li>
					))}
				</ul>
			)}
			<ul className="mt-2 space-y-2 text-xs">
				{plan.courses.map((course) => (
					<li
						key={course.courseId}
						className="flex flex-wrap items-center justify-between gap-2"
						data-testid={`research-plan-course-${course.courseId}`}
					>
						<div className="min-w-0 flex-1 basis-48">
							<p className="font-medium text-ink-primary">
								{courseName(course.courseId)} · {course.usedMinutes} min used / {course.limitMinutes} min daily limit
								{course.plannedMinutes > 0 ? ` · ${course.plannedMinutes} min planned` : ""}
							</p>
							<p className="text-ink-secondary">{REASON[course.status]}</p>
						</div>
						<div className="flex flex-wrap items-center gap-2">
							<Button asChild size="xs" variant="ghost">
								<Link href={`/courses?course=${encodeURIComponent(course.courseId)}&section=research`}>
									Manage research
								</Link>
							</Button>
							{course.status === "no-spare-time" && (
								<Button type="button" size="xs" variant="outline" onClick={onEditBudget}>
									Edit budget
								</Button>
							)}
							{course.status === "deadline-risk" && onReviewSchedule && (
								<Button type="button" size="xs" variant="outline" onClick={onReviewSchedule}>
									Review schedule
								</Button>
							)}
						</div>
					</li>
				))}
			</ul>
		</section>
	);
}
