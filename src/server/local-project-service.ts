/**
 * LocalProjectService — watches CLI `inbox/` drops, drains snapshots idempotently
 * under the ledger write lock, aggregates daily Code Defense recommendations, and
 * launches `code_defense` sessions bound to a `LocalProjectSnapshot`
 * (Cognitive Harness 2.0, §6.2, §8.1).
 */

import fs from "node:fs";
import { LOCAL_PROJECT_FILES } from "../../config.ts";
import {
	assembleBoundedDefenseContext,
	scoreAndSelectHotspots,
	type CodeDefenseQuestionMode,
	type HotspotCandidate,
	type TestTelemetryRecord,
} from "../core/code-defense/index.ts";
import type {
	ChatRecord,
	LocalProjectDiffSlice,
	LocalProjectSnapshot,
	RecurringErrorEntry,
} from "../core/contracts.ts";
import { emit, type ServerEventType, type ServerEvents } from "../core/events.ts";
import { newUserMessage, type LhMessage } from "../core/native-messages.ts";
import type { ChatStore, EpistemicStore, LocalProjectStore } from "../core/ports.ts";
import { chatStore as defaultChatStore } from "../store/chats.ts";
import { epistemicStore as defaultEpistemicStore } from "../store/epistemic.ts";
import { localProjectStore as defaultLocalProjectStore } from "../store/local-project.ts";
import {
	registerQueueReadHook,
	type CodeDefenseSummary,
	type OnBeforeQueueReadHook,
} from "./queue-service.ts";
import { withLedgerWriteLock } from "./stores.ts";

export interface LocalProjectServiceDeps {
	localProjectStore: LocalProjectStore;
	chatStore: ChatStore;
	epistemicStore?: EpistemicStore;
	inboxDir?: string;
	debounceMs?: number;
	autoWatch?: boolean;
	withWriteLock?: <T>(fn: () => Promise<T> | T) => Promise<T>;
	emitEvent?: <K extends ServerEventType>(type: K, payload: ServerEvents[K]) => void;
	now?: () => Date;
}

export interface FlushInboxResult {
	appended: LocalProjectSnapshot[];
	skippedDuplicates: number;
	failedUnlinks: number;
	invalidFiles: number;
}

export interface DailyDefenseSummary {
	date: string;
	hasRecommendation: boolean;
	projectId?: string;
	projectName?: string;
	snapshotId?: string;
	commitCount: number;
	snapshotCount: number;
	hotspotCount: number;
	primarySymbol?: string;
	secondarySymbol?: string;
	questionMode?: CodeDefenseQuestionMode;
	suspicionScore?: number;
	recommendationText: string;
}

export interface StartCodeDefenseSessionInput {
	snapshotId: string;
	symbolName?: string;
}

export interface CodeDefenseSessionBinding {
	chatId: string;
	sessionKind: "code_defense";
	snapshotId: string;
	projectId: string;
	symbolNames: string[];
	questionMode: CodeDefenseQuestionMode;
	createdAt: string;
}

export interface StartCodeDefenseSessionResult {
	chat: ChatRecord;
	sessionKind: "code_defense";
	snapshot: LocalProjectSnapshot;
	selectedHotspots: HotspotCandidate<LocalProjectDiffSlice>[];
	questionMode: CodeDefenseQuestionMode;
	initialMessage: LhMessage;
}

export interface LocalProjectService {
	startWatcher(): void;
	stopWatcher(): void;
	isWatching(): boolean;
	flushInbox(): Promise<FlushInboxResult>;
	getDailyDefenseSummary(options?: { date?: string; flush?: boolean }): Promise<DailyDefenseSummary>;
	startCodeDefenseSession(input: StartCodeDefenseSessionInput): Promise<StartCodeDefenseSessionResult>;
	getSessionBinding(chatId: string): CodeDefenseSessionBinding | null;
}

const DEFAULT_DEBOUNCE_MS = 300;

function toTelemetryFromSnapshot(snapshot: LocalProjectSnapshot): TestTelemetryRecord | null {
	if (snapshot.exitCode === undefined && !snapshot.stderrExcerpt && !snapshot.testReport) {
		return null;
	}
	const passed = snapshot.testReport ? snapshot.testReport.passed : snapshot.exitCode === 0;
	const attemptsBeforePass = passed && snapshot.stderrExcerpt ? 2 : passed ? 0 : 1;
	return {
		projectId: snapshot.projectId,
		...(snapshot.command ? { command: snapshot.command } : {}),
		exitCode: snapshot.exitCode ?? (passed ? 0 : 1),
		passed,
		attemptsBeforePass,
		...(snapshot.stderrExcerpt ? { lastFailureExcerpt: snapshot.stderrExcerpt } : {}),
		...(snapshot.commitSha ? { commitSha: snapshot.commitSha } : {}),
		updatedAt: snapshot.capturedAt,
	};
}

function questionModeLabel(mode: CodeDefenseQuestionMode): string {
	switch (mode) {
		case "interleaving_walkthrough":
			return "Concurrency / Timing Interleaving Walkthrough";
		case "adversarial_input":
			return "Adversarial Boundary & Memory Input Probe";
		case "constraint_justification":
			return "Design Constraint & Invariant Justification";
		case "counterfactual_mutation":
			return "Counterfactual Code Mutation Probe";
	}
}

function buildInitialDefenseContextMessage(
	snapshot: LocalProjectSnapshot,
	projectName: string,
	selectedHotspots: ReadonlyArray<HotspotCandidate<LocalProjectDiffSlice>>,
	questionMode: CodeDefenseQuestionMode,
): string {
	const bounded = assembleBoundedDefenseContext(
		selectedHotspots.map((h) => ({
			filePath: h.filePath,
			symbolName: h.symbolName,
			diffText: h.entry.diffText,
		})),
		[],
		60,
	);

	const symbolList = selectedHotspots.map((h) => `${h.symbolName} (${h.filePath})`).join(", ");
	const headerLines = [
		`[CODE DEFENSE SESSION]`,
		`Project: ${projectName} (${snapshot.projectId})`,
		`Snapshot: ${snapshot.snapshotId} | Source: ${snapshot.source}${snapshot.branch ? ` | Branch: ${snapshot.branch}` : ""}${snapshot.commitSha ? ` | Commit: ${snapshot.commitSha.slice(0, 12)}` : ""}`,
		`Target Symbol(s): ${symbolList || "commit-level change"}`,
		`Verification Mode: ${questionMode} — ${questionModeLabel(questionMode)}`,
		`Protocol: <= 5 min oral verification, 1 primary question + at most 1 follow-up, zero workspace writes.`,
	];

	const parts = [headerLines.join("\n")];
	if (bounded.contextText.trim().length > 0) {
		parts.push(`Bounded Context (${bounded.totalLines} lines):\n\`\`\`diff\n${bounded.contextText}\n\`\`\``);
	}
	if (snapshot.stderrExcerpt && snapshot.stderrExcerpt.trim().length > 0) {
		const excerptLines = snapshot.stderrExcerpt.trim().split(/\r?\n/).slice(-12).join("\n");
		parts.push(`Recent Failure Telemetry Excerpt:\n\`\`\`\n${excerptLines}\n\`\`\``);
	}
	parts.push(
		`Begin Code Defense now by asking ONE targeted ${questionMode} question about ${selectedHotspots[0]?.symbolName ?? "the changed logic"}.`,
	);
	return parts.join("\n\n");
}

/**
 * Creates a `LocalProjectService` instance managing the inbox watcher,
 * idempotent inbox draining, daily aggregation, and Code Defense session creation.
 */
export function createLocalProjectService(deps: LocalProjectServiceDeps): LocalProjectService {
	const inboxDir = deps.inboxDir ?? LOCAL_PROJECT_FILES.inboxDir;
	const debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
	const withWriteLock = deps.withWriteLock ?? withLedgerWriteLock;
	const emitEvent = deps.emitEvent ?? emit;
	const now = deps.now ?? (() => new Date());

	let watcher: fs.FSWatcher | null = null;
	let debounceTimer: ReturnType<typeof setTimeout> | null = null;
	let stoppedExplicitly = false;
	let activeFlush: Promise<FlushInboxResult> | null = null;
	const bindingsByChatId = new Map<string, CodeDefenseSessionBinding>();

	function scheduleDebouncedFlush(): void {
		if (debounceTimer) clearTimeout(debounceTimer);
		debounceTimer = setTimeout(() => {
			debounceTimer = null;
			void flushInbox();
		}, debounceMs);
		debounceTimer.unref?.();
	}

	function startWatcher(): void {
		if (watcher) return;
		stoppedExplicitly = false;
		fs.mkdirSync(/* turbopackIgnore: true */ inboxDir, { recursive: true });
		watcher = fs.watch(
			/* turbopackIgnore: true */ inboxDir,
			{ persistent: false },
			(_eventType, fileName) => {
				if (typeof fileName === "string") {
					if (fileName.startsWith(".") || fileName.includes(".tmp-")) return;
				}
				scheduleDebouncedFlush();
			},
		);
		watcher.on("error", (err) => {
			console.warn("[local-project-service] inbox watcher error:", err);
		});
	}

	function stopWatcher(): void {
		stoppedExplicitly = true;
		if (debounceTimer) {
			clearTimeout(debounceTimer);
			debounceTimer = null;
		}
		if (watcher) {
			watcher.close();
			watcher = null;
		}
	}

	function ensureWatcherStarted(): void {
		if (deps.autoWatch !== false && !watcher && !stoppedExplicitly) {
			startWatcher();
		}
	}

	async function runFlushInbox(): Promise<FlushInboxResult> {
		const files = deps.localProjectStore.listInboxFiles();
		if (files.length === 0) {
			return { appended: [], skippedDuplicates: 0, failedUnlinks: 0, invalidFiles: 0 };
		}

		const appended: LocalProjectSnapshot[] = [];
		let skippedDuplicates = 0;
		let failedUnlinks = 0;
		let invalidFiles = 0;
		const touchedProjectIds = new Set<string>();

		await withWriteLock(async () => {
			for (const fileName of files) {
				const snapshot = deps.localProjectStore.readInboxSnapshot(fileName);
				if (!snapshot) {
					invalidFiles += 1;
					continue;
				}
				const isNew = deps.localProjectStore.appendSnapshot(snapshot);
				if (isNew) {
					appended.push(snapshot);
					touchedProjectIds.add(snapshot.projectId);
				} else {
					skippedDuplicates += 1;
				}
				try {
					const deleted = deps.localProjectStore.deleteInboxFile(fileName);
					if (!deleted) failedUnlinks += 1;
				} catch {
					failedUnlinks += 1;
				}
			}
		});

		for (const projectId of touchedProjectIds) {
			emitEvent("code-defense-changed", { projectId });
		}

		return {
			appended,
			skippedDuplicates,
			failedUnlinks,
			invalidFiles,
		};
	}

	async function flushInbox(): Promise<FlushInboxResult> {
		ensureWatcherStarted();
		if (activeFlush) return activeFlush;
		activeFlush = runFlushInbox().finally(() => {
			activeFlush = null;
		});
		return activeFlush;
	}

	async function getDailyDefenseSummary(
		options?: { date?: string; flush?: boolean },
	): Promise<DailyDefenseSummary> {
		if (options?.flush !== false) {
			await flushInbox();
		}
		const dayKey = (options?.date ?? now().toISOString()).slice(0, 10);
		const allSnapshots = deps.localProjectStore.readSnapshots();
		const todaysSnapshots = allSnapshots.filter((s) => s.capturedAt.slice(0, 10) === dayKey);

		if (todaysSnapshots.length === 0) {
			return {
				date: dayKey,
				hasRecommendation: false,
				commitCount: 0,
				snapshotCount: 0,
				hotspotCount: 0,
				recommendationText: "",
			};
		}

		const registry = deps.localProjectStore.readRegistry();
		const projectNames = new Map(registry.map((p) => [p.projectId, p.name]));
		const recurringErrors: RecurringErrorEntry[] =
			deps.epistemicStore?.readRecurringErrors() ?? [];

		const byProject = new Map<string, LocalProjectSnapshot[]>();
		for (const snap of todaysSnapshots) {
			const bucket = byProject.get(snap.projectId) ?? [];
			bucket.push(snap);
			byProject.set(snap.projectId, bucket);
		}

		interface CandidateRecommendation {
			projectId: string;
			projectName: string;
			snapshot: LocalProjectSnapshot;
			commitCount: number;
			snapshotCount: number;
			selected: HotspotCandidate<LocalProjectDiffSlice>[];
			questionMode: CodeDefenseQuestionMode;
			topScore: number;
		}

		let best: CandidateRecommendation | null = null;

		for (const [projectId, projectSnapshots] of byProject.entries()) {
			const commitKeys = new Set(
				projectSnapshots.map((s) => s.commitSha ?? s.snapshotId),
			);
			const projectName = projectNames.get(projectId) ?? projectId;

			for (const snap of projectSnapshots) {
				if (snap.diffSlices.length === 0) continue;
				const telemetry = toTelemetryFromSnapshot(snap);
				const result = scoreAndSelectHotspots(snap.diffSlices, telemetry, recurringErrors);
				const primary = result.selected[0];
				if (!primary || !result.questionMode) continue;

				const scoreWithHint = primary.score + (primary.entry.suspicionScore ?? 0);
				if (
					!best ||
					scoreWithHint > best.topScore ||
					(scoreWithHint === best.topScore && snap.capturedAt > best.snapshot.capturedAt)
				) {
					best = {
						projectId,
						projectName,
						snapshot: snap,
						commitCount: commitKeys.size,
						snapshotCount: projectSnapshots.length,
						selected: result.selected,
						questionMode: result.questionMode,
						topScore: scoreWithHint,
					};
				}
			}
		}

		if (!best) {
			return {
				date: dayKey,
				hasRecommendation: false,
				commitCount: new Set(todaysSnapshots.map((s) => s.commitSha ?? s.snapshotId)).size,
				snapshotCount: todaysSnapshots.length,
				hotspotCount: 0,
				recommendationText: "",
			};
		}

		const primarySymbol = best.selected[0]!.symbolName;
		const secondarySymbol = best.selected[1]?.symbolName;
		const symbolLabel = secondarySymbol ? `${primarySymbol}, ${secondarySymbol}` : primarySymbol;

		return {
			date: dayKey,
			hasRecommendation: true,
			projectId: best.projectId,
			projectName: best.projectName,
			snapshotId: best.snapshot.snapshotId,
			commitCount: best.commitCount,
			snapshotCount: best.snapshotCount,
			hotspotCount: best.selected.length,
			primarySymbol,
			...(secondarySymbol ? { secondarySymbol } : {}),
			questionMode: best.questionMode,
			suspicionScore: best.selected[0]!.score,
			recommendationText: `今日 ${best.projectName} 有 ${best.commitCount} 次提交，提取出 1 处高风险变更（${symbolLabel}）可做 5 分钟 Code Defense`,
		};
	}

	async function startCodeDefenseSession(
		input: StartCodeDefenseSessionInput,
	): Promise<StartCodeDefenseSessionResult> {
		let snapshot = deps.localProjectStore
			.readSnapshots()
			.find((s) => s.snapshotId === input.snapshotId);

		if (!snapshot) {
			await flushInbox();
			snapshot = deps.localProjectStore
				.readSnapshots()
				.find((s) => s.snapshotId === input.snapshotId);
		}
		if (!snapshot) {
			throw new Error(`LocalProjectSnapshot not found: ${input.snapshotId}`);
		}

		const recurringErrors = deps.epistemicStore?.readRecurringErrors() ?? [];
		const telemetry = toTelemetryFromSnapshot(snapshot);
		const scoringResult = scoreAndSelectHotspots(snapshot.diffSlices, telemetry, recurringErrors);

		let selectedHotspots = scoringResult.selected;
		let questionMode: CodeDefenseQuestionMode =
			scoringResult.questionMode ?? "counterfactual_mutation";

		if (input.symbolName) {
			const targetLower = input.symbolName.trim().toLowerCase();
			const matched = scoringResult.allScored.find(
				(c) =>
					c.symbolName.toLowerCase() === targetLower ||
					c.filePath.toLowerCase().includes(targetLower),
			);
			if (matched) {
				const coupled = scoringResult.selected.find((c) => c !== matched);
				selectedHotspots = coupled ? [matched, coupled] : [matched];
				questionMode = matched.recommendedMode;
			}
		}

		const registry = deps.localProjectStore.readRegistry();
		const projectName =
			registry.find((p) => p.projectId === snapshot.projectId)?.name ?? snapshot.projectId;

		const primaryLabel = selectedHotspots[0]?.symbolName ?? snapshot.snapshotId;
		const title = `Code Defense: ${projectName} — ${primaryLabel}`;
		const chat = deps.chatStore.createChat(title, "code_defense");
		const initialText = buildInitialDefenseContextMessage(
			snapshot,
			projectName,
			selectedHotspots,
			questionMode,
		);
		const initialMessage = newUserMessage(initialText);
		deps.chatStore.saveMessages(chat.id, [initialMessage]);

		const persistedChat = deps.chatStore.getChat(chat.id) ?? {
			...chat,
			messages: [initialMessage],
		};

		bindingsByChatId.set(chat.id, {
			chatId: chat.id,
			sessionKind: "code_defense",
			snapshotId: snapshot.snapshotId,
			projectId: snapshot.projectId,
			symbolNames: selectedHotspots.map((h) => h.symbolName),
			questionMode,
			createdAt: persistedChat.createdAt,
		});

		emitEvent("code-defense-changed", { projectId: snapshot.projectId });

		return {
			chat: persistedChat,
			sessionKind: "code_defense",
			snapshot,
			selectedHotspots,
			questionMode,
			initialMessage,
		};
	}

	if (deps.autoWatch ?? true) {
		startWatcher();
	}

	return {
		startWatcher,
		stopWatcher,
		isWatching: () => watcher !== null,
		flushInbox,
		getDailyDefenseSummary,
		startCodeDefenseSession,
		getSessionBinding: (chatId: string) => bindingsByChatId.get(chatId) ?? null,
	};
}

/** Convert a daily defense recommendation into the queue route's `CodeDefenseSummary` shape. */
export function toQueueCodeDefenseSummary(daily: DailyDefenseSummary): CodeDefenseSummary {
	return {
		pendingHotspots: daily.hasRecommendation ? daily.hotspotCount : 0,
		recentSnapshots: daily.snapshotCount,
		projects:
			daily.hasRecommendation && daily.projectId
				? [
						{
							projectId: daily.projectId,
							name: daily.projectName ?? daily.projectId,
							pendingHotspots: daily.hotspotCount,
						},
					]
				: [],
		message: daily.hasRecommendation ? daily.recommendationText : null,
		...(daily.hasRecommendation && daily.snapshotId
			? { latestSnapshotId: daily.snapshotId }
			: {}),
	};
}

/**
 * Registers the `GET /api/queue` pre-read hook via `registerQueueReadHook` so
 * queue reads lazily flush `inbox/` and surface `codeDefenseSummary`.
 */
export function attachLocalProjectQueueHook(
	service: LocalProjectService = localProjectService,
): () => void {
	const hook: OnBeforeQueueReadHook = async () => {
		await service.flushInbox();
		const daily = await service.getDailyDefenseSummary({ flush: false });
		return {
			codeDefenseSummary: toQueueCodeDefenseSummary(daily),
		};
	};
	registerQueueReadHook(hook);
	return () => registerQueueReadHook(undefined);
}

interface LocalProjectServiceGlobal {
	__dtudyLocalProjectService?: LocalProjectService;
	__dtudyLocalProjectQueueHookAttached?: boolean;
}

function getOrCreateSingletonService(): LocalProjectService {
	const g = globalThis as typeof globalThis & LocalProjectServiceGlobal;
	if (!g.__dtudyLocalProjectService) {
		const isBuildOrTest =
			process.env.NODE_ENV === "test" ||
			process.env.NEXT_PHASE === "phase-production-build";
		g.__dtudyLocalProjectService = createLocalProjectService({
			localProjectStore: defaultLocalProjectStore,
			chatStore: defaultChatStore,
			epistemicStore: defaultEpistemicStore,
			autoWatch: !isBuildOrTest,
		});
	}
	if (!g.__dtudyLocalProjectQueueHookAttached) {
		attachLocalProjectQueueHook(g.__dtudyLocalProjectService);
		g.__dtudyLocalProjectQueueHookAttached = true;
	}
	return g.__dtudyLocalProjectService;
}

export const localProjectService: LocalProjectService = getOrCreateSingletonService();
