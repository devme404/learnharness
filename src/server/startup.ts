/**
 * Server startup hooks — idempotent v1->v2 migration and self-healing epistemic
 * sync reconciliation, guarded once per process via `globalThis`.
 */

import type {
	ChatStore,
	DerivedIndexPort,
	EpistemicStore,
	HypergraphStore,
} from "../core/ports.ts";
import { migrateLegacyGraphAndFlashcards } from "./migration-v1.ts";
import { reconcilePendingEpistemicSync } from "./epistemic-sync.ts";
import { startMaintenanceScheduler } from "./maintenance-scheduler.ts";
import { startChapterPreparationWatcher } from "./chapter-preparation.ts";
import { startLearningSummaryExport } from "./learning-summary.ts";
import { startLearningChannel } from "./learning-channel.ts";
import { stores, withLedgerWriteLock } from "./stores.ts";
import { isBuildInert } from "../../config.ts";

export interface HarnessStartupDeps {
	chatStore?: ChatStore;
	hypergraphStore?: HypergraphStore;
	epistemicStore?: EpistemicStore;
	derivedIndex?: DerivedIndexPort;
	flashcardsDir?: string;
	writeLock?: <T>(fn: () => Promise<T> | T) => Promise<T>;
}

export interface HarnessStartupResult {
	skipped: boolean;
	migrated: boolean;
	reconciled: boolean;
}

/**
 * Runs idempotent v1 legacy graph/flashcard migration and epistemic sync
 * reconciliation once per server process when called with default dependencies.
 */
export async function runHarnessStartupHooks(
	deps?: HarnessStartupDeps,
): Promise<HarnessStartupResult> {
	if (isBuildInert()) return { skipped: true, migrated: false, reconciled: false };
	const globalRegistry = globalThis as Record<PropertyKey, unknown>;
	const guardKey = Symbol.for("lh.harness.startup.v1");
	if (!deps) {
		if (globalRegistry[guardKey]) {
			return { skipped: true, migrated: false, reconciled: false };
		}
		globalRegistry[guardKey] = true;
	}

	// Yield one microtask so boot-time invocations from stores.ts observe
	// fully initialized module exports.
	await Promise.resolve();

	const hypergraphStore = deps?.hypergraphStore ?? stores.graphStore;
	const epistemicStore = deps?.epistemicStore ?? stores.epistemicStore;
	const chatStore = deps?.chatStore ?? stores.chatStore;
	const derivedIndex = deps?.derivedIndex ?? stores.derivedIndex;
	const writeLock = deps?.writeLock ?? withLedgerWriteLock;

	let migrated = false;
	try {
		await migrateLegacyGraphAndFlashcards({
			hypergraphStore,
			epistemicStore,
			derivedIndex,
			...(deps?.flashcardsDir ? { flashcardsDir: deps.flashcardsDir } : {}),
			writeLock,
		});
		migrated = true;
	} catch (err) {
		console.error("[startup] legacy graph/flashcard migration failed:", err);
	}

	let reconciled = false;
	try {
		await reconcilePendingEpistemicSync({
			chatStore,
			graphStore: hypergraphStore,
			epistemicStore,
			derivedIndex,
		});
		reconciled = true;
	} catch (err) {
		console.error("[startup] epistemic sync reconciliation failed:", err);
	}

	// The learning summary is published in every environment (tests isolate
	// XDG_DATA_HOME), because a running app must keep its reader current.
	try {
		await startLearningSummaryExport();
	} catch (err) {
		console.error("[startup] learning summary export failed to start:", err);
	}

	try {
		const channel = startLearningChannel();
		if (channel.status !== "listening" && channel.reason) {
			console.error(`[startup] learning channel disabled: ${channel.reason}`);
		}
	} catch (err) {
		console.error("[startup] learning channel start failed:", err);
	}

	if (process.env.NODE_ENV !== "test") {
		try {
			startMaintenanceScheduler();
		} catch (err) {
			console.error("[startup] maintenance scheduler start failed:", err);
		}
		try {
			startChapterPreparationWatcher();
		} catch (err) {
			console.error(
				"[startup] chapter preparation watcher start failed:",
				err,
			);
		}
	}

	return { skipped: false, migrated, reconciled };
}

/** Starts the boot hooks once per process and exposes their completion. */
export function startHarnessStartup(): Promise<HarnessStartupResult> {
	const g = globalThis as Record<PropertyKey, unknown>;
	const promiseKey = Symbol.for("lh.harness.startup.promise.v1");
	const existing = g[promiseKey] as
		| Promise<HarnessStartupResult>
		| undefined;
	if (existing) return existing;
	const promise = runHarnessStartupHooks();
	g[promiseKey] = promise;
	return promise;
}

/** Waits for the boot hooks (including the initial summary publish) to settle. */
export async function waitForHarnessStartup(): Promise<HarnessStartupResult> {
	const g = globalThis as Record<PropertyKey, unknown>;
	const pending = g[Symbol.for("lh.harness.startup.promise.v1")] as
		| Promise<HarnessStartupResult>
		| undefined;
	if (!pending) return { skipped: true, migrated: false, reconciled: false };
	return pending;
}
