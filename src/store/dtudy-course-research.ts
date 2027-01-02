import { MAX_RESEARCH_LIMIT_MINUTES, type CourseResearchProfile } from "../core/dtudy-course-research.ts";

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function string(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}
function optionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}
function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(string);
}
function timestamp(value: unknown): boolean {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}
function optionalDay(value: unknown): boolean {
	return (
		value === undefined ||
		(typeof value === "string" &&
			/^\d{4}-\d{2}-\d{2}$/.test(value) &&
			Number.isFinite(Date.parse(value)) &&
			new Date(value).toISOString().slice(0, 10) === value)
	);
}
function isUnique(values: readonly string[]): boolean {
	return new Set(values).size === values.length;
}

function entries(value: unknown): Record<string, unknown>[] {
	if (!Array.isArray(value)) throw new Error("Invalid research entries");
	const result: Record<string, unknown>[] = [];
	const ids = new Set<string>();
	for (const entry of value) {
		if (
			!record(entry) ||
			!string(entry.id) ||
			ids.has(entry.id) ||
			!string(entry.title) ||
			!timestamp(entry.createdAt) ||
			!timestamp(entry.updatedAt)
		)
			throw new Error("Invalid research entry");
		ids.add(entry.id);
		result.push(entry);
	}
	return result;
}

/** Reject invalid or unsupported records rather than dropping the local inbox. */
export function readResearchProfiles(value: unknown): CourseResearchProfile[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new Error("Invalid course research collection");
	const courses = new Set<string>();
	for (const profile of value) {
		if (
			!record(profile) ||
			profile.formatVersion !== 1 ||
			!string(profile.courseId) ||
			courses.has(profile.courseId) ||
			typeof profile.revision !== "number" ||
			!Number.isSafeInteger(profile.revision) ||
			profile.revision < 0 ||
			(profile.dailyLimitMinutes !== undefined &&
				(typeof profile.dailyLimitMinutes !== "number" ||
					!Number.isSafeInteger(profile.dailyLimitMinutes) ||
					profile.dailyLimitMinutes < 0 ||
					profile.dailyLimitMinutes > MAX_RESEARCH_LIMIT_MINUTES)) ||
			!strings(profile.foundationChapterIds) ||
			!isUnique(profile.foundationChapterIds)
		)
			throw new Error("Invalid course research profile");
		courses.add(profile.courseId);
		const topics = entries(profile.topics);
		const questions = entries(profile.questions);
		const inbox = entries(profile.inbox);
		const stageGoals = entries(profile.stageGoals);
		const workIds = [...topics, ...questions, ...inbox, ...stageGoals].map((entry) => entry.id as string);
		if (!isUnique(workIds)) throw new Error("Duplicate research work identity");
		const topicIds = new Set(topics.map((topic) => topic.id));
		const topicValid = (entry: Record<string, unknown>) =>
			entry.topicId === undefined || (string(entry.topicId) && topicIds.has(entry.topicId));
		for (const topic of topics) {
			if ((topic.status !== "active" && topic.status !== "paused") || !optionalString(topic.description))
				throw new Error("Invalid research topic");
		}
		for (const question of questions) {
			if (
				!topicValid(question) ||
				(question.status !== "open" && question.status !== "resolved") ||
				!optionalString(question.detail) ||
				!optionalString(question.resolution)
			)
				throw new Error("Invalid research question");
		}
		for (const item of inbox) {
			if (
				!topicValid(item) ||
				!optionalString(item.source) ||
				!optionalString(item.content) ||
				(!string(item.source) && !string(item.content)) ||
				!strings(item.organizedPoints) ||
				(item.status !== "pending" && item.status !== "ready" && item.status !== "integrated")
			)
				throw new Error("Invalid research inbox item");
			if ((item.status === "pending") !== (item.organizedPoints.length === 0))
				throw new Error("Research inbox status does not match organized points");
			if (item.status === "integrated") {
				const integration = item.integration;
				if (
					!record(integration) ||
					!string(integration.chapterId) ||
					!timestamp(integration.integratedAt) ||
					typeof integration.addedPointCount !== "number" ||
					!Number.isSafeInteger(integration.addedPointCount) ||
					integration.addedPointCount < 0 ||
					integration.addedPointCount > item.organizedPoints.length ||
					!string(integration.previewToken)
				)
					throw new Error("Invalid research integration");
			} else if (item.integration !== undefined) throw new Error("Unexpected research integration");
		}
		for (const goal of stageGoals) {
			if (
				!topicValid(goal) ||
				!optionalString(goal.description) ||
				!optionalDay(goal.targetDate) ||
				(goal.status !== "active" && goal.status !== "completed") ||
				(goal.status === "completed" ? !timestamp(goal.completedAt) : goal.completedAt !== undefined)
			)
				throw new Error("Invalid research stage goal");
		}
		if (profile.feedback !== undefined) {
			if (!Array.isArray(profile.feedback)) throw new Error("Invalid research feedback collection");
			const chats = new Set<string>();
			for (const feedback of profile.feedback) {
				if (
					!record(feedback) ||
					!string(feedback.chatId) ||
					chats.has(feedback.chatId) ||
					!string(feedback.workId) ||
					!string(feedback.title) ||
					!string(feedback.finding) ||
					!strings(feedback.suggestedPoints) ||
					!timestamp(feedback.recordedAt) ||
					!["progressed", "blocked", "answered"].includes(String(feedback.outcome)) ||
					(feedback.suggestionItemId !== undefined && !inbox.some((entry) => entry.id === feedback.suggestionItemId))
				)
					throw new Error("Invalid research feedback");
				chats.add(feedback.chatId);
			}
		}
	}
	return value as CourseResearchProfile[];
}

export function updateResearchProfiles(
	previous: CourseResearchProfile[] | undefined,
	updated: CourseResearchProfile | undefined,
): CourseResearchProfile[] | undefined {
	if (!updated) return previous;
	const profiles = [...(previous ?? []).filter((entry) => entry.courseId !== updated.courseId), updated];
	return readResearchProfiles(profiles);
}
