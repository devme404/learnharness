/**
 * Dtudy store composition additions (thin seam) — Dtudy store adapters,
 * process-global ledger write mutex / active-lock registry, and boot hooks.
 * Re-exported by ./stores.ts and merged into the upstream composition root.
 */

import { chatStore } from "../store/chats.ts";
import { recoverQuizConfidence } from "../core/epistemic/quiz-confidence.ts";
import { epistemicStore } from "../store/epistemic.ts";
import { curriculumStore } from "../store/curriculum.ts";
import { drillBankStore } from "../store/drill-bank.ts";
import { derivedIndex } from "../store/derived-index/index.ts";
import { labRunner } from "../store/lab-runner.ts";
import { llamaEmbedClient } from "../store/llama-embed.ts";
import { localProjectStore } from "../store/local-project.ts";
import { diagnosticStore } from "../store/diagnostics.ts";
import { startHarnessStartup } from "./startup.ts";
import { isBuildInert } from "../../config.ts";
import { installIsolatedRuntimeNetworkGuard } from "./isolated-runtime.ts";

/** Dtudy wired adapters merged into the upstream composition root. */
export const dtudyStores = {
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
	diagnosticStore,
};

export { localProjectStore };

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
 * Dtudy boot seam: install the isolated-runtime network guard and start the
 * harness startup hooks around the upstream composition-root boot sequence.
 */
export function bootstrapDtudyComposition(runUpstreamBoot: () => void): void {
	if (isBuildInert()) return;
	installIsolatedRuntimeNetworkGuard();
	runUpstreamBoot();
	if (process.env.NODE_ENV !== "test") {
		void startHarnessStartup();
	}
}
