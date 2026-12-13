"use client";

import {
	FileTextIcon,
	FileUpIcon,
	PlusIcon,
	SparklesIcon,
	Trash2Icon,
	XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { StatusBadge } from "@/components/ui/status-badge";
import { SyllabusPromptHelper } from "@/components/harness/syllabus-prompt-helper";
import { cn } from "@/lib/utils";
import {
	formatFileSize,
	isPdfFile,
	type CourseCreateSource,
	type CoursesWorkspaceModel,
} from "@/components/workspace/use-courses-workspace";

const SOURCES: Array<{
	id: CourseCreateSource;
	label: string;
	hint: string;
	icon: typeof PlusIcon;
}> = [
	{
		id: "blank",
		label: "Empty course",
		hint: "Just a title. Add chapters as you go.",
		icon: PlusIcon,
	},
	{
		id: "text",
		label: "Paste an outline",
		hint: "Markdown: ## modules, ### chapters, list key points.",
		icon: FileTextIcon,
	},
	{
		id: "file",
		label: "Upload a file",
		hint: "PDF, Markdown or plain text syllabus.",
		icon: FileUpIcon,
	},
];

/**
 * Creates a course. Everything here works without a configured model: the
 * syllabus parser is deterministic, and an empty course needs only a title.
 */
export function CoursesImportPanel({ model }: { model: CoursesWorkspaceModel }) {
	const {
		createSource,
		setCreateSource,
		courseTitle,
		setCourseTitle,
		courseCode,
		setCourseCode,
		courseGoal,
		setCourseGoal,
		termChoice,
		setTermChoice,
		newTermName,
		setNewTermName,
		startDate,
		setStartDate,
		endDate,
		setEndDate,
		syllabusText,
		setSyllabusText,
		selectedFile,
		dragActive,
		setDragActive,
		fileInputRef,
		draftMilestones,
		setDraftMilestones,
		msTitle,
		setMsTitle,
		msDueDate,
		setMsDueDate,
		msKind,
		setMsKind,
		terms,
		creating,
		importSummary,
		handleCreateSubmit,
		handleClearSelectedFile,
		handleFileSelect,
		handleAddMilestone,
	} = model;

	const requiresOutline = createSource !== "blank";
	const hasOutline = Boolean(syllabusText.trim()) || Boolean(selectedFile);

	return (
		<form
			onSubmit={(event) => void handleCreateSubmit(event)}
			data-testid="course-create-form"
			className="mx-auto flex w-full max-w-3xl flex-col gap-5"
		>
			<header>
				<h1 className="font-title text-2xl tracking-tight text-foreground">New course</h1>
				<p className="mt-1 text-sm text-ink-secondary">
					Start empty or import an outline. No model is required for either.
				</p>
			</header>

			<section className="flex flex-col gap-2">
				<label className="text-xs font-medium text-ink-secondary" htmlFor="course-title">
					Title
				</label>
				<input
					id="course-title"
					type="text"
					value={courseTitle}
					onChange={(event) => setCourseTitle(event.target.value)}
					placeholder="Probability Theory"
					data-testid="course-create-title"
					className="rounded-card border border-border-subtle bg-surface-canvas px-3 py-2 text-sm outline-none focus:border-[var(--lh-accent)]"
				/>
				<div className="flex flex-col gap-2 sm:flex-row">
					<label className="flex-1 text-xs font-medium text-ink-secondary">
						Course code (optional)
						<input
							type="text"
							value={courseCode}
							onChange={(event) => setCourseCode(event.target.value)}
							placeholder="MATH1207"
							data-testid="course-create-code"
							className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-3 py-2 text-sm outline-none focus:border-[var(--lh-accent)]"
						/>
					</label>
					<label className="flex-1 text-xs font-medium text-ink-secondary">
						Goal (optional)
						<input
							type="text"
							value={courseGoal}
							onChange={(event) => setCourseGoal(event.target.value)}
							placeholder="Pass the final with a solid grasp of conditioning"
							className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-3 py-2 text-sm outline-none focus:border-[var(--lh-accent)]"
						/>
					</label>
				</div>
			</section>

			<section className="flex flex-col gap-2">
				<label className="text-xs font-medium text-ink-secondary" htmlFor="course-term">
					Term
				</label>
				<Select
					id="course-term"
					data-testid="course-create-term"
					value={termChoice}
					onChange={(event) => setTermChoice(event.target.value)}
					className="h-9"
				>
					<option value="">Self-paced (no term)</option>
					{terms.map((term) => (
						<option key={term.termId} value={term.termId}>
							{term.name} · {term.startDate.slice(0, 10)} → {term.endDate.slice(0, 10)}
						</option>
					))}
					<option value="__new">Create a new term…</option>
				</Select>
				{termChoice === "__new" && (
					<div className="flex flex-col gap-2 rounded-card border border-border-subtle bg-surface-elevated p-3 sm:flex-row">
						<label className="flex-1 text-xs text-muted-foreground">
							Term name
							<input
								type="text"
								value={newTermName}
								onChange={(event) => setNewTermName(event.target.value)}
								placeholder="Spring 2027"
								data-testid="course-create-term-name"
								className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
							/>
						</label>
						<label className="text-xs text-muted-foreground">
							Start
							<input
								type="date"
								value={startDate}
								onChange={(event) => setStartDate(event.target.value)}
								className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
							/>
						</label>
						<label className="text-xs text-muted-foreground">
							End
							<input
								type="date"
								value={endDate}
								onChange={(event) => setEndDate(event.target.value)}
								className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
							/>
						</label>
					</div>
				)}
			</section>

			<section className="flex flex-col gap-2">
				<span className="text-xs font-medium text-ink-secondary">Outline source</span>
				<div className="grid gap-2 sm:grid-cols-3">
					{SOURCES.map((source) => {
						const Icon = source.icon;
						const active = createSource === source.id;
						return (
							<button
								key={source.id}
								type="button"
								data-testid={`course-source-${source.id}`}
								aria-pressed={active}
								onClick={() => setCreateSource(source.id)}
								className={cn(
									"flex flex-col items-start gap-1 rounded-card border p-3 text-left transition-colors",
									active
										? "border-accent-border bg-surface-elevated"
										: "border-border-subtle bg-surface-canvas hover:bg-surface-hover",
								)}
							>
								<Icon className="size-4 text-ink-secondary" />
								<span className="text-sm font-medium text-ink-primary">{source.label}</span>
								<span className="text-xs text-muted-foreground">{source.hint}</span>
							</button>
						);
					})}
				</div>
			</section>

			{createSource === "text" && (
				<div className="flex flex-col gap-2">
				<SyllabusPromptHelper testIdPrefix="ws-syllabus-prompt" />
				<label className="text-xs font-medium text-ink-secondary">
					Outline
					<textarea
						rows={10}
						value={syllabusText}
						onChange={(event) => setSyllabusText(event.target.value)}
						data-testid="course-create-outline"
						placeholder={"## Module 1 · Counting\n### 01 · Sample spaces\n- outcomes\n- events"}
						className="mt-1 w-full resize-y rounded-card border border-border-subtle bg-surface-canvas px-3 py-2 font-mono text-xs outline-none focus:border-[var(--lh-accent)]"
					/>
				</label>
				</div>
			)}

			{createSource === "file" && (
				<div
					data-testid="course-create-dropzone"
					onDragOver={(event) => {
						event.preventDefault();
						setDragActive(true);
					}}
					onDragLeave={() => setDragActive(false)}
					onDrop={(event) => {
						event.preventDefault();
						setDragActive(false);
						handleFileSelect(event.dataTransfer?.files?.[0]);
					}}
					className={cn(
						"flex flex-col items-center gap-2 rounded-card border border-dashed p-6 text-center",
						dragActive
							? "border-[var(--lh-accent)] bg-surface-elevated"
							: "border-border-subtle bg-surface-canvas",
					)}
				>
					<FileUpIcon className="size-5 text-ink-tertiary" />
					<p className="text-xs text-muted-foreground">
						Drop a PDF, Markdown or text syllabus, or choose a file.
					</p>
					<input
						ref={fileInputRef}
						type="file"
						accept=".pdf,.md,.markdown,.txt,application/pdf,text/markdown,text/plain"
						data-testid="course-create-file"
						className="sr-only"
						onChange={(event) => handleFileSelect(event.target.files?.[0])}
					/>
					<div className="flex items-center gap-2">
						<Button
							type="button"
							size="sm"
							variant="outline"
							onClick={() => fileInputRef.current?.click()}
						>
							Choose file
						</Button>
						{selectedFile && (
							<Button
								type="button"
								size="sm"
								variant="ghost"
								onClick={handleClearSelectedFile}
							>
								<XIcon className="size-3.5" />
								Remove
							</Button>
						)}
					</div>
					{selectedFile && (
						<p className="text-xs text-ink-secondary" data-testid="course-create-file-name">
							{selectedFile.name} · {formatFileSize(selectedFile.size)}
							{isPdfFile(selectedFile) ? " · parsed with the PDF pipeline" : ""}
						</p>
					)}
				</div>
			)}

			{requiresOutline && (
				<section className="flex flex-col gap-2 rounded-card border border-border-subtle bg-surface-elevated p-3">
					<span className="text-xs font-medium text-ink-secondary">Milestones (optional)</span>
					<div className="flex flex-col gap-2 sm:flex-row sm:items-end">
						<label className="flex-1 text-xs text-muted-foreground">
							Title
							<input
								type="text"
								value={msTitle}
								onChange={(event) => setMsTitle(event.target.value)}
								placeholder="Midterm"
								data-testid="course-create-milestone-title"
								className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
							/>
						</label>
						<label className="text-xs text-muted-foreground">
							Due
							<input
								type="date"
								value={msDueDate}
								onChange={(event) => setMsDueDate(event.target.value)}
								data-testid="course-create-milestone-date"
								className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
							/>
						</label>
						<label className="text-xs text-muted-foreground">
							Kind
							<Select
								value={msKind}
								onChange={(event) =>
									setMsKind(event.target.value as typeof msKind)
								}
								className="mt-1 h-8"
							>
								<option value="exam">Exam</option>
								<option value="quiz">Quiz</option>
								<option value="assignment">Homework</option>
								<option value="project">Project</option>
								<option value="checkpoint">Checkpoint</option>
							</Select>
						</label>
						<Button type="button" size="sm" variant="outline" onClick={handleAddMilestone}>
							Add
						</Button>
					</div>
					{draftMilestones.length > 0 && (
						<ul className="flex flex-col gap-1" data-testid="course-create-milestones">
							{draftMilestones.map((milestone, index) => (
								<li
									key={`${milestone.title}-${index}`}
									className="flex items-center justify-between gap-2 text-xs text-ink-secondary"
								>
									<span>
										{milestone.title} · {milestone.kind} · {milestone.dueDate}
									</span>
									<Button
										type="button"
										size="icon-xs"
										variant="ghost"
										aria-label={`Remove ${milestone.title}`}
										onClick={() =>
											setDraftMilestones((prev) =>
												prev.filter((_, itemIndex) => itemIndex !== index),
											)
										}
									>
										<Trash2Icon className="size-3" />
									</Button>
								</li>
							))}
						</ul>
					)}
				</section>
			)}

			{importSummary && (
				<div
					data-testid="course-create-summary"
					className="rounded-card border border-success-border bg-success-subtle px-3 py-2 text-xs text-foreground"
				>
					Imported “{importSummary.courseTitle}”: {importSummary.chapterCount} chapters,{" "}
					{importSummary.milestoneCount} milestones.
				</div>
			)}

			<div className="flex flex-wrap items-center justify-between gap-2">
				<StatusBadge
					text={
						createSource === "blank"
							? "Empty course"
							: hasOutline
								? "Outline ready"
								: "Outline required"
					}
					color={requiresOutline && !hasOutline ? "var(--lh-warning)" : undefined}
				/>
				<Button
					type="submit"
					data-testid="course-create-submit"
					disabled={creating || !courseTitle.trim() || (requiresOutline && !hasOutline)}
				>
					<SparklesIcon className="size-3.5" />
					{creating ? "Creating…" : "Create course"}
				</Button>
			</div>
		</form>
	);
}
