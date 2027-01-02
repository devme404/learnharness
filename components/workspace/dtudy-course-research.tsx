"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select } from "@/components/ui/select";
import { StatusDot } from "@/components/ui/badge";
import { ResearchProgress } from "@/components/workspace/dtudy-research-feedback";
import type {
	ResearchAction,
	ResearchActionResult,
	ResearchInboxItem,
	ResearchIntegrationPreview,
	ResearchIntegrationTarget,
	ResearchOverview,
	ResearchTopic,
} from "@/src/core";

type Mutate = (action: ResearchAction) => Promise<ResearchActionResult | null>;

function Section({ title, children, testId }: { title: string; children: ReactNode; testId: string }) {
	return (
		<section className="flex flex-col gap-3 rounded-card border border-border-subtle bg-card p-4" data-testid={testId}>
			<h3 className="font-title text-base text-foreground">{title}</h3>
			{children}
		</section>
	);
}

function Field({ label, children }: { label: string; children: ReactNode }) {
	return (
		<label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">
			{label}
			{children}
		</label>
	);
}

function TopicPicker({
	topics,
	value,
	onChange,
	disabled,
}: {
	topics: readonly ResearchTopic[];
	value: string;
	onChange: (value: string) => void;
	disabled: boolean;
}) {
	return (
		<Field label="Research topic">
			<Select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
				<option value="">No topic</option>
				{topics.map((topic) => (
					<option key={topic.id} value={topic.id}>
						{topic.title}
						{topic.status === "paused" ? " (paused)" : ""}
					</option>
				))}
			</Select>
		</Field>
	);
}

function TopicLabel({ topics, topicId }: { topics: readonly ResearchTopic[]; topicId?: string }) {
	const topic = topics.find((entry) => entry.id === topicId);
	return topic ? (
		<span className="text-xs text-muted-foreground">
			{topic.title}
			{topic.status === "paused" ? " · Paused topic" : ""}
		</span>
	) : null;
}

function Foundation({ data, busy, mutate }: { data: ResearchOverview; busy: boolean; mutate: Mutate }) {
	const activeIds = new Set(data.chapters.map((chapter) => chapter.chapterId));
	const [selected, setSelected] = useState(() => data.profile.foundationChapterIds.filter((id) => activeIds.has(id)));
	const missing = data.profile.foundationChapterIds.filter((id) => !activeIds.has(id)).length;
	return (
		<Section title="Stable foundation" testId="research-foundation">
			<p className="text-xs text-muted-foreground">
				Choose established chapters that research integrations should leave intact. Deliberate changes remain possible
				through Revise outline.
			</p>
			<div className="max-h-52 space-y-1 overflow-y-auto">
				{data.chapters.length === 0 && <p className="text-xs text-muted-foreground">No outline chapters yet.</p>}
				{data.chapters.map((chapter) => (
					<label key={chapter.chapterId} className="flex items-center gap-2 text-sm">
						<input
							type="checkbox"
							checked={selected.includes(chapter.chapterId)}
							disabled={busy}
							data-testid={`research-foundation-${chapter.chapterId}`}
							onChange={() =>
								setSelected((old) =>
									old.includes(chapter.chapterId)
										? old.filter((id) => id !== chapter.chapterId)
										: [...old, chapter.chapterId],
								)
							}
						/>
						<span>
							{chapter.title}
							{chapter.completedAt ? " · Done" : ""}
						</span>
					</label>
				))}
			</div>
			{missing > 0 && (
				<p className="text-xs text-muted-foreground">
					{missing} former foundation {missing === 1 ? "chapter is" : "chapters are"} outside the current outline.
				</p>
			)}
			<div className="flex items-center gap-2">
				<Button
					type="button"
					size="sm"
					variant="outline"
					disabled={busy}
					data-testid="research-save-foundation"
					onClick={() => void mutate({ action: "setFoundation", chapterIds: selected })}
				>
					Save foundation
				</Button>
				<span className="text-xs text-muted-foreground">{selected.length} selected</span>
			</div>
		</Section>
	);
}

function Topics({ data, busy, mutate }: { data: ResearchOverview; busy: boolean; mutate: Mutate }) {
	const empty = { id: undefined as string | undefined, title: "", description: "" };
	const [draft, setDraft] = useState(empty);
	return (
		<Section title="Research topics" testId="research-topics">
			{data.profile.topics.length === 0 && (
				<p className="text-xs text-muted-foreground">Add a topic for an area of ongoing interest.</p>
			)}
			<ul className="divide-y divide-border-subtle">
				{data.profile.topics.map((topic) => (
					<li
						key={topic.id}
						className="flex flex-wrap items-start justify-between gap-2 py-2"
						data-testid={`research-topic-${topic.id}`}
					>
						<div className="min-w-0 flex-1">
							<div className="flex flex-wrap items-center gap-2">
								<p className="break-words text-sm font-medium">{topic.title}</p>
								<StatusDot
									tone={topic.status === "active" ? "success" : "neutral"}
									label={topic.status === "active" ? "Active" : "Paused"}
								/>
							</div>
							{topic.description && (
								<p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{topic.description}</p>
							)}
						</div>
						<div className="flex gap-1">
							<Button
								size="xs"
								type="button"
								variant="ghost"
								disabled={busy}
								onClick={() => setDraft({ id: topic.id, title: topic.title, description: topic.description ?? "" })}
							>
								Edit
							</Button>
							<Button
								size="xs"
								type="button"
								variant="outline"
								disabled={busy}
								data-testid={`research-topic-status-${topic.id}`}
								onClick={() =>
									void mutate({
										action: "setTopicStatus",
										id: topic.id,
										status: topic.status === "active" ? "paused" : "active",
									})
								}
							>
								{topic.status === "active" ? "Pause" : "Resume"}
							</Button>
						</div>
					</li>
				))}
			</ul>
			<form
				className="flex flex-col gap-2"
				onSubmit={async (event) => {
					event.preventDefault();
					if (await mutate({ action: "saveTopic", ...draft })) setDraft(empty);
				}}
			>
				<Field label="Topic title">
					<Input
						value={draft.title}
						disabled={busy}
						data-testid="research-topic-title"
						onChange={(event) => setDraft({ ...draft, title: event.target.value })}
						placeholder="e.g. New developments in distributed inference"
					/>
				</Field>
				<Field label="Research scope">
					<Textarea
						rows={2}
						value={draft.description}
						disabled={busy}
						data-testid="research-topic-description"
						onChange={(event) => setDraft({ ...draft, description: event.target.value })}
						placeholder="What would you like to track?"
					/>
				</Field>
				<div className="flex gap-2">
					<Button size="sm" type="submit" disabled={busy || !draft.title.trim()} data-testid="research-save-topic">
						{draft.id ? "Save topic" : "Add topic"}
					</Button>
					{draft.id && (
						<Button size="sm" type="button" variant="ghost" onClick={() => setDraft(empty)}>
							Cancel
						</Button>
					)}
				</div>
			</form>
		</Section>
	);
}

function Questions({ data, busy, mutate }: { data: ResearchOverview; busy: boolean; mutate: Mutate }) {
	const empty = { id: undefined as string | undefined, title: "", detail: "", topicId: "" };
	const [draft, setDraft] = useState(empty);
	const [resolving, setResolving] = useState<{ id: string; text: string } | null>(null);
	return (
		<Section title="Questions to explore" testId="research-questions">
			{data.profile.questions.length === 0 && (
				<p className="text-xs text-muted-foreground">Collect questions you want to investigate.</p>
			)}
			<ul className="divide-y divide-border-subtle">
				{data.profile.questions.map((question) => (
					<li key={question.id} data-testid={`research-question-${question.id}`} className="space-y-2 py-2">
						<div className="flex flex-wrap items-start justify-between gap-2">
							<div className="min-w-0 flex-1">
								<div className="flex flex-wrap gap-2">
									<p className="break-words text-sm font-medium">{question.title}</p>
									<StatusDot
										tone={question.status === "resolved" ? "success" : "info"}
										label={question.status === "resolved" ? "Resolved" : "Open"}
									/>
								</div>
								<TopicLabel topics={data.profile.topics} topicId={question.topicId} />
								{question.detail && (
									<p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{question.detail}</p>
								)}
								{question.resolution && (
									<p className="whitespace-pre-wrap break-words text-xs">Latest finding: {question.resolution}</p>
								)}
							</div>
							<div className="flex gap-1">
								<Button
									size="xs"
									type="button"
									variant="ghost"
									disabled={busy}
									onClick={() =>
										setDraft({
											id: question.id,
											title: question.title,
											detail: question.detail ?? "",
											topicId: question.topicId ?? "",
										})
									}
								>
									Edit
								</Button>
								{question.status === "resolved" ? (
									<Button
										size="xs"
										type="button"
										variant="outline"
										disabled={busy}
										onClick={() => void mutate({ action: "setQuestionStatus", id: question.id, status: "open" })}
									>
										Reopen
									</Button>
								) : (
									<Button
										size="xs"
										type="button"
										variant="outline"
										disabled={busy}
										onClick={() => setResolving({ id: question.id, text: question.resolution ?? "" })}
									>
										Resolve
									</Button>
								)}
							</div>
						</div>
						{resolving?.id === question.id && (
							<div className="space-y-2">
								<Field label="Finding or resolution">
									<Textarea
										value={resolving.text}
										disabled={busy}
										rows={2}
										onChange={(event) => setResolving({ ...resolving, text: event.target.value })}
									/>
								</Field>
								<div className="flex gap-2">
									<Button
										size="xs"
										type="button"
										disabled={busy}
										onClick={async () => {
											if (
												await mutate({
													action: "setQuestionStatus",
													id: question.id,
													status: "resolved",
													resolution: resolving.text,
												})
											)
												setResolving(null);
										}}
									>
										Mark resolved
									</Button>
									<Button size="xs" type="button" variant="ghost" onClick={() => setResolving(null)}>
										Cancel
									</Button>
								</div>
							</div>
						)}
					</li>
				))}
			</ul>
			<form
				className="flex flex-col gap-2"
				onSubmit={async (event) => {
					event.preventDefault();
					if (await mutate({ action: "saveQuestion", ...draft })) setDraft(empty);
				}}
			>
				<Field label="Question">
					<Input
						value={draft.title}
						disabled={busy}
						data-testid="research-question-title"
						onChange={(event) => setDraft({ ...draft, title: event.target.value })}
						placeholder="What remains unanswered?"
					/>
				</Field>
				<Field label="Details">
					<Textarea
						rows={2}
						value={draft.detail}
						disabled={busy}
						onChange={(event) => setDraft({ ...draft, detail: event.target.value })}
					/>
				</Field>
				<TopicPicker
					topics={data.profile.topics}
					value={draft.topicId}
					disabled={busy}
					onChange={(topicId) => setDraft({ ...draft, topicId })}
				/>
				<div className="flex gap-2">
					<Button size="sm" type="submit" disabled={busy || !draft.title.trim()} data-testid="research-save-question">
						{draft.id ? "Save question" : "Add question"}
					</Button>
					{draft.id && (
						<Button type="button" size="sm" variant="ghost" onClick={() => setDraft(empty)}>
							Cancel
						</Button>
					)}
				</div>
			</form>
		</Section>
	);
}

function StageGoals({ data, busy, mutate }: { data: ResearchOverview; busy: boolean; mutate: Mutate }) {
	const empty = { id: undefined as string | undefined, title: "", description: "", targetDate: "", topicId: "" };
	const [draft, setDraft] = useState(empty);
	return (
		<Section title="Stage goals" testId="research-stage-goals">
			{data.profile.stageGoals.length === 0 && (
				<p className="text-xs text-muted-foreground">Set a concrete checkpoint for this stage of your research.</p>
			)}
			<ul className="divide-y divide-border-subtle">
				{data.profile.stageGoals.map((goal) => (
					<li
						key={goal.id}
						data-testid={`research-goal-${goal.id}`}
						className="flex flex-wrap items-start justify-between gap-2 py-2"
					>
						<div className="min-w-0 flex-1">
							<div className="flex flex-wrap gap-2">
								<p className="break-words text-sm font-medium">{goal.title}</p>
								<StatusDot
									tone={goal.status === "completed" ? "success" : "info"}
									label={goal.status === "completed" ? "Achieved" : "Active"}
								/>
							</div>
							<div className="flex flex-wrap gap-2">
								<TopicLabel topics={data.profile.topics} topicId={goal.topicId} />
								{goal.targetDate && <span className="text-xs text-muted-foreground">Target {goal.targetDate}</span>}
							</div>
							{goal.description && (
								<p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{goal.description}</p>
							)}
						</div>
						<div className="flex gap-1">
							<Button
								size="xs"
								type="button"
								variant="ghost"
								disabled={busy}
								onClick={() =>
									setDraft({
										id: goal.id,
										title: goal.title,
										description: goal.description ?? "",
										targetDate: goal.targetDate ?? "",
										topicId: goal.topicId ?? "",
									})
								}
							>
								Edit
							</Button>
							<Button
								size="xs"
								type="button"
								variant="outline"
								disabled={busy}
								onClick={() =>
									void mutate({
										action: "setStageGoalStatus",
										id: goal.id,
										status: goal.status === "active" ? "completed" : "active",
									})
								}
							>
								{goal.status === "active" ? "Mark achieved" : "Reopen"}
							</Button>
						</div>
					</li>
				))}
			</ul>
			<form
				className="flex flex-col gap-2"
				onSubmit={async (event) => {
					event.preventDefault();
					if (await mutate({ action: "saveStageGoal", ...draft })) setDraft(empty);
				}}
			>
				<Field label="Goal">
					<Input
						value={draft.title}
						disabled={busy}
						data-testid="research-goal-title"
						onChange={(event) => setDraft({ ...draft, title: event.target.value })}
						placeholder="What should this stage produce?"
					/>
				</Field>
				<Field label="Success criteria">
					<Textarea
						rows={2}
						value={draft.description}
						disabled={busy}
						onChange={(event) => setDraft({ ...draft, description: event.target.value })}
					/>
				</Field>
				<div className="grid gap-2 sm:grid-cols-2">
					<TopicPicker
						topics={data.profile.topics}
						value={draft.topicId}
						disabled={busy}
						onChange={(topicId) => setDraft({ ...draft, topicId })}
					/>
					<Field label="Target date (optional)">
						<Input
							type="date"
							value={draft.targetDate}
							disabled={busy}
							onChange={(event) => setDraft({ ...draft, targetDate: event.target.value })}
						/>
					</Field>
				</div>
				<div className="flex gap-2">
					<Button type="submit" size="sm" disabled={busy || !draft.title.trim()} data-testid="research-save-goal">
						{draft.id ? "Save goal" : "Add goal"}
					</Button>
					{draft.id && (
						<Button type="button" size="sm" variant="ghost" onClick={() => setDraft(empty)}>
							Cancel
						</Button>
					)}
				</div>
			</form>
		</Section>
	);
}

function IntegrationEditor({
	item,
	data,
	busy,
	mutate,
	onClose,
}: {
	item: ResearchInboxItem;
	data: ResearchOverview;
	busy: boolean;
	mutate: Mutate;
	onClose: () => void;
}) {
	const topic = data.profile.topics.find((entry) => entry.id === item.topicId);
	const [kind, setKind] = useState<"new" | "chapter">("new");
	const [title, setTitle] = useState(item.title);
	const [groupTitle, setGroupTitle] = useState(topic ? `Research · ${topic.title}` : "Research");
	const choices = data.chapters.filter((chapter) => !data.profile.foundationChapterIds.includes(chapter.chapterId));
	const [chapterId, setChapterId] = useState(choices[0]?.chapterId ?? "");
	const [preview, setPreview] = useState<{ key: string; value: ResearchIntegrationPreview } | null>(null);
	const target: ResearchIntegrationTarget =
		kind === "new" ? { kind, title: title.trim(), groupTitle: groupTitle.trim() || undefined } : { kind, chapterId };
	const key = JSON.stringify([data.profile.revision, target]);
	const currentPreview = preview?.key === key ? preview.value : null;
	return (
		<div
			className="space-y-2 rounded-control border border-border-subtle bg-surface-elevated p-3"
			data-testid="research-integration-editor"
		>
			<p className="text-sm font-medium">Prepare outline integration</p>
			<Field label="Target">
				<Select
					value={kind}
					disabled={busy}
					data-testid="research-integration-kind"
					onChange={(event) => setKind(event.target.value === "chapter" ? "chapter" : "new")}
				>
					<option value="new">Append a new research chapter</option>
					<option value="chapter" disabled={choices.length === 0}>
						Extend an existing research chapter
					</option>
				</Select>
			</Field>
			{kind === "new" ? (
				<div className="grid gap-2 sm:grid-cols-2">
					<Field label="Chapter title">
						<Input
							value={title}
							disabled={busy}
							data-testid="research-integration-title"
							onChange={(event) => setTitle(event.target.value)}
						/>
					</Field>
					<Field label="Module">
						<Input value={groupTitle} disabled={busy} onChange={(event) => setGroupTitle(event.target.value)} />
					</Field>
				</div>
			) : (
				<Field label="Chapter">
					<Select
						value={chapterId}
						disabled={busy}
						data-testid="research-integration-chapter"
						onChange={(event) => setChapterId(event.target.value)}
					>
						{choices.map((chapter) => (
							<option key={chapter.chapterId} value={chapter.chapterId}>
								{chapter.title}
							</option>
						))}
					</Select>
				</Field>
			)}
			<div className="flex gap-2">
				<Button
					type="button"
					size="xs"
					variant="outline"
					disabled={
						busy || (kind === "new" ? !title.trim() : !choices.some((chapter) => chapter.chapterId === chapterId))
					}
					data-testid="research-integration-preview"
					onClick={async () => {
						setPreview(null);
						const result = await mutate({ action: "previewIntegration", itemId: item.id, target });
						if (result?.kind === "preview") setPreview({ key, value: result.preview });
					}}
				>
					Preview changes
				</Button>
				<Button type="button" size="xs" variant="ghost" disabled={busy} onClick={onClose}>
					Cancel
				</Button>
			</div>
			{currentPreview && (
				<div
					data-testid="research-integration-diff"
					className="space-y-2 rounded-control border border-border-subtle p-3 text-xs"
				>
					<p className="font-medium">
						{currentPreview.target.kind === "new" ? "New chapter" : "Existing chapter"}: {currentPreview.chapterTitle}
					</p>
					{currentPreview.currentPoints.length > 0 && (
						<details>
							<summary>Existing points ({currentPreview.currentPoints.length})</summary>
							<ul className="ml-4 list-disc">
								{currentPreview.currentPoints.map((point, index) => (
									<li key={index}>{point}</li>
								))}
							</ul>
						</details>
					)}
					<p className="font-medium">{currentPreview.addedPoints.length} added key {currentPreview.addedPoints.length === 1 ? "point" : "points"}</p>
					<ul className="ml-4 list-disc">
						{currentPreview.addedPoints.map((point, index) => (
							<li key={index}>{point}</li>
						))}
					</ul>
					<p className="text-muted-foreground">
						{currentPreview.existingLearning
							? "Existing learning evidence is preserved. Added points need concept extraction."
							: "The outline will be updated. Extract concepts from the chapter when you are ready."}
					</p>
					<Button
						type="button"
						size="sm"
						disabled={busy}
						data-testid="research-integration-apply"
						onClick={async () => {
							const result = await mutate({
								action: "applyIntegration",
								itemId: item.id,
								target,
								previewToken: currentPreview.previewToken,
							});
							if (result?.kind === "overview") onClose();
						}}
					>
						Apply to outline
					</Button>
				</div>
			)}
		</div>
	);
}

function Inbox({
	data,
	busy,
	mutate,
	onOpenChapter,
}: {
	data: ResearchOverview;
	busy: boolean;
	mutate: Mutate;
	onOpenChapter: (chapterId: string) => void;
}) {
	const empty = {
		id: undefined as string | undefined,
		title: "",
		source: "",
		content: "",
		organizedPoints: "",
		topicId: "",
	};
	const [draft, setDraft] = useState(empty);
	const [integratingId, setIntegratingId] = useState<string | null>(null);
	return (
		<Section title="Materials inbox" testId="research-inbox">
			<p className="text-xs text-muted-foreground">
				Collect links, citations and local excerpts. Organize useful findings into key points before adding them to the
				outline. No file or source is uploaded automatically.
			</p>
			{data.profile.inbox.length === 0 && (
				<p className="text-xs text-muted-foreground">Your research inbox is empty.</p>
			)}
			<ul className="divide-y divide-border-subtle">
				{data.profile.inbox.map((item) => {
					const chapter = data.chapters.find((entry) => entry.chapterId === item.integration?.chapterId);
					return (
					<li key={item.id} className="space-y-2 py-2" id={`research-inbox-item-${item.id}`} data-testid={`research-inbox-${item.id}`}>
							<div className="flex flex-wrap items-start justify-between gap-2">
								<div className="min-w-0 flex-1">
									<div className="flex flex-wrap gap-2">
										<p className="break-words text-sm font-medium">{item.title}</p>
										<StatusDot
											tone={item.status === "integrated" ? "success" : item.status === "ready" ? "info" : "neutral"}
											label={
												item.status === "integrated"
													? "Integrated"
													: item.status === "ready"
														? "Ready to integrate"
														: "Pending organization"
											}
										/>
									</div>
									<TopicLabel topics={data.profile.topics} topicId={item.topicId} />
									{item.source && <p className="break-words text-xs text-muted-foreground">{item.source}</p>}
									{item.integration && (
										<p className="text-xs text-muted-foreground">
											{chapter?.title ?? "Original chapter removed"} · {item.integration.addedPointCount} added {item.integration.addedPointCount === 1 ? "point" : "points"}
										</p>
									)}
									{item.organizedPoints.length > 0 && (
										<details className="text-xs">
											<summary>{item.organizedPoints.length} organized {item.organizedPoints.length === 1 ? "point" : "points"}</summary>
											<ul className="ml-4 list-disc">
												{item.organizedPoints.map((point, index) => (
													<li key={index}>{point}</li>
												))}
											</ul>
										</details>
									)}
									{item.content && (
										<details className="text-xs">
											<summary>Local notes</summary>
											<p className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words text-muted-foreground">
												{item.content}
											</p>
										</details>
									)}
								</div>
								<div className="flex gap-1">
									{item.status !== "integrated" && (
										<Button
											size="xs"
											type="button"
											variant="ghost"
											disabled={busy}
											onClick={() =>
												setDraft({
													id: item.id,
													title: item.title,
													source: item.source ?? "",
													content: item.content ?? "",
													organizedPoints: item.organizedPoints.join("\n"),
													topicId: item.topicId ?? "",
												})
											}
										>
											{item.status === "pending" ? "Organize" : "Edit"}
										</Button>
									)}
									{item.status === "ready" && (
										<Button
											size="xs"
											type="button"
											variant="outline"
											disabled={busy}
											data-testid={`research-integrate-${item.id}`}
											onClick={() => setIntegratingId(item.id)}
										>
											Integrate
										</Button>
									)}
									{item.integration && chapter && (
										<Button
											size="xs"
											type="button"
											variant="outline"
											disabled={busy}
											data-testid={`research-open-chapter-${item.id}`}
											onClick={() => onOpenChapter(chapter.chapterId)}
										>
											Open chapter
										</Button>
									)}
								</div>
							</div>
							{item.status === "ready" && integratingId === item.id && (
								<IntegrationEditor
									item={item}
									data={data}
									busy={busy}
									mutate={mutate}
									onClose={() => setIntegratingId(null)}
								/>
							)}
						</li>
					);
				})}
			</ul>
			<form
				className="flex flex-col gap-2"
				onSubmit={async (event) => {
					event.preventDefault();
					if (
						await mutate({
							action: "saveInbox",
							...draft,
							organizedPoints: draft.organizedPoints
								.split(/\r?\n/)
								.map((point) => point.replace(/^\s*[-*+]\s+/, "").trim())
								.filter(Boolean),
						})
					)
						setDraft(empty);
				}}
			>
				<Field label="Material title">
					<Input
						value={draft.title}
						disabled={busy}
						data-testid="research-inbox-title"
						onChange={(event) => setDraft({ ...draft, title: event.target.value })}
						placeholder="Paper, article, lecture or finding"
					/>
				</Field>
				<Field label="Source reference">
					<Input
						value={draft.source}
						disabled={busy}
						data-testid="research-inbox-source"
						onChange={(event) => setDraft({ ...draft, source: event.target.value })}
						placeholder="Link or citation (optional)"
					/>
				</Field>
				<Field label="Local notes or excerpt">
					<Textarea
						rows={3}
						value={draft.content}
						disabled={busy}
						data-testid="research-inbox-content"
						onChange={(event) => setDraft({ ...draft, content: event.target.value })}
						placeholder="Paste relevant text or your own notes"
					/>
				</Field>
				<TopicPicker
					topics={data.profile.topics}
					value={draft.topicId}
					disabled={busy}
					onChange={(topicId) => setDraft({ ...draft, topicId })}
				/>
				<Field label="Organized key points (one per line)">
					<Textarea
						rows={3}
						value={draft.organizedPoints}
						disabled={busy}
						data-testid="research-inbox-points"
						onChange={(event) => setDraft({ ...draft, organizedPoints: event.target.value })}
						placeholder="Leave blank to organize later"
					/>
				</Field>
				<div className="flex gap-2">
					<Button
						size="sm"
						type="submit"
						disabled={busy || !draft.title.trim() || (!draft.source.trim() && !draft.content.trim())}
						data-testid="research-save-inbox"
					>
						{draft.id ? "Save item" : "Add to inbox"}
					</Button>
					{draft.id && (
						<Button type="button" size="sm" variant="ghost" onClick={() => setDraft(empty)}>
							Cancel
						</Button>
					)}
				</div>
			</form>
		</Section>
	);
}

export function CourseResearchWorkspace({
	courseId,
	onChanged,
	onOpenChapter,
}: {
	courseId: string;
	onChanged: () => void;
	onOpenChapter: (chapterId: string) => void;
}) {
	const [data, setData] = useState<ResearchOverview | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const current = useRef<ResearchOverview | null>(null);
	const active = useRef<AbortController | null>(null);
	const busyRef = useRef(false);
	const load = useCallback(async () => {
		if (busyRef.current) return;
		busyRef.current = true;
		const controller = new AbortController();
		active.current = controller;
		setBusy(true);
		setError("");
		try {
			const response = await fetch(`/api/curriculum/research?courseId=${encodeURIComponent(courseId)}`, {
				cache: "no-store",
				signal: controller.signal,
			});
			const result = (await response.json()) as ResearchOverview & { error?: string };
			if (!response.ok || result.courseId !== courseId || !result.profile)
				throw new Error(result.error ?? "Could not load course research.");
			if (!controller.signal.aborted) {
				current.current = result;
				setData(result);
			}
		} catch (err) {
			if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Could not load course research.");
		} finally {
			if (!controller.signal.aborted) {
				busyRef.current = false;
				setBusy(false);
			}
		}
	}, [courseId]);
	useEffect(() => {
		void load();
		return () => {
			active.current?.abort();
			busyRef.current = false;
		};
	}, [load]);
	const mutate: Mutate = async (action) => {
		if (busyRef.current || !current.current) return null;
		busyRef.current = true;
		const controller = new AbortController();
		active.current = controller;
		setBusy(true);
		setError("");
		try {
			const response = await fetch("/api/curriculum/research", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ courseId, expectedRevision: current.current.profile.revision, ...action }),
				signal: controller.signal,
			});
			const result = (await response.json()) as ResearchActionResult & { error?: string };
			if (!response.ok || (result.kind !== "overview" && result.kind !== "preview"))
				throw new Error(result.error ?? "Could not save course research.");
			if (controller.signal.aborted) return null;
			if (result.kind === "overview") {
				current.current = result.overview;
				setData(result.overview);
				if (action.action === "setMode" || result.integration) onChanged();
			}
			return result;
		} catch (err) {
			if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Could not save course research.");
			return null;
		} finally {
			if (!controller.signal.aborted) {
				busyRef.current = false;
				setBusy(false);
			}
		}
	};
	return (
		<div data-testid="course-research-tab" className="flex flex-col gap-3">
			{error && (
				<p
					role="alert"
					className="rounded-control border border-danger-border bg-danger-subtle p-2 text-xs text-danger-fg"
				>
					{error}
				</p>
			)}
			{!data && (
				<div className="flex items-center gap-2">
					<p className="text-sm text-muted-foreground">{busy ? "Loading research…" : "Course research unavailable."}</p>
					{!busy && (
						<Button size="sm" type="button" variant="outline" onClick={() => void load()}>
							Retry
						</Button>
					)}
				</div>
			)}
			{data && (
				<>
					<div className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-border-subtle bg-surface-elevated p-4">
						<div>
							<h2 className="font-title text-lg">{data.mode === "fixed" ? "Fixed course" : "Evolving course"}</h2>
							<p className="text-xs text-muted-foreground">
								{data.mode === "fixed"
									? "Enable evolving study to keep a stable foundation and organize open research alongside it."
									: "Work on research incrementally while preserving established course knowledge."}
							</p>
						</div>
						<div className="flex gap-2">
							<Button size="sm" type="button" variant="ghost" disabled={busy} onClick={() => void load()}>
								Refresh
							</Button>
							<Button
								size="sm"
								type="button"
								variant={data.mode === "fixed" ? "default" : "outline"}
								data-testid="research-switch-mode"
								disabled={busy}
								onClick={() => void mutate({ action: "setMode", mode: data.mode === "fixed" ? "evolving" : "fixed" })}
							>
								{data.mode === "fixed"
									? data.profile.revision > 0
										? "Resume evolving course"
										: "Enable evolving course"
									: "Switch to fixed course"}
							</Button>
						</div>
					</div>
					{data.mode === "fixed" && data.profile.revision > 0 && (
						<p className="text-xs text-muted-foreground">
							Your saved research is kept. Resume evolving study to continue managing it.
						</p>
					)}
					{data.mode === "evolving" && (
						<>
							<ResearchProgress key={data.profile.dailyLimitMinutes ?? "default"} data={data} busy={busy} mutate={mutate} />
							<Foundation
								key={JSON.stringify([
									data.profile.foundationChapterIds,
									data.chapters.map((chapter) => chapter.chapterId),
								])}
								data={data}
								busy={busy}
								mutate={mutate}
							/>
							<div className="grid items-start gap-3 lg:grid-cols-2">
								<Topics data={data} busy={busy} mutate={mutate} />
								<StageGoals data={data} busy={busy} mutate={mutate} />
							</div>
							<Questions data={data} busy={busy} mutate={mutate} />
							<Inbox data={data} busy={busy} mutate={mutate} onOpenChapter={onOpenChapter} />
						</>
					)}
				</>
			)}
		</div>
	);
}
