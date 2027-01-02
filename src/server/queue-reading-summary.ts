/**
 * Section-end reading summary evaluation, persistence, and lookup service.
 */

import {
	resolveTombstoneChain,
	type EpistemicEvent,
	type ScopedGraphNode,
} from "../core/index.ts";
import { emit } from "../core/events.ts";
import { resolveSettings } from "../core/settings-resolution.ts";
import { piEngineForSpec, type PiEngine } from "../agent/models.ts";
import {
	evaluateSectionReadingSummary,
	type SectionReadingEvaluationResult,
	type SectionReadingProposition,
	type SectionSummaryEvaluateFn,
	type SectionSummaryEvaluatorOutput,
} from "../agent/consolidation/reading-summary.ts";
import { runSubagent } from "../agent/subagents/pi-run.ts";
import { readHypergraphData } from "./course-scoped-state.ts";
import {
	QueueServiceError,
	resolveDeps,
	type QueueServiceDeps,
} from "./queue-service-types.ts";
import { resolveChatScope } from "./session-scope.ts";
import { stores } from "./stores.ts";

export interface SubmitSectionReadingSummaryInput {
	nodeId?: string;
	nodeIds?: string[];
	chapterId?: string;
	courseId?: string;
	summaryText: string;
	keyPoints?: string[];
	confidence?: number;
	chatId?: string;
	nowIso?: string;
	skipLlmEvaluation?: boolean;
}

export interface SubmitSectionReadingSummaryEvaluation {
	mode: "llm" | "deterministic";
	coveredPoints: string[];
	missedPoints: string[];
	followUpPrompt: string | null;
}

export interface SubmitSectionReadingSummaryResult {
	ok: true;
	recordedEvents: number;
	nodeIds: string[];
	chapterId?: string;
	courseId?: string;
	summaryLength: number;
	recordedAt: string;
	evaluation: SubmitSectionReadingSummaryEvaluation;
}

function stripJsonCodeFences(raw: string): string {
	const trimmed = raw.trim();
	const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
	return match && match[1] !== undefined ? match[1].trim() : trimmed;
}

function extractFirstJsonObject(raw: string): string {
	const fenced = stripJsonCodeFences(raw);
	const trimmed = fenced.trim();
	if (trimmed.startsWith("{") && trimmed.endsWith("}")) return trimmed;
	const start = trimmed.indexOf("{");
	const end = trimmed.lastIndexOf("}");
	if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
	return trimmed;
}

function buildLlmReadingSummaryEvaluator(engine: PiEngine): SectionSummaryEvaluateFn {
	return async ({ sectionTitle, learnerSummary, chapterPropositions }) => {
		const propPayload = chapterPropositions.map((p) => ({
			nodeId: p.nodeId ?? p.id,
			name: p.name,
			statement: p.statement,
			regime: p.regime ?? [],
		}));
		const prompt = [
			`Section: ${sectionTitle}`,
			"Target propositions:",
			JSON.stringify(propPayload, null, 2),
			"",
			"Learner summary (may be written in Chinese while propositions/regimes are in English — judge semantic equivalence across languages):",
			learnerSummary,
			"",
			'Return JSON matching {"coveredNodeIds": string[], "omittedPremises": [{"nodeId": string, "missingRegimes": string[], "reason": string}], "uncertainNodes": [{"nodeId": string, "reason": string, "suggestedAction": string}], "regimeViolations": [{"nodeId": string, "regimeTag": string, "reason": string}], "summaryFeedback": string}',
		].join("\n");

		const res = await runSubagent([], {
			engine,
			systemPrompt:
				"You evaluate a learner's reading summary against target propositions and applicability regimes. The learner summary may be in Chinese while target propositions and regimes are in English: match meaning semantically across languages, never penalize language difference alone. Respond with raw JSON only.",
			prompt,
			maxTurns: 1,
		});
		const parsed: unknown = JSON.parse(extractFirstJsonObject(res.text));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new Error("Reading summary evaluator returned invalid JSON object");
		}
		return parsed as SectionSummaryEvaluatorOutput;
	};
}

/**
 * Records a learner's section-end reading summary as `section_summary`
 * epistemic events and broadcasts `"epistemic-changed"` and `"queue-changed"`.
 */
export async function submitSectionReadingSummary(
	input: SubmitSectionReadingSummaryInput,
	deps: QueueServiceDeps = {},
): Promise<SubmitSectionReadingSummaryResult> {
	const trimmedSummary = typeof input.summaryText === "string" ? input.summaryText.trim() : "";
	if (!trimmedSummary) {
		throw new QueueServiceError("summaryText must be non-empty", 400, "empty_summary");
	}
	if (
		input.nodeId !== undefined &&
		(typeof input.nodeId !== "string" || input.nodeId.trim().length === 0)
	) {
		throw new QueueServiceError("nodeId must be a non-empty string", 400, "invalid_node_id");
	}
	if (
		input.nodeIds !== undefined &&
		(!Array.isArray(input.nodeIds) ||
			input.nodeIds.some((id) => typeof id !== "string" || id.trim().length === 0))
	) {
		throw new QueueServiceError(
			"nodeIds must be an array of non-empty strings",
			400,
			"invalid_node_ids",
		);
	}
	if (
		input.chapterId !== undefined &&
		(typeof input.chapterId !== "string" || input.chapterId.trim().length === 0)
	) {
		throw new QueueServiceError(
			"chapterId must be a non-empty string",
			400,
			"invalid_chapter_id",
		);
	}
	if (
		input.courseId !== undefined &&
		(typeof input.courseId !== "string" || input.courseId.trim().length === 0)
	) {
		throw new QueueServiceError(
			"courseId must be a non-empty string",
			400,
			"invalid_course_id",
		);
	}

	const resolved = resolveDeps(deps);
	const { graphStore, epistemicStore, curriculumStore, settingsStore, writeLock } = resolved;
	const curriculum = curriculumStore.readCourses();
	const { nodes: scopedNodes, tombstones } = readHypergraphData(graphStore);

	const nodeById = new Map<string, ScopedGraphNode>();
	for (const node of scopedNodes) {
		const id = resolveTombstoneChain(node.id, tombstones);
		if (!nodeById.has(id)) nodeById.set(id, node.id === id ? node : { ...node, id });
	}
	const chapterById = new Map(
		curriculum.chapters.map((chapter) => [chapter.chapterId, chapter] as const),
	);
	const chapterNodeIds = (chapter: (typeof curriculum.chapters)[number]): Set<string> => {
		const out = new Set<string>();
		for (const rawId of chapter.nodeIds) {
			const id = resolveTombstoneChain(rawId, tombstones);
			if (nodeById.has(id)) out.add(id);
		}
		return out;
	};
	const courseHasNode = (courseId: string, nodeId: string): boolean => {
		const node = nodeById.get(nodeId);
		if (node?.courseIds.includes(courseId)) return true;
		return curriculum.chapters.some(
			(chapter) => chapter.courseId === courseId && chapterNodeIds(chapter).has(nodeId),
		);
	};
	const canonicalExistingIds = (rawIds: ReadonlyArray<string>): string[] => {
		const out: string[] = [];
		for (const raw of rawIds) {
			const id = resolveTombstoneChain(raw.trim(), tombstones);
			if (!nodeById.has(id)) {
				throw new QueueServiceError(
					`Unknown graph node: ${raw}`,
					404,
					"unknown_node",
				);
			}
			if (!out.includes(id)) out.push(id);
		}
		return out;
	};

	let chat: ReturnType<typeof stores.chatStore.getChat> | undefined;
	let scope: ReturnType<typeof resolveChatScope> | undefined;
	if (input.chatId) {
		chat = stores.chatStore.getChat(input.chatId);
		if (!chat) {
			// Session ownership is decided before any target/course/chapter
			// parameter is interpreted, so a bad batch cannot mask a stale id.
			throw new QueueServiceError(`Unknown chat: ${input.chatId}`, 404, "chat_not_found");
		}
		scope = resolveChatScope(chat);
		if (scope.status === "restricted" || !scope.graphWritable) {
			throw new QueueServiceError(
				"This session's learning scope is no longer available; reopen it from the current course.",
				409,
				"scope_unavailable",
			);
		}
	}

	const explicitRawIds: string[] = [];
	if (input.nodeIds !== undefined) explicitRawIds.push(...input.nodeIds);
	if (input.nodeId !== undefined) explicitRawIds.push(input.nodeId);
	const explicitTargetIds = canonicalExistingIds(explicitRawIds);

	const requestedChapter = input.chapterId
		? chapterById.get(input.chapterId.trim())
		: undefined;
	if (input.chapterId && !requestedChapter) {
		throw new QueueServiceError(
			`Chapter not found: ${input.chapterId}`,
			404,
			"chapter_not_found",
		);
	}
	const requestedCourseId = input.courseId?.trim() || undefined;
	if (requestedCourseId && !curriculum.courses.some((c) => c.courseId === requestedCourseId)) {
		throw new QueueServiceError(
			`Course not found: ${requestedCourseId}`,
			400,
			"course_not_found",
		);
	}

	if (scope) {
		if (scope.courseId) {
			if (requestedCourseId && requestedCourseId !== scope.courseId) {
				throw new QueueServiceError(
					"The reading-summary course does not match this session's course.",
					400,
					"scope_course_mismatch",
				);
			}
			if (requestedChapter && requestedChapter.courseId !== scope.courseId) {
				throw new QueueServiceError(
					"The reading-summary chapter does not belong to this session's course.",
					400,
					"scope_chapter_mismatch",
				);
			}
			if (scope.chapterId && requestedChapter && requestedChapter.chapterId !== scope.chapterId) {
				throw new QueueServiceError(
					"The reading-summary chapter does not match this session's chapter.",
					400,
					"scope_chapter_mismatch",
				);
			}
		} else if (requestedCourseId || requestedChapter) {
			// A course-less explicit-node session cannot be rebound through a
			// reading-summary parameter.
			throw new QueueServiceError(
				"This session has no course binding for that chapter or course.",
				400,
				"scope_course_mismatch",
			);
		}
	}

	let resolvedCourseId: string | undefined;
	if (scope?.courseId) {
		resolvedCourseId = scope.courseId;
	} else if (requestedChapter) {
		if (requestedCourseId && requestedCourseId !== requestedChapter.courseId) {
			throw new QueueServiceError(
				"The requested course does not own the requested chapter.",
				400,
				"scope_course_mismatch",
			);
		}
		resolvedCourseId = requestedChapter.courseId;
	} else {
		resolvedCourseId = requestedCourseId;
	}

	const allowedByScope = scope
		? new Set(scope.allowedNodeIds ?? [])
		: undefined;
	const targetSet = new Set(explicitTargetIds);
	const chapterSet = requestedChapter ? chapterNodeIds(requestedChapter) : undefined;

	if (scope) {
		for (const id of targetSet) {
			if (!allowedByScope!.has(id)) {
				throw new QueueServiceError(
					`Node ${id} is outside this session's scope.`,
					400,
					"scope_target_mismatch",
				);
			}
		}
	}
	if (chapterSet) {
		for (const id of targetSet) {
			if (!chapterSet.has(id)) {
				throw new QueueServiceError(
					`Node ${id} is outside the requested chapter.`,
					400,
					"scope_target_mismatch",
				);
			}
		}
	}
	if (!scope && resolvedCourseId) {
		for (const id of targetSet) {
			if (!courseHasNode(resolvedCourseId, id)) {
				throw new QueueServiceError(
					`Node ${id} is outside the requested course.`,
					400,
					"scope_target_mismatch",
				);
			}
		}
	}

	let targetNodeIds: string[];
	if (targetSet.size > 0) {
		// Explicit targets are the complete batch. A chapter parameter only
		// validates/narrows them; it never appends the whole chapter.
		targetNodeIds = [...targetSet];
	} else if (scope) {
		// A chapter parameter may select the intersection with the persisted
		// targets. Without either an explicit target or a chapter, the request
		// has no section to evaluate; never fall back to the whole session.
		targetNodeIds =
			requestedChapter && chapterSet
				? scope.targetNodes
						.map((node) => node.id)
						.filter((id) => chapterSet.has(id))
				: [];
	} else if (chapterSet) {
		targetNodeIds = [...chapterSet];
	} else {
		targetNodeIds = [];
	}
	if (targetNodeIds.length === 0) {
		throw new QueueServiceError(
			"At least one valid target node is required",
			400,
			"missing_target_nodes",
		);
	}

	const recordedAt = input.nowIso ?? new Date().toISOString();
	const sectionTitle = requestedChapter?.title ?? "Section Reading Summary";
	const confidence =
		typeof input.confidence === "number" && Number.isFinite(input.confidence)
			? Math.min(1, Math.max(0, input.confidence))
			: undefined;

	// Only approved propositions reach the evaluator. A shared node loses the
	// other courses' metadata; the session/server owns attribution.
	const propositions: SectionReadingProposition[] = targetNodeIds.map((nodeId) => {
		const node = nodeById.get(nodeId)!;
		return {
			id: nodeId,
			nodeId,
			name: node.name,
			statement: node.statement,
			regime: node.regime,
			bearer: node.bearer,
			corePolarity: node.corePolarity,
			courseIds: resolvedCourseId ? [resolvedCourseId] : [],
			surfaceTerms: node.surfaceTerms,
			aliases: node.aliases,
		};
	});

	const cleanedKeyPoints = Array.isArray(input.keyPoints)
		? input.keyPoints.map((kp) => kp.trim()).filter(Boolean)
		: [];
	const combinedSummary =
		cleanedKeyPoints.length > 0
			? `${trimmedSummary}\nKey points: ${cleanedKeyPoints.join("; ")}`
			: trimmedSummary;

	const evalBase = {
		sectionTitle,
		learnerSummary: combinedSummary,
		chapterPropositions: propositions,
		...(requestedChapter ? { chapterId: requestedChapter.chapterId } : {}),
		...(resolvedCourseId ? { courseId: resolvedCourseId } : {}),
		nowIso: recordedAt,
	};
	let evalResult: SectionReadingEvaluationResult | null = null;
	let evalMode: "llm" | "deterministic" = "deterministic";
	if (!input.skipLlmEvaluation && resolved.evaluateReadingSummaryFn) {
		evalMode = "llm";
		evalResult = await evaluateSectionReadingSummary({
			...evalBase,
			evaluateFn: resolved.evaluateReadingSummaryFn,
		});
	} else if (!input.skipLlmEvaluation && process.env.NODE_ENV !== "test") {
		const strongSpec = resolveSettings(settingsStore.readSettings()).models.strong;
		const engine = resolved.engine ?? (strongSpec ? piEngineForSpec(strongSpec, true) : undefined);
		if (engine) {
			try {
				evalResult = await evaluateSectionReadingSummary({
					...evalBase,
					evaluateFn: buildLlmReadingSummaryEvaluator(engine),
				});
				evalMode = "llm";
			} catch (err) {
				console.warn(
					"[reading-summary] LLM evaluator failed, falling back to deterministic evaluation:",
					err instanceof Error ? err.message : String(err),
				);
				evalResult = null;
				evalMode = "deterministic";
			}
		}
	}
	if (!evalResult) {
		evalResult = await evaluateSectionReadingSummary(evalBase);
		evalMode = "deterministic";
	}

	const propById = new Map<string, SectionReadingProposition>();
	for (const prop of propositions) {
		const id = prop.nodeId ?? prop.id ?? "";
		if (id) propById.set(id, prop);
	}
	const coveredPoints = evalResult.coveredNodeIds.map(
		(id) => propById.get(id)?.name ?? id,
	);
	const missedPoints: string[] = [];
	const missedSeen = new Set<string>();
	for (const omitted of evalResult.omittedPremises) {
		const label =
			omitted.missingRegimes.length > 0
				? `${omitted.name} (missing regime: ${omitted.missingRegimes.join(", ")})`
				: omitted.name;
		if (!missedSeen.has(label)) {
			missedSeen.add(label);
			missedPoints.push(label);
		}
	}
	for (const uncertain of evalResult.uncertainNodes) {
		if (evalResult.omittedPremises.some((o) => o.nodeId === uncertain.nodeId)) continue;
		const label = `${uncertain.name}: ${uncertain.reason}`;
		if (!missedSeen.has(label)) {
			missedSeen.add(label);
			missedPoints.push(label);
		}
	}
	const evaluation: SubmitSectionReadingSummaryEvaluation = {
		mode: evalMode,
		coveredPoints,
		missedPoints,
		followUpPrompt:
			evalResult.uncertainNodes[0]?.suggestedAction ??
			evalResult.omittedPremises[0]?.reason ??
			null,
	};

	// An event is written only when the evaluator produced a per-node basis
	// for an approved target. No definition/result means no mastery evidence.
	const targetIdSet = new Set(targetNodeIds);
	const seenEventNodes = new Set<string>();
	const events: EpistemicEvent[] = [];
	for (const suggested of evalResult.suggestedEvents) {
		const nodeId = resolveTombstoneChain(String(suggested.nodeId ?? ""), tombstones);
		if (!targetIdSet.has(nodeId) || !propById.has(nodeId)) continue;
		if (seenEventNodes.has(nodeId)) continue;
		seenEventNodes.add(nodeId);
		events.push({
			eventId: `section_summary:${input.chatId ?? input.chapterId ?? "direct"}:${nodeId}:${recordedAt}`,
			timestamp: recordedAt,
			...(resolvedCourseId ? { courseId: resolvedCourseId } : {}),
			sourceKind: "section_summary",
			nodeId,
			status: suggested.status,
			...(suggested.errorKind ? { errorKind: suggested.errorKind } : {}),
			tierEvaluated: suggested.tierEvaluated ?? 1,
			directAttempt: suggested.directAttempt ?? true,
			hintRung: suggested.hintRung ?? 0,
			...(suggested.regimeTag ? { regimeTag: suggested.regimeTag } : {}),
			...(suggested.misconceptionTag
				? { misconceptionTag: suggested.misconceptionTag }
				: {}),
			...(confidence !== undefined ? { confidence } : {}),
		});
	}

	const initialTargets = scope?.targetNodes.map((node) => node.id).sort() ?? [];
	const initialScope = scope
		? {
				courseId: scope.courseId,
				chapterId: scope.chapterId,
				targets: initialTargets,
			}
		: undefined;

	let recordedEvents = 0;
	let writtenNodeIds: string[] = [];
	if (events.length > 0) {
		recordedEvents = await writeLock(() => {
			const currentData = readHypergraphData(graphStore);
			const currentNodeById = new Map<string, ScopedGraphNode>();
			for (const node of currentData.nodes) {
				const id = resolveTombstoneChain(node.id, currentData.tombstones);
				if (!currentNodeById.has(id)) {
					currentNodeById.set(id, node.id === id ? node : { ...node, id });
				}
			}
			for (const targetId of targetNodeIds) {
				const prop = propById.get(targetId)!;
				const current = currentNodeById.get(targetId);
				if (
					!current ||
					current.name !== prop.name ||
					current.statement !== prop.statement ||
					JSON.stringify(current.regime ?? []) !== JSON.stringify(prop.regime ?? [])
				) {
					throw new QueueServiceError(
						"The reading-summary targets changed while the summary was evaluated.",
						409,
						"scope_changed",
					);
				}
			}

			if (input.chatId) {
				const currentChat = stores.chatStore.getChat(input.chatId);
				if (!currentChat) {
					throw new QueueServiceError(
						"The session changed while the summary was evaluated.",
						409,
						"scope_changed",
					);
				}
				const currentScope = resolveChatScope(currentChat);
				const currentTargets = currentScope.targetNodes.map((node) => node.id).sort();
				if (
					currentScope.status === "restricted" ||
					!currentScope.graphWritable ||
					currentScope.courseId !== initialScope?.courseId ||
					currentScope.chapterId !== initialScope?.chapterId ||
					currentTargets.join("\n") !== initialScope?.targets.join("\n")
				) {
					throw new QueueServiceError(
						"The session scope changed while the summary was evaluated.",
						409,
						"scope_changed",
					);
				}
				const currentAllowed = new Set(currentScope.allowedNodeIds ?? []);
				if (targetNodeIds.some((id) => !currentAllowed.has(id))) {
					throw new QueueServiceError(
						"The reading-summary targets are no longer in this session's scope.",
						409,
						"scope_changed",
					);
				}
			} else {
				const currentCurriculum = curriculumStore.readCourses();
				const currentChapter = requestedChapter
					? currentCurriculum.chapters.find(
							(ch) => ch.chapterId === requestedChapter.chapterId,
						)
					: undefined;
				if (
					(requestedChapter && !currentChapter) ||
					(requestedChapter && currentChapter!.courseId !== requestedChapter.courseId)
				) {
					throw new QueueServiceError(
						"The reading-summary chapter changed while the summary was evaluated.",
						409,
						"scope_changed",
					);
				}
				if (requestedCourseId) {
					if (
						!currentCurriculum.courses.some(
							(c) => c.courseId === requestedCourseId,
						)
					) {
						throw new QueueServiceError(
							"The reading-summary course was removed while the summary was evaluated.",
							409,
							"scope_changed",
						);
					}
					for (const targetId of targetNodeIds) {
						const current = currentNodeById.get(targetId);
						const stillInCourse =
							current?.courseIds.includes(requestedCourseId) ||
							currentCurriculum.chapters.some(
								(chapter) =>
									chapter.courseId === requestedCourseId &&
									chapter.nodeIds.some(
										(rawId) =>
											resolveTombstoneChain(rawId, currentData.tombstones) ===
											targetId,
									),
							);
						if (!stillInCourse) {
							throw new QueueServiceError(
								"The reading-summary target left the requested course while it was evaluated.",
								409,
								"scope_changed",
							);
						}
					}
				}
				if (requestedChapter && currentChapter) {
					const currentChapterSet = new Set(
						currentChapter.nodeIds
							.map((rawId) =>
								resolveTombstoneChain(rawId, currentData.tombstones),
							)
							.filter((id) => currentNodeById.has(id)),
					);
					for (const targetId of targetNodeIds) {
						if (!currentChapterSet.has(targetId)) {
							throw new QueueServiceError(
								"The reading-summary target left the requested chapter while it was evaluated.",
								409,
								"scope_changed",
							);
						}
					}
				}
			}

			const existingEventIds = new Set(
				epistemicStore.readEvents().map((event) => event.eventId),
			);
			const freshEvents = events.filter((event) => !existingEventIds.has(event.eventId));
			const appended = epistemicStore.appendEvents(freshEvents);
			writtenNodeIds = freshEvents.slice(0, appended).map((event) => event.nodeId);
			return appended;
		});
	}

	if (input.chatId && typeof stores.chatStore.saveRecallSummary === "function") {
		try {
			stores.chatStore.saveRecallSummary(input.chatId, {
				summaryText: trimmedSummary,
				...(confidence !== undefined ? { confidence } : {}),
				recordedAt,
				evaluation,
			});
		} catch (err) {
			console.warn(
				`[reading-summary] failed to persist recallSummary on chat ${input.chatId}:`,
				err instanceof Error ? err.message : String(err),
			);
		}
	}

	if (recordedEvents > 0) {
		emit("epistemic-changed", { nodeIds: writtenNodeIds });
		emit("queue-changed", {
			...(resolvedCourseId ? { courseId: resolvedCourseId } : {}),
		});
	}

	return {
		ok: true,
		recordedEvents,
		nodeIds: targetNodeIds,
		...(requestedChapter ? { chapterId: requestedChapter.chapterId } : {}),
		...(resolvedCourseId ? { courseId: resolvedCourseId } : {}),
		summaryLength: trimmedSummary.length,
		recordedAt,
		evaluation,
	};
}

/**
 * Returns recent `section_summary` epistemic events for `GET /api/reading/summarize`.
 */
export function getRecentReadingSummaries(
	limit = 20,
	deps: QueueServiceDeps = {},
): EpistemicEvent[] {
	const { epistemicStore } = resolveDeps(deps);
	const maxItems = Math.max(1, Math.min(200, Math.round(limit)));
	return epistemicStore
		.readEvents()
		.filter((ev) => ev.sourceKind === "section_summary")
		.slice(-maxItems)
		.reverse();
}

/** Exact per-chat recall-summary check for `GET /api/reading/summarize?chatId=`. */
export function hasReadingSummaryForChat(
	chatId: string,
	deps: QueueServiceDeps = {},
): boolean {
	const trimmed = chatId.trim();
	if (!trimmed) return false;
	const { epistemicStore } = resolveDeps(deps);
	const prefix = `section_summary:${trimmed}:`;
	return epistemicStore
		.readEvents()
		.some((ev) => ev.sourceKind === "section_summary" && ev.eventId.startsWith(prefix));
}
