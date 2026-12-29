/**
 * Whole-course diagnostic and mixed cross-chapter practice service.
 *
 * Uses the existing practice-session system: each bounded batch, mixed
 * practice session and delayed-retest session is a real `kind:"practice"`
 * chat created through `createChatFromBody` with an explicit course/target
 * scope. The service never edits scheduler state or agent prompts and never
 * attributes one response to an entire batch: evidence coverage reads only
 * per-problem events whose event ids carry the batch chat id and whose node is
 * actually attributed by the practice settlement.
 */

import { randomBytes } from "node:crypto";
import type {
	ChatRecord,
	CourseScope,
	DerivedNodeState,
	EpistemicEvent,
	NaturalChapter,
	ScopedGraphNode,
	TombstoneEntry,
} from "../core/contracts.ts";
import type {
	ChatStore,
	CurriculumStore,
	EpistemicStore,
	GraphStore,
	HypergraphStore,
} from "../core/ports.ts";
import {
	buildDiagnosticEvidenceSummary,
	buildDiagnosticPlan,
	DIAGNOSTIC_MIXED_TARGET_LIMIT,
	filterDiagnosticEvidenceEvents,
	hasRealDiagnosticResponse,
	resolveExistingCourseNodeIds,
	selectChapterProbeTargets,
	selectMixedPracticeTargets,
	sortCourseChapters,
	type DiagnosticActionResponse,
	type DiagnosticBatchContext,
	type DiagnosticBatchOverview,
	type DiagnosticCourseOverview,
	type DiagnosticOverviewResponse,
	type DiagnosticSessionLaunch,
	type MixedPracticePlan,
} from "../core/diagnostic.ts";
import { courseScopedCrossEdges } from "../core/epistemic/course-scope.ts";
import { replayEpistemicState } from "../core/epistemic/replay.ts";
import { resolveTombstoneChain } from "../core/hypergraph/tombstones.ts";
import {
  CHAPTER_PROBE_GOAL,
  CHAPTER_PROBE_OPENING_PROMPT,
  chapterProbeGoal,
  chapterProbeOpeningPrompt,
  isValidBudgetMinutes,
} from "../core/learning-activity.ts";
import { createChatFromBody } from "./chat-creation.ts";
import { readHypergraphData } from "./course-scoped-state.ts";
import { stores } from "./stores.ts";
import type { DiagnosticStore, StoredCourseDiagnosticState, StoredDiagnosticBatch, StoredDiagnosticRun, StoredDiagnosticSession } from "../store/diagnostics.ts";

export interface DiagnosticServiceDeps {
	curriculumStore?: CurriculumStore;
	graphStore?: HypergraphStore | GraphStore;
	epistemicStore?: EpistemicStore;
	chatStore?: ChatStore;
	diagnosticStore?: DiagnosticStore;
	createChat?: typeof createChatFromBody;
	now?: () => number;
}

export interface GetDiagnosticOverviewOptions {
	courseId?: string;
	nowMs?: number;
}

export class DiagnosticServiceError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(message: string, status = 400, code = "bad_request") {
		super(message);
		this.name = "DiagnosticServiceError";
		this.status = status;
		this.code = code;
	}
}

interface ResolvedDeps {
	curriculumStore: CurriculumStore;
	graphStore: HypergraphStore | GraphStore;
	epistemicStore: EpistemicStore;
	chatStore: ChatStore;
	diagnosticStore: DiagnosticStore;
	createChat: typeof createChatFromBody;
	now: () => number;
}

function resolveDeps(deps: DiagnosticServiceDeps = {}): ResolvedDeps {
	return {
		curriculumStore: deps.curriculumStore ?? stores.curriculumStore,
		graphStore: deps.graphStore ?? stores.graphStore,
		epistemicStore: deps.epistemicStore ?? stores.epistemicStore,
		chatStore: deps.chatStore ?? stores.chatStore,
		diagnosticStore: deps.diagnosticStore ?? stores.diagnosticStore,
		createChat: deps.createChat ?? createChatFromBody,
		now: deps.now ?? (() => Date.now()),
	};
}

interface CourseContext {
	course: CourseScope;
	courseTitle: string;
	chapters: NaturalChapter[];
	nodes: ScopedGraphNode[];
	graphById: Map<string, ScopedGraphNode>;
	allowedNodeIds: Set<string>;
	tombstones: TombstoneEntry[];
	events: EpistemicEvent[];
	filteredEvents: EpistemicEvent[];
	states: Map<string, DerivedNodeState>;
	chats: ChatRecord[];
	allChatsForCourse: ChatRecord[];
	nowMs: number;
}

function listCourseChats(
	courseId: string,
	chatStore: ChatStore,
): ChatRecord[] {
	const summaries = chatStore
		.listChats()
		.filter((summary) => summary.learningContext?.courseId === courseId);
	const records: ChatRecord[] = [];
	for (const summary of summaries) {
		const record = chatStore.getChat(summary.id);
		if (record) records.push(record);
	}
	return records;
}

function loadCourseContext(
	courseId: string,
	deps: ResolvedDeps,
	nowMs: number,
): CourseContext {
	const state = deps.curriculumStore.readState();
	const course = state.courses.find((candidate) => candidate.courseId === courseId);
	if (!course) {
		throw new DiagnosticServiceError(`Course not found: ${courseId}`, 404, "course_not_found");
	}
	const chapters = sortCourseChapters(state.chapters, courseId);
	const graphData = readHypergraphData(deps.graphStore);
	const tombstones = graphData.tombstones;
	const nodes = graphData.nodes;
	const graphById = new Map<string, ScopedGraphNode>();
	for (const node of nodes) {
		const id = resolveTombstoneChain(node.id, tombstones);
		if (!graphById.has(id)) graphById.set(id, node.id === id ? node : { ...node, id });
	}
	const allowedNodeIds = resolveExistingCourseNodeIds({
		courseId,
		chapters,
		nodes,
		tombstones,
	});
	const rawEvents = deps.epistemicStore.readEvents();
	const filteredEvents = filterDiagnosticEvidenceEvents(rawEvents, {
		courseId,
		allowedNodeIds,
		tombstones,
	});
	const states = replayEpistemicState(
		filteredEvents,
		tombstones,
		courseScopedCrossEdges(graphData.crossEdges, allowedNodeIds, tombstones),
		nowMs,
		{courseId, allowedNodeIds},
	);
	const allChatsForCourse = listCourseChats(courseId, deps.chatStore);
	return {
		course,
		courseTitle: course.title?.trim() || course.courseId,
		chapters,
		nodes,
		graphById,
		allowedNodeIds,
		tombstones,
		events: rawEvents,
		filteredEvents,
		states,
		chats: allChatsForCourse,
		allChatsForCourse,
		nowMs,
	};
}

function chapterExistingNodeIds(
	chapter: NaturalChapter,
	allowedNodeIds: ReadonlySet<string>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): string[] {
	const out: string[] = [];
	for (const rawId of chapter.nodeIds) {
		const id = resolveTombstoneChain(rawId, tombstones);
		if (allowedNodeIds.has(id) && !out.includes(id)) out.push(id);
	}
	return out;
}

function makeChatBody(input: {
	title: string;
	courseId: string;
	chapterId?: string;
	goal: string;
	targetNodeIds: string[];
	ctx: CourseContext;
	budgetMinutes?: number;
}): Record<string, unknown> {
	const propositions = input.targetNodeIds
		.map((id) => input.ctx.graphById.get(id))
		.filter((node): node is ScopedGraphNode => node !== undefined)
		.map((node) => ({
			id: node.id,
			name: node.name,
			statement: node.statement,
		}));
	return {
		title: input.title,
		kind: "practice" as const,
		learningContext: {
			courseId: input.courseId,
			...(input.chapterId ? { chapterId: input.chapterId } : {}),
			goal: input.goal,
			...(input.budgetMinutes !== undefined
				? { budgetMinutes: input.budgetMinutes }
				: {}),
		},
		...(propositions.length > 0 ? { graphContext: { propositions } } : {}),
	};
}

async function createPracticeChat(
	input: Parameters<typeof makeChatBody>[0],
	deps: ResolvedDeps,
): Promise<DiagnosticSessionLaunch> {
	const result = await deps.createChat(makeChatBody(input));
	if (result.status !== 200) {
		const message =
			typeof result.body.error === "string"
				? result.body.error
				: "Could not create the diagnostic session";
		throw new DiagnosticServiceError(
			message,
			result.status >= 400 ? result.status : 500,
			typeof result.body.code === "string" ? result.body.code : "session_creation_failed",
		);
	}
	const chatId = typeof result.body.id === "string" ? result.body.id : "";
	if (!chatId) {
		throw new DiagnosticServiceError(
			"Could not create the diagnostic session",
			500,
			"session_creation_failed",
		);
	}
	const title =
		typeof result.body.title === "string"
			? result.body.title
			: input.title;
	return { chatId, title, openingPrompt: openingPromptForChat(input, result.body.id as string, deps) };
}

function openingPromptForBatch(
	courseTitle: string,
	batch: Pick<StoredDiagnosticBatch, "index" | "nodeIds" | "outlineOnlyChapterIds">,
	ctx: CourseContext,
): string {
	if (batch.outlineOnlyChapterIds.length > 0) {
		const chapter = ctx.chapters.find(
			(candidate) => candidate.chapterId === batch.outlineOnlyChapterIds[0],
		);
		const label = chapter?.title?.trim() || batch.outlineOnlyChapterIds[0] || courseTitle;
		const topics = chapter?.keyPoints?.filter(Boolean).join(" · ");
		return (
			`Start this outline-only diagnostic batch for "${label}" now. ` +
			(topics ? `Chapter topics: ${topics}. ` : "") +
			"Pose one problem at a time from the chapter outline in context. " +
			"Do not invent graph targets, and do not announce a target or method. " +
			"Choose the demand method yourself. Pose the first problem now."
		);
	}
	return (
		`Start diagnostic batch ${batch.index + 1} now. Pose one problem at a time on the propositions in context. ` +
		"Target each problem only to the proposition(s) it actually exercises — never to the whole batch. " +
		"Choose the demand method yourself and do not announce the method or target. " +
		"Skip meta commentary about being tested and pose the first problem now."
	);
}

function openingPromptForMixed(courseTitle: string): string {
	return (
		`Start mixed cross-chapter practice for "${courseTitle}" now. ` +
		"Interleave the chapters represented by the propositions in context. Pose one problem at a time. " +
		"Choose each demand's method yourself and do not announce the method or target; " +
		"target each problem only to the proposition(s) it actually exercises. " +
		"Do not ask me to choose a chapter or method — pose the first problem now."
	);
}

function openingPromptForDelayedRetest(courseTitle: string): string {
	return (
		`Start this delayed error retest for "${courseTitle}" now. ` +
		"Pose one problem at a time on a fresh surface for the propositions in context. " +
		"Choose the method yourself and do not announce the method or target; " +
		"target each problem only to the proposition(s) it actually exercises. " +
		"Pose the first problem now."
	);
}

function promptForExistingBatch(batch: StoredDiagnosticBatch, ctx: CourseContext): string {
	return openingPromptForBatch(ctx.courseTitle, batch, ctx);
}

function chatHasConversation(chat: ChatRecord | null): boolean {
	if (!chat) return false;
	return chat.messages.some(
		(message) => message.role === "user" || message.role === "assistant",
	);
}

function openingPromptForChat(
	input: { title: string; courseId: string; chapterId?: string; goal: string; targetNodeIds: string[]; ctx: CourseContext; budgetMinutes?: number },
	chatId: string,
	deps: ResolvedDeps,
): string | undefined {
	const record = deps.chatStore.getChat(chatId);
	if (chatHasConversation(record)) return undefined;
	const title = input.title;
	if (title.startsWith("Chapter probe")) return chapterProbeOpeningPrompt(input.budgetMinutes);
	if (title.startsWith("Mixed practice")) return openingPromptForMixed(input.ctx.courseTitle);
	if (title.startsWith("Delayed error retest")) return openingPromptForDelayedRetest(input.ctx.courseTitle);
	if (input.targetNodeIds.length > 0) {
		return openingPromptForBatch(input.ctx.courseTitle, { index: 0, nodeIds: input.targetNodeIds, outlineOnlyChapterIds: [] }, input.ctx);
	}
	const outlineChapterId = input.chapterId;
	if (outlineChapterId) {
		return openingPromptForBatch(input.ctx.courseTitle, { index: 0, nodeIds: [], outlineOnlyChapterIds: [outlineChapterId] }, input.ctx);
	}
	return openingPromptForMixed(input.ctx.courseTitle);
}

function existingSessionPayload(
	chatId: string,
	fallbackTitle: string,
	openingPrompt: string | undefined,
	deps: ResolvedDeps,
): DiagnosticSessionLaunch | undefined {
	const record = deps.chatStore.getChat(chatId);
	if (!record) return undefined;
	const title = record.title?.trim() || fallbackTitle;
	return {
		chatId,
		title,
		...(chatHasConversation(record) ? {} : openingPrompt ? { openingPrompt } : {}),
	};
}

function batchLabel(batch: Pick<StoredDiagnosticBatch, "index" | "nodeIds" | "outlineOnlyChapterIds">, ctx: CourseContext): string {
	if (batch.outlineOnlyChapterIds.length > 0) {
		const chapter = ctx.chapters.find(
			(candidate) => candidate.chapterId === batch.outlineOnlyChapterIds[0],
		);
		return chapter?.title?.trim() || batch.outlineOnlyChapterIds[0] || ctx.courseTitle;
	}
	const chapterIds = new Set<string>();
	for (const chapter of ctx.chapters) {
		const nodeIds = new Set(chapterExistingNodeIds(chapter, ctx.allowedNodeIds, ctx.tombstones));
		if (batch.nodeIds.some((id) => nodeIds.has(id))) chapterIds.add(chapter.chapterId);
	}
	const titles = [...chapterIds]
		.map((id) => ctx.chapters.find((chapter) => chapter.chapterId === id)?.title)
		.filter((title): title is string => Boolean(title && title.trim()));
	if (titles.length === 0) return ctx.courseTitle;
	if (titles.length === 1) return titles[0]!;
	return `${titles[0]!} + ${titles.length - 1} more`;
}

async function launchBatchSession(
	run: StoredDiagnosticRun,
	batch: StoredDiagnosticBatch,
	ctx: CourseContext,
	deps: ResolvedDeps,
): Promise<DiagnosticSessionLaunch> {
	const label = batchLabel(batch, ctx);
	const title = `Diagnostic · ${label} · Batch ${batch.index + 1}`;
	const singleChapter = batch.chapterIds.length === 1 ? batch.chapterIds[0] : undefined;
	const goal = `Whole-course diagnostic: ${ctx.courseTitle} — batch ${batch.index + 1}`;
	const created = await createPracticeChat(
		{
			title,
			courseId: ctx.course.courseId,
			...(singleChapter ? { chapterId: singleChapter } : {}),
			goal,
			targetNodeIds: batch.nodeIds,
			ctx,
		},
		deps,
	);
	const nowIso = new Date(ctx.nowMs).toISOString();
	batch.chatId = created.chatId;
	batch.status = "in_progress";
	batch.startedAt = nowIso;
	run.updatedAt = nowIso;
	return { ...created, openingPrompt: openingPromptForBatch(ctx.courseTitle, batch, ctx) };
}

function publicSessionOverview(
	session: StoredDiagnosticSession | undefined,
	deps: ResolvedDeps,
	options?: { hideCompleted?: boolean; events?: ReadonlyArray<EpistemicEvent>; tombstones?: ReadonlyArray<TombstoneEntry> },
): DiagnosticCourseOverview["mixed"] {
	if (!session) return null;
	const record = deps.chatStore.getChat(session.chatId);
	if (!record) return null;
	if (options?.hideCompleted && record.completedAt) {
		const createdMs = Date.parse(session.createdAt);
		const tombstones = options.tombstones ?? [];
		const events = options.events ?? [];
		const allCovered =
			session.nodeIds.length > 0 &&
			session.nodeIds.every((rawId) => {
				const targetId = resolveTombstoneChain(rawId, tombstones);
				return events.some((ev) => {
					if (ev.sourceKind === "section_summary") return false;
					if (resolveTombstoneChain(ev.nodeId, tombstones) !== targetId) return false;
					const evMs = Date.parse(ev.timestamp);
					return Number.isFinite(createdMs) && Number.isFinite(evMs) ? evMs >= createdMs : true;
				});
			});
		if (allCovered) return null;
	}
	return {
		chatId: session.chatId,
		createdAt: session.createdAt,
		nodeIds: [...session.nodeIds],
		chapterIds: [...session.chapterIds],
	};
}

function buildRunOverview(
	run: StoredDiagnosticRun,
	ctx: CourseContext,
): DiagnosticCourseOverview["run"] {
	const assessedNodeIds = new Set<string>();
	let outlineChapterCount = 0;
	let assessedOutlineChapterCount = 0;
	const batches: DiagnosticBatchOverview[] = run.batches.map((batch) => {
		const assessedForBatch = new Set<string>();
		if (batch.chatId) {
			const prefix = `${batch.chatId}:`;
			const batchNodeIds = new Set(batch.nodeIds);
			for (const event of ctx.filteredEvents) {
				if (!event.eventId.startsWith(prefix)) continue;
				const nodeId = resolveTombstoneChain(event.nodeId, ctx.tombstones);
				if (!batchNodeIds.has(nodeId)) continue;
				assessedForBatch.add(nodeId);
				assessedNodeIds.add(nodeId);
			}
		}
		let outlineAssessed = false;
		if (batch.outlineOnlyChapterIds.length > 0) {
			outlineChapterCount += batch.outlineOnlyChapterIds.length;
			const chat = batch.chatId
				? ctx.chats.find((candidate) => candidate.id === batch.chatId)
				: undefined;
			outlineAssessed = Boolean(chat && hasRealDiagnosticResponse(chat));
			if (outlineAssessed) {
				assessedOutlineChapterCount += batch.outlineOnlyChapterIds.length;
			}
		}
		return {
			batchId: batch.batchId,
			index: batch.index,
			chapterIds: [...batch.chapterIds],
			nodeIds: [...batch.nodeIds],
			outlineOnlyChapterIds: [...batch.outlineOnlyChapterIds],
			status: batch.status,
			...(batch.chatId ? { chatId: batch.chatId } : {}),
			...(batch.startedAt ? { startedAt: batch.startedAt } : {}),
			...(batch.completedAt ? { completedAt: batch.completedAt } : {}),
			assessedNodeIds: [...assessedForBatch],
			assessedNodeCount: assessedForBatch.size,
			outlineAssessed,
		};
	});
	const plannedNodeIds = new Set<string>();
	for (const batch of run.batches) {
		for (const id of batch.nodeIds) plannedNodeIds.add(id);
	}
	const assessedPlanned = [...plannedNodeIds].filter((id) => assessedNodeIds.has(id)).length;
	const currentBatchIndex =
		run.status === "active" &&
		run.currentBatchIndex >= 0 &&
		run.currentBatchIndex < run.batches.length
			? run.currentBatchIndex
			: null;
	return {
		runId: run.runId,
		createdAt: run.createdAt,
		updatedAt: run.updatedAt,
		status: run.status,
		batchSize: run.batchSize,
		currentBatchIndex,
		totalBatches: run.batches.length,
		completedBatches: run.batches.filter((batch) => batch.status === "completed").length,
		plannedNodeCount: plannedNodeIds.size,
		plannedChapterCount: run.plannedChapterIds.length,
		assessedPlannedNodeCount: assessedPlanned,
		outlineChapterCount,
		assessedOutlineChapterCount,
		skippedNodeIds: [...run.skippedNodeIds],
		batches,
	};
}

function buildCourseOverview(
	course: CourseScope,
	deps: ResolvedDeps,
	nowMs: number,
): DiagnosticCourseOverview {
	const ctx = loadCourseContext(course.courseId, deps, nowMs);
	const storeState = deps.diagnosticStore.read();
	const courseState = storeState.courses[course.courseId];
	const runs = courseState?.runs ?? [];
	const activeRun = courseState?.activeRunId
		? runs.find(
				(run) => run.runId === courseState.activeRunId && run.status === "active",
			)
		: undefined;
	const latestRun = activeRun ?? runs[runs.length - 1];
	const evidence = buildDiagnosticEvidenceSummary({
		courseId: course.courseId,
		chapters: ctx.chapters,
		nodes: ctx.nodes,
		events: ctx.events,
		chats: ctx.allChatsForCourse,
		tombstones: ctx.tombstones,
		skippedNodeIds: latestRun?.skippedNodeIds ?? [],
		nowMs,
	});

	const chapters = ctx.chapters.map((chapter) => {
		const nodeCount = chapterExistingNodeIds(
			chapter,
			ctx.allowedNodeIds,
			ctx.tombstones,
		).length;
		return {
			chapterId: chapter.chapterId,
			title: chapter.title,
			order: chapter.order,
			materializationStatus: chapter.materializationStatus,
			nodeCount,
			skeleton: chapter.materializationStatus === "skeleton" || nodeCount === 0,
			completed: Boolean(chapter.completedAt && chapter.completedAt.trim()),
		};
	});

	return {
		courseId: course.courseId,
		courseTitle: ctx.courseTitle,
		...(course.goal ? { goal: course.goal } : {}),
		lifecycle: course.lifecycle,
		chapters,
		run: latestRun ? buildRunOverview(latestRun, ctx) : null,
		mixed: publicSessionOverview(courseState?.mixedSession, deps),
		delayedRetest: publicSessionOverview(courseState?.delayedRetestSession, deps, {
			hideCompleted: true,
			events: ctx.events,
			tombstones: ctx.tombstones,
		}),
		delayedRetestEntries: evidence.delayedRetestEntries,
		stats: evidence.stats,
		hasNodes: evidence.allNodeIds.length > 0,
	};
}

function selectCourse(
	courses: ReadonlyArray<CourseScope>,
	requestedCourseId?: string,
): CourseScope | undefined {
	if (requestedCourseId) {
		const course = courses.find((candidate) => candidate.courseId === requestedCourseId);
		if (!course) {
			throw new DiagnosticServiceError(
				`Course not found: ${requestedCourseId}`,
				404,
				"course_not_found",
			);
		}
		return course;
	}
	return (
		courses.find((candidate) => candidate.lifecycle === "active") ?? courses[0]
	);
}

/**
 * Resolve the active diagnostic batch context for a practice chat. Scans
 * course state for an active run whose CURRENT batch owns `chatId`; returns
 * null for non-current, completed, or unrelated chats.
 */
export function getDiagnosticBatchContextForChat(
	chatId: string,
	deps: DiagnosticServiceDeps = {},
): DiagnosticBatchContext | null {
	if (!chatId) return null;
	const diagnosticStore = deps.diagnosticStore ?? stores.diagnosticStore;
	const curriculumStore = deps.curriculumStore ?? stores.curriculumStore;
	const storeState = diagnosticStore.read();
	for (const [courseId, courseState] of Object.entries(storeState.courses)) {
		if (!courseState.activeRunId) continue;
		const run = courseState.runs.find(
			(candidate) =>
				candidate.runId === courseState.activeRunId && candidate.status === "active",
		);
		if (!run) continue;
		const batch = run.batches[run.currentBatchIndex];
		if (!batch || batch.chatId !== chatId) continue;
		const curriculum = curriculumStore.readState();
		const course = curriculum.courses.find((candidate) => candidate.courseId === courseId);
		return {
			courseId,
			courseTitle: course?.title?.trim() || courseId,
			runId: run.runId,
			batchIndex: run.currentBatchIndex,
			totalBatches: run.batches.length,
			isLastBatch: run.currentBatchIndex === run.batches.length - 1,
		};
	}
	return null;
}

export function getDiagnosticOverview(
	options: GetDiagnosticOverviewOptions = {},
	deps: DiagnosticServiceDeps = {},
): DiagnosticOverviewResponse {
	const resolved = resolveDeps(deps);
	const nowMs = options.nowMs ?? resolved.now();
	const state = resolved.curriculumStore.readState();
	const selected = selectCourse(state.courses, options.courseId?.trim() || undefined);
	const courses = state.courses.map((course) => ({
		courseId: course.courseId,
		title: course.title?.trim() || course.courseId,
		lifecycle: course.lifecycle,
	}));
	return {
		courses,
		...(selected ? { selectedCourseId: selected.courseId } : {}),
		overview: selected ? buildCourseOverview(selected, resolved, nowMs) : null,
	};
}

function ensureCourseState(
	state: ReturnType<DiagnosticStore["read"]>,
	courseId: string,
): StoredCourseDiagnosticState {
	return (state.courses[courseId] ??= { runs: [] });
}

function makeRunId(nowMs: number): string {
	return `diag_${nowMs.toString(36)}_${randomBytes(4).toString("hex")}`;
}


function toStoredBatch(
	batch: ReturnType<typeof buildDiagnosticPlan>["batches"][number],
): StoredDiagnosticBatch {
	return {
		batchId: batch.batchId,
		index: batch.index,
		chapterIds: [...batch.chapterIds],
		nodeIds: [...batch.nodeIds],
		outlineOnlyChapterIds: [...batch.outlineOnlyChapterIds],
		hiddenMethods: { ...batch.hiddenMethods },
		status: "pending",
	};
}

function requireCourseId(raw: unknown): string {
	if (typeof raw !== "string" || !raw.trim()) {
		throw new DiagnosticServiceError(
			"courseId is required",
			400,
			"missing_course_id",
		);
	}
	return raw.trim();
}

export interface DiagnosticActionRequest {
	action?: unknown;
	courseId?: unknown;
	chapterId?: unknown;
	budgetMinutes?: unknown;
}

function parseChapterProbeBudgetMinutes(raw: unknown): number | undefined {
	if (raw === undefined) return undefined;
	if (!isValidBudgetMinutes(raw)) {
		throw new DiagnosticServiceError(
			"budgetMinutes must be an integer from 1 through 1440",
			400,
			"invalid_budget_minutes",
		);
	}
	return raw;
}

export async function runDiagnosticAction(
	request: DiagnosticActionRequest,
	deps: DiagnosticServiceDeps = {},
): Promise<DiagnosticActionResponse> {
	const resolved = resolveDeps(deps);
	const action = typeof request.action === "string" ? request.action : "";
	const courseId = requireCourseId(request.courseId);
	const nowMs = resolved.now();

	if (action === "start") {
		const ctx = loadCourseContext(courseId, resolved, nowMs);
		const storeState = resolved.diagnosticStore.read();
		const courseState = ensureCourseState(storeState, courseId);
		const active = courseState.activeRunId
			? courseState.runs.find(
					(run) => run.runId === courseState.activeRunId && run.status === "active",
				)
			: undefined;

		if (active) {
			const batch = active.batches[active.currentBatchIndex];
			if (batch) {
				let session: DiagnosticSessionLaunch | undefined;
				if (batch.chatId) {
					session = existingSessionPayload(
						batch.chatId,
						`Diagnostic · ${ctx.courseTitle} · Batch ${batch.index + 1}`,
						promptForExistingBatch(batch, ctx),
						resolved,
					);
				}
				if (!session) {
					session = await launchBatchSession(active, batch, ctx, resolved);
					resolved.diagnosticStore.write(storeState);
				}
				return {
					ok: true,
					action,
					overview: buildCourseOverview(ctx.course, resolved, nowMs),
					session,
				};
			}
		}

		const plan = buildDiagnosticPlan({
			courseId,
			chapters: ctx.chapters,
			nodes: ctx.nodes,
			states: ctx.states,
			tombstones: ctx.tombstones,
		});
		const nowIso = new Date(nowMs).toISOString();
		const run: StoredDiagnosticRun = {
			runId: makeRunId(nowMs),
			courseId,
			createdAt: nowIso,
			updatedAt: nowIso,
			batchSize: plan.batchSize,
			status: plan.batches.length === 0 ? "completed" : "active",
			batches: plan.batches.map(toStoredBatch),
			currentBatchIndex: 0,
			skippedNodeIds: plan.skippedNodeIds,
			plannedNodeIds: plan.plannedNodeIds,
			plannedChapterIds: plan.plannedChapterIds,
		};
		let session: DiagnosticSessionLaunch | undefined;
		const firstBatch = run.batches[0];
		if (firstBatch) {
			const created = await createPracticeChat(
				{
					title: `Diagnostic · ${batchLabel(firstBatch, ctx)} · Batch 1`,
					courseId,
					...(firstBatch.chapterIds.length === 1
						? { chapterId: firstBatch.chapterIds[0] }
						: {}),
					goal: `Whole-course diagnostic: ${ctx.courseTitle} — batch 1`,
					targetNodeIds: firstBatch.nodeIds,
					ctx,
				},
				resolved,
			);
			firstBatch.chatId = created.chatId;
			firstBatch.status = "in_progress";
			firstBatch.startedAt = nowIso;
			session = { ...created, openingPrompt: openingPromptForBatch(ctx.courseTitle, firstBatch, ctx) };
		}
		courseState.runs = [...courseState.runs.slice(-9), run];
		courseState.activeRunId = run.status === "active" ? run.runId : undefined;
		resolved.diagnosticStore.write(storeState);
		return {
			ok: true,
			action,
			overview: buildCourseOverview(ctx.course, resolved, nowMs),
			...(session ? { session } : {}),
			...(plan.batches.length === 0
				? { message: "All course concepts are already known; no diagnostic practice was scheduled." }
				: {}),
		};
	}

	if (action === "advance") {
		const ctx = loadCourseContext(courseId, resolved, nowMs);
		const storeState = resolved.diagnosticStore.read();
		const courseState = ensureCourseState(storeState, courseId);
		const active = courseState.activeRunId
			? courseState.runs.find(
					(run) => run.runId === courseState.activeRunId && run.status === "active",
				)
			: undefined;
		if (!active) {
			throw new DiagnosticServiceError(
				"No active diagnostic run for this course",
				409,
				"no_active_run",
			);
		}
		const nowIso = new Date(nowMs).toISOString();
		const current = active.batches[active.currentBatchIndex];
		if (current && current.status !== "completed") {
			current.status = "completed";
			current.completedAt = nowIso;
		}
		let nextIndex = -1;
		for (let i = active.currentBatchIndex + 1; i < active.batches.length; i++) {
			const candidate = active.batches[i]!;
			if (candidate.status !== "completed" && candidate.status !== "skipped") {
				nextIndex = i;
				break;
			}
		}
		if (nextIndex === -1) {
			active.status = "completed";
			active.currentBatchIndex = active.batches.length;
			active.updatedAt = nowIso;
			courseState.activeRunId = undefined;
			resolved.diagnosticStore.write(storeState);
			return {
				ok: true,
				action,
				overview: buildCourseOverview(ctx.course, resolved, nowMs),
				message: "Diagnostic complete.",
			};
		}
		const nextBatch = active.batches[nextIndex]!;
		let session: DiagnosticSessionLaunch | undefined;
		if (nextBatch.chatId) {
			const chapterIds = new Set(nextBatch.chapterIds);
			const label =
				nextBatch.outlineOnlyChapterIds.length > 0
					? ctx.chapters.find(
							(chapter) => chapter.chapterId === nextBatch.outlineOnlyChapterIds[0],
						)?.title ?? ctx.courseTitle
					: [...chapterIds]
							.map((id) => ctx.chapters.find((chapter) => chapter.chapterId === id)?.title)
							.filter(Boolean)
							.join(" · ") || ctx.courseTitle;
			session = existingSessionPayload(
				nextBatch.chatId,
				`Diagnostic · ${label} · Batch ${nextBatch.index + 1}`,
				promptForExistingBatch(nextBatch, ctx),
				resolved,
			);
		}
		if (!session) {
			session = await launchBatchSession(active, nextBatch, ctx, resolved);
		}
		active.currentBatchIndex = nextIndex;
		active.updatedAt = nowIso;
		resolved.diagnosticStore.write(storeState);
		return {
			ok: true,
			action,
			overview: buildCourseOverview(ctx.course, resolved, nowMs),
			session,
		};
	}

	if (action === "start_chapter_probe") {
		const budgetMinutes = parseChapterProbeBudgetMinutes(request.budgetMinutes);
		const chapterId =
			typeof request.chapterId === "string" ? request.chapterId.trim() : "";
		if (!chapterId) {
			throw new DiagnosticServiceError(
				"chapterId is required",
				400,
				"missing_chapter_id",
			);
		}
		const ctx = loadCourseContext(courseId, resolved, nowMs);
		const chapter = ctx.chapters.find(
			(candidate) => candidate.chapterId === chapterId,
		);
		if (!chapter) {
			throw new DiagnosticServiceError(
				`Chapter not found in ${courseId}: ${chapterId}`,
				404,
				"chapter_not_found",
			);
		}
		const chapterNodes = chapterExistingNodeIds(
			chapter,
			ctx.allowedNodeIds,
			ctx.tombstones,
		);
		const targetIds = selectChapterProbeTargets({
			chapter,
			nodes: ctx.nodes,
			states: ctx.states,
			tombstones: ctx.tombstones,
		}).filter((id) => chapterNodes.includes(id));
		if (targetIds.length === 0) {
			return {
				ok: true,
				action,
				overview: buildCourseOverview(ctx.course, resolved, nowMs),
				message:
					chapterNodes.length === 0
						? `Chapter "${chapter.title?.trim() || chapter.chapterId}" has no concepts available for a probe yet.`
						: `No chapter gaps are waiting for a probe in "${chapter.title?.trim() || chapter.chapterId}".`,
			};
		}
		const label = chapter.title?.trim() || chapter.chapterId;
		const title = `Chapter probe · ${label}`;
		const goal =
			budgetMinutes !== undefined
				? chapterProbeGoal(budgetMinutes)
				: CHAPTER_PROBE_GOAL;
		const openingPrompt =
			budgetMinutes !== undefined
				? chapterProbeOpeningPrompt(budgetMinutes)
				: CHAPTER_PROBE_OPENING_PROMPT;
		const created = await createPracticeChat(
			{
				title,
				courseId,
				chapterId,
				goal,
				targetNodeIds: targetIds,
				ctx,
				...(budgetMinutes !== undefined ? { budgetMinutes } : {}),
			},
			resolved,
		);
		return {
			ok: true,
			action,
			overview: buildCourseOverview(ctx.course, resolved, nowMs),
			session: {
				...created,
				openingPrompt,
			},
		};
	}

	if (action === "start_mixed") {
		const ctx = loadCourseContext(courseId, resolved, nowMs);
		const plan: MixedPracticePlan = selectMixedPracticeTargets({
			courseId,
			chapters: ctx.chapters,
			nodes: ctx.nodes,
			states: ctx.states,
			tombstones: ctx.tombstones,
		});
		if (plan.targets.length === 0) {
			throw new DiagnosticServiceError(
				"This course has no concepts available for mixed practice",
				400,
				"no_course_nodes",
			);
		}
		const targetIds = plan.targets.map((target) => target.nodeId);
		const title = `Mixed practice · ${ctx.courseTitle}`;
		const created = await createPracticeChat(
			{
				title,
				courseId,
				goal: `Mixed cross-chapter practice: ${ctx.courseTitle}`,
				targetNodeIds: targetIds,
				ctx,
			},
			resolved,
		);
		const storeState = resolved.diagnosticStore.read();
		const courseState = ensureCourseState(storeState, courseId);
		courseState.mixedSession = {
			chatId: created.chatId,
			createdAt: new Date(nowMs).toISOString(),
			nodeIds: targetIds,
			chapterIds: plan.chapterIds,
			hiddenMethods: { ...plan.hiddenMethods },
		};
		resolved.diagnosticStore.write(storeState);
		return {
			ok: true,
			action,
			overview: buildCourseOverview(ctx.course, resolved, nowMs),
			session: { ...created, openingPrompt: openingPromptForMixed(ctx.courseTitle) },
		};
	}

	if (action === "start_delayed_retest") {
		const ctx = loadCourseContext(courseId, resolved, nowMs);
		const storeState = resolved.diagnosticStore.read();
		const existingCourseState = storeState.courses[courseId];
		const activeRun = existingCourseState?.activeRunId
			? existingCourseState.runs.find(
					(run) =>
						run.runId === existingCourseState.activeRunId && run.status === "active",
				)
			: undefined;
		const latestRun = activeRun ?? existingCourseState?.runs[existingCourseState.runs.length - 1];
		const evidence = buildDiagnosticEvidenceSummary({
			courseId,
			chapters: ctx.chapters,
			nodes: ctx.nodes,
			events: ctx.events,
			chats: ctx.allChatsForCourse,
			tombstones: ctx.tombstones,
			skippedNodeIds: latestRun?.skippedNodeIds ?? [],
			nowMs,
		});
		const targetIds = [
			...new Set(
				evidence.delayedRetestEntries
					.map((entry) => entry.nodeId)
					.slice(0, DIAGNOSTIC_MIXED_TARGET_LIMIT),
			),
		];
		if (targetIds.length === 0) {
			return {
				ok: true,
				action,
				overview: buildCourseOverview(ctx.course, resolved, nowMs),
				message: "No delayed high-confidence errors are waiting for retest.",
			};
		}
		const chapterByNode = new Map<string, string>();
		for (const chapter of ctx.chapters) {
			for (const id of chapterExistingNodeIds(
				chapter,
				ctx.allowedNodeIds,
				ctx.tombstones,
			)) {
				if (!chapterByNode.has(id)) chapterByNode.set(id, chapter.chapterId);
			}
		}
		const chapterIds = [
			...new Set(
				targetIds
					.map((id) => chapterByNode.get(id))
					.filter((id): id is string => Boolean(id)),
			),
		];
		const title = `Delayed error retest · ${ctx.courseTitle}`;
		const created = await createPracticeChat(
			{
				title,
				courseId,
				goal: `Delayed high-confidence error retest: ${ctx.courseTitle}`,
				targetNodeIds: targetIds,
				ctx,
			},
			resolved,
		);
		const courseState = ensureCourseState(storeState, courseId);
		const hiddenMethods: StoredDiagnosticSession["hiddenMethods"] = {};
		for (const [index, nodeId] of targetIds.entries()) {
			hiddenMethods[nodeId] = ["recall", "discrimination", "composition"][index % 3] as
				| "recall"
				| "discrimination"
				| "composition";
		}
		courseState.delayedRetestSession = {
			chatId: created.chatId,
			createdAt: new Date(nowMs).toISOString(),
			nodeIds: targetIds,
			chapterIds,
			hiddenMethods,
		};
		resolved.diagnosticStore.write(storeState);
		return {
			ok: true,
			action,
			overview: buildCourseOverview(ctx.course, resolved, nowMs),
			session: {
				...created,
				openingPrompt: openingPromptForDelayedRetest(ctx.courseTitle),
			},
		};
	}

	throw new DiagnosticServiceError(
		`Unknown diagnostic action: ${action || "(missing)"}`,
		400,
		"invalid_action",
	);
}
