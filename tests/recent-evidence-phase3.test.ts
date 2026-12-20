import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { ANTIGRAVITY_PROVIDER } from "../src/core/contracts/antigravity.ts";
import {
	buildRecentEvidence,
	formatRecentEvidenceNote,
	parseEvidenceCitation,
	serializeEvidenceCitation,
} from "../src/core/recent-evidence.ts";
import { assistedPractice, cuedCheck, newSession } from "./helpers/session-query-fixtures.ts";

const iso = (ms: number) => new Date(ms).toISOString();

function courseRecord(record: ChatRecord, courseId: string, id = record.id): ChatRecord {
	return {
		...structuredClone(record),
		id,
		learningContext: { courseId, source: "course", goal: "Test goal" },
	};
}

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

function withPracticeTargets(record: ChatRecord, targets: string[]): ChatRecord {
	const clone = structuredClone(record);
	for (const message of clone.messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall" && block.name === "problem") {
				(block.arguments as Record<string, unknown>).target = [...targets];
			}
		}
	}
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

describe("recent evidence phase 3 optimized projection", () => {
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
		assert.match(note, /source: lh-evidence:\/\/v1\//);
		assert.match(note, /UNIQUE_REASONING_START/);
		const renderedCitation = note.match(/lh-evidence:\/\/v1\/[^\s]+/)?.[0];
		assert.ok(renderedCitation);
		assert.equal(parseEvidenceCitation(renderedCitation)?.messageId, "msg_teach_answer");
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
		assert.ok(note.includes(miss.id), "miss citation/source is present in the note");
		assert.ok(note.includes(repair.id), "repair citation/source is present in the note");
		assert.ok((note.match(/repair-pair:/g) ?? []).length >= 2, "neither half is dropped or truncated");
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
		assert.match(visibleNote, /already visible in current context; ref ev:/);
		assert.doesNotMatch(visibleNote, /I get 10 from squaring/);
		assert.match(visibleNote, /source: lh-evidence:\/\/v1\//);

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
		const compactedEvidence = buildRecentEvidence({ current: compacted, optimized: true });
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
		const cliEvidence = buildRecentEvidence({ current: cli, optimized: true });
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
		const errorEvidence = buildRecentEvidence({ current: errored, optimized: true });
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
});
