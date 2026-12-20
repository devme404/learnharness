/**
 * Phase 3 recent-evidence comparison — synthetic-only coverage for strict
 * occurrence identity, repair pairing, scope/time filtering, render vs
 * selection loss, CLI read-only sanitized output and fixed error codes.
 * Nothing here reads private data, real chats, credentials or the network.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { ChatRecord } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type {
	RecentEvidence,
	RecentEvidenceItem,
	RecentEvidenceSource,
} from "../src/core/recent-evidence.ts";
import {
	ContextEvidenceCompareCliError,
	buildEvidenceCompareReport,
	parseArgs,
} from "../scripts/context-evidence-compare.ts";
import { assistedPractice, cuedCheck, legacyRecall } from "./helpers/session-query-fixtures.ts";

const T0 = Date.parse("2026-03-01T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const scriptPath = path.join(repoRoot, "scripts", "context-evidence-compare.ts");
const tsxImport = import.meta.resolve("tsx");

function userMessage(id: string, timestamp: number | undefined, content: string): LhMessage {
	return {
		id,
		role: "user",
		content,
		...(timestamp !== undefined ? { timestamp } : {}),
	} as unknown as LhMessage;
}

function assistantMessage(id: string, timestamp: number, text: string): LhMessage {
	return {
		id,
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "provider",
		model: "model",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp,
	} as unknown as LhMessage;
}

function compactionMessage(id: string, timestamp: number): LhMessage {
	return {
		id,
		role: "custom",
		customType: "compaction",
		display: true,
		content: "SECRET_COMPACTION_SUMMARY",
		details: {},
		timestamp,
	} as unknown as LhMessage;
}

function savedRecord(
	id: string,
	courseId: string | undefined,
	messageTimestamp: number | undefined,
	completedAt: number | undefined,
	extra: Partial<ChatRecord> = {},
): ChatRecord {
	return {
		id,
		title: "SECRET_TITLE",
		createdAt: iso(T0 - 10_000),
		updatedAt: iso(T0 - 1_000),
		version: 3,
		kind: "teach",
		learningContext: courseId
			? { courseId, source: "course", targetNodeIds: ["node-a"] }
			: undefined,
		...(completedAt !== undefined ? { completedAt: iso(completedAt) } : {}),
		messages: [userMessage(`${id}_msg`, messageTimestamp, "SECRET_SAVED_TEXT")],
		...extra,
	};
}

function item(
	sessionId: string,
	atMs: number,
	kind: "miss" | "independent",
	target = "node-a",
	extra: Partial<RecentEvidenceItem> = {},
): RecentEvidenceItem {
	const source: RecentEvidenceSource = {
		sessionId,
		messageId: `m_${kind}_${atMs}`,
		messageIndex: 0,
		partIndex: 0,
		atMs,
		kind: kind === "miss" ? "answer" : "outcome",
		text: "SECRET_SOURCE_TEXT",
		citation: `lh-evidence://v1/${sessionId}/m_${kind}_${atMs}/0?messageIndex=0&kind=${kind === "miss" ? "answer" : "outcome"}&atMs=${atMs}`,
	};
	return {
		sessionId,
		sessionKind: "teach",
		currentSession: false,
		atMs,
		nodeIds: [target],
		correct: kind === "independent",
		question: "SECRET_QUESTION",
		evidenceId: `ev:${sessionId}:${source.messageId}:${source.partIndex}:${source.kind}`,
		source,
		citation: source.citation,
		...(kind === "miss" ? { highConfidenceMiss: true, confidence: 95 } : { independent: true }),
		...extra,
	};
}

function runCli(args: string[], cwd: string, isolatedRoot: string) {
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		NODE_ENV: "test",
		HOME: isolatedRoot,
		USERPROFILE: isolatedRoot,
		LH_DATA_DIR: path.join(isolatedRoot, "data"),
		LH_AUTH_FILE: path.join(isolatedRoot, "auth.json"),
		XDG_DATA_HOME: path.join(isolatedRoot, "xdg-data"),
	};
	return spawnSync(process.execPath, ["--import", tsxImport, scriptPath, ...args], {
		cwd,
		env,
		encoding: "utf8",
		timeout: 30_000,
	});
}

function snapshotDir(dir: string): string[] {
	return fs.readdirSync(dir).sort().map((name) => {
		const full = path.join(dir, name);
		const info = fs.lstatSync(full);
		return `${name}:${info.size}:${info.mtimeMs}:${fs.readFileSync(full, "utf8")}`;
	});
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

function makeIndependentPractice(record: ChatRecord, targets: string[]): ChatRecord {
	const clone = withPracticeTargets(record, targets);
	for (const message of clone.messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall" && block.name === "conclude") {
				Object.assign(block.arguments as Record<string, unknown>, {
					outcome: "solved",
					rung: null,
					missClass: null,
				});
			}
		}
	}
	return clone;
}

function withAnswerDetails(record: ChatRecord, update: (details: Record<string, unknown>) => void): ChatRecord {
	const clone = structuredClone(record);
	for (const message of clone.messages) {
		if (message.role !== "toolResult") continue;
		if (!message.details || typeof message.details !== "object") continue;
		update(message.details as Record<string, unknown>);
	}
	return clone;
}

describe("context-evidence-compare aggregation", () => {
	it("dual-runs one projected snapshot with [] visibility, allowed scope, strict pairs and sanitized output", () => {
		const current: ChatRecord = {
			id: "current_secret",
			title: "SECRET_CURRENT_TITLE",
			createdAt: iso(T0 - 20_000),
			updatedAt: iso(T0 + 100_000),
			version: 3,
			kind: "teach",
			completedAt: iso(T0 + 100_000),
			learningContext: { courseId: "course_secret", source: "course", targetNodeIds: ["node-a"] },
			messages: [
				userMessage("m0", T0, "SECRET_PREFIX_TEXT"),
				assistantMessage("m1", T0 + 1_000, "SECRET_FIRST_REPLY"),
				userMessage("m2", T0 + 2_000, "SECRET_SECOND_QUESTION"),
				compactionMessage("m3", T0 + 2_000),
				assistantMessage("m4", T0 + 3_000, "SECRET_FUTURE_REPLY"),
			],
		};
		const goodSaved = savedRecord("saved_good", "course_secret", T0 - 100, T0 - 10);
		const laterSaved = savedRecord("saved_not_yet", "course_secret", T0 - 100, T0 + 1_500);
		const noCompleted = savedRecord("saved_no_completed", "course_secret", T0 - 100, undefined);
		const missingTimestamp = savedRecord("saved_missing_ts", "course_secret", undefined, T0 - 10);
		const futureTimestamp = savedRecord("saved_future_ts", "course_secret", T0 + 5_000, T0 - 10);
		const outsideScope = {
			...savedRecord("saved_outside_scope", "course_secret", T0 - 100, T0 - 10),
			learningContext: { courseId: "course_secret", source: "course" as const, targetNodeIds: ["node-other"] },
		};
		const unknownScope = {
			...savedRecord("saved_unknown_scope", "course_secret", T0 - 100, T0 - 10),
			learningContext: { courseId: "course_secret", targetNodeIds: ["node-a"] },
		};
		const material = {
			...savedRecord("saved_material", "course_secret", T0 - 100, T0 - 10),
			learningContext: { courseId: "course_secret", source: "material" as const, targetNodeIds: ["node-a"] },
		};
		const otherCourse = savedRecord("saved_other_course", "course_other", T0 - 100, T0 - 10);
		const unsupported = savedRecord("saved_sidecar", "course_secret", T0 - 100, T0 - 10, { kind: "code_defense" });
		const records: ChatRecord[] = [
			current,
			goodSaved,
			laterSaved,
			noCompleted,
			missingTimestamp,
			futureTimestamp,
			outsideScope,
			unknownScope,
			material,
			otherCourse,
			unsupported,
		];

		const optimizedInputs: Array<{
			optimized: unknown;
			targetNodeIds: string[];
			visibleMessagesLength: number;
			allowed: string[] | null;
			savedIds: string[];
		}> = [];
		const baselineAllowed: Array<string[] | null> = [];
		const baselineItems: RecentEvidenceItem[][] = [
			[item("pair_1", 1_000, "miss"), item("pair_1", 2_000, "independent")],
			[item("pair_2", 3_000, "miss"), item("pair_2", 4_000, "independent")],
		];
		const optimizedItems: RecentEvidenceItem[][] = [
			[
				item("pair_1", 1_000, "miss"),
				item("pair_1", 2_000, "independent", "node-a", { dedupedFields: ["question"] }),
			],
			[item("pair_2", 4_000, "independent")],
		];
		let call = 0;
		const report = buildEvidenceCompareReport(records, undefined, {
			buildBaseline: (input) => {
				baselineAllowed.push(input.allowedNodeIds ? [...input.allowedNodeIds] : null);
				return { items: baselineItems[call] ?? [] };
			},
			buildOptimized: (input) => {
				optimizedInputs.push({
					optimized: input.optimized,
					targetNodeIds: input.targetNodeIds,
					visibleMessagesLength: input.visibleMessages.length,
					allowed: input.allowedNodeIds ? [...input.allowedNodeIds] : null,
					savedIds: (input.saved ?? []).map((record) => record.id),
				});
				const evidence: RecentEvidence = { items: optimizedItems[call] ?? [] };
				call++;
				return evidence;
			},
			formatBaseline: () => "0123456789",
			formatOptimized: (evidence) => "x".repeat(evidence.items.length * 5),
			now: (() => {
				let tick = 0;
				return () => (tick++ % 2 === 0 ? 0 : 2);
			})(),
		});

		assert.equal(optimizedInputs.length, 2);
		assert.equal(optimizedInputs[0]!.optimized, true);
		assert.deepEqual(optimizedInputs[0]!.targetNodeIds, ["node-a"]);
		assert.equal(optimizedInputs[0]!.visibleMessagesLength, 0);
		assert.equal(optimizedInputs[1]!.visibleMessagesLength, 0);
		assert.deepEqual(optimizedInputs[0]!.allowed, ["node-a"]);
		assert.deepEqual(baselineAllowed[0], ["node-a"]);
		assert.deepEqual(optimizedInputs[0]!.savedIds, ["saved_good"]);
		assert.deepEqual(optimizedInputs[1]!.savedIds, ["saved_good", "saved_not_yet"]);

		assert.equal(report.coverage.sessions.read, records.length);
		assert.equal(report.coverage.sessions.skipped.material, 1);
		assert.equal(report.coverage.sessions.skipped.unsupportedKind, 1);
		assert.equal(report.coverage.requests.applicable, 2);
		assert.equal(report.coverage.requests.withBaselineNote, 2);
		assert.equal(report.coverage.requests.withOptimizedNote, 2);
		assert.equal(report.coverage.crossSessionExcluded.noCompletedAt, 2);
		assert.equal(report.coverage.crossSessionExcluded.scopeUnknown, 2);
		assert.equal(report.coverage.crossSessionExcluded.scopeOutside, 2);
		assert.equal(report.coverage.crossSessionExcluded.missingTimestamp, 2);
		assert.equal(report.coverage.crossSessionExcluded.futureTimestamp, 2);
		assert.equal(report.coverage.completeness, "not-established");

		assert.deepEqual(report.chars, { baseline: 20, optimized: 15, delta: -5 });
		assert.deepEqual(report.latencyMs, { baseline: 4, optimized: 4 });
		assert.deepEqual(report.hits.highConfidenceMissRequests, { baseline: 2, optimized: 1 });
		assert.deepEqual(report.hits.independentSolutionRequests, { baseline: 2, optimized: 2 });
		assert.deepEqual(report.keyItems, {
			baseline: 4,
			optimized: 3,
			lost: 1,
			lostHighConfidenceMiss: 1,
			lostIndependent: 0,
		});
		assert.deepEqual(report.compression, { samples: 1, withEvidence: 1 });
		assert.deepEqual(report.pairedErrors, { baseline: 2, retained: 1, missing: 1 });
		assert.equal(report.dedup.optimizedItemsWithDedupedFields, 1);
		assert.equal(report.dedup.optimizedDedupedFields, 1);
		assert.equal(report.checks.dedupSkippedForUnknownVisibility, true);
		assert.equal(report.checks.visibilityKnown, false);
		assert.equal(report.pairDiagnostics.optimizedLinkedPairs, 0);
		assert.ok(report.missing.includes("cross-session-scope-unknown"));
		assert.ok(report.missing.includes("cross-session-scope-outside"));
		assert.ok(report.missing.includes("saved-completed-at-missing"));
		assert.ok(report.missing.includes("saved-timestamp-missing"));
		assert.ok(report.missing.includes("saved-future-timestamp"));
		assert.ok(report.missing.includes("material-sessions-skipped"));
		assert.ok(report.missing.includes("visibility-unknown-dedup-skipped"));

		const serialized = JSON.stringify(report);
		assert.doesNotMatch(serialized, /SECRET_|current_secret|course_secret|saved_good|node-a|[a-f0-9]{32,}/i);
	});

	it("separates selection loss from render loss/omitted-marker budget compression", () => {
		const current: ChatRecord = {
			id: "render_current",
			title: "SECRET",
			createdAt: iso(T0 - 1_000),
			updatedAt: iso(T0 + 1_000),
			version: 3,
			kind: "teach",
			learningContext: { courseId: "course-r", source: "course", targetNodeIds: ["node-a"] },
			messages: [
				userMessage("u0", T0, "SECRET"),
				assistantMessage("a0", T0 + 1_000, "SECRET"),
			],
		};
		const miss = item("render_current", 1_000, "miss", "node-a", {
			evidenceId: "ev:render_current:m_miss:0:answer",
			source: {
				sessionId: "render_current",
				messageId: "m_miss",
				messageIndex: 0,
				partIndex: 0,
				atMs: 1_000,
				kind: "answer",
				text: "SECRET",
				citation: "lh-evidence://v1/render_current/m_miss/0?messageIndex=0&kind=answer&atMs=1000",
			},
			citation: "lh-evidence://v1/render_current/m_miss/0?messageIndex=0&kind=answer&atMs=1000",
		});
		const repair = item("render_current", 2_000, "independent", "node-a", {
			evidenceId: "ev:render_current:m_repair:0:outcome",
			source: {
				sessionId: "render_current",
				messageId: "m_repair",
				messageIndex: 1,
				partIndex: 0,
				atMs: 2_000,
				kind: "outcome",
				text: "SECRET",
				citation: "lh-evidence://v1/render_current/m_repair/0?messageIndex=1&kind=outcome&atMs=2000",
			},
			citation: "lh-evidence://v1/render_current/m_repair/0?messageIndex=1&kind=outcome&atMs=2000",
		});
		const report = buildEvidenceCompareReport([current], undefined, {
			buildBaseline: () => ({ items: [miss, repair] }),
			buildOptimized: () => ({ items: [miss, repair] }),
			formatBaseline: () =>
				"- [teach] x — HIGH-CONFIDENCE MISS\n- [teach] x · independent solution",
			formatOptimized: (evidence) =>
				`- [E1] [teach] ${evidence.items[0]?.citation ?? ""} · HIGH-CONFIDENCE MISS\n- (older evidence omitted for brevity)`,
		});
		assert.equal(report.keyItems.lost, 0);
		assert.equal(report.render.optimizedItemsSelected, 2);
		assert.equal(report.render.optimizedItemsRendered, 1);
		assert.equal(report.render.optimizedKeyItemsRendered, 1);
		assert.equal(report.render.optimizedRenderLostKeyItems, 1);
		assert.equal(report.render.baselineKeyItemsRendered, 2);
		assert.equal(report.noteBudget.optimizedOmittedMarkers, 1);
		assert.equal(report.noteBudget.baselineOmittedMarkers, 0);
	});

	it("requires the rendered line marker and key status for optimized render accounting", () => {
		const current: ChatRecord = {
			id: "status_current",
			title: "SECRET",
			createdAt: iso(T0 - 1_000),
			updatedAt: iso(T0 + 1_000),
			version: 3,
			kind: "teach",
			learningContext: { courseId: "course-status", source: "course", targetNodeIds: ["node-a"] },
			messages: [
				userMessage("u0", T0, "SECRET"),
				assistantMessage("a0", T0 + 1_000, "SECRET"),
			],
		};
		const miss = item("status_current", 1_000, "miss");
		const report = buildEvidenceCompareReport([current], undefined, {
			buildBaseline: () => ({ items: [miss] }),
			buildOptimized: () => ({ items: [miss] }),
			formatBaseline: () => "- [teach] x — HIGH-CONFIDENCE MISS",
			formatOptimized: () => "- [E1] [teach] status omitted",
		});
		assert.equal(report.render.optimizedKeyItemsRendered, 0);
		assert.equal(report.render.optimizedRenderLostKeyItems, 1);
	});

	it("counts unresolved item identities conservatively as loss with type breakdown", () => {
		const current: ChatRecord = {
			id: "identity_current",
			title: "SECRET",
			createdAt: iso(T0 - 1_000),
			updatedAt: iso(T0 + 1_000),
			version: 3,
			kind: "teach",
			learningContext: { courseId: "course-identity", source: "course", targetNodeIds: ["node-a"] },
			messages: [
				userMessage("u0", T0, "SECRET"),
				assistantMessage("a0", T0 + 1_000, "SECRET"),
			],
		};
		const { evidenceId: _evidenceId, source: _source, citation: _citation, ...bare } =
			item("identity_current", 1_000, "miss");
		const report = buildEvidenceCompareReport([current], undefined, {
			buildBaseline: () => ({ items: [bare] }),
			buildOptimized: () => ({ items: [bare] }),
			formatBaseline: () => "- [teach] x — HIGH-CONFIDENCE MISS",
			formatOptimized: () => "- [E1] [teach] x · HIGH-CONFIDENCE MISS",
		});
		assert.deepEqual(report.identityResolution, {
			baselineResolvedBySource: 0,
			baselineResolvedByCatalog: 0,
			baselineUnresolved: 1,
			baselineKeyUnresolved: 1,
			optimizedResolvedBySource: 0,
			optimizedResolvedByCatalog: 0,
			optimizedUnresolved: 1,
			optimizedKeyUnresolved: 1,
		});
		assert.equal(report.keyItems.lost, 1);
		assert.equal(report.keyItems.lostHighConfidenceMiss, 1);
		assert.ok(report.missing.includes("item-identity-unresolved"));
	});

	it("does not pair a local plan slug or unknown-time success as a repair", () => {
		const current: ChatRecord = {
			id: "slug_current",
			title: "SECRET",
			createdAt: iso(T0 - 1_000),
			updatedAt: iso(T0 + 1_000),
			version: 3,
			kind: "teach",
			learningContext: { courseId: "course-s", source: "course", targetNodeIds: ["node-b", "node-c"] },
			tree: { version: 1, nodes: [{ id: "local-step", title: "Local" }], edges: [] },
			messages: [
				userMessage("u0", T0, "SECRET"),
				assistantMessage("a0", T0 + 1_000, "SECRET"),
			],
		};
		const localMiss = item("slug_current", 1_000, "miss", "local-step");
		const localRepair = item("slug_current", 2_000, "independent", "local-step");
		const noTimeMiss = item("slug_current", 3_000, "miss", "node-b", {
			evidenceId: "ev:slug_current:no_time_miss:0:answer",
			source: {
				sessionId: "slug_current",
				messageId: "no_time_miss",
				messageIndex: 0,
				partIndex: 0,
				atMs: null,
				kind: "answer",
			},
		});
		const noTimeRepair = item("slug_current", 4_000, "independent", "node-b", {
			evidenceId: "ev:slug_current:no_time_repair:0:outcome",
			source: {
				sessionId: "slug_current",
				messageId: "no_time_repair",
				messageIndex: 1,
				partIndex: 0,
				atMs: null,
				kind: "outcome",
			},
		});
		const report = buildEvidenceCompareReport([current], undefined, {
			buildBaseline: () => ({ items: [localMiss, localRepair, noTimeMiss, noTimeRepair] }),
			buildOptimized: () => ({ items: [localMiss, localRepair, noTimeMiss, noTimeRepair] }),
			formatBaseline: () => "- [teach] x",
			formatOptimized: () => "- [teach] x",
		});
		assert.equal(report.pairedErrors.baseline, 0);
		assert.equal(report.pairDiagnostics.localSlugTargetsExcluded, 1);
		assert.ok(report.pairDiagnostics.timeUnknown >= 1);
		assert.ok(report.missing.includes("pair-target-local-plan-slug"));
		assert.ok(report.missing.includes("pair-time-unknown"));
	});
});

describe("context-evidence-compare real API integration", () => {
	it("matches long truncated baseline fields by occurrence position without false loss", () => {
		const current = withAnswerDetails(structuredClone(cuedCheck), (details) => {
			details.correct = false;
			details.confidence = 95;
			details.thinking = "reason ".repeat(200);
			details.readingThinking = "reading ".repeat(40);
		});
		current.id = "chat_long_current";
		current.title = "SECRET_TITLE_TEXT";
		current.learningContext = { courseId: "course_long", source: "course", targetNodeIds: ["node_long"] };
		const answerIndex = current.messages.findIndex((message) => message.id === "msg_teach_answer");
		assert.ok(answerIndex >= 0);
		const after = assistantMessage("msg_after_answer", (current.messages[answerIndex]!.timestamp ?? T0) + 500, "SECRET_AFTER");
		current.messages.splice(answerIndex + 1, 0, after);

		const report = buildEvidenceCompareReport([current]);
		assert.ok(report.coverage.requests.applicable > 0);
		assert.ok(report.coverage.requests.withBaselineNote > 0);
		assert.ok(report.coverage.requests.withOptimizedNote > 0);
		assert.ok(report.keyItems.baseline > 0);
		assert.equal(report.keyItems.lost, 0);
		assert.equal(report.keyItems.lostHighConfidenceMiss, 0);
		assert.equal(report.render.optimizedRenderLostKeyItems, 0);
		assert.equal(report.missing.includes("item-identity-unresolved"), false);
		const serialized = JSON.stringify(report);
		assert.doesNotMatch(
			serialized,
			/chat_long|course_long|node_long|SECRET_|compose-rates|chain rule|[a-f0-9]{32,}/i,
		);
	});

	it("renders optimized key items by - [E#] line markers without embedding source URIs", () => {
		const current = withAnswerDetails(structuredClone(cuedCheck), (details) => {
			if ("confidence" in details) {
				details.correct = false;
				details.confidence = 95;
			}
		});
		current.id = "chat_render_real";
		current.title = "SECRET_TITLE_TEXT";
		current.learningContext = { courseId: "course_render", source: "course", targetNodeIds: ["compose-rates"] };
		const answerIndex = current.messages.findIndex((message) => message.id === "msg_teach_answer");
		assert.ok(answerIndex >= 0);
		const after = assistantMessage(
			"msg_after_render_answer",
			(current.messages[answerIndex]!.timestamp ?? T0) + 500,
			"SECRET_AFTER",
		);
		current.messages.splice(answerIndex + 1, 0, after);
		const report = buildEvidenceCompareReport([current]);
		assert.ok(report.keyItems.optimized > 0);
		assert.ok(report.render.optimizedItemsSelected > 0);
		assert.ok(report.render.optimizedKeyItemsRendered > 0);
		assert.equal(report.render.optimizedRenderLostKeyItems, 0);
		assert.equal(report.keyItems.lost, 0);
		assert.equal(report.missing.includes("item-identity-unresolved"), false);
	});

	it("recovers baseline identity through an unfiltered catalog when optimized scope or local slugs differ", () => {
		const current = withAnswerDetails(structuredClone(cuedCheck), (details) => {
			if ("confidence" in details) {
				details.correct = false;
				details.confidence = 95;
			}
		});
		current.id = "chat_bound_slug";
		current.title = "SECRET_BOUND";
		current.learningContext = {
			courseId: "course_bound",
			source: "course",
			targetNodeIds: ["local-bound-slug"],
		};
		current.tree = { version: 1, nodes: [{ id: "local-bound-slug", title: "Local" }], edges: [] };
		const answerIndex = current.messages.findIndex((message) => message.id === "msg_teach_answer");
		assert.ok(answerIndex >= 0);
		const after = assistantMessage(
			"msg_after_bound_answer",
			(current.messages[answerIndex]!.timestamp ?? T0) + 500,
			"SECRET_AFTER",
		);
		current.messages.splice(answerIndex + 1, 0, after);
		const report = buildEvidenceCompareReport([current]);
		assert.ok(report.keyItems.baseline >= 1);
		assert.ok(report.identityResolution.baselineResolvedByCatalog > 0);
		assert.equal(report.identityResolution.baselineUnresolved, 0);
		assert.equal(report.identityResolution.baselineKeyUnresolved, 0);
		assert.equal(report.missing.includes("item-identity-unresolved"), false);
	});

	it("does not pair a single course-bound plan slug as if it were an explicit graph target", () => {
		const current = withAnswerDetails(structuredClone(cuedCheck), (details) => {
			if ("confidence" in details) {
				details.correct = false;
				details.confidence = 95;
			}
		});
		current.id = "chat_bound_pair";
		current.title = "SECRET_BOUND_PAIR";
		current.learningContext = { courseId: "course_bound_pair", source: "course", targetNodeIds: ["node-bound"] };
		for (const message of current.messages) {
			if (message.role !== "assistant") continue;
			for (const block of message.content) {
				if (block.type === "toolCall" && block.name === "quiz") {
					delete (block.arguments as Record<string, unknown>).nodeId;
				}
			}
		}
		current.messages = current.messages.filter(
			(message) => !(message.role === "custom" && message.customType === "compaction"),
		);
		const practice = makeIndependentPractice(assistedPractice, ["node-bound"]);
		const lastTs = Math.max(...current.messages.map((message) => message.timestamp ?? 0));
		current.messages.push(
			...practice.messages.map((message) => ({
				...message,
				timestamp: (message.timestamp ?? 0) - (Date.parse(practice.updatedAt) - lastTs) + 1_000,
			})),
		);
		const finalTs = Math.max(...current.messages.map((message) => message.timestamp ?? 0));
		current.messages.push(assistantMessage("msg_after_bound_pair", finalTs + 1_000, "SECRET_AFTER"));
		current.updatedAt = iso(finalTs + 1_000);
		const report = buildEvidenceCompareReport([current]);
		assert.ok(report.hits.highConfidenceMissRequests.baseline >= 1);
		assert.ok(report.hits.independentSolutionRequests.baseline >= 1);
		assert.equal(report.pairedErrors.baseline, 0);
		assert.ok(report.pairDiagnostics.missingExplicitTarget >= 1);
		assert.ok(report.missing.includes("pair-target-missing"));
	});

	it("pairs a cross-session high-confidence miss with a later independent same-target practice success", () => {
		const miss = withAnswerDetails(structuredClone(cuedCheck), (details) => {
			details.correct = false;
			details.confidence = 95;
			details.thinking = "I am sure the rates add.";
		});
		miss.id = "chat_miss_saved";
		miss.title = "SECRET_MISS";
		miss.learningContext = { courseId: "course_pair", source: "course", targetNodeIds: ["node_pair"] };
		for (const message of miss.messages) {
			if (message.role !== "assistant") continue;
			for (const block of message.content) {
				if (block.type === "toolCall" && block.name === "quiz") {
					(block.arguments as Record<string, unknown>).nodeId = "node_pair";
				}
			}
		}
		const maxMissTimestamp = Math.max(...miss.messages.map((message) => message.timestamp ?? 0));
		miss.completedAt = iso(maxMissTimestamp + 1_000);
		miss.updatedAt = iso(maxMissTimestamp + 1_000);

		const practice = makeIndependentPractice(assistedPractice, ["node_pair"]);
		practice.id = "chat_practice_current";
		practice.title = "SECRET_PRACTICE";
		practice.learningContext = { courseId: "course_pair", source: "course", targetNodeIds: ["node_pair"] };
		const lastTimestamp = Math.max(...practice.messages.map((message) => message.timestamp ?? 0));
		practice.messages.push(assistantMessage("msg_practice_after", lastTimestamp + 1_000, "SECRET_AFTER"));
		practice.updatedAt = iso(lastTimestamp + 1_000);

		const report = buildEvidenceCompareReport([practice, miss]);
		assert.ok(report.hits.highConfidenceMissRequests.baseline >= 1);
		assert.ok(report.hits.independentSolutionRequests.baseline >= 1);
		assert.equal(report.pairedErrors.baseline, 1);
		assert.equal(report.pairedErrors.retained, 1);
		assert.equal(report.pairedErrors.missing, 0);
		assert.equal(report.pairDiagnostics.optimizedLinkedPairs, 1);
		assert.equal(report.keyItems.lostHighConfidenceMiss, 0);
		assert.equal(report.keyItems.lostIndependent, 0);
		const serialized = JSON.stringify(report);
		assert.doesNotMatch(
			serialized,
			/chat_miss|chat_practice|course_pair|node_pair|SECRET_|compose-rates|chain rule|[a-f0-9]{32,}/i,
		);
	});

	it("runs real default and optimized APIs on synthetic chats and reports sanitized aggregates", () => {
		const current = structuredClone(cuedCheck);
		current.id = "chat_secret_current";
		current.title = "SECRET_TITLE_TEXT";
		current.learningContext = { courseId: "course_secret", source: "course", targetNodeIds: ["node_secret"] };
		const saved = structuredClone(legacyRecall);
		saved.id = "chat_secret_saved";
		saved.learningContext = { courseId: "course_secret", source: "course", targetNodeIds: ["node_secret"] };
		saved.completedAt = iso(Date.parse(saved.updatedAt) + 1_000);
		const report = buildEvidenceCompareReport([current, saved]);
		assert.equal(report.kind, "phase3-context-evidence-compare");
		assert.ok(report.coverage.requests.applicable > 0);
		assert.equal(report.keyItems.lost, 0);
		assert.equal(report.checks.identityByOccurrence, true);
		const serialized = JSON.stringify(report);
		assert.doesNotMatch(
			serialized,
			/chat_secret|course_secret|node_secret|SECRET_|compose-rates|chain rule|[a-f0-9]{32,}/i,
		);
	});
});

describe("context-evidence-compare CLI", () => {
	it("reads an explicit source read-only, emits sanitized aggregate JSON, and rejects bad arguments with fixed codes", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-evidence-compare-"));
		try {
			const sourceDir = path.join(root, "source");
			const cwdDir = path.join(root, "cwd");
			const isolated = path.join(root, "isolated");
			fs.mkdirSync(sourceDir);
			fs.mkdirSync(cwdDir);
			fs.mkdirSync(isolated);

			const current = structuredClone(cuedCheck);
			current.id = "chat_secret_cli";
			current.title = "SECRET_TITLE_TEXT";
			current.learningContext = { courseId: "course_secret", source: "course", targetNodeIds: ["node_secret"] };
			const saved = structuredClone(legacyRecall);
			saved.id = "chat_secret_cli_saved";
			saved.learningContext = { courseId: "course_secret", source: "course", targetNodeIds: ["node_secret"] };
			saved.completedAt = iso(Date.parse(saved.updatedAt) + 1_000);
			fs.writeFileSync(path.join(sourceDir, "chat_secret_cli.json"), JSON.stringify(current));
			fs.writeFileSync(path.join(sourceDir, "chat_secret_cli_saved.json"), JSON.stringify(saved));
			fs.writeFileSync(path.join(sourceDir, "bad.json"), "{");
			const before = snapshotDir(sourceDir);

			const run = runCli(["--source", sourceDir], cwdDir, isolated);
			assert.equal(run.status, 0, run.stderr);
			assert.equal(run.stderr, "");
			assert.deepEqual(snapshotDir(sourceDir), before);
			assert.deepEqual(fs.readdirSync(cwdDir), []);

			const report = JSON.parse(run.stdout) as {
				kind: string;
				coverage: { source: { filesRead: number }; requests: { applicable: number }; completeness: string };
				checks: {
					readOnly: boolean;
					writesPerformed: number;
					networkRequests: number;
					hashesInReport: boolean;
					visibilityKnown: boolean;
					dedupSkippedForUnknownVisibility: boolean;
				};
				dedup: { visibility: string };
				missing: string[];
			};
			assert.equal(report.kind, "phase3-context-evidence-compare");
			assert.equal(report.coverage.source.filesRead, 2);
			assert.ok(report.coverage.requests.applicable > 0);
			assert.equal(report.coverage.completeness, "not-established");
			assert.equal(report.checks.readOnly, true);
			assert.equal(report.checks.writesPerformed, 0);
			assert.equal(report.checks.networkRequests, 0);
			assert.equal(report.checks.hashesInReport, false);
			assert.equal(report.checks.visibilityKnown, false);
			assert.equal(report.checks.dedupSkippedForUnknownVisibility, true);
			assert.equal(report.dedup.visibility, "unknown-skipped");
			assert.ok(report.missing.includes("source-entries-skipped"));
			assert.ok(report.missing.includes("visibility-unknown-dedup-skipped"));
			assert.doesNotMatch(
				run.stdout,
				/chat_secret|course_secret|node_secret|SECRET_|compose-rates|chain rule|[a-f0-9]{32,}|context-evidence-compare-/i,
			);

			assert.throws(
				() => parseArgs([]),
				(error: unknown) =>
					error instanceof ContextEvidenceCompareCliError && error.code === "source-required",
			);
			assert.throws(
				() => parseArgs(["--source", "x", "--max-files", "0"]),
				(error: unknown) =>
					error instanceof ContextEvidenceCompareCliError && error.code === "invalid-integer",
			);
			const symlink = path.join(root, "linked-source");
			fs.symlinkSync(sourceDir, symlink);
			const bad = runCli(["--source", symlink], cwdDir, isolated);
			assert.notEqual(bad.status, 0);
			assert.equal(bad.stdout, "");
			assert.equal(bad.stderr.trim(), "context-evidence-compare: source-symlink");
			assert.equal(bad.stderr.includes(sourceDir), false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
