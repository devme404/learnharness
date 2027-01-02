import { createHash } from "node:crypto";
import {
	courseLearningMode,
	decodeActivityReference,
	encodeActivityReference,
	estimateStateRetrievability,
	learningDateIso,
	researchLimitMinutes,
	researchWorkCandidates,
	RESEARCH_ACTIVITY_PREFIX,
	resolveTombstoneChain,
	type ChatSummary,
	type CourseResearchProfile,
	type CurriculumState,
	type DerivedNodeState,
	type MilestoneForecast,
	type QueueItem,
	type ResearchActivityHistory,
	type ResearchCoursePlan,
	type ResearchRecommendation,
	type ScopedGraphNode,
	type TodayResearchPlan,
	type TombstoneEntry,
} from "../core/index.ts";
import type { QueueContinuation } from "./queue-continuation.ts";

const MAX_ACTIVITY_MINUTES = 10;
const MIN_ACTIVITY_MINUTES = 5;

export function researchActivityHistory(
	chats: ReadonlyArray<ChatSummary>,
	courseId: string,
): ResearchActivityHistory[] {
	return chats
		.flatMap((chat) => {
			const ref = decodeActivityReference(chat.activityRef);
			if (
				!ref ||
				ref.courseId !== courseId ||
				chat.learningContext?.courseId !== courseId ||
				!ref.itemId.startsWith(RESEARCH_ACTIVITY_PREFIX)
			)
				return [];
			return [
				{
					chatId: chat.id,
					date: ref.date,
					workId: ref.itemId.slice(RESEARCH_ACTIVITY_PREFIX.length),
					title: chat.title,
					minutes: chat.learningContext.budgetMinutes ?? MAX_ACTIVITY_MINUTES,
					completed: Boolean(chat.completedAt),
				},
			];
		})
		.sort((a, b) => b.date.localeCompare(a.date) || b.chatId.localeCompare(a.chatId));
}

interface ProgressRow {
	courseId?: string;
	activityRef: string;
	chatId: string;
	minutes: number;
}
interface ResearchPlanInput {
	state: CurriculumState;
	profiles: readonly CourseResearchProfile[];
	nodes: readonly ScopedGraphNode[];
	states: Readonly<Record<string, Map<string, DerivedNodeState>>>;
	tombstones: readonly TombstoneEntry[];
	items: readonly QueueItem[];
	continuation: QueueContinuation;
	forecasts: readonly MilestoneForecast[];
	deadlineRisk: boolean;
	remainingMinutes: number;
	/** In confirmed-slot plans this is the spare general-slot capacity. */
	generalMinutesLeft?: number;
	progressRows: readonly ProgressRow[];
	chats: readonly ChatSummary[];
	date: string;
	nowMs: number;
}

type Candidate = Omit<ResearchRecommendation, "estimatedMinutes" | "activityRef"> & {
	targetDate?: string;
	rank: number;
};

function gapId(courseId: string, chapterId: string, nodeId?: string): string {
	return `gap_${createHash("sha256")
		.update(JSON.stringify([courseId, chapterId, nodeId]))
		.digest("hex")
		.slice(0, 32)}`;
}

function knowledgeGaps(input: ResearchPlanInput, profile: CourseResearchProfile, coveredIds: Set<string>): Candidate[] {
	const courseId = profile.courseId;
	const candidates: Candidate[] = [];
	const nodeById = new Map(input.nodes.map((node) => [resolveTombstoneChain(node.id, input.tombstones), node]));
	const deferredIds = new Set(
		(input.state.deferredNodeIdsByCourse?.[courseId] ?? []).map((id) => resolveTombstoneChain(id, input.tombstones)),
	);
	const seen = new Set<string>();
	for (const chapter of input.state.chapters
		.filter((entry) => entry.courseId === courseId && entry.materializationStatus !== "skipped")
		.sort((a, b) => a.order - b.order)) {
		if (chapter.outlineUnmappedKeyPoints?.length && !profile.foundationChapterIds.includes(chapter.chapterId)) {
			candidates.push({
				workId: gapId(courseId, chapter.chapterId),
				courseId,
				chapterId: chapter.chapterId,
				kind: "knowledge-gap",
				title: chapter.title,
				reason: "New outline content needs concept extraction and understanding.",
				rank: 1,
			});
		}
		for (const rawId of chapter.nodeIds) {
			const nodeId = resolveTombstoneChain(rawId, input.tombstones);
			if (seen.has(nodeId) || coveredIds.has(nodeId) || deferredIds.has(nodeId)) continue;
			const node = nodeById.get(nodeId);
			if (!node || node.nodeRole === "supporting") continue;
			seen.add(nodeId);
			const state = input.states[courseId]?.get(nodeId);
			if (state?.schedulingPolicy === "dormant" || state?.schedulingPolicy === "shadow_retired") continue;
			if (
				state &&
				state.tier >= 2 &&
				state.activeMisconceptions.length === 0 &&
				estimateStateRetrievability(state, input.nowMs) >= 0.8
			)
				continue;
			candidates.push({
				workId: gapId(courseId, chapter.chapterId, nodeId),
				courseId,
				chapterId: chapter.chapterId,
				nodeId,
				kind: "knowledge-gap",
				title: node.name,
				reason: "Course evidence indicates an unresolved or weak concept.",
				rank: 2,
			});
		}
	}
	return candidates;
}

const WORK_REASONS = {
	"stage-goal": "Make progress toward a research checkpoint.",
	question: "Investigate an open research question.",
	inbox: "Evaluate and organize a research material.",
	topic: "Explore a development within an active research topic.",
} as const;
const WORK_RANK = { "stage-goal": 0, question: 1, inbox: 3, topic: 4 } as const;

/** Allocate optional research only after the current normal agenda and its
 * conditional continuation. No fixed-course activity or evidence is replaced. */
export function buildTodayResearchPlan(input: ResearchPlanInput): TodayResearchPlan | undefined {
	const active = input.state.courses.filter(
		(course) => course.lifecycle === "active" && courseLearningMode(course) === "evolving",
	);
	if (active.length === 0) return undefined;
	const profiles = new Map(input.profiles.map((profile) => [profile.courseId, profile]));
	const constraints = input.state.constraints.filter(
		(constraint) =>
			constraint.active &&
			(!constraint.startDate || input.date >= constraint.startDate.slice(0, 10)) &&
			(!constraint.endDate || input.date <= constraint.endDate.slice(0, 10)),
	);
	const fixedCourseIds = new Set(
		input.state.courses
			.filter((course) => courseLearningMode(course) === "fixed" && course.lifecycle === "active")
			.map((course) => course.courseId),
	);
	const riskCutoff = learningDateIso(input.nowMs + 14 * 86_400_000);
	// A past assessment cannot be rescued by reserving its future budget forever.
	// The ordinary queue still schedules its outstanding knowledge as usual.
	const deadlineRisk = input.state.milestones.some((milestone) => {
		if (!fixedCourseIds.has(milestone.courseId) || milestone.dueDate < input.date || milestone.dueDate > riskCutoff) return false;
		const forecast = input.forecasts.find((entry) => entry.milestoneId === milestone.milestoneId);
		return forecast ? !forecast.feasible : input.deadlineRisk;
	});
	let spare = Math.max(
		0,
		Math.floor(
			Math.min(input.remainingMinutes, input.generalMinutesLeft ?? Infinity) - input.continuation.totalMinutes,
		),
	);
	const items: ResearchRecommendation[] = [];
	const courses: ResearchCoursePlan[] = [];
	const measured = new Map(input.progressRows.map((row) => [row.chatId, row.minutes]));
	const pool: Array<{ candidate: Candidate; course: ResearchCoursePlan; lastDate: string }> = [];
	const remainingByCourse = new Map<string, number>();
	for (const course of active) {
		const profile = profiles.get(course.courseId);
		if (!profile) continue;
		const history = researchActivityHistory(input.chats, course.courseId);
		const today = history.filter((session) => session.date === input.date);
		const charged = new Set<string>();
		const used = today.reduce((sum, session) => {
			if (charged.has(session.chatId)) return sum;
			charged.add(session.chatId);
			return sum + (measured.get(session.chatId) ?? session.minutes);
		}, 0);
		const limitMinutes = researchLimitMinutes(profile);
		const plan: ResearchCoursePlan = {
			courseId: course.courseId,
			limitMinutes,
			usedMinutes: used,
			plannedMinutes: 0,
			status: "no-work",
		};
		courses.push(plan);
		if (limitMinutes === 0) {
			plan.status = "disabled";
			continue;
		}
		if (limitMinutes - used < MIN_ACTIVITY_MINUTES) {
			plan.status = "limit-reached";
			continue;
		}
		if (deadlineRisk) {
			plan.status = "deadline-risk";
			continue;
		}
		const ownConstraints = constraints.filter(
			(constraint) => !constraint.courseId || constraint.courseId === course.courseId,
		);
		if (ownConstraints.some((constraint) => constraint.kind === "blackout_dates" || constraint.kind === "freeze_new")) {
			plan.status = "constraints";
			continue;
		}
		const alreadyAllocated =
			[...input.items, ...input.continuation.items]
				.filter((item) => item.courseId === course.courseId)
				.reduce((sum, item) => sum + item.estimatedMinutes, 0) +
			input.progressRows.filter((row) => row.courseId === course.courseId).reduce((sum, row) => sum + row.minutes, 0);
		const courseCap = ownConstraints
			.filter((constraint) => constraint.kind === "course_cap" && typeof constraint.maxMinutesPerDay === "number")
			.reduce((cap, constraint) => Math.min(cap, constraint.maxMinutesPerDay!), Infinity);
		const available = Math.floor(Math.min(limitMinutes - used, courseCap - alreadyAllocated));
		if (available < MIN_ACTIVITY_MINUTES) {
			plan.status = "constraints";
			continue;
		}
		const excluded = new Set(
			history.filter((session) => session.date === input.date || !session.completed).map((session) => session.workId),
		);
		const covered = new Set(
			[...input.items, ...input.continuation.items]
				.filter((item) => item.courseId === course.courseId)
				.flatMap((item) => [
					item.nodeId,
					...("probeTargets" in item ? (item.probeTargets?.map((target) => target.id) ?? []) : []),
				])
				.map((id) => resolveTombstoneChain(id, input.tombstones)),
		);
		for (const chat of input.chats) {
			const ref = decodeActivityReference(chat.activityRef);
			if (chat.learningContext?.courseId === course.courseId && (ref?.date === input.date || !chat.completedAt))
				for (const id of chat.learningContext.targetNodeIds ?? [])
					covered.add(resolveTombstoneChain(id, input.tombstones));
		}
		const preparedSuggestions = new Set(
			(profile.feedback ?? []).flatMap((entry) => (entry.suggestionItemId ? [entry.suggestionItemId] : [])),
		);
		const candidates: Candidate[] = [
			...researchWorkCandidates(course, profile)
				.filter((candidate) => !preparedSuggestions.has(candidate.workId))
				.map((candidate) => ({
					...candidate,
					rank: WORK_RANK[candidate.kind],
					reason: WORK_REASONS[candidate.kind],
				})),
			...knowledgeGaps(input, profile, covered),
		];
		for (const candidate of candidates) {
			if (excluded.has(candidate.workId)) continue;
			const lastDate = history.find((session) => session.workId === candidate.workId)?.date ?? "";
			pool.push({ candidate, course: plan, lastDate });
		}
		if (pool.some((entry) => entry.course === plan)) {
			plan.status = "no-spare-time";
			remainingByCourse.set(course.courseId, available);
		}
	}
	pool.sort(
		(a, b) =>
			Number(b.candidate.targetDate !== undefined && b.candidate.targetDate <= input.date) -
				Number(a.candidate.targetDate !== undefined && a.candidate.targetDate <= input.date) ||
			a.lastDate.localeCompare(b.lastDate) ||
			a.candidate.rank - b.candidate.rank ||
			(a.candidate.targetDate ?? "9999").localeCompare(b.candidate.targetDate ?? "9999") ||
			a.candidate.workId.localeCompare(b.candidate.workId),
	);
	for (const { candidate, course } of pool) {
		const minutes = Math.min(spare, remainingByCourse.get(course.courseId) ?? 0, MAX_ACTIVITY_MINUTES);
		if (minutes < MIN_ACTIVITY_MINUTES) continue;
		const { rank: _rank, targetDate: _date, ...entry } = candidate;
		items.push({
			...entry,
			estimatedMinutes: minutes,
			activityRef: encodeActivityReference({
				date: input.date,
				courseId: course.courseId,
				itemId: `${RESEARCH_ACTIVITY_PREFIX}${candidate.workId}`,
			}),
		});
		course.status = "ready";
		course.plannedMinutes += minutes;
		remainingByCourse.set(course.courseId, (remainingByCourse.get(course.courseId) ?? 0) - minutes);
		spare -= minutes;
	}
	return { items, courses, totalMinutes: items.reduce((sum, item) => sum + item.estimatedMinutes, 0) };
}
