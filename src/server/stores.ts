/**
 * THE COMPOSITION ROOT for storage — the single place concrete store
 * adapters are wired. Everything else (core, services, agents) codes against
 * the port types in core/ports.ts and receives instances through this
 * module. Swapping the fs adapter for SQLite later changes exactly this
 * file (and the adapter implementations in src/store/).
 */

import { chatStore } from "../store/chats.ts";
import { graphStore } from "../store/graph.ts";
import { recoverQuizConfidence } from "../core/epistemic/quiz-confidence.ts";
import { epistemicStore } from "../store/epistemic.ts";
import { curriculumStore } from "../store/curriculum.ts";
import { drillBankStore } from "../store/drill-bank.ts";
import { derivedIndex } from "../store/derived-index/index.ts";
import { labRunner } from "../store/lab-runner.ts";
import { llamaEmbedClient } from "../store/llama-embed.ts";
import { localProjectStore } from "../store/local-project.ts";
import { sourceOrganizationStore } from "../store/source-organization.ts";
import { jobStore } from "../store/jobs.ts";
import { settingsStore } from "../store/settings.ts";
import { themeStore } from "../store/themes.ts";
import { diagnosticStore } from "../store/diagnostics.ts";
import { resolveSettings, type EffectiveSettings } from "../core/settings-resolution.ts";
import { syncCustomProvider } from "./custom-provider.ts";
import { configureWorkerRequestAdmission } from "../agent/worker-request-admission.ts";
import { startHarnessStartup } from "./startup.ts";
import { isBuildInert } from "../../config.ts";
import { installIsolatedRuntimeNetworkGuard } from "./isolated-runtime.ts";

/** The wired adapters. Satisfies core/graph.ts's GraphDeps structurally. */
export const stores = {
	chatStore,
	graphStore,
	epistemicStore: {
		...epistemicStore,
		readEvents(includeArchived = false) {
			return recoverQuizConfidence(epistemicStore.readEvents(includeArchived), chatStore.getChat);
		},
	},
	curriculumStore,
	drillBankStore,
	derivedIndex,
	labRunner,
	llamaEmbedClient,
	localProjectStore,
	sourceOrganizationStore,
	jobStore,
	settingsStore,
	themeStore,
	diagnosticStore,
};

export { localProjectStore };

export type Stores = typeof stores;

// ─── Process-global ledger write mutex & TOCTOU active-lock registry ─────────

interface LedgerMutexState {
	tail: Promise<void>;
}

interface ActiveLocksState {
	activeChatIds: Set<string>;
	activeProblemNodeIdsByChat: Map<string, Set<string>>;
}

interface DtudyStoreGlobals {
	__dtudyLedgerMutex?: LedgerMutexState;
	__dtudyActiveLocks?: ActiveLocksState;
}

function getLedgerMutex(): LedgerMutexState {
	const g = globalThis as typeof globalThis & DtudyStoreGlobals;
	return (g.__dtudyLedgerMutex ??= { tail: Promise.resolve() });
}

function getActiveLocksState(): ActiveLocksState {
	const g = globalThis as typeof globalThis & DtudyStoreGlobals;
	return (g.__dtudyActiveLocks ??= {
		activeChatIds: new Set<string>(),
		activeProblemNodeIdsByChat: new Map<string, Set<string>>(),
	});
}

/**
 * Strict FIFO async write lock backed by `globalThis.__dtudyLedgerMutex`.
 * Serializes authoritative source-of-truth ledger writes only — read queries
 * and derived index searches never acquire this lock.
 */
export async function withLedgerWriteLock<T>(fn: () => Promise<T> | T): Promise<T> {
	const mutex = getLedgerMutex();
	const prev = mutex.tail;
	let release!: () => void;
	mutex.tail = new Promise<void>((resolve) => {
		release = resolve;
	});
	await prev;
	try {
		return await fn();
	} finally {
		release();
	}
}

/**
 * Process-global TOCTOU guard backed by `globalThis.__dtudyActiveLocks`.
 * Tracks active turns (`chatId`) and active practice problem `nodeIds` so
 * background consolidation skips splitting/merging nodes currently in play.
 */
export const activeLockRegistry = {
	registerTurn(chatId: string): void {
		getActiveLocksState().activeChatIds.add(chatId);
	},
	unregisterTurn(chatId: string): void {
		getActiveLocksState().activeChatIds.delete(chatId);
	},
	isTurnActive(chatId: string): boolean {
		return getActiveLocksState().activeChatIds.has(chatId);
	},
	setActiveProblemNodes(chatId: string, nodeIds: ReadonlyArray<string>): void {
		const state = getActiveLocksState();
		if (nodeIds.length === 0) {
			state.activeProblemNodeIdsByChat.delete(chatId);
			return;
		}
		state.activeProblemNodeIdsByChat.set(chatId, new Set(nodeIds));
	},
	clearActiveProblemNodes(chatId: string): void {
		getActiveLocksState().activeProblemNodeIdsByChat.delete(chatId);
	},
	getActiveProblemNodeIds(): Set<string> {
		const combined = new Set<string>();
		for (const nodeSet of getActiveLocksState().activeProblemNodeIdsByChat.values()) {
			for (const nodeId of nodeSet) combined.add(nodeId);
		}
		return combined;
	},
	isNodeLocked(nodeId: string): boolean {
		for (const nodeSet of getActiveLocksState().activeProblemNodeIdsByChat.values()) {
			if (nodeSet.has(nodeId)) return true;
		}
		return false;
	},
	snapshot(): { activeChatIds: string[]; activeProblemNodeIds: string[] } {
		const state = getActiveLocksState();
		return {
			activeChatIds: [...state.activeChatIds],
			activeProblemNodeIds: [...this.getActiveProblemNodeIds()],
		};
	},
};

/**
 * The resolved view of the settings record (core/settings-resolution.ts):
 * every knob concrete over its factory default — EXCEPT MODELS (BYOK all
 * the way down, owner 2026-09-22): no factory pins exist, so unset model
 * slots resolve to null and per-need refusal gates fire downstream. Read
 * fresh on every call — the record is a small file and turns are rare, so
 * no caching layer (stale toggles after a settings PUT would be worse).
 */
export function effectiveSettings(): EffectiveSettings {
	return resolveSettings(settingsStore.readSettings());
}

if (!isBuildInert()) {
	installIsolatedRuntimeNetworkGuard();
	// Runtime policy is supplied at the composition root, never imported by agents.
	configureWorkerRequestAdmission(() => effectiveSettings().agent.workerRequestConcurrency);
	// Boot: register the custom endpoint (when configured) into piModels(); the
	// POST /api/custom-provider route re-syncs after every connect.
	syncCustomProvider();

	if (process.env.NODE_ENV !== "test") {
		void startHarnessStartup();
	}
}
