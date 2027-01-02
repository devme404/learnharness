import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import { ANTIGRAVITY_PROVIDER } from "../src/core/contracts/antigravity.ts";
import { serializeCitation } from "../src/core/citations.ts";
import { newCompactionMarker } from "../src/core/compaction.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import {
	buildRecentEvidence,
	formatRecentEvidenceNote,
	parseEvidenceCitation,
	recentEvidenceNote,
	serializeEvidenceCitation,
} from "../src/core/recent-evidence.ts";
import { composeInstructions } from "../src/agent/teacher-agent.ts";
import { NEXT_PROBLEM_TEXT } from "../src/core/contracts/chat.ts";
import { assistedPractice, cuedCheck, legacyRecall, newSession } from "./helpers/session-query-fixtures.ts";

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

const iso = (ms: number) => new Date(ms).toISOString();

function withTimeline(record: ChatRecord, at: number): ChatRecord {
	const clone = structuredClone(record);
	const times = clone.messages.map(message => message.timestamp).filter((value): value is number => typeof value === "number");
	const first = times.length ? Math.min(...times) : at;
	const last = times.length ? Math.max(...times) : at;
	for (const message of clone.messages) {
		if (typeof message.timestamp === "number") message.timestamp = at + (message.timestamp - first);
	}
	clone.createdAt = iso(at);
	clone.updatedAt = iso(at + (last - first));
	return clone;
}

function makePractice(id: string, targets: string[], at: number, status: "solved" | "solvedWithHints" = "solvedWithHints"): ChatRecord {
	const record = courseRecord(withPracticeTargets(assistedPractice, targets), "course-a", id);
	for (const message of record.messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall" && block.name === "conclude") {
				Object.assign(block.arguments as Record<string, unknown>, {
					outcome: status,
					rung: status === "solved" ? null : "R1",
					missClass: status === "solved" ? null : "cue",
				});
			}
		}
	}
	return withTimeline(record, at);
}

function makeMiss(id: string, at: number, thinking: string): ChatRecord {
	const record = courseRecord(cuedCheck, "course-a", id);
	for (const message of record.messages) {
		if (message.role !== "toolResult" || !message.details || typeof message.details !== "object") continue;
		const details = message.details as Record<string, unknown>;
		details.correct = false;
		details.confidence = 95;
		details.thinking = thinking;
	}
	return withTimeline(record, at);
}

function makeIndependentRepair(id: string, targets: string[], at: number): ChatRecord {
	return makePractice(id, targets, at, "solved");
}

const BASE = Date.parse("2026-04-01T10:00:00Z");

describe("recent evidence optimized projection", () => {
	it("links original reasoning to real message positions with parseable citations", () => {
		const longReasoning = "UNIQUE_REASONING_START " + "because units cancel when multiplied ".repeat(20) + "UNIQUE_REASONING_END";
		const miss = makeMiss("chat_citation_miss", BASE, longReasoning);
		const evidence = buildRecentEvidence({ current: miss, optimized: true });
		const item = evidence.items[0];
		assert.ok(item);
		assert.equal(evidence.optimized, true);
		assert.ok(item.reasoning?.includes(longReasoning.replace(/\s+/g, " ").trim()), "optimized item keeps the full original reasoning");
		assert.ok(item.reasoning?.includes("In the example"), "all reasoning parts stay explicit");
		assert.ok(item.original?.reasoning?.includes(longReasoning), "raw original text is preserved separately");
		assert.ok(item.citation);
		const parsed = parseEvidenceCitation(item.citation!);
		assert.ok(parsed);
		assert.equal(parsed.sessionId, miss.id);
		assert.equal(parsed.messageId, "msg_teach_answer");
		assert.equal(parsed.kind, "answer");
		assert.equal(item.source?.messageIndex, 4);
		assert.ok(item.sources?.some(source => source.kind === "question" && source.messageId === "msg_teach_pose"));
		assert.ok(item.sources?.some(source => source.kind === "reasoning" && source.messageId === "msg_teach_answer"));
		assert.equal(serializeEvidenceCitation(parsed), item.citation);
		const note = formatRecentEvidenceNote(evidence);
		assert.ok(note && note.length <= 7000);
		assert.match(note, /\[E1\]/);
		assert.doesNotMatch(note, /lh-evidence:\/\/v1\//, "source URIs stay in structured results, not repeated in the model note");
		assert.match(note, /UNIQUE_REASONING_START/);
		assert.match(note, /exact originals and lh-evidence source URIs stay in structured items/);
		assert.doesNotMatch(note, /query_sessions|grep_sessions/);
		// The short [E1] reference resolves through structured items[0].
		const resolved = evidence.items[0]!;
		assert.equal(resolved, item);
		const renderedCitation = resolved.citation;
		assert.ok(renderedCitation);
		assert.equal(parseEvidenceCitation(renderedCitation)?.messageId, "msg_teach_answer");
		assert.ok(resolved.sources?.find(source => source.kind === "reasoning")?.citation);
		assert.equal(parseEvidenceCitation("lh-evidence://v1/x/y/0?messageIndex=1&kind=answer&extra=1"), null);
	});

	it("orders dynamic target, direct prerequisite, confusable, then recency", () => {
		const current = courseRecord(newSession, "course-a", "chat_current");
		const target = makePractice("chat_target", ["target-node"], BASE);
		const prerequisite = makePractice("chat_prereq", ["pre-node"], BASE + 60_000);
		const confusable = makePractice("chat_confusable", ["conf-node"], BASE + 120_000);
		const other = makePractice("chat_other", ["other-node"], BASE + 180_000);
		const evidence = buildRecentEvidence({
			current,
			saved: [target, prerequisite, confusable, other],
			courseId: "course-a",
			optimized: true,
			targetNodeIds: ["target-node"],
			prerequisiteNodeIds: ["pre-node"],
			confusableNodeIds: ["conf-node"],
		});
		assert.deepEqual(evidence.items.map(item => item.sessionId), [
			"chat_target", "chat_prereq", "chat_confusable", "chat_other",
		]);
		assert.deepEqual(evidence.items.map(item => item.relation), ["target", "prerequisite", "confusable", "none"]);
		assert.deepEqual(evidence.targetNodeIds, ["target-node"]);
		assert.deepEqual(evidence.prerequisiteNodeIds, ["pre-node"]);
		assert.deepEqual(evidence.confusableNodeIds, ["conf-node"]);
		const note = formatRecentEvidenceNote(evidence) ?? "";
		const positions = ["target-node", "pre-node", "conf-node", "other-node"].map(target => note.indexOf(`targets: ${target}`));
		assert.ok(positions.every(position => position >= 0));
		assert.deepEqual([...positions].sort((a, b) => a - b), positions);
	});

	it("protects a high-confidence miss and its later independent same-target repair as one pair", () => {
		const miss = makeMiss("chat_pair_miss", BASE, "I am sure the rates add: " + "long fact ".repeat(50));
		const repair = makeIndependentRepair("chat_pair_repair", ["compose-rates"], BASE + 3_600_000);
		const routine = Array.from({ length: 9 }, (_, index) =>
			makePractice(`chat_routine_${index}`, ["other-node"], BASE + 7_200_000 + index * 60_000));
		const evidence = buildRecentEvidence({
			current: courseRecord(newSession, "course-a", "chat_pair_current"),
			saved: [repair, ...routine, miss],
			courseId: "course-a",
			optimized: true,
			maxItems: 6,
		});
		const missItem = evidence.items.find(item => item.sessionId === miss.id);
		const repairItem = evidence.items.find(item => item.sessionId === repair.id);
		assert.ok(missItem && repairItem, "both halves survive newer routine evidence");
		assert.equal(missItem.repair?.role, "miss");
		assert.equal(repairItem.repair?.role, "repair");
		assert.equal(missItem.repair?.pairId, repairItem.repair?.pairId);
		assert.equal(missItem.protected, true);
		assert.equal(repairItem.protected, true);
		assert.equal(missItem.repair?.partnerId, repairItem.evidenceId);
		assert.equal(repairItem.repair?.partnerId, missItem.evidenceId);
		const note = formatRecentEvidenceNote(evidence) ?? "";
		assert.ok(note.length <= 7000);
		const missIndex = evidence.items.indexOf(missItem);
		const repairIndex = evidence.items.indexOf(repairItem);
		assert.ok(note.includes(`[E${missIndex + 1}]`), "miss local reference is rendered");
		assert.ok(note.includes(`[E${repairIndex + 1}]`), "repair local reference is rendered");
		assert.ok(missItem.citation && repairItem.citation, "structured source locations remain verifiable");
		assert.ok((note.match(/repair-pair:/g) ?? []).length >= 2, "neither half is dropped or truncated");
		assert.match(note, /histori[cs]al, not current/i);
		assert.match(note, /not proof of mastery/i);
	});

	it("does not speculate a repair from hint-assisted or teach-only correct work", () => {
		const miss = makeMiss("chat_no_speculation_miss", BASE, "Rates add.");
		const hinted = makePractice("chat_no_speculation_hinted", ["compose-rates"], BASE + 60_000, "solvedWithHints");
		const teachCorrect = courseRecord(cuedCheck, "course-a", "chat_no_speculation_teach");
		for (const message of teachCorrect.messages) {
			if (message.role !== "toolResult" || !message.details || typeof message.details !== "object") continue;
			const details = message.details as Record<string, unknown>;
			details.correct = true;
			details.confidence = 90;
			details.thinking = "Correct check but not independent practice.";
		}
		const laterTeach = withTimeline(teachCorrect, BASE + 120_000);
		const evidence = buildRecentEvidence({
			current: courseRecord(newSession, "course-a", "chat_no_speculation_current"),
			saved: [miss, hinted, laterTeach],
			courseId: "course-a",
			optimized: true,
		});
		for (const item of evidence.items) {
			assert.equal(item.repair, undefined, "no evidence says this was an independent repair");
		}
		assert.equal(evidence.items.find(item => item.sessionId === miss.id)?.highConfidenceMiss, true);
	});

	it("dedups only exact original text visible in the current effective projection", () => {
		const visible = buildRecentEvidence({ current: assistedPractice, optimized: true, visibleMessages: assistedPractice.messages });
		const item = visible.items[0]!;
		assert.ok(item.dedupedFields?.includes("reasoning"));
		assert.ok(item.dedupedFields?.includes("hints"));
		assert.equal(item.reasoning, "I get 10 from squaring. What do I do with the three? | The inner rate is 3, so the composite rate is 30.");
		assert.equal(item.original?.work?.includes("I get 10 from squaring"), true);
		const visibleNote = formatRecentEvidenceNote(visible) ?? "";
		assert.match(visibleNote, /reasoning:\[visible\]/);
		assert.match(visibleNote, /hint:\[visible\]/);
		assert.doesNotMatch(visibleNote, /I get 10 from squaring/);
		assert.doesNotMatch(visibleNote, /lh-evidence:\/\/v1\//);
		assert.ok(visible.items[0]!.citation && parseEvidenceCitation(visible.items[0]!.citation!));

		const compacted = structuredClone(assistedPractice);
		(compacted.messages as LhMessage[]).push({
			id: "msg_phase3_compaction",
			role: "custom",
			customType: "compaction",
			content: "Synthetic summary repeating: I get 10 from squaring.",
			display: true,
			details: { firstKeptMessageId: "msg_conclude", tokensBefore: 10_000, at: new Date().toISOString() },
			timestamp: BASE,
		});
		const compactedEvidence = buildRecentEvidence({ current: compacted, optimized: true, visibleMessages: compacted.messages });
		const compactedItem = compactedEvidence.items[0]!;
		assert.equal(compactedItem.dedupedFields, undefined);
		const compactedNote = formatRecentEvidenceNote(compactedEvidence) ?? "";
		assert.match(compactedNote, /I get 10 from squaring/);
		assert.doesNotMatch(compactedNote, /already visible in current context/);

		const cli = structuredClone(assistedPractice);
		for (const message of cli.messages) {
			if (message.id === "msg_practice_hint" && message.role === "assistant") {
				(message as unknown as Record<string, unknown>).provider = ANTIGRAVITY_PROVIDER;
			}
		}
		const cliEvidence = buildRecentEvidence({ current: cli, optimized: true, visibleMessages: cli.messages });
		const cliItem = cliEvidence.items[0]!;
		assert.ok(cliItem.dedupedFields?.includes("reasoning"));
		assert.ok(!cliItem.dedupedFields?.includes("hints"), "CLI-uncertain source stays explicit");
		const cliNote = formatRecentEvidenceNote(cliEvidence) ?? "";
		assert.match(cliNote, /What is the rate of change of the inner expression by itself\?/);

		const errored = structuredClone(assistedPractice);
		for (const message of errored.messages) {
			if (message.id === "msg_practice_hint" && message.role === "assistant") {
				(message as unknown as { stopReason?: string }).stopReason = "error";
			}
		}
		const errorEvidence = buildRecentEvidence({ current: errored, optimized: true, visibleMessages: errored.messages });
		assert.ok(!errorEvidence.items[0]!.dedupedFields?.includes("hints"), "failed source stays explicit");

		const saved = makePractice("chat_visible_saved", ["compose-rates"], BASE);
		const current = courseRecord(newSession, "course-a", "chat_visible_current");
		(current.messages as LhMessage[]).push(
			{ id: "msg_visible_note", role: "user", content: "Duplicate text elsewhere: I get 10 from squaring. What do I do with the three?", timestamp: BASE } as LhMessage,
		);
		const savedEvidence = buildRecentEvidence({
			current,
			saved: [saved],
			courseId: "course-a",
			optimized: true,
		});
		const savedItem = savedEvidence.items.find(entry => entry.sessionId === saved.id)!;
		assert.equal(savedItem.dedupedFields, undefined, "another session's text is never treated as visible current evidence");
		assert.match(formatRecentEvidenceNote(savedEvidence) ?? "", /I get 10 from squaring/);
	});

	it("groups multiple misses to the same later independent repair atomically and keeps both baseline keys", () => {
		const miss1 = makeMiss("chat_multi_miss1", BASE, "First confident error.");
		const miss2 = makeMiss("chat_multi_miss2", BASE + 60_000, "Second confident error.");
		const repair = makeIndependentRepair("chat_multi_repair", ["compose-rates"], BASE + 3_600_000);
		const routine = Array.from({ length: 8 }, (_, index) =>
			makePractice(`chat_multi_routine_${index}`, ["other-node"], BASE + 7_200_000 + index * 60_000));
		const evidence = buildRecentEvidence({
			current: courseRecord(newSession, "course-a", "chat_multi_current"),
			saved: [repair, ...routine, miss2, miss1],
			courseId: "course-a",
			optimized: true,
			maxItems: 4,
		});
		const missItems = evidence.items.filter(item => item.sessionId.startsWith("chat_multi_miss"));
		const repairItem = evidence.items.find(item => item.sessionId === repair.id);
		assert.equal(missItems.length, 2, "both high-confidence misses are retained");
		assert.ok(repairItem, "the shared independent repair is retained with them");
		assert.ok(missItems.every(item => item.repair?.role === "miss"));
		assert.equal(repairItem.repair?.role, "repair");
			const pairIds = new Set([...missItems, repairItem].map(item => item.repair?.pairId));
		assert.equal(pairIds.size, 1, "all linked items form one atomic group");
		assert.ok(evidence.items.length <= 4, "key group fits without splitting and routine fill respects maxItems");
		const indices = [...missItems, repairItem].map(item => evidence.items.indexOf(item));
		assert.ok(indices.indexOf(evidence.items.indexOf(repairItem)) > indices.indexOf(evidence.items.indexOf(missItems[0]!)));
		const note = formatRecentEvidenceNote(evidence) ?? "";
		for (const item of [missItems[0]!, missItems[1]!, repairItem]) {
			assert.ok(note.includes(`[E${evidence.items.indexOf(item) + 1}]`));
		}
		assert.ok((note.match(/repair-pair:/g) ?? []).length >= 3);
	});

	it("does not assert repairs from fallback timestamps, local plan bindings, partial multi-target overlap or missing hint usage", () => {
		// Fallback record time (event timestamp absent) is never repair authority.
		const fallbackMiss = makeMiss("chat_bad_time_miss", BASE, "Sure but wrong.");
		for (const message of fallbackMiss.messages) {
			if (message.id === "msg_teach_answer") delete (message as { timestamp?: number }).timestamp;
		}
		const fallbackRepair = makeIndependentRepair("chat_bad_time_repair", ["compose-rates"], BASE + 3_600_000);
		for (const message of fallbackRepair.messages) {
			if (message.id === "msg_conclude_ack") delete (message as { timestamp?: number }).timestamp;
		}
		const fallbackEvidence = buildRecentEvidence({
			current: courseRecord(newSession, "course-a", "chat_bad_time_current"),
			saved: [fallbackMiss, fallbackRepair],
			courseId: "course-a",
			optimized: true,
		});
		assert.equal(fallbackEvidence.items.find(item => item.sessionId === fallbackMiss.id)?.repair, undefined);
		assert.equal(fallbackEvidence.items.find(item => item.sessionId === fallbackRepair.id)?.repair, undefined);

		// A local record-level plan slug / bound target cannot establish a repair.
		const slugMiss = makeMiss("chat_slug_miss", BASE, "Sure but wrong.");
		for (const message of slugMiss.messages) {
			if (message.role !== "assistant") continue;
			for (const block of message.content) {
				if (block.type === "toolCall" && block.name === "quiz") {
					delete (block.arguments as Record<string, unknown>).nodeId;
				}
			}
		}
		slugMiss.learningContext = { ...slugMiss.learningContext!, targetNodeIds: ["compose-rates"] };
		slugMiss.tree = { version: 1, nodes: [{ id: "compose-rates", title: "Local plan step" }], edges: [] };
		const slugRepair = makeIndependentRepair("chat_slug_repair", ["compose-rates"], BASE + 3_600_000);
		const slugEvidence = buildRecentEvidence({
			current: courseRecord(newSession, "course-a", "chat_slug_current"),
			saved: [slugMiss, slugRepair],
			courseId: "course-a",
			optimized: true,
		});
		const slugItem = slugEvidence.items.find(item => item.sessionId === slugMiss.id);
		assert.deepEqual(slugItem?.nodeIds, ["compose-rates"], "bound node remains visible for scope/ordering");
		assert.equal(slugItem?.repair, undefined, "local plan binding never asserts a repair");

		// Multi-target practice only partially overlapping the miss target is not a repair.
		const partialMiss = makeMiss("chat_partial_miss", BASE, "Sure but wrong.");
		const partialRepair = makeIndependentRepair("chat_partial_repair", ["compose-rates", "extra-node"], BASE + 3_600_000);
		const partialEvidence = buildRecentEvidence({
			current: courseRecord(newSession, "course-a", "chat_partial_current"),
			saved: [partialMiss, partialRepair],
			courseId: "course-a",
			optimized: true,
		});
		assert.equal(partialEvidence.items.find(item => item.sessionId === partialMiss.id)?.repair, undefined);

		// A missing rung/hint outcome record is not affirmative proof of a clean solve.
		const hintedSolved = makePractice("chat_hinted_solved", ["compose-rates"], BASE, "solved");
		for (const message of hintedSolved.messages) {
			if (message.role !== "assistant") continue;
			for (const block of message.content) {
				if (block.type === "toolCall" && block.name === "conclude") {
					delete (block.arguments as Record<string, unknown>).rung;
				}
			}
		}
		const hintedEvidence = buildRecentEvidence({ current: hintedSolved, optimized: true });
		assert.equal(hintedEvidence.items[0]?.independent, undefined);
		const cleanRepair = makeIndependentRepair("chat_clean_repair", ["compose-rates"], BASE);
		const cleanEvidence = buildRecentEvidence({ current: cleanRepair, optimized: true });
		assert.equal(cleanEvidence.items[0]?.independent, true);
	});

	it("enforces explicit empty and multi-target allow-lists in optimized mode while legacy default stays unchanged", () => {
		const tagged = makePractice("chat_scope_tagged", ["target-node"], BASE);
		const mixed = makePractice("chat_scope_mixed", ["target-node", "secret-node"], BASE + 60_000);
		const empty = buildRecentEvidence({
			current: courseRecord(newSession, "course-a", "chat_scope_current"),
			saved: [tagged, mixed],
			courseId: "course-a",
			optimized: true,
			allowedNodeIds: new Set<string>(),
		});
		assert.equal(empty.items.length, 0, "empty allow-list cannot act as all-visible");

		const partial = buildRecentEvidence({
			current: courseRecord(newSession, "course-a", "chat_scope_current2"),
			saved: [tagged, mixed],
			courseId: "course-a",
			optimized: true,
			allowedNodeIds: new Set(["target-node"]),
		});
		assert.deepEqual(partial.items.map(item => item.sessionId), [tagged.id], "multi-target item with an unauthorized node is excluded");

		const legacy = buildRecentEvidence({
			current: courseRecord(cuedCheck, "course-a", "chat_scope_legacy"),
			courseId: "course-a",
			allowedNodeIds: new Set<string>(),
		});
		assert.ok(legacy.items.length > 0, "default-off behavior is preserved");
		assert.equal(legacy.optimized, undefined);
		assert.equal(legacy.items[0]!.original, undefined);
		assert.doesNotMatch(formatRecentEvidenceNote(legacy) ?? "", /\[E1\]/);
	});

	it("dedups only exact single-block visible originals, not similar text, cross-block joins, citation rewrites, truncation or duplicate ids", () => {
		const splitHint = structuredClone(assistedPractice);
		for (const message of splitHint.messages) {
			if (message.id === "msg_practice_hint" && message.role === "assistant") {
				message.content = [
					{ type: "text", text: "What is the rate of change of the inner expression " },
					{ type: "text", text: "by itself?" },
				];
			}
		}
		const splitEvidence = buildRecentEvidence({ current: assistedPractice, optimized: true, visibleMessages: splitHint.messages });
		assert.ok(splitEvidence.items[0]!.dedupedFields?.includes("reasoning"));
		assert.ok(!splitEvidence.items[0]!.dedupedFields?.includes("hints"), "split blocks are never joined to fake a match");

		const similar = structuredClone(assistedPractice);
		for (const message of similar.messages) {
			if (message.id === "msg_work_before_hint" && message.role === "custom") {
				message.content = `Your thinking:\nI get 10 from squaring. What do I do with the three? EXACTLY_EXTRA`;
			}
		}
		const similarEvidence = buildRecentEvidence({ current: assistedPractice, optimized: true, visibleMessages: similar.messages });
		assert.ok(!similarEvidence.items[0]!.dedupedFields?.includes("reasoning"), "similar longer text is not exact visibility");

		const cited = structuredClone(assistedPractice);
		const citation = serializeCitation({
			version: 1, chatId: "chat_fixture_practice", messageId: "msg_practice_hint",
			text: "quoted", start: 0, end: 6, prefix: "", suffix: "",
		});
		for (const message of cited.messages) {
			if (message.id === "msg_work_before_hint" && message.role === "custom") {
				message.content = `${message.content} ${citation}`;
			}
		}
		const citedEvidence = buildRecentEvidence({ current: assistedPractice, optimized: true, visibleMessages: cited.messages });
		assert.ok(!citedEvidence.items[0]!.dedupedFields?.includes("reasoning"), "citation rewrite is not exact raw visibility");

		const truncated = structuredClone(assistedPractice);
		for (const message of truncated.messages) {
			if (message.id === "msg_practice_hint" && message.role === "assistant") {
				(message as unknown as { stopReason?: string }).stopReason = "length";
			}
		}
		const truncatedEvidence = buildRecentEvidence({ current: truncated, optimized: true });
		assert.ok(!truncatedEvidence.items[0]!.dedupedFields?.includes("hints"), "truncated generation stays explicit");

		const duplicate = structuredClone(assistedPractice);
		const duplicatedMessages = duplicate.messages.map(message => ({ ...message }));
		const first = duplicatedMessages.find(message => message.id === "msg_work_before_hint")!;
		duplicatedMessages.push(structuredClone(first));
		const duplicateEvidence = buildRecentEvidence({ current: duplicate, optimized: true, visibleMessages: duplicatedMessages });
		assert.ok(!duplicateEvidence.items[0]!.dedupedFields?.includes("reasoning"), "duplicate message ids cannot be attributed safely");
	});

	it("does not dedup without explicit visibleMessages and retains a same-course single bound miss with a local slug without a pseudo-repair", () => {
		const implicit = buildRecentEvidence({ current: assistedPractice, optimized: true });
		const implicitItem = implicit.items[0]!;
		assert.equal(implicitItem.dedupedFields, undefined, "unknown visibility defaults to empty and never dedups");
		const implicitNote = formatRecentEvidenceNote(implicit) ?? "";
		assert.doesNotMatch(implicitNote, /\[visible\]/);
		assert.match(implicitNote, /I get 10 from squaring/);

		const miss = makeMiss("chat_bound_slug_miss", BASE, "I am sure rates add.");
		miss.learningContext = { ...miss.learningContext!, targetNodeIds: ["graph-rates"] };
		for (const message of miss.messages) {
			if (message.role !== "assistant") continue;
			for (const block of message.content) {
				if (block.type === "toolCall" && block.name === "quiz") {
					(block.arguments as Record<string, unknown>).nodeId = "local-rates-slug";
				}
			}
		}
		miss.tree = { version: 1, nodes: [{ id: "local-rates-slug", title: "Local classroom step" }], edges: [] };
		const slugRepair = makeIndependentRepair("chat_bound_slug_repair", ["local-rates-slug"], BASE + 3_600_000);
		const boundTargetRepair = makeIndependentRepair("chat_bound_target_repair", ["graph-rates"], BASE + 7_200_000);
		const evidence = buildRecentEvidence({
			current: courseRecord(newSession, "course-a", "chat_bound_slug_current"),
			saved: [miss, slugRepair, boundTargetRepair],
			courseId: "course-a",
			optimized: true,
			allowedNodeIds: new Set(["graph-rates"]),
		});
		const missItem = evidence.items.find(item => item.sessionId === miss.id);
		assert.ok(missItem, "single bound graph target keeps the high-confidence miss in scope");
		assert.equal(missItem.highConfidenceMiss, true);
		assert.deepEqual(missItem.nodeIds, ["graph-rates"], "the single graph binding wins over the local slug for scope");
		assert.equal(missItem.repair, undefined, "a local classroom slug or binding alone cannot forge a repair");
		const boundRepairItem = evidence.items.find(item => item.sessionId === boundTargetRepair.id);
		assert.equal(boundRepairItem?.repair, undefined, "the later practice stays unpaired because binding is scope-only");

		const unauthorized = makeMiss("chat_bound_unauthorized_miss", BASE + 60_000, "Unauthorized topic.");
		unauthorized.learningContext = { ...unauthorized.learningContext!, targetNodeIds: ["secret-graph-node"] };
		const unauthorizedEvidence = buildRecentEvidence({
			current: courseRecord(newSession, "course-a", "chat_bound_unauthorized_current"),
			saved: [unauthorized],
			courseId: "course-a",
			optimized: true,
			allowedNodeIds: new Set(["graph-rates"]),
		});
		assert.equal(unauthorizedEvidence.items.length, 0, "an actually unauthorized bound graph target is still rejected");
	});

	it("keeps protected key items and structured visibility under the 7000-char budget", () => {
		const longPractice = (id: string, at: number): ChatRecord => {
			const record = makePractice(id, ["target-a", "target-b", "target-c", "target-d", "target-e"], at);
			for (const message of record.messages) {
				if (message.role === "assistant") {
					for (const block of message.content) {
						if (block.type !== "toolCall") continue;
						if (block.name === "problem") {
							(block.arguments as Record<string, unknown>).statement = "Long statement ".repeat(80);
						}
						if (block.name === "conclude") {
							(block.arguments as Record<string, unknown>).verdict = "Long verdict ".repeat(80);
						}
					}
					if (message.id === "msg_practice_hint") {
						message.content = [{ type: "text", text: "Long hint ".repeat(80) }];
					}
				}
				if (message.role === "custom" && message.customType === "practice-thinking") {
					const longWork = "Long work ".repeat(80);
					(message.details as Record<string, unknown>).text = longWork;
					message.content = `Your thinking:\n${longWork}`;
				}
			}
			return record;
		};
		const miss = makeMiss("chat_budget_miss", BASE, "Long reasoning ".repeat(120));
		const repair = makeIndependentRepair("chat_budget_repair", ["compose-rates"], BASE + 3_600_000);
		const routines = Array.from({ length: 8 }, (_, index) =>
			longPractice(`chat_budget_routine_${index}`, BASE + 7_200_000 + index * 60_000));
		const evidence = buildRecentEvidence({
			current: courseRecord(newSession, "course-a", "chat_budget_current"),
			saved: [miss, repair, ...routines],
			courseId: "course-a",
			optimized: true,
			maxItems: 10,
		});
		const itemsBeforeNote = evidence.items.length;
		const note = formatRecentEvidenceNote(evidence) ?? "";
		assert.ok(note.length <= 7000);
		assert.equal(evidence.items.length, itemsBeforeNote, "formatting never rewrites structured evidence.items");
		assert.doesNotMatch(note, /lh-evidence:\/\/v1\//);
		assert.ok(evidence.items.length > 0);
		for (const [index, item] of evidence.items.entries()) {
			assert.ok(note.includes(`[E${index + 1}]`), `structured item ${index} is actually rendered`);
			assert.ok(item.citation && parseEvidenceCitation(item.citation), "structured source stays verifiable");
		}
		const missItem = evidence.items.find(item => item.sessionId === miss.id);
		const repairItem = evidence.items.find(item => item.sessionId === repair.id);
		assert.ok(missItem && repairItem, "protected repair pair survives budget compaction");
		assert.equal(missItem.repair?.role, "miss");
		assert.equal(repairItem.repair?.role, "repair");
		assert.ok(missItem.original?.reasoning?.includes("Long reasoning"), "full original reasoning remains structured");
		assert.match(note, /HIGH-CONFIDENCE MISS/);
		assert.match(note, /independent solution/);
		assert.match(note, /Long reasoning/, "key reasoning survives budget pressure");
		assert.doesNotMatch(note, /older evidence omitted/);
	});

	it("does not treat a correct conditional-probability guess as independent mastery", () => {
		const record = courseRecord(cuedCheck, "course-a", "chat_phase3_condprob_guess");
		for (const message of record.messages) {
			if (message.role === "assistant") {
				for (const block of message.content) {
					if (block.type === "toolCall" && block.name === "quiz") {
						(block.arguments as Record<string, unknown>).question = "Given a positive test, what is P(condition | evidence)?";
					}
				}
			}
			if (message.role !== "toolResult" || !message.details || typeof message.details !== "object") continue;
			const details = message.details as Record<string, unknown>;
			details.questionText = "Given a positive test, what is P(condition | evidence)?";
			details.correct = true;
			details.confidence = 93;
			details.thinking = "I guessed between the two conditional formulas and happened to pick the right choice.";
			details.readingThinking = "I did not derive the denominator.";
		}
		const evidence = buildRecentEvidence({ current: record, courseId: "course-a", optimized: true });
		const item = evidence.items[0]!;
		assert.equal(item.correct, true);
		assert.equal(item.confidence, 93);
		assert.equal(item.independent, undefined);
		assert.equal(item.highConfidenceMiss, undefined);
		const note = formatRecentEvidenceNote(evidence) ?? "";
		assert.match(note, /graded check only/);
		assert.match(note, /choice alone does not prove mastery/);
		assert.match(note, /I guessed between the two conditional formulas/);
		assert.doesNotMatch(note, /Status: independent solution/);
	});

	it("preserves exact formula and code reasoning with source location and parseable citations", () => {
		const raw = "Bayes: P(A|B) = P(B|A) * P(A) / P(B).\n" +
			"const posterior = (prior, likelihood) => prior * likelihood / evidence;";
		const record = courseRecord(cuedCheck, "course-a", "chat_phase3_formula_code");
		record.messages = record.messages.filter(message => !(message.role === "custom" && message.customType === "compaction"));
		for (const message of record.messages) {
			if (message.role !== "toolResult" || !message.details || typeof message.details !== "object") continue;
			const details = message.details as Record<string, unknown>;
			details.correct = false;
			details.confidence = 95;
			details.thinking = raw;
			delete details.readingThinking;
		}
		const evidence = buildRecentEvidence({ current: record, courseId: "course-a", optimized: true });
		const item = evidence.items[0]!;
		assert.equal(item.reasoning, raw.replace(/\s+/g, " ").trim());
		assert.equal(item.original?.reasoning, raw);
		assert.equal(item.source?.messageId, "msg_teach_answer");
		assert.equal(item.source?.messageIndex, 4);
		assert.equal(item.source?.kind, "answer");
		const parsed = parseEvidenceCitation(item.citation!);
		assert.ok(parsed);
		assert.equal(parsed.sessionId, record.id);
		assert.equal(parsed.messageId, "msg_teach_answer");
		assert.equal(parsed.messageIndex, 4);
		assert.equal(parsed.kind, "answer");
		const reasoningSource = item.sources?.find(source => source.kind === "reasoning");
		assert.ok(reasoningSource);
		assert.equal(reasoningSource.text, raw);
		assert.equal(reasoningSource.messageId, "msg_teach_answer");
		assert.equal(reasoningSource.messageIndex, 4);
		const parsedReasoning = parseEvidenceCitation(reasoningSource.citation!);
		assert.equal(parsedReasoning?.messageId, "msg_teach_answer");
		assert.equal(parsedReasoning?.messageIndex, 4);
		assert.equal(parsedReasoning?.kind, "reasoning");
		const note = formatRecentEvidenceNote(evidence) ?? "";
		assert.match(note, /P\(A\|B\)/);
		assert.match(note, /const posterior = \(prior, likelihood\) =>/);
		assert.doesNotMatch(note, /lh-evidence:\/\//);
	});

	it("restores pre-cut evidence and keeps a miss-repair pair rendered after a real compaction marker", () => {
		const raw = "Bayes: P(A|B) = P(B|A) * P(A) / P(B).\n" +
			"const posterior = (prior, likelihood) => prior * likelihood / evidence;";
		const before = courseRecord(cuedCheck, "course-a", "chat_phase3_compaction_miss");
		before.messages = before.messages.filter(message => !(message.role === "custom" && message.customType === "compaction"));
		for (const message of before.messages) {
			if (message.role !== "toolResult" || !message.details || typeof message.details !== "object") continue;
			const details = message.details as Record<string, unknown>;
			details.correct = false;
			details.confidence = 95;
			details.thinking = raw;
			delete details.readingThinking;
		}
		const repair = makeIndependentRepair("chat_phase3_compaction_repair", ["compose-rates"], BASE + 3_600_000);
		const beforeEvidence = buildRecentEvidence({
			current: before,
			saved: [repair],
			courseId: "course-a",
			optimized: true,
		});
		const after = structuredClone(before);
		const keptId = "msg_teach_next";
		const marker = newCompactionMarker(`Synthetic summary repeating ${raw}`, {
			firstKeptMessageId: keptId,
			tokensBefore: 50_000,
			at: iso(BASE + 600_000),
		});
		marker.id = "msg_phase3_real_compaction";
		marker.timestamp = BASE + 600_000;
		after.messages.push(marker);
		const keptIndex = after.messages.findIndex(message => message.id === keptId);
		assert.ok(keptIndex > 0);
		const afterEvidence = buildRecentEvidence({
			current: after,
			saved: [repair],
			courseId: "course-a",
			optimized: true,
			visibleMessages: after.messages,
		});
		const beforeMiss = beforeEvidence.items.find(item => item.sessionId === before.id)!;
		const afterMiss = afterEvidence.items.find(item => item.sessionId === after.id)!;
		assert.ok(beforeMiss && afterMiss);
		assert.ok(afterMiss.source);
		assert.equal(afterMiss.source.messageId, "msg_teach_answer");
		assert.equal(afterMiss.source.messageIndex, 4);
		assert.ok(afterMiss.source.messageIndex < keptIndex, "evidence source sits before the compaction cut");
		assert.equal(after.messages[afterMiss.source.messageIndex]!.id, afterMiss.source.messageId);
		assert.equal(afterMiss.source.messageIndex, beforeMiss.source?.messageIndex);
		assert.equal(afterMiss.source.partIndex, beforeMiss.source?.partIndex);
		assert.equal(afterMiss.citation, beforeMiss.citation);
		assert.equal(afterMiss.original?.reasoning, raw);
		assert.deepEqual(afterMiss.original, beforeMiss.original);
		const parsed = parseEvidenceCitation(afterMiss.citation!);
		assert.ok(parsed);
		assert.equal(parsed.sessionId, after.id);
		assert.equal(parsed.messageId, "msg_teach_answer");
		assert.equal(parsed.messageIndex, 4);
		assert.equal(parsed.kind, "answer");
		const reasoningSource = afterMiss.sources?.find(source => source.kind === "reasoning");
		assert.ok(reasoningSource);
		assert.equal(reasoningSource.text, raw);
		assert.equal(parseEvidenceCitation(reasoningSource.citation!)?.kind, "reasoning");
		assert.equal(afterMiss.dedupedFields, undefined, "the compaction summary is never visible duplicate evidence");
		const afterRepair = afterEvidence.items.find(item => item.sessionId === repair.id)!;
		assert.ok(afterRepair);
		assert.equal(afterMiss.repair?.role, "miss");
		assert.equal(afterRepair.repair?.role, "repair");
		assert.equal(afterMiss.repair?.pairId, afterRepair.repair?.pairId);
		assert.equal(afterMiss.repair?.partnerId, afterRepair.evidenceId);
		assert.equal(afterRepair.repair?.partnerId, afterMiss.evidenceId);
		const note = formatRecentEvidenceNote(afterEvidence) ?? "";
		assert.ok(note.length <= 7000);
		assert.match(note, /P\(A\|B\)/);
		assert.doesNotMatch(note, /\[visible\]/);
		assert.ok(note.includes(`[E${afterEvidence.items.indexOf(afterMiss) + 1}]`));
		assert.ok(note.includes(`[E${afterEvidence.items.indexOf(afterRepair) + 1}]`));
		assert.match(note, /repair-pair:miss/);
		assert.match(note, /repair-pair:repair/);
		assert.match(note, /historical, not current/i);
	});

	it("marks missing repairs as unresolved and never fabricates visibility with a corrupt compaction cut", () => {
		const miss = courseRecord(cuedCheck, "course-a", "chat_phase3_unresolved_miss");
		miss.messages = miss.messages.filter(message => !(message.role === "custom" && message.customType === "compaction"));
		for (const message of miss.messages) {
			if (message.role !== "toolResult" || !message.details || typeof message.details !== "object") continue;
			const details = message.details as Record<string, unknown>;
			details.correct = false;
			details.confidence = 95;
		}
		const missEvidence = buildRecentEvidence({ current: miss, courseId: "course-a", optimized: true });
		const missItem = missEvidence.items[0]!;
		assert.equal(missItem.highConfidenceMiss, true);
		assert.equal(missItem.repair, undefined);
		assert.equal(missItem.protected, true);
		assert.ok(parseEvidenceCitation(missItem.citation!));
		const missNote = formatRecentEvidenceNote(missEvidence) ?? "";
		assert.match(missNote, /unresolved high-confidence miss/);
		assert.doesNotMatch(missNote, /repair-pair/);

		const visibleBase = makePractice("chat_phase3_corrupt_base", ["compose-rates"], BASE);
		const baseEvidence = buildRecentEvidence({ current: visibleBase, optimized: true, visibleMessages: visibleBase.messages });
		assert.ok(baseEvidence.items[0]!.dedupedFields?.includes("reasoning"));
		const corrupt = makePractice("chat_phase3_corrupt_cut", ["compose-rates"], BASE + 60_000);
		const marker = newCompactionMarker("Synthetic summary with corrupt cut", {
			firstKeptMessageId: "msg_missing_cut_target",
			tokensBefore: 10_000,
			at: iso(BASE + 120_000),
		});
		marker.id = "msg_phase3_corrupt_compaction";
		marker.timestamp = BASE + 120_000;
		corrupt.messages.push(marker);
		const corruptEvidence = buildRecentEvidence({ current: corrupt, optimized: true, visibleMessages: corrupt.messages });
		const corruptItem = corruptEvidence.items[0]!;
		assert.equal(corruptItem.dedupedFields, undefined, "a corrupt cut never asserts exact visibility");
		assert.match(formatRecentEvidenceNote(corruptEvidence) ?? "", /I get 10 from squaring/);

		const orphanRepair = makeIndependentRepair("chat_phase3_orphan_repair", ["compose-rates"], BASE);
		const orphanEvidence = buildRecentEvidence({ current: orphanRepair, optimized: true });
		const orphanItem = orphanEvidence.items[0]!;
		assert.equal(orphanItem.independent, true);
		assert.equal(orphanItem.repair, undefined);
		assert.doesNotMatch(formatRecentEvidenceNote(orphanEvidence) ?? "", /repair-pair/);
	});
});
