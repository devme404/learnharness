import type { CourseScope, NaturalChapter } from "./contracts/curriculum.ts";

export type CourseLearningMode = "fixed" | "evolving";
export function courseLearningMode(course: Pick<CourseScope, "learningMode">): CourseLearningMode {
	return course.learningMode === "evolving" ? "evolving" : "fixed";
}

export interface ResearchTopic {
	id: string;
	title: string;
	description?: string;
	status: "active" | "paused";
	createdAt: string;
	updatedAt: string;
}

export interface ResearchQuestion {
	id: string;
	topicId?: string;
	title: string;
	detail?: string;
	status: "open" | "resolved";
	resolution?: string;
	createdAt: string;
	updatedAt: string;
}

export interface ResearchInboxIntegration {
	chapterId: string;
	integratedAt: string;
	addedPointCount: number;
	previewToken: string;
}

/** Source and content are local notes or pasted excerpts. Neither the inbox
 * nor its scheduling projection reads files or sends material to a model. */
export interface ResearchInboxItem {
	id: string;
	topicId?: string;
	title: string;
	source?: string;
	content?: string;
	organizedPoints: string[];
	status: "pending" | "ready" | "integrated";
	integration?: ResearchInboxIntegration;
	createdAt: string;
	updatedAt: string;
}

export interface ResearchStageGoal {
	id: string;
	topicId?: string;
	title: string;
	description?: string;
	targetDate?: string;
	status: "active" | "completed";
	completedAt?: string;
	createdAt: string;
	updatedAt: string;
}

export interface CourseResearchProfile {
	formatVersion: 1;
	courseId: string;
	/** Optimistic edit token for topic, question, inbox and foundation writes. */
	revision: number;
	foundationChapterIds: string[];
	topics: ResearchTopic[];
	questions: ResearchQuestion[];
	inbox: ResearchInboxItem[];
	stageGoals: ResearchStageGoal[];
	/** Missing on older profiles. Zero disables new research recommendations. */
	dailyLimitMinutes?: number;
	feedback?: ResearchFeedback[];
}

export const DEFAULT_RESEARCH_LIMIT_MINUTES = 20;
export const MAX_RESEARCH_LIMIT_MINUTES = 180;
export function researchLimitMinutes(profile: CourseResearchProfile): number {
	return profile.dailyLimitMinutes ?? DEFAULT_RESEARCH_LIMIT_MINUTES;
}

export interface ResearchFeedback {
	chatId: string;
	workId: string;
	title: string;
	outcome: "progressed" | "blocked" | "answered";
	finding: string;
	suggestedPoints: string[];
	/** Optional inbox suggestion prepared from this feedback. */
	suggestionItemId?: string;
	recordedAt: string;
}

export interface ResearchActivityHistory {
	chatId: string;
	workId: string;
	title: string;
	date: string;
	minutes: number;
	completed: boolean;
}

export const RESEARCH_ACTIVITY_PREFIX = "research:";

export interface ResearchRecommendation {
	workId: string;
	courseId: string;
	title: string;
	kind: ResearchWorkCandidate["kind"] | "knowledge-gap";
	reason: string;
	estimatedMinutes: number;
	activityRef: string;
	chapterId?: string;
	nodeId?: string;
}

export interface ResearchCoursePlan {
	courseId: string;
	limitMinutes: number;
	usedMinutes: number;
	plannedMinutes: number;
	status: "ready" | "disabled" | "limit-reached" | "deadline-risk" | "constraints" | "no-spare-time" | "no-work";
}

export interface TodayResearchPlan {
	items: ResearchRecommendation[];
	courses: ResearchCoursePlan[];
	totalMinutes: number;
}

export function emptyCourseResearch(courseId: string): CourseResearchProfile {
	return {
		formatVersion: 1,
		courseId,
		revision: 0,
		foundationChapterIds: [],
		topics: [],
		questions: [],
		inbox: [],
		stageGoals: [],
	};
}

/** The scheduler/feedback seam for Phase 5. It deliberately carries only
 * work identities and labels, never the inbox source or material content. */
export interface ResearchWorkCandidate {
	workId: string;
	courseId: string;
	topicId?: string;
	kind: "topic" | "question" | "inbox" | "stage-goal";
	title: string;
	targetDate?: string;
}

export function researchWorkCandidates(course: CourseScope, profile: CourseResearchProfile): ResearchWorkCandidate[] {
	if (
		courseLearningMode(course) !== "evolving" ||
		course.lifecycle !== "active" ||
		profile.courseId !== course.courseId
	)
		return [];
	const activeTopics = profile.topics.filter((topic) => topic.status === "active");
	const activeIds = new Set(activeTopics.map((topic) => topic.id));
	const available = (topicId: string | undefined) => !topicId || activeIds.has(topicId);
	const candidate = (
		entry: { id: string; title: string; topicId?: string; targetDate?: string },
		kind: ResearchWorkCandidate["kind"],
	): ResearchWorkCandidate => ({
		workId: entry.id,
		courseId: course.courseId,
		kind,
		title: entry.title,
		...(entry.topicId ? { topicId: entry.topicId } : {}),
		...(entry.targetDate ? { targetDate: entry.targetDate } : {}),
	});
	return [
		...activeTopics.map((topic) => candidate({ ...topic, topicId: topic.id }, "topic")),
		...profile.questions
			.filter((entry) => entry.status === "open" && available(entry.topicId))
			.map((entry) => candidate(entry, "question")),
		...profile.inbox
			.filter((entry) => entry.status !== "integrated" && available(entry.topicId))
			.map((entry) => candidate(entry, "inbox")),
		...profile.stageGoals
			.filter((entry) => entry.status === "active" && available(entry.topicId))
			.map((entry) => candidate(entry, "stage-goal")),
	];
}

export interface ResearchOverview {
	courseId: string;
	mode: CourseLearningMode;
	profile: CourseResearchProfile;
	chapters: Pick<NaturalChapter, "chapterId" | "title" | "groupTitle" | "completedAt" | "materializationStatus">[];
	workCandidates: ResearchWorkCandidate[];
	activityHistory: ResearchActivityHistory[];
}

export type ResearchIntegrationTarget =
	| { kind: "chapter"; chapterId: string }
	| { kind: "new"; title: string; groupTitle?: string };

export interface ResearchIntegrationPreview {
	itemId: string;
	previewToken: string;
	target: ResearchIntegrationTarget;
	chapterTitle: string;
	currentPoints: string[];
	addedPoints: string[];
	/** Existing evidence stays attached. Added points on a materialized
	 * chapter need new concept extraction under the Phase 3 rules. */
	existingLearning: boolean;
}

export interface ResearchIntegrationResult {
	itemId: string;
	chapterId: string;
	addedPointCount: number;
}

export type ResearchAction =
	| { action: "setMode"; mode: CourseLearningMode }
	| { action: "setDailyLimit"; minutes: number }
	| {
			action: "saveFeedback";
			chatId: string;
			outcome: ResearchFeedback["outcome"];
			finding: string;
			suggestedPoints: string[];
	  }
	| { action: "prepareFeedbackSuggestion"; chatId: string }
	| { action: "setFoundation"; chapterIds: string[] }
	| { action: "saveTopic"; id?: string; title: string; description?: string }
	| { action: "setTopicStatus"; id: string; status: ResearchTopic["status"] }
	| { action: "saveQuestion"; id?: string; title: string; detail?: string; topicId?: string }
	| { action: "setQuestionStatus"; id: string; status: ResearchQuestion["status"]; resolution?: string }
	| {
			action: "saveInbox";
			id?: string;
			title: string;
			source?: string;
			content?: string;
			topicId?: string;
			organizedPoints: string[];
	  }
	| { action: "saveStageGoal"; id?: string; title: string; description?: string; topicId?: string; targetDate?: string }
	| { action: "setStageGoalStatus"; id: string; status: ResearchStageGoal["status"] }
	| { action: "previewIntegration"; itemId: string; target: ResearchIntegrationTarget }
	| { action: "applyIntegration"; itemId: string; target: ResearchIntegrationTarget; previewToken: string };

export type ResearchActionRequest = ResearchAction & { courseId: string; expectedRevision: number };

export type ResearchActionResult =
	| { kind: "overview"; overview: ResearchOverview; integration?: ResearchIntegrationResult }
	| { kind: "preview"; preview: ResearchIntegrationPreview };

/** The only references a rollback needs from research. Raw materials stay
 * within the research store and are never part of a revision snapshot. */
export function researchLinkedChapterIds(profile: CourseResearchProfile | undefined): string[] {
	return [
		...new Set([
			...(profile?.foundationChapterIds ?? []),
			...(profile?.inbox.flatMap((entry) => (entry.integration ? [entry.integration.chapterId] : [])) ?? []),
		]),
	];
}
