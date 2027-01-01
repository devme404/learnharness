import {
	deriveChapterProgress,
	formatOutlineImprovementContext,
	OUTLINE_HISTORY_LIMIT,
	OUTLINE_MATERIAL_LIMIT,
	resolveTombstoneChain,
	sessionMarkdown,
	type MaterialKind,
	type OutlineImprovementContext,
	type OutlineImprovementRequest,
} from "../core/index.ts";
import { readMaterial, MaterialError } from "./course-materials.ts";
import { curriculumBaselineDigest } from "./curriculum-service.ts";
import { buildCourseScopedStates, readHypergraphData } from "./course-scoped-state.ts";
import { stores, withLedgerWriteLock } from "./stores.ts";

const MATERIAL_KINDS = new Set<MaterialKind>(["course_file", "mineru", "insight", "local_file"]);

export class OutlineImprovementError extends Error {
	constructor(message: string, readonly status = 400) { super(message); }
}

function parseContextRequest(raw: unknown): OutlineImprovementRequest {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new OutlineImprovementError("Expected a course and improvement intent.");
	const input = raw as Record<string, unknown>;
	if (typeof input.courseId !== "string" || !input.courseId.trim() || typeof input.baseline !== "string" || !input.baseline || typeof input.intent !== "string" || !input.intent.trim()) {
		throw new OutlineImprovementError("A course, outline baseline, and improvement intent are required.");
	}
	const materials: NonNullable<OutlineImprovementRequest["materials"]> = [];
	if (input.materials !== undefined) {
		if (!Array.isArray(input.materials) || input.materials.length > OUTLINE_MATERIAL_LIMIT) throw new OutlineImprovementError(`Select at most ${OUTLINE_MATERIAL_LIMIT} materials.`);
		for (const rawMaterial of input.materials) {
			if (!rawMaterial || typeof rawMaterial !== "object" || !MATERIAL_KINDS.has(rawMaterial.kind) || typeof rawMaterial.sourceId !== "string" || !rawMaterial.sourceId) throw new OutlineImprovementError("Invalid material selection.");
			const { kind, sourceId } = rawMaterial as { kind: MaterialKind; sourceId: string };
			if (!materials.some((entry) => entry.kind === kind && entry.sourceId === sourceId)) materials.push({ kind, sourceId });
		}
	}
	const sessionIds = input.sessionIds ?? [];
	if (!Array.isArray(sessionIds) || sessionIds.length > OUTLINE_HISTORY_LIMIT || sessionIds.some((id) => typeof id !== "string" || !id.trim())) throw new OutlineImprovementError(`Select at most ${OUTLINE_HISTORY_LIMIT} valid recent sessions.`);
	return { courseId: input.courseId.trim(), baseline: input.baseline, intent: input.intent.trim(), materials, sessionIds: [...new Set(sessionIds as string[])] };
}

export interface OutlineImprovementDeps {
	readMaterial?: typeof readMaterial;
	readChat?: typeof stores.chatStore.getChat;
}

/** Read only the named course and optional explicitly selected sources. This
 * reusable context builder never calls a model or changes the curriculum. */
export async function buildOutlineImprovementContext(raw: unknown, deps: OutlineImprovementDeps = {}): Promise<OutlineImprovementContext> {
	const input = parseContextRequest(raw);
	const snapshot = await withLedgerWriteLock(() => {
		const state = stores.curriculumStore.readState();
		const course = state.courses.find((entry) => entry.courseId === input.courseId);
		if (!course) throw new OutlineImprovementError("Course not found.", 404);
		if (curriculumBaselineDigest(state, course.courseId) !== input.baseline) throw new OutlineImprovementError("The outline changed. Reopen Revise outline to review the new version.", 409);
		const chapters = state.chapters.filter((chapter) => chapter.courseId === course.courseId).sort((a, b) => a.order - b.order);
		const { nodes, crossEdges, tombstones } = readHypergraphData(stores.graphStore);
		const states = buildCourseScopedStates(nodes, state.chapters, [course], stores.epistemicStore.readEvents(), tombstones, crossEdges, Date.now())[course.courseId];
		const progress = Object.fromEntries(chapters.map((chapter) => [chapter.chapterId, deriveChapterProgress({ chapter, states, nodes, tombstones, deferredNodeIds: state.deferredNodeIdsByCourse?.[course.courseId] })]));
		const scopedNodes = new Map(nodes.map((node) => [resolveTombstoneChain(node.id, tombstones), node]));
		const conceptNames = new Map([...scopedNodes].map(([id, node]) => [id, node.name]));
		const deferred = new Set((state.deferredNodeIdsByCourse?.[course.courseId] ?? []).map((id) => resolveTombstoneChain(id, tombstones)));
		const misconceptionNames = Object.fromEntries(chapters.map((chapter) => {
			const ids = [...new Set(chapter.nodeIds.map((id) => resolveTombstoneChain(id, tombstones)))];
			const names = ids.filter((id) => {
				const node = scopedNodes.get(id);
				const nodeState = states?.get(id);
				return node && node.nodeRole !== "supporting" && nodeState && nodeState.schedulingPolicy !== "shadow_retired" && nodeState.schedulingPolicy !== "dormant" && !deferred.has(id) && nodeState.activeMisconceptions.length > 0;
			}).map((id) => conceptNames.get(id) ?? id);
			return [chapter.chapterId, names];
		}));
		return { course, chapters, progress, conceptNames, misconceptionNames };
	});
	const history: Array<{ title: string; text: string }> = [];
	for (const chatId of input.sessionIds ?? []) {
		const chat = (deps.readChat ?? stores.chatStore.getChat)(chatId);
		if (!chat || chat.learningContext?.courseId !== input.courseId) throw new OutlineImprovementError("A selected session no longer belongs to this course.", 400);
		history.push({ title: chat.title, text: sessionMarkdown(chat.messages, { title: chat.title, anchors: false, learnerRecord: true, createdAt: chat.createdAt }) });
	}
	const materials: Array<{ title: string; text: string }> = [];
	for (const selection of input.materials ?? []) {
		try {
			const material = await (deps.readMaterial ?? readMaterial)(input.courseId, selection.kind, selection.sourceId);
			materials.push({ title: material.title, text: material.text });
		} catch (error) {
			if (error instanceof MaterialError) throw new OutlineImprovementError(error.message, error.status);
			throw error;
		}
	}
	await withLedgerWriteLock(() => {
		if (curriculumBaselineDigest(stores.curriculumStore.readState(), input.courseId) !== input.baseline) throw new OutlineImprovementError("The outline changed. Reopen Revise outline to review the new version.", 409);
	});
	return { baseline: input.baseline, text: formatOutlineImprovementContext({ ...snapshot, intent: input.intent, materials, history }) };
}
