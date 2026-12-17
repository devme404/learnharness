import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findTodayContinueSession } from "../src/core/session-resume.ts";

function chat(overrides: {
	id: string;
	updatedAt: string;
	pendingQuestion?: boolean;
	pendingProblem?: boolean;
	completedAt?: string;
	title?: string;
}) {
	return {
		id: overrides.id,
		title: overrides.title ?? overrides.id,
		createdAt: "2026-12-01T00:00:00.000Z",
		updatedAt: overrides.updatedAt,
		kind: "teach" as const,
		messageCount: 2,
		phase: "probe" as const,
		pendingQuestion: overrides.pendingQuestion ?? false,
		pendingProblem: overrides.pendingProblem ?? false,
		busy: false,
		compacting: false,
		...(overrides.completedAt ? { completedAt: overrides.completedAt } : {}),
	};
}

describe("findTodayContinueSession — one real open loop, newest wins", () => {
	it("selects the newest unfinished session with an unanswered question or problem", () => {
		const chats = [
			chat({ id: "older_question", updatedAt: "2026-12-10T10:00:00.000Z", pendingQuestion: true }),
			chat({ id: "newer_problem", updatedAt: "2026-12-11T10:00:00.000Z", pendingProblem: true }),
			chat({ id: "newest_closed", updatedAt: "2026-12-12T10:00:00.000Z" }),
		];
		assert.equal(findTodayContinueSession(chats)?.id, "newer_problem");
	});

	it("ignores completed sessions even when a pending flag is present", () => {
		const chats = [
			chat({
				id: "finished",
				updatedAt: "2026-12-12T10:00:00.000Z",
				pendingQuestion: true,
				completedAt: "2026-12-12T10:05:00.000Z",
			}),
			chat({ id: "open", updatedAt: "2026-12-11T10:00:00.000Z", pendingQuestion: true }),
		];
		assert.equal(findTodayContinueSession(chats)?.id, "open");
	});

	it("breaks updatedAt ties deterministically by lowest id", () => {
		const chats = [
			chat({ id: "chat_b", updatedAt: "2026-12-12T10:00:00.000Z", pendingQuestion: true }),
			chat({ id: "chat_a", updatedAt: "2026-12-12T10:00:00.000Z", pendingProblem: true }),
		];
		assert.equal(findTodayContinueSession(chats)?.id, "chat_a");
	});

	it("returns null when no unfinished session has an open question or problem", () => {
		assert.equal(findTodayContinueSession([]), null);
		assert.equal(
			findTodayContinueSession([
				chat({ id: "idle", updatedAt: "2026-12-12T10:00:00.000Z" }),
				chat({
					id: "done",
					updatedAt: "2026-12-12T11:00:00.000Z",
					pendingQuestion: true,
					completedAt: "2026-12-12T11:01:00.000Z",
				}),
			]),
			null,
		);
	});
});
