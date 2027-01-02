/**
 * Schedule negotiation, patch canonicalization, triage idempotency, preview,
 * and atomic commit service.
 */

import {
	applySchedulePatch,
	learningDateIso,
	previewSchedulePatch,
	projectEffectiveEpistemicEvents,
	replayEpistemicState,
	type CurriculumState,
	type SchedulePatch,
	type SchedulePatchPreview,
} from "../core/index.ts";
import { emit } from "../core/events.ts";
import {
	negotiateSchedulePatch,
	parseAndValidateSchedulePatch,
} from "../agent/schedule-negotiator.ts";
import {
	buildCourseScopedStates,
	readHypergraphData,
} from "./course-scoped-state.ts";
import {
	loadFollowTimeInput,
	QueueServiceError,
	resolveDeps,
	resolveStrongEngine,
	resolveTodayBudget,
	type QueueServiceDeps,
} from "./queue-service-types.ts";

export interface NegotiateScheduleInput {
	action: "preview" | "apply";
	userRequest?: string;
	patch?: SchedulePatch;
	horizonDays?: number;
	dailyBudgetMinutes?: number;
	nowMs?: number;
}

export interface NegotiateScheduleResult {
	action: "preview" | "apply";
	patch: SchedulePatch;
	preview: SchedulePatchPreview;
	curriculum?: CurriculumState;
}

function canonicalizeJsonValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(record).sort()) {
			if (record[key] !== undefined) out[key] = canonicalizeJsonValue(record[key]);
		}
		return out;
	}
	return value;
}

function canonicalJson(value: unknown): string {
	return JSON.stringify(canonicalizeJsonValue(value));
}

function canonicalPatchPayload(patch: SchedulePatch): string {
	const operations = patch.operations.map((op) =>
		op.op === "triage_defer_nodes"
			? {
					...op,
					nodeIds: [...new Set(op.nodeIds)].sort(),
				}
			: op,
	);
	return canonicalJson({
		summary: patch.summary,
		reason: patch.reason ?? null,
		operations,
		estimatedDeltaMinutes: patch.estimatedDeltaMinutes ?? null,
		estimatedReadinessDelta: patch.estimatedReadinessDelta ?? null,
	});
}

function canonicalCurriculumState(state: CurriculumState): string {
	return canonicalJson({
		terms: state.terms,
		courses: state.courses,
		chapters: state.chapters,
		milestones: state.milestones,
		constraints: state.constraints,
		deferredNodeIdsByCourse: state.deferredNodeIdsByCourse ?? {},
	});
}

function isTriageOnlyPatch(patch: SchedulePatch): boolean {
	return (
		patch.operations.length > 0 &&
		patch.operations.every((operation) => operation.op === "triage_defer_nodes")
	);
}

function triageDeferralsSatisfiedByState(
	patch: SchedulePatch,
	state: CurriculumState,
): boolean {
	if (!isTriageOnlyPatch(patch)) return false;
	for (const operation of patch.operations) {
		if (operation.op !== "triage_defer_nodes") return false;
		const deferred = new Set(state.deferredNodeIdsByCourse?.[operation.courseId] ?? []);
		if (!operation.nodeIds.every((nodeId) => deferred.has(nodeId))) return false;
	}
	return true;
}

/**
 * Previews or commits a `SchedulePatch` (either structured or negotiated from
 * natural language via stateless `negotiateSchedulePatch`).
 */
export async function negotiateSchedule(
	input: NegotiateScheduleInput,
	deps: QueueServiceDeps = {},
): Promise<NegotiateScheduleResult> {
	if (input.action !== "preview" && input.action !== "apply") {
		throw new QueueServiceError(
			"action must be 'preview' or 'apply'",
			400,
			"invalid_action",
		);
	}

	const resolved = resolveDeps(deps);
	const nowMs = input.nowMs ?? Date.now();
	const nowIso = new Date(nowMs).toISOString();
	const state = resolved.curriculumStore.readState();
	const todayDateIso = learningDateIso(nowMs);
	const followInput = await loadFollowTimeInput(resolved, nowMs, todayDateIso);
	const todayBudget = resolveTodayBudget(
		input.dailyBudgetMinutes,
		state.terms,
		state.constraints,
		followInput.active ? followInput.todayHardMax : undefined,
		nowMs,
	);

	let patch: SchedulePatch;
	if (input.patch) {
		patch = parseAndValidateSchedulePatch(JSON.stringify(input.patch), nowIso);
	} else if (input.userRequest && input.userRequest.trim().length > 0) {
		const engine =
			resolved.engine ??
			(resolved.runSubagentFn ? undefined : resolveStrongEngine(resolved.settingsStore));
		patch = await negotiateSchedulePatch({
			userRequest: input.userRequest,
			curriculum: {
				terms: state.terms,
				courses: state.courses,
				chapters: state.chapters,
			},
			milestones: state.milestones,
			currentConstraints: state.constraints,
			engine,
			runSubagentFn: resolved.runSubagentFn,
			nowIso,
		});
	} else {
		throw new QueueServiceError(
			"Either userRequest or patch is required",
			400,
			"missing_patch_or_request",
		);
	}

	if (input.action === "apply" && patch.operations.length === 0) {
		throw new QueueServiceError(
			"Cannot apply a schedule patch with no operations",
			400,
			"empty_patch",
		);
	}

	const { nodes, chains, crossEdges, tombstones } = readHypergraphData(resolved.graphStore);
	const events = projectEffectiveEpistemicEvents(
		resolved.epistemicStore.readEvents(),
		state.chapters,
	);
	const epistemicStates = replayEpistemicState(events, tombstones, crossEdges, nowMs);
	const courseStatesByCourse = buildCourseScopedStates(
		nodes,
		state.chapters,
		state.courses,
		events,
		tombstones,
		crossEdges,
		nowMs,
	);

	const preview = previewSchedulePatch(
		{
			nodes,
			chains,
			states: epistemicStates,
			courseStates: courseStatesByCourse,
			terms: state.terms,
			courses: state.courses,
			chapters: state.chapters,
			milestones: state.milestones,
			constraints: state.constraints,
			tombstones,
			deferredNodeIdsByCourse: state.deferredNodeIdsByCourse,
			todayBudget,
			...(followInput.active
				? {
						slotsByDate: followInput.slotsByDate,
						hardMaxMinutesByDate: followInput.hardMaxMinutesByDate,
				  }
				: {}),
			horizonDays: input.horizonDays,
			nowMs,
		},
		patch,
	);

	if (input.action === "preview") {
		return {
			action: "preview",
			patch,
			preview,
		};
	}

	const appliedAt = new Date().toISOString();
	let appliedPatch: SchedulePatch = {
		...patch,
		appliedAt,
	};
	let newlyApplied = false;
	const requestedPayload = canonicalPatchPayload(patch);

	const nextState = await resolved.writeLock(() => {
		const currentState = resolved.curriculumStore.readState();
		const currentCoursesSnap = resolved.curriculumStore.readCourses();
		const currentConstraintsSnap = resolved.curriculumStore.readConstraints();

		const existingById = currentConstraintsSnap.patches.find(
			(candidate) => candidate.patchId === patch.patchId,
		);
		if (existingById) {
			if (canonicalPatchPayload(existingById) !== requestedPayload) {
				throw new QueueServiceError(
					`Schedule patch ${patch.patchId} was already applied with different content`,
					409,
					"patch_conflict",
				);
			}
			appliedPatch = existingById;
			return currentState;
		}

		// Cross-id content dedup is only for redundant triage deferrals whose
		// effect is already present in current state. Generic schedule edits
		// (budget changes, lifecycle toggles, constraints) must be able to apply
		// again after an intervening reversal even when payloads repeat.
		if (triageDeferralsSatisfiedByState(patch, currentState)) {
			const existingDuplicate = currentConstraintsSnap.patches.find(
				(candidate) =>
					isTriageOnlyPatch(candidate) &&
					canonicalPatchPayload(candidate) === requestedPayload,
			);
			if (existingDuplicate) {
				appliedPatch = existingDuplicate;
				return currentState;
			}
		}

		const updated = applySchedulePatch(currentState, appliedPatch, appliedAt);
		if (canonicalCurriculumState(updated) === canonicalCurriculumState(currentState)) {
			throw new QueueServiceError(
				"Schedule patch has no effect on the current state",
				400,
				"noop_patch",
			);
		}

		resolved.curriculumStore.writeCourses({
			courses: updated.courses,
			chapters: updated.chapters,
			milestones: currentCoursesSnap.milestones,
			deferredNodeIdsByCourse: updated.deferredNodeIdsByCourse ?? {},
		});
		resolved.curriculumStore.writeConstraints({
			constraints: updated.constraints,
			patches: [...currentConstraintsSnap.patches, appliedPatch],
		});
		newlyApplied = true;
		return updated;
	});

	if (newlyApplied) {
		emit("curriculum-changed", {});
		emit("queue-changed", {});
	}

	return {
		action: "apply",
		patch: appliedPatch,
		preview,
		curriculum: nextState,
	};
}
