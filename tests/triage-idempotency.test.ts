/**
 * Dtudy renewal — schedule triage apply idempotency, validation and audit
 * preservation. Synthetic fixtures in an isolated data root only.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "dtudy-triage-idempotency-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");

const { subscribe } = await import("../src/core/events.ts");
const { stores } = await import("../src/server/stores.ts");
const { getTodayQueue } = await import("../src/server/queue-service.ts");
const negotiateRoute = await import("../app/api/schedule/negotiate/route.ts");
const { parseAndValidateSchedulePatch } = await import(
	"../src/agent/schedule-negotiator.ts"
);

const NOW_MS = Date.parse("2026-12-17T04:00:00.000Z");
const CREATED_AT = "2026-12-17T04:00:00.000Z";

after(async () => {
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function resetCurriculum(): void {
	stores.curriculumStore.writeState({
		terms: [],
		courses: [
			{
				courseId: "c1",
				termId: "t1",
				title: "Course 1",
				memoryPoolId: "formal_derivation",
				lifecycle: "active",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: ["exam"] },
				targetRetentionBand: [0.8, 0.9],
			},
		],
		chapters: [],
		milestones: [],
		constraints: [],
		deferredNodeIdsByCourse: {},
	});
	stores.curriculumStore.writeConstraints({ constraints: [], patches: [] });
}

function deferPatch(
	patchId: string,
	nodeIds: string[],
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		patchId,
		summary: `Defer ${nodeIds.join(", ")}`,
		reason: "MPC horizon triage",
		operations: [
			{
				op: "triage_defer_nodes",
				courseId: "c1",
				nodeIds,
				reason: "MPC horizon triage: defer peripheral nodes.",
			},
		],
		estimatedDeltaMinutes: -15,
		createdAt: CREATED_AT,
		...overrides,
	};
}

function budgetPatch(
	patchId: string,
	maxMinutesPerDay: number,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		patchId,
		summary: `Set daily budget to ${maxMinutesPerDay}`,
		reason: "Learner budget request",
		operations: [
			{
				op: "add_constraint",
				constraint: {
					id: "budget_daily",
					kind: "daily_budget",
					maxMinutesPerDay,
					active: true,
					createdAt: CREATED_AT,
				},
			},
		],
		estimatedDeltaMinutes: 0,
		createdAt: CREATED_AT,
		...overrides,
	};
}

async function postNegotiate(body: Record<string, unknown>) {
	const response = await negotiateRoute.POST(
		new Request("http://localhost/api/schedule/negotiate", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	);
	return {
		status: response.status,
		body: (await response.json()) as {
			error?: string;
			code?: string;
			action?: string;
			patch?: { patchId: string };
		},
	};
}

function captureEvents(): { types: string[]; stop: () => void } {
	const types: string[] = [];
	const unsubscribe = subscribe((ev) => {
		types.push(ev.type);
	});
	return { types, stop: unsubscribe };
}

describe("Schedule triage apply idempotency", () => {
	it("allows empty preview, rejects empty and invalid triage apply, and rejects conflicts/no-ops", async () => {
		resetCurriculum();
		const events = captureEvents();
		try {
			const preview = await postNegotiate({
				action: "preview",
				nowMs: NOW_MS,
				patch: {
					patchId: "p_empty_preview",
					summary: "No-op preview",
					operations: [],
					createdAt: CREATED_AT,
				},
			});
			assert.equal(preview.status, 200);
			assert.equal(preview.body.action, "preview");
			assert.equal(stores.curriculumStore.readConstraints().patches.length, 0);
			assert.equal(events.types.length, 0);

			const emptyApply = await postNegotiate({
				action: "apply",
				nowMs: NOW_MS,
				patch: {
					patchId: "p_empty_apply",
					summary: "Empty apply",
					operations: [],
					createdAt: CREATED_AT,
				},
			});
			assert.equal(emptyApply.status, 400);
			assert.equal(emptyApply.body.code, "empty_patch");
			assert.equal(stores.curriculumStore.readConstraints().patches.length, 0);
			assert.equal(events.types.length, 0);

			const invalidTriage = await postNegotiate({
				action: "apply",
				nowMs: NOW_MS,
				patch: {
					patchId: "p_bad_triage",
					summary: "Bad triage",
					operations: [
						{
							op: "triage_defer_nodes",
							courseId: "c1",
							nodeIds: [],
							reason: "empty",
						},
					],
					createdAt: CREATED_AT,
				},
			});
			assert.equal(invalidTriage.status, 400);
			assert.equal(invalidTriage.body.code, "invalid_schedule_patch");
			assert.equal(stores.curriculumStore.readConstraints().patches.length, 0);
			assert.equal(events.types.length, 0);

			const first = await postNegotiate({
				action: "apply",
				nowMs: NOW_MS,
				patch: deferPatch("p_defer_n1", ["n1"]),
			});
			assert.equal(first.status, 200);
			assert.equal(stores.curriculumStore.readConstraints().patches.length, 1);
			assert.deepEqual(stores.curriculumStore.readCourses().deferredNodeIdsByCourse, {
				c1: ["n1"],
			});
			assert.equal(events.types.length, 2);
			events.types.length = 0;

			const conflict = await postNegotiate({
				action: "apply",
				nowMs: NOW_MS,
				patch: deferPatch("p_defer_n1", ["n2"]),
			});
			assert.equal(conflict.status, 409);
			assert.equal(conflict.body.code, "patch_conflict");
			assert.equal(stores.curriculumStore.readConstraints().patches.length, 1);
			assert.deepEqual(stores.curriculumStore.readCourses().deferredNodeIdsByCourse, {
				c1: ["n1"],
			});
			assert.equal(events.types.length, 0);

			const noop = await postNegotiate({
				action: "apply",
				nowMs: NOW_MS,
				patch: deferPatch("p_defer_n1_again", ["n1"], {
					summary: "Defer n1 again",
					estimatedDeltaMinutes: -5,
				}),
			});
			assert.equal(noop.status, 400);
			assert.equal(noop.body.code, "noop_patch");
			assert.equal(stores.curriculumStore.readConstraints().patches.length, 1);
			assert.equal(events.types.length, 0);
		} finally {
			events.stop();
		}
	});

	it("treats sequential retries of the same patchId and payload as idempotent", async () => {
		resetCurriculum();
		const events = captureEvents();
		try {
			const patch = deferPatch("p_retry", ["n1"]);
			const first = await postNegotiate({ action: "apply", nowMs: NOW_MS, patch });
			assert.equal(first.status, 200);
			assert.equal(events.types.length, 2);
			events.types.length = 0;

			const retry = await postNegotiate({ action: "apply", nowMs: NOW_MS, patch });
			assert.equal(retry.status, 200);
			assert.equal(retry.body.patch?.patchId, "p_retry");
			assert.equal(stores.curriculumStore.readConstraints().patches.length, 1);
			assert.deepEqual(stores.curriculumStore.readCourses().deferredNodeIdsByCourse, {
				c1: ["n1"],
			});
			assert.equal(events.types.length, 0, "retry must not emit duplicate side effects");
		} finally {
			events.stop();
		}
	});

	it("serializes concurrent identical applies into one history entry and one deferred set", async () => {
		resetCurriculum();
		const events = captureEvents();
		try {
			const patch = deferPatch("p_concurrent", ["n1"]);
			const [a, b] = await Promise.all([
				postNegotiate({ action: "apply", nowMs: NOW_MS, patch }),
				postNegotiate({ action: "apply", nowMs: NOW_MS, patch }),
			]);
			assert.equal(a.status, 200);
			assert.equal(b.status, 200);
			assert.equal(stores.curriculumStore.readConstraints().patches.length, 1);
			assert.deepEqual(stores.curriculumStore.readCourses().deferredNodeIdsByCourse, {
				c1: ["n1"],
			});
			assert.equal(events.types.length, 2);
		} finally {
			events.stop();
		}
	});

	it("deduplicates a logically identical regenerated triage patch with a different id", async () => {
		resetCurriculum();
		const events = captureEvents();
		try {
			const first = await postNegotiate({
				action: "apply",
				nowMs: NOW_MS,
				patch: deferPatch("triage_14d_aaaaaaaa", ["n1"]),
			});
			assert.equal(first.status, 200);
			assert.equal(events.types.length, 2);
			events.types.length = 0;

			const regenerated = await postNegotiate({
				action: "apply",
				nowMs: NOW_MS + 1_000,
				patch: deferPatch("triage_14d_bbbbbbbb", ["n1"], {
					createdAt: "2026-12-17T04:00:01.000Z",
				}),
			});
			assert.equal(regenerated.status, 200);
			assert.equal(regenerated.body.patch?.patchId, "triage_14d_aaaaaaaa");
			assert.equal(stores.curriculumStore.readConstraints().patches.length, 1);
			assert.deepEqual(stores.curriculumStore.readCourses().deferredNodeIdsByCourse, {
				c1: ["n1"],
			});
			assert.equal(events.types.length, 0);
		} finally {
			events.stop();
		}
	});

	it("deduplicates triage content only while current state already satisfies the deferrals", async () => {
		resetCurriculum();
		const events = captureEvents();
		try {
			const first = await postNegotiate({
				action: "apply",
				nowMs: NOW_MS,
				patch: deferPatch("triage_hist_aaaaaaaa", ["n1"]),
			});
			assert.equal(first.status, 200);
			assert.equal(events.types.length, 2);
			events.types.length = 0;

			// Simulate state restoration/no-longer-deferred while history persists.
			const courses = stores.curriculumStore.readCourses();
			stores.curriculumStore.writeCourses({
				...courses,
				deferredNodeIdsByCourse: {},
			});

			const reapplied = await postNegotiate({
				action: "apply",
				nowMs: NOW_MS + 60_000,
				patch: deferPatch("triage_hist_bbbbbbbb", ["n1"], {
					createdAt: "2026-12-17T04:01:00.000Z",
				}),
			});
			assert.equal(reapplied.status, 200);
			assert.equal(reapplied.body.patch?.patchId, "triage_hist_bbbbbbbb");
			assert.deepEqual(stores.curriculumStore.readCourses().deferredNodeIdsByCourse, {
				c1: ["n1"],
			});
			assert.equal(stores.curriculumStore.readConstraints().patches.length, 2);
			assert.equal(events.types.length, 2);
		} finally {
			events.stop();
		}
	});

	it("reapplies a time-separated generic budget operation after reversal with fresh ids", async () => {
		resetCurriculum();
		const events = captureEvents();
		try {
			const first = await postNegotiate({
				action: "apply",
				nowMs: NOW_MS,
				patch: budgetPatch("p_budget_set_45", 45),
			});
			assert.equal(first.status, 200);
			assert.equal(
				stores.curriculumStore.readConstraints().constraints[0]?.maxMinutesPerDay,
				45,
			);
			assert.equal(events.types.length, 2);
			events.types.length = 0;

			const undo = await postNegotiate({
				action: "apply",
				nowMs: NOW_MS + 60_000,
				patch: {
					patchId: "p_budget_undo",
					summary: "Remove daily budget",
					reason: "Undo budget change",
					operations: [{ op: "remove_constraint", constraintId: "budget_daily" }],
					createdAt: "2026-12-17T04:01:00.000Z",
				},
			});
			assert.equal(undo.status, 200);
			assert.equal(stores.curriculumStore.readConstraints().constraints.length, 0);
			assert.equal(events.types.length, 2);
			events.types.length = 0;

			const again = await postNegotiate({
				action: "apply",
				nowMs: NOW_MS + 3_600_000,
				patch: budgetPatch("p_budget_set_45_later", 45, {
					createdAt: "2026-12-17T05:00:00.000Z",
				}),
			});
			assert.equal(again.status, 200);
			assert.equal(again.body.patch?.patchId, "p_budget_set_45_later");
			const constraints = stores.curriculumStore.readConstraints().constraints;
			assert.equal(constraints.length, 1);
			assert.equal(constraints[0]?.id, "budget_daily");
			assert.equal(constraints[0]?.maxMinutesPerDay, 45);
			assert.equal(stores.curriculumStore.readConstraints().patches.length, 3);
			assert.equal(events.types.length, 2);
			events.types.length = 0;

			const genericNoop = await postNegotiate({
				action: "apply",
				nowMs: NOW_MS + 3_660_000,
				patch: budgetPatch("p_budget_noop_later", 45, {
					createdAt: "2026-12-17T05:01:00.000Z",
				}),
			});
			assert.equal(genericNoop.status, 400);
			assert.equal(genericNoop.body.code, "noop_patch");
			assert.equal(stores.curriculumStore.readConstraints().patches.length, 3);
			assert.equal(events.types.length, 0);
		} finally {
			events.stop();
		}
	});

	it("parses a missing patchId deterministically for triage content", () => {
		const raw = JSON.stringify({
			summary: "Defer n1",
			operations: [
				{ op: "triage_defer_nodes", courseId: "c1", nodeIds: ["n1"], reason: "x" },
			],
		});
		const a = parseAndValidateSchedulePatch(raw, "2026-12-17T04:00:00.000Z");
		const b = parseAndValidateSchedulePatch(raw, "2026-12-17T05:00:00.000Z");
		assert.equal(a.patchId, b.patchId);
		assert.match(a.patchId, /^patch_[0-9a-f]{8}$/);
	});

	it("uses the original timestamp default for missing generic patchIds", () => {
		const raw = JSON.stringify({
			summary: "Pause c1",
			operations: [
				{ op: "set_course_lifecycle", courseId: "c1", lifecycle: "paused" },
			],
		});
		const realNow = Date.now;
		try {
			Date.now = () => NOW_MS;
			const a = parseAndValidateSchedulePatch(raw, "2026-12-17T04:00:00.000Z");
			Date.now = () => NOW_MS + 5_000;
			const b = parseAndValidateSchedulePatch(raw, "2026-12-17T04:00:05.000Z");
			assert.equal(a.patchId, `patch_${NOW_MS}`);
			assert.equal(b.patchId, `patch_${NOW_MS + 5_000}`);
			assert.notEqual(a.patchId, b.patchId);
		} finally {
			Date.now = realNow;
		}
	});

	it("keeps historical empty patches intact across queue reads and previews", async () => {
		resetCurriculum();
		const history = {
			patchId: "triage_old_empty",
			summary: "Historical empty triage artifact",
			operations: [],
			createdAt: "2026-12-15T10:00:00.000Z",
			appliedAt: "2026-12-15T10:00:01.000Z",
		};
		stores.curriculumStore.writeConstraints({
			constraints: [],
			patches: [history],
		});
		const before = JSON.stringify(stores.curriculumStore.readConstraints().patches);

		await getTodayQueue({ nowMs: NOW_MS });
		const preview = await postNegotiate({
			action: "preview",
			nowMs: NOW_MS,
			patch: deferPatch("p_preview_after_history", ["n1"]),
		});
		assert.equal(preview.status, 200);
		assert.equal(
			JSON.stringify(stores.curriculumStore.readConstraints().patches),
			before,
		);
	});
});
