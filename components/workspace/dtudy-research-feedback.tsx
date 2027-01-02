"use client";

import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select } from "@/components/ui/select";
import {
	MAX_RESEARCH_LIMIT_MINUTES,
	researchLimitMinutes,
	type ResearchAction,
	type ResearchActionResult,
	type ResearchFeedback,
	type ResearchOverview,
} from "@/src/core";

type Mutate = (action: ResearchAction) => Promise<ResearchActionResult | null>;

export function ResearchProgress({ data, busy, mutate }: { data: ResearchOverview; busy: boolean; mutate: Mutate }) {
	const limit = researchLimitMinutes(data.profile);
	const [minutes, setMinutes] = useState(String(limit));
	const [showAll, setShowAll] = useState(false);
	const [editing, setEditing] = useState<{
		chatId: string;
		outcome: ResearchFeedback["outcome"];
		finding: string;
		points: string;
	} | null>(null);
	const feedback = data.profile.feedback ?? [];
	const history = data.activityHistory;
	const completed = history.filter((session) => session.completed);
	const activeTopics = data.profile.topics.filter((entry) => entry.status === "active").length;
	const resolvedQuestions = data.profile.questions.filter((entry) => entry.status === "resolved").length;
	const achievedGoals = data.profile.stageGoals.filter((entry) => entry.status === "completed").length;
	const integratedFindings = data.profile.inbox.filter((entry) => entry.status === "integrated").length;
	const archived = feedback.filter((entry) => !history.some((session) => session.chatId === entry.chatId));
	const activityRows = [
		...history.map((entry) => ({ ...entry, archived: false })),
		...archived.map((entry) => ({
			chatId: entry.chatId,
			workId: entry.workId,
			title: entry.title,
			date: entry.recordedAt.slice(0, 10),
			minutes: 0,
			completed: true,
			archived: true,
		})),
	];
	return (
		<section
			data-testid="research-progress"
			className="flex flex-col gap-3 rounded-card border border-border-subtle bg-card p-4"
		>
			<h3 className="font-title text-base text-foreground">Research progress</h3>
			<div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
				<span>{activeTopics} active {activeTopics === 1 ? "topic" : "topics"}</span>
				<span>{resolvedQuestions} {resolvedQuestions === 1 ? "question" : "questions"} resolved</span>
				<span>
					{achievedGoals} stage {achievedGoals === 1 ? "goal" : "goals"} achieved
				</span>
				<span>{integratedFindings} {integratedFindings === 1 ? "finding" : "findings"} integrated</span>
				<span>{completed.length} research {completed.length === 1 ? "session" : "sessions"} finished</span>
			</div>
			<form
				data-testid="research-limit-form"
				className="flex flex-wrap items-end gap-2"
				onSubmit={async (event) => {
					event.preventDefault();
					await mutate({ action: "setDailyLimit", minutes: Number(minutes) });
				}}
			>
				<label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
					Daily research limit (minutes)
					<Input
						data-testid="research-daily-limit"
						type="number"
						min={0}
						max={MAX_RESEARCH_LIMIT_MINUTES}
						step={1}
						value={minutes}
						disabled={busy}
						onChange={(event) => setMinutes(event.target.value)}
					/>
				</label>
				<Button
					type="submit"
					size="sm"
					variant="outline"
					disabled={
						busy ||
						!minutes.trim() ||
						!Number.isInteger(Number(minutes)) ||
						Number(minutes) < 0 ||
						Number(minutes) > MAX_RESEARCH_LIMIT_MINUTES ||
						Number(minutes) === limit
					}
				>
					Save limit
				</Button>
			</form>
			<p className="text-xs text-muted-foreground">
				Today recommends research within this limit after regular study. Set 0 to stop new recommendations. Session
				minutes are planned at launch.
			</p>
			<h4 className="text-sm font-medium">Activity and feedback</h4>
			{activityRows.length === 0 && (
				<p className="text-xs text-muted-foreground">
					Start a research activity from Today. Finished sessions appear here for reflection and proposed outline
					changes.
				</p>
			)}
			<ul className="divide-y divide-border-subtle">
				{(showAll ? activityRows : activityRows.slice(0, 10)).map((session) => {
					const entry = feedback.find((item) => item.chatId === session.chatId);
					const suggestion = data.profile.inbox.find((item) => item.id === entry?.suggestionItemId);
					return (
						<li key={session.chatId} className="space-y-2 py-2" data-testid={`research-activity-${session.chatId}`}>
							<div className="flex flex-wrap items-start justify-between gap-2">
								<div className="min-w-0 flex-1">
									<p className="break-words text-sm font-medium">{session.title}</p>
									<p className="text-xs text-muted-foreground">
										{session.date} ·{" "}
										{session.archived
											? "Saved feedback"
											: `${session.minutes} min planned · ${session.completed ? "Finished" : "Open"}`}
									</p>
								</div>
								<div className="flex flex-wrap gap-1">
									{!session.archived && (
										<Button size="xs" type="button" variant="outline" asChild>
											<Link href={`/chat/${session.chatId}`}>{session.completed ? "View session" : "Continue"}</Link>
										</Button>
									)}
									{session.completed && !entry?.suggestionItemId && !session.archived && (
										<Button
											size="xs"
											type="button"
											variant="ghost"
											disabled={busy}
											data-testid={`research-record-feedback-${session.chatId}`}
											onClick={() =>
												setEditing({
													chatId: session.chatId,
													outcome: entry?.outcome ?? "progressed",
													finding: entry?.finding ?? "",
													points: entry?.suggestedPoints.join("\n") ?? "",
												})
											}
										>
											{entry ? "Edit feedback" : "Record feedback"}
										</Button>
									)}
								</div>
							</div>
							{entry && (
								<div className="space-y-1 text-xs">
									<p className="font-medium">
										{entry.outcome === "answered"
											? "Question answered"
											: entry.outcome === "blocked"
												? "Blocked"
												: "Made progress"}
									</p>
									<p className="whitespace-pre-wrap break-words">{entry.finding}</p>
									{entry.suggestedPoints.length > 0 && (
										<>
											<p className="font-medium">Suggested outline points</p>
											<ul className="ml-4 list-disc">
												{entry.suggestedPoints.map((point, index) => (
													<li key={index} className="break-words">
														{point}
													</li>
												))}
											</ul>
											{suggestion ? (
												<Button size="xs" variant="outline" asChild>
													<a href={`#research-inbox-item-${suggestion.id}`}>
														{suggestion.status === "integrated"
															? "View integrated finding"
															: "Review suggestion in inbox"}
													</a>
												</Button>
											) : (
												<Button
													size="xs"
													type="button"
													variant="outline"
													disabled={busy}
													data-testid={`research-prepare-feedback-${session.chatId}`}
													onClick={() => void mutate({ action: "prepareFeedbackSuggestion", chatId: session.chatId })}
												>
													Prepare outline suggestion
												</Button>
											)}
										</>
									)}
								</div>
							)}
							{editing?.chatId === session.chatId && (
								<form
									data-testid="research-feedback-form"
									className="space-y-2 rounded-control border border-border-subtle p-3"
									onSubmit={async (event) => {
										event.preventDefault();
										if (
											await mutate({
												action: "saveFeedback",
												chatId: session.chatId,
												outcome: editing.outcome,
												finding: editing.finding,
												suggestedPoints: editing.points
													.split(/\r?\n/)
													.map((point) => point.trim())
													.filter(Boolean),
											})
										)
											setEditing(null);
									}}
								>
									<label className="flex flex-col gap-1 text-xs text-muted-foreground">
										Outcome
										<Select
											value={editing.outcome}
											onChange={(event) =>
												setEditing({ ...editing, outcome: event.target.value as ResearchFeedback["outcome"] })
											}
										>
											<option value="progressed">Made progress</option>
											<option value="answered">Question answered</option>
											<option value="blocked">Blocked or uncertain</option>
										</Select>
									</label>
									<label className="flex flex-col gap-1 text-xs text-muted-foreground">
										What did you learn or discover?
										<Textarea
											data-testid="research-feedback-finding"
											rows={3}
											value={editing.finding}
											onChange={(event) => setEditing({ ...editing, finding: event.target.value })}
										/>
									</label>
									<label className="flex flex-col gap-1 text-xs text-muted-foreground">
										Suggested outline points (one per line)
										<Textarea
											data-testid="research-feedback-points"
											rows={3}
											value={editing.points}
											onChange={(event) => setEditing({ ...editing, points: event.target.value })}
										/>
									</label>
									<p className="text-xs text-muted-foreground">
										Successful findings can seed suggested points when this field is blank. Review and edit them before
										preparing an outline suggestion.
									</p>
									<div className="flex gap-2">
										<Button type="submit" size="sm" disabled={busy || !editing.finding.trim()}>
											Save feedback
										</Button>
										<Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>
											Cancel
										</Button>
									</div>
								</form>
							)}
						</li>
					);
				})}
			</ul>
			{activityRows.length > 10 && (
				<Button size="xs" type="button" variant="ghost" onClick={() => setShowAll(!showAll)}>
					{showAll ? "Show recent" : "Show all activities"}
				</Button>
			)}
		</section>
	);
}
