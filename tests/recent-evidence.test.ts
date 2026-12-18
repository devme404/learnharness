import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import { buildRecentEvidence, formatRecentEvidenceNote, recentEvidenceNote } from "../src/core/recent-evidence.ts";
import { composeInstructions } from "../src/agent/teacher-agent.ts";
import { NEXT_PROBLEM_TEXT } from "../src/core/contracts/chat.ts";
import { assistedPractice, cuedCheck, legacyRecall } from "./helpers/session-query-fixtures.ts";

function courseRecord(record: ChatRecord, courseId: string, name = record.id): ChatRecord {
	return {
		...structuredClone(record),
		id: name,
		learningContext: { courseId, source: "course", goal: "Test goal" },
	};
}

function withPracticeTargets(record: ChatRecord, targets: string[]): ChatRecord {
	const clone = structuredClone(record);
	for (const message of clone.messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall" && block.name === "problem") {
				(block.arguments as Record<string, unknown>).target = targets;
			}
		}
	}
	return clone;
}

function withAnswerDetails(
	record: ChatRecord,
	update: (details: Record<string, unknown>) => void,
): ChatRecord {
	const clone = structuredClone(record);
	for (const message of clone.messages) {
		if (message.role !== "toolResult") continue;
		if (!message.details || typeof message.details !== "object") continue;
		update(message.details as Record<string, unknown>);
	}
	return clone;
}

describe("recent evidence projection", () => {
	it("keeps real reasoning, confidence and high-confidence misses, not raw unrelated text", () => {
		const lesson = courseRecord(cuedCheck, "course-a", "chat_lesson_a");
		// Add unrelated learner/tutor prose that must never enter the evidence.
		lesson.messages.push(
			{ id: "msg_unrelated_user", role: "user", content: "UNRELATED_PRIVATE_CHAT_TEXT", timestamp: 1 },
			{ id: "msg_unrelated_assistant", role: "assistant", content: [{ type: "text", text: "UNRELATED_TUTOR_PROSE" }], timestamp: 2 } as never,
		);
		const miss = withAnswerDetails(courseRecord(cuedCheck, "course-a", "chat_miss_a"), details => {
			details.correct = false;
			details.confidence = 95;
			details.thinking = "I am certain the rates add instead of multiply.";
		});
		const otherCourse = withAnswerDetails(courseRecord(cuedCheck, "course-b", "chat_other_course"), details => {
			details.correct = false;
			details.confidence = 99;
			details.thinking = "OTHER_COURSE_SECRET_EVIDENCE";
		});
		const freeSession = withAnswerDetails({ ...structuredClone(cuedCheck), id: "chat_free_saved" }, details => {
			details.thinking = "FREE_SESSION_SECRET_EVIDENCE";
		});
		const evidence = buildRecentEvidence({
			current: lesson,
			saved: [miss, otherCourse, freeSession],
			courseId: "course-a",
		});
		const serialized = JSON.stringify(evidence);
		assert.match(serialized, /unit.*cancel|units convert/i);
		assert.match(serialized, /I am certain the rates add instead of multiply/);
		assert.doesNotMatch(serialized, /UNRELATED_PRIVATE_CHAT_TEXT|UNRELATED_TUTOR_PROSE|OTHER_COURSE_SECRET_EVIDENCE|FREE_SESSION_SECRET_EVIDENCE/);
		const highMiss = evidence.items.find(item => item.sessionId === "chat_miss_a");
		assert.equal(highMiss?.highConfidenceMiss, true);
		assert.equal(highMiss?.confidence, 95);
		assert.equal(highMiss?.correct, false);
		const note = formatRecentEvidenceNote(evidence);
		assert.ok(note);
		assert.match(note, /HIGH-CONFIDENCE MISS/);
		assert.match(note, /course course-a/);
		assert.match(note, /diagnose first/i);
		assert.match(note, /reskinned exercises/i);
		assert.match(note, /assumptions, transfer, or method selection/i);
		assert.match(note, /challenge a confident claim once/i);
		assert.doesNotMatch(note, /UNRELATED_PRIVATE_CHAT_TEXT|OTHER_COURSE_SECRET_EVIDENCE|FREE_SESSION_SECRET_EVIDENCE/);
	});

	it("keeps practice attempts, work reasoning, hints and independent-solution status target-scoped", () => {
		const practice = withPracticeTargets(courseRecord(assistedPractice, "course-a", "chat_practice_a"), ["compose-rates"]);
		const evidence = buildRecentEvidence({ current: practice, courseId: "course-a" });
		assert.equal(evidence.items.length, 1);
		const item = evidence.items[0]!;
		assert.equal(item.sessionKind, "practice");
		assert.deepEqual(item.targets, ["compose-rates"]);
		assert.equal(item.outcome, "solvedWithHints");
		assert.equal(item.hintRung, "R1");
		assert.equal(item.hintUsed, true);
		assert.equal(item.independent, undefined);
		assert.match(item.reasoning ?? "", /What do I do with the three/);
		assert.match(item.hints?.[0] ?? "", /inner expression by itself/);
		const note = formatRecentEvidenceNote(evidence);
		assert.ok(note);
		assert.match(note, /hint R1/);
		assert.match(note, /reasoning:/);

		const independent = withAnswerDetails(practice, _ => {});
		// The independent clone has a clean solved outcome and no rung.
		for (const message of independent.messages) {
			if (message.role !== "assistant") continue;
			for (const block of message.content) {
				if (block.type === "toolCall" && block.name === "conclude") {
					Object.assign(block.arguments as Record<string, unknown>, { outcome: "solved", rung: null, missClass: null });
				}
			}
		}
		const independentEvidence = buildRecentEvidence({ current: independent, courseId: "course-a" });
		assert.equal(independentEvidence.items[0]?.independent, true);
		const independentNote = formatRecentEvidenceNote(independentEvidence);
		assert.match(independentNote ?? "", /independent solution/i);
		assert.match(independentNote ?? "", /do not re-explain or re-pose a reskin|skip redundant explanation/i);
	});

	it("scopes tagged evidence to the active node allow-list and keeps free sessions local", () => {
		const lesson = courseRecord(cuedCheck, "course-a", "chat_lesson_scope");
		const practice = withPracticeTargets(courseRecord(assistedPractice, "course-a", "chat_practice_scope"), ["other-node"]);
		const scoped = buildRecentEvidence({
			current: lesson,
			saved: [practice],
			courseId: "course-a",
			allowedNodeIds: new Set(["compose-rates"]),
		});
		assert.deepEqual(scoped.items.map(item => item.sessionId), ["chat_lesson_scope"]);

		const free = structuredClone(legacyRecall);
		const freeEvidence = buildRecentEvidence({
			current: free,
			saved: [courseRecord(cuedCheck, "course-a", "chat_saved_course")],
		});
		assert.deepEqual(freeEvidence.items.map(item => item.sessionId), [free.id]);
		assert.equal(freeEvidence.courseId, undefined);
	});

	it("returns undefined for empty evidence and truncates oversized raw fields", () => {
		const empty = { ...structuredClone(legacyRecall), messages: [] };
		assert.equal(recentEvidenceNote({ current: empty }), undefined);
		const long = withAnswerDetails(courseRecord(cuedCheck, "course-a"), details => {
			details.thinking = "reason ".repeat(400);
		});
		const note = recentEvidenceNote({ current: long, courseId: "course-a" });
		assert.ok(note);
		assert.ok(note.length <= 7000);
		assert.ok(note.includes("…"));
	});
});

describe("aligned prompts and next-problem behavior", () => {
	it("all three agents share recent-evidence, diagnostic-first, no-reskin, transfer and stop guidance", () => {
		for (const kind of ["prober", "teacher", "practice"] as const) {
			const prompt = composeInstructions(kind);
			assert.match(prompt, /course-scoped/i, kind);
			assert.match(prompt, /independent solution/i, kind);
			assert.match(prompt, /reskinned|reskin/i, kind);
			assert.match(prompt, /assumptions?, transfer|assumption.*transfer/i, kind);
			assert.match(prompt, /sufficient/i, kind);
			assert.match(prompt, /confident claim|high-confidence miss|confidently/i, kind);
		}
		assert.match(composeInstructions("practice"), /Diagnostic first/i);
		assert.match(composeInstructions("teacher"), /Diagnose first/i);
		assert.match(composeInstructions("prober"), /Diagnose first/i);
	});

	it("the next-problem marker carries the adaptive repetition rules", () => {
		assert.match(NEXT_PROBLEM_TEXT, /\[NEXT PROBLEM\]/);
		assert.match(NEXT_PROBLEM_TEXT, /recent evidence/i);
		assert.match(NEXT_PROBLEM_TEXT, /reskinned exercises after an independent solution/i);
		assert.match(NEXT_PROBLEM_TEXT, /assumptions, transfer, or method selection/i);
		assert.match(NEXT_PROBLEM_TEXT, /evidence is sufficient/i);
	});
});
