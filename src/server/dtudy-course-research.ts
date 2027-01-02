import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	addedOutlinePoints,
	applyCurriculumAction,
	assertValidCurriculumState,
	courseLearningMode,
	emptyCourseResearch,
	MAX_RESEARCH_LIMIT_MINUTES,
	researchWorkCandidates,
	type CourseResearchProfile,
	type CurriculumAction,
	type CurriculumState,
	type NaturalChapter,
	type ResearchAction,
	type ResearchActionRequest,
	type ResearchActionResult,
	type ResearchInboxItem,
	type ResearchIntegrationPreview,
	type ResearchIntegrationResult,
	type ResearchIntegrationTarget,
	type ResearchOverview,
} from "../core/index.ts";
import { emit } from "../core/events.ts";
import type { CurriculumCoursesSnapshot } from "../core/ports.ts";
import { curriculumBaselineDigest } from "./curriculum-service.ts";
import { stores, withLedgerWriteLock } from "./stores.ts";
import { researchActivityHistory } from "./dtudy-research-plan.ts";

export class ResearchError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, label: string, limit = 300): string {
	if (typeof value !== "string" || !value.trim() || value.trim().length > limit)
		throw new ResearchError(`${label} must be between 1 and ${limit} characters.`);
	return value.trim();
}

function optionalText(value: unknown, label: string, limit = 300): string | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	if (typeof value === "string" && !value.trim()) return undefined;
	return text(value, label, limit);
}

function oneOf<T extends string>(value: unknown, choices: readonly T[], label: string): T {
	if (typeof value !== "string" || !choices.includes(value as T)) throw new ResearchError(`Invalid ${label}.`);
	return value as T;
}

function target(raw: unknown): ResearchIntegrationTarget {
	if (!record(raw)) throw new ResearchError("Choose an outline integration target.");
	if (raw.kind === "chapter") return { kind: "chapter", chapterId: text(raw.chapterId, "Chapter identity") };
	if (raw.kind === "new")
		return { kind: "new", title: text(raw.title, "Chapter title"), groupTitle: optionalText(raw.groupTitle, "Module") };
	throw new ResearchError("Choose an existing chapter or a new chapter.");
}

function parseAction(body: Record<string, unknown>): ResearchAction {
	const entryId = () => optionalText(body.id, "Entry identity");
	const topicId = () => optionalText(body.topicId, "Topic identity");
	const title = () => text(body.title, "Title");
	switch (body.action) {
		case "setMode":
			return { action: body.action, mode: oneOf(body.mode, ["fixed", "evolving"], "learning mode") };
		case "setDailyLimit":
			if (
				typeof body.minutes !== "number" ||
				!Number.isSafeInteger(body.minutes) ||
				body.minutes < 0 ||
				body.minutes > MAX_RESEARCH_LIMIT_MINUTES
			)
				throw new ResearchError(`Use a daily research limit between 0 and ${MAX_RESEARCH_LIMIT_MINUTES} minutes.`);
			return { action: body.action, minutes: body.minutes };
		case "saveFeedback": {
			if (!Array.isArray(body.suggestedPoints) || body.suggestedPoints.length > 200)
				throw new ResearchError("Use up to 200 suggested key points.");
			return {
				action: body.action,
				chatId: text(body.chatId, "Session identity"),
				outcome: oneOf(body.outcome, ["progressed", "blocked", "answered"], "research outcome"),
				finding: text(body.finding, "Finding", 12_000),
				suggestedPoints: addedOutlinePoints(
					[],
					body.suggestedPoints.map((point) => text(point, "Suggested key point", 2_000)),
				),
			};
		}
		case "prepareFeedbackSuggestion":
			return { action: body.action, chatId: text(body.chatId, "Session identity") };
		case "setFoundation": {
			if (!Array.isArray(body.chapterIds)) throw new ResearchError("Chapter identities are required.");
			return {
				action: body.action,
				chapterIds: [...new Set(body.chapterIds.map((id) => text(id, "Chapter identity")))],
			};
		}
		case "saveTopic":
			return {
				action: body.action,
				id: entryId(),
				title: title(),
				description: optionalText(body.description, "Description", 6_000),
			};
		case "setTopicStatus":
			return {
				action: body.action,
				id: text(body.id, "Topic identity"),
				status: oneOf(body.status, ["active", "paused"], "topic status"),
			};
		case "saveQuestion":
			return {
				action: body.action,
				id: entryId(),
				title: title(),
				detail: optionalText(body.detail, "Question details", 12_000),
				topicId: topicId(),
			};
		case "setQuestionStatus":
			return {
				action: body.action,
				id: text(body.id, "Question identity"),
				status: oneOf(body.status, ["open", "resolved"], "question status"),
				resolution: optionalText(body.resolution, "Resolution", 12_000),
			};
		case "saveInbox": {
			const source = optionalText(body.source, "Source reference", 2_000);
			const content = optionalText(body.content, "Local notes", 100_000);
			if (!source && !content) throw new ResearchError("Add a source reference or local notes.");
			if (!Array.isArray(body.organizedPoints) || body.organizedPoints.length > 200)
				throw new ResearchError("Use up to 200 organized key points.");
			const points = addedOutlinePoints(
				[],
				body.organizedPoints.map((point) => text(point, "Key point", 2_000)),
			);
			return {
				action: body.action,
				id: entryId(),
				title: title(),
				source,
				content,
				topicId: topicId(),
				organizedPoints: points,
			};
		}
		case "saveStageGoal": {
			const targetDate = optionalText(body.targetDate, "Target date", 10);
			if (
				targetDate &&
				(!/^\d{4}-\d{2}-\d{2}$/.test(targetDate) ||
					!Number.isFinite(Date.parse(targetDate)) ||
					new Date(targetDate).toISOString().slice(0, 10) !== targetDate)
			)
				throw new ResearchError("Use a valid target date.");
			return {
				action: body.action,
				id: entryId(),
				title: title(),
				description: optionalText(body.description, "Description", 6_000),
				targetDate,
				topicId: topicId(),
			};
		}
		case "setStageGoalStatus":
			return {
				action: body.action,
				id: text(body.id, "Goal identity"),
				status: oneOf(body.status, ["active", "completed"], "goal status"),
			};
		case "previewIntegration":
			return { action: body.action, itemId: text(body.itemId, "Inbox item"), target: target(body.target) };
		case "applyIntegration":
			return {
				action: body.action,
				itemId: text(body.itemId, "Inbox item"),
				target: target(body.target),
				previewToken: text(body.previewToken, "Integration preview token", 128),
			};
		default:
			throw new ResearchError("Unknown research action.");
	}
}

function parseRequest(raw: unknown): ResearchActionRequest {
	if (!record(raw)) throw new ResearchError("A course research action is required.");
	if (
		typeof raw.expectedRevision !== "number" ||
		!Number.isSafeInteger(raw.expectedRevision) ||
		raw.expectedRevision < 0
	)
		throw new ResearchError("The current research revision is required.");
	return {
		courseId: text(raw.courseId, "Course identity"),
		expectedRevision: raw.expectedRevision,
		...parseAction(raw),
	};
}

function overview(snapshot: CurriculumCoursesSnapshot, courseId: string): ResearchOverview {
	const course = snapshot.courses.find((entry) => entry.courseId === courseId);
	if (!course) throw new ResearchError("Course not found.", 404);
	const profile =
		snapshot.researchProfiles?.find((entry) => entry.courseId === courseId) ?? emptyCourseResearch(courseId);
	const chapters = snapshot.chapters
		.filter((chapter) => chapter.courseId === courseId)
		.sort((a, b) => a.order - b.order)
		.map(({ chapterId, title, groupTitle, completedAt, materializationStatus }) => ({
			chapterId,
			title,
			...(groupTitle !== undefined ? { groupTitle } : {}),
			...(completedAt !== undefined ? { completedAt } : {}),
			materializationStatus,
		}));
	return {
		courseId,
		mode: courseLearningMode(course),
		profile,
		chapters,
		workCandidates: researchWorkCandidates(course, profile),
		activityHistory: researchActivityHistory(stores.chatStore.listChats(), courseId),
	};
}

export function getCourseResearch(courseId: string): ResearchOverview {
	return overview(stores.curriculumStore.readCourses(), courseId);
}

/** Read-only input for future research time allocation and feedback. */
export function listResearchWorkCandidates() {
	const snapshot = stores.curriculumStore.readCourses();
	const profiles = new Map(snapshot.researchProfiles?.map((profile) => [profile.courseId, profile]) ?? []);
	return snapshot.courses.flatMap((course) => {
		const profile = profiles.get(course.courseId);
		return profile ? researchWorkCandidates(course, profile) : [];
	});
}

function find<T extends { id: string }>(entries: T[], id: string): T {
	const entry = entries.find((candidate) => candidate.id === id);
	if (!entry) throw new ResearchError("Research entry not found.", 404);
	return entry;
}

function upsert<T extends { id: string; createdAt: string; updatedAt: string }>(
	entries: T[],
	id: string | undefined,
	fields: Omit<T, "id" | "createdAt" | "updatedAt">,
	now: string,
): void {
	const previous = id ? find(entries, id) : undefined;
	const entry = {
		...fields,
		id: previous?.id ?? randomUUID(),
		createdAt: previous?.createdAt ?? now,
		updatedAt: now,
	} as T;
	if (previous) entries[entries.indexOf(previous)] = entry;
	else entries.push(entry);
}

function ownChapters(state: CurriculumState, courseId: string): NaturalChapter[] {
	return state.chapters.filter((chapter) => chapter.courseId === courseId).sort((a, b) => a.order - b.order);
}

function integrationPreview(
	state: CurriculumState,
	profile: CourseResearchProfile,
	item: ResearchInboxItem,
	target: ResearchIntegrationTarget,
): ResearchIntegrationPreview {
	if (item.status !== "ready") throw new ResearchError("Organize the inbox item before integrating it.", 409);
	const chapter =
		target.kind === "chapter"
			? ownChapters(state, profile.courseId).find((entry) => entry.chapterId === target.chapterId)
			: undefined;
	if (target.kind === "chapter" && !chapter)
		throw new ResearchError("The integration chapter does not belong to this course.", 404);
	if (chapter && profile.foundationChapterIds.includes(chapter.chapterId))
		throw new ResearchError(
			"Research integration cannot change a stable foundation chapter. Use Revise outline for a deliberate foundation edit.",
			409,
		);
	const currentPoints = chapter?.keyPoints ?? [];
	const addedPoints = addedOutlinePoints(currentPoints, item.organizedPoints);
	const previewToken = createHash("sha256")
		.update(
			JSON.stringify([
				curriculumBaselineDigest(state, profile.courseId),
				profile.revision,
				item.id,
				target,
				addedPoints,
			]),
		)
		.digest("hex");
	return {
		itemId: item.id,
		previewToken,
		target,
		chapterTitle: chapter?.title ?? (target.kind === "new" ? target.title : ""),
		currentPoints,
		addedPoints,
		existingLearning: Boolean(
			chapter &&
			(chapter.nodeIds.length ||
				chapter.completedAt ||
				chapter.externallyCoveredAt ||
				chapter.materializationStatus === "materialized"),
		),
	};
}

function applyIntegration(
	state: CurriculumState,
	profile: CourseResearchProfile,
	item: ResearchInboxItem,
	preview: ResearchIntegrationPreview,
	now: string,
): { state: CurriculumState; chapterId: string } {
	const baseline = curriculumBaselineDigest(state, profile.courseId);
	const target = preview.target;
	if (target.kind === "chapter" && preview.addedPoints.length === 0) return { state, chapterId: target.chapterId };
	const action: Extract<CurriculumAction, { action: "reviseOutline" | "editChapter" }> =
		target.kind === "new"
			? {
					action: "reviseOutline",
					courseId: profile.courseId,
					baseline,
					mode: "append",
					chapters: [{ title: target.title, groupTitle: target.groupTitle, keyPoints: preview.addedPoints }],
				}
			: {
					action: "editChapter",
					courseId: profile.courseId,
					chapterId: target.chapterId,
					keyPoints: [...preview.currentPoints, ...preview.addedPoints],
				};
	const applied = applyCurriculumAction(state, action, { nowIso: now, nextId: () => randomBytes(4).toString("hex") });
	const chapterId =
		target.kind === "chapter"
			? target.chapterId
			: (applied.value as { created: NaturalChapter[] }).created[0]?.chapterId;
	if (!chapterId) throw new ResearchError(`Could not create a chapter for ${item.title}.`, 500);
	return { state: applied.state, chapterId };
}

/** All mutations, including integration and its outline revision, are published
 * by one curriculum-file write. Repeated confirmations are idempotent. */
export async function runResearchAction(raw: unknown): Promise<ResearchActionResult> {
	const request = parseRequest(raw);
	const { result, changed } = await withLedgerWriteLock<{ result: ResearchActionResult; changed: boolean }>(() => {
		const snapshot = stores.curriculumStore.readCourses();
		let state = stores.curriculumStore.readState();
		const course = state.courses.find((entry) => entry.courseId === request.courseId);
		if (!course) throw new ResearchError("Course not found.", 404);
		const savedProfile = snapshot.researchProfiles?.find((entry) => entry.courseId === request.courseId);
		const profile = structuredClone(savedProfile ?? emptyCourseResearch(request.courseId));
		const currentOverview = () => ({
			kind: "overview" as const,
			overview: overview(snapshot, request.courseId),
		});
		if (request.action === "applyIntegration") {
			const item = find(profile.inbox, request.itemId);
			if (item.integration?.previewToken === request.previewToken) {
				return {
					changed: false,
					result: {
						...currentOverview(),
						integration: {
							itemId: item.id,
							chapterId: item.integration.chapterId,
							addedPointCount: item.integration.addedPointCount,
						},
					},
				};
			}
		}
		if (
			request.action === "prepareFeedbackSuggestion" &&
			profile.feedback?.some((entry) => entry.chatId === request.chatId && entry.suggestionItemId)
		) {
			return { changed: false, result: currentOverview() };
		}
		if (profile.revision !== request.expectedRevision)
			throw new ResearchError("Research changed. Refresh and review the latest state.", 409);
		if (request.action !== "setMode" && courseLearningMode(course) !== "evolving")
			throw new ResearchError("Enable the evolving course before editing research.", 409);
		const now = new Date().toISOString();
		if ("topicId" in request && request.topicId) find(profile.topics, request.topicId);
		let integration: ResearchIntegrationResult | undefined;
		switch (request.action) {
			case "setMode":
				if (courseLearningMode(course) === request.mode && (savedProfile || request.mode === "fixed"))
					return { result: currentOverview(), changed: false };
				course.learningMode = request.mode;
				if (request.mode === "evolving" && !savedProfile)
					profile.foundationChapterIds = ownChapters(state, request.courseId).map((chapter) => chapter.chapterId);
				break;
			case "setDailyLimit":
				profile.dailyLimitMinutes = request.minutes;
				break;
			case "saveFeedback": {
				const session = researchActivityHistory(stores.chatStore.listChats(), request.courseId).find(
					(entry) => entry.chatId === request.chatId,
				);
				if (!session?.completed)
					throw new ResearchError("Finish a research session in this course before recording feedback.", 409);
				const previous = profile.feedback?.find((entry) => entry.chatId === request.chatId);
				if (previous?.suggestionItemId)
					throw new ResearchError(
						"This feedback has an outline suggestion. Edit the suggestion in the materials inbox.",
						409,
					);
				const fallbackPoints =
					request.outcome === "blocked"
						? []
						: request.finding
								.split(/\r?\n/)
								.map((point) => point.replace(/^\s*[-*+]\s+/, "").trim())
								.filter((point) => point.length > 0 && point.length <= 2_000)
								.slice(0, 200);
				const suggestedPoints = request.suggestedPoints.length
					? request.suggestedPoints
					: addedOutlinePoints([], fallbackPoints);
				profile.feedback = [
					...(profile.feedback ?? []).filter((entry) => entry.chatId !== session.chatId),
					{
						chatId: session.chatId,
						workId: session.workId,
						title: session.title,
						finding: request.finding,
						outcome: request.outcome,
						suggestedPoints,
						recordedAt: now,
					},
				];
				break;
			}
			case "prepareFeedbackSuggestion": {
				const feedback = profile.feedback?.find((entry) => entry.chatId === request.chatId);
				if (!feedback?.suggestedPoints.length)
					throw new ResearchError("Record findings with suggested outline points first.", 409);
				const topicId =
					profile.topics.find((entry) => entry.id === feedback.workId)?.id ??
					[...profile.questions, ...profile.inbox, ...profile.stageGoals].find((entry) => entry.id === feedback.workId)
						?.topicId;
				const id = randomUUID();
				profile.inbox.push({
					id,
					title: `Research feedback: ${feedback.title.replace(/^Research: /, "")}`.slice(0, 300),
					...(topicId ? { topicId } : {}),
					source: `Research session ${feedback.chatId}`,
					content: feedback.finding,
					organizedPoints: [...feedback.suggestedPoints],
					status: "ready",
					createdAt: now,
					updatedAt: now,
				});
				feedback.suggestionItemId = id;
				break;
			}
			case "setFoundation": {
				const allowedIds = new Set(ownChapters(state, request.courseId).map((chapter) => chapter.chapterId));
				if (request.chapterIds.some((id) => !allowedIds.has(id)))
					throw new ResearchError("A foundation chapter is outside this course.");
				profile.foundationChapterIds = request.chapterIds;
				break;
			}
			case "saveTopic":
				upsert(
					profile.topics,
					request.id,
					{
						title: request.title,
						description: request.description,
						status: request.id ? find(profile.topics, request.id).status : "active",
					},
					now,
				);
				break;
			case "setTopicStatus":
				Object.assign(find(profile.topics, request.id), { status: request.status, updatedAt: now });
				break;
			case "saveQuestion": {
				const previous = request.id ? find(profile.questions, request.id) : undefined;
				upsert(
					profile.questions,
					request.id,
					{
						title: request.title,
						detail: request.detail,
						topicId: request.topicId,
						status: previous?.status ?? "open",
						resolution: previous?.resolution,
					},
					now,
				);
				break;
			}
			case "setQuestionStatus": {
				const question = find(profile.questions, request.id);
				question.status = request.status;
				question.updatedAt = now;
				if (request.status === "resolved") {
					if (request.resolution) question.resolution = request.resolution;
					else delete question.resolution;
				}
				break;
			}
			case "saveInbox": {
				if (request.id && find(profile.inbox, request.id).status === "integrated")
					throw new ResearchError(
						"An integrated item is kept as a record. Add a new inbox item for further research.",
						409,
					);
				upsert(
					profile.inbox,
					request.id,
					{
						title: request.title,
						topicId: request.topicId,
						source: request.source,
						content: request.content,
						organizedPoints: request.organizedPoints,
						status: request.organizedPoints.length ? "ready" : "pending",
					},
					now,
				);
				break;
			}
			case "saveStageGoal": {
				const previous = request.id ? find(profile.stageGoals, request.id) : undefined;
				upsert(
					profile.stageGoals,
					request.id,
					{
						title: request.title,
						description: request.description,
						topicId: request.topicId,
						targetDate: request.targetDate,
						status: previous?.status ?? "active",
						completedAt: previous?.completedAt,
					},
					now,
				);
				break;
			}
			case "setStageGoalStatus": {
				const goal = find(profile.stageGoals, request.id);
				goal.status = request.status;
				goal.updatedAt = now;
				if (request.status === "completed") goal.completedAt ??= now;
				else delete goal.completedAt;
				break;
			}
			case "previewIntegration":
				return {
					changed: false,
					result: {
						kind: "preview",
						preview: integrationPreview(state, profile, find(profile.inbox, request.itemId), request.target),
					},
				};
			case "applyIntegration": {
				const item = find(profile.inbox, request.itemId);
				const preview = integrationPreview(state, profile, item, request.target);
				if (preview.previewToken !== request.previewToken)
					throw new ResearchError("The outline or research changed. Review the integration again.", 409);
				const applied = applyIntegration(state, profile, item, preview, now);
				state = applied.state;
				integration = { itemId: item.id, chapterId: applied.chapterId, addedPointCount: preview.addedPoints.length };
				item.integration = {
					chapterId: applied.chapterId,
					addedPointCount: preview.addedPoints.length,
					integratedAt: now,
					previewToken: request.previewToken,
				};
				item.status = "integrated";
				item.updatedAt = now;
				break;
			}
		}
		profile.revision += 1;
		assertValidCurriculumState(state);
		stores.curriculumStore.writeCourses(
			{
				courses: state.courses,
				chapters: state.chapters,
				milestones: state.milestones,
				deferredNodeIdsByCourse: state.deferredNodeIdsByCourse,
			},
			{ researchProfile: profile },
		);
		return {
			changed: true,
			result: {
				kind: "overview",
				overview: getCourseResearch(request.courseId),
				...(integration ? { integration } : {}),
			},
		};
	});
	if (changed) {
		emit("curriculum-changed", {});
		emit("queue-changed", {});
	}
	return result;
}
