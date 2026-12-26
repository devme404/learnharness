/**
 * Graph provenance/cost/source cache regressions: warm reads avoid repeated
 * full chat and graph scans while every file/ledger change stays visible.
 * Synthetic fixtures only, under an isolated LH_DATA_DIR.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, test } from "node:test";
import type { ExtractionRunUsage } from "../src/core/contracts.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-graph-summary-cache-"));
process.env.LH_DATA_DIR = TMP;

const { stores } = await import("../src/server/stores.ts");
const { sourceDirectory } = await import("../src/server/source-organization.ts");
const {
	cachedDerivedGraph,
	graphCosts,
	graphCounts,
	graphView,
} = await import("../src/server/graph.ts");
const { graphSnapshot } = await import("../src/core/graph.ts");
const { PATHS } = await import("../config.ts");

const chatsDir = PATHS.chats;
const graphDir = PATHS.graph;
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

beforeEach(() => {
	fs.rmSync(chatsDir, { recursive: true, force: true });
	fs.mkdirSync(chatsDir, { recursive: true });
	fs.rmSync(graphDir, { recursive: true, force: true });
	stores.chatStore.listChats(); // prune summary/cost caches for the cleared directory
});

function countParses<T>(fn: () => T): { value: T; parses: number } {
	const original = JSON.parse;
	let parses = 0;
	JSON.parse = ((...args: unknown[]) => {
		parses++;
		return (original as (...args: unknown[]) => unknown)(...args);
	}) as typeof JSON.parse;
	try {
		return { value: fn(), parses };
	} finally {
		JSON.parse = original;
	}
}

function extractionRun(startedAt: number): ExtractionRunUsage {
	const usage = (input: number, output: number) => ({
		inputTokens: input,
		outputTokens: output,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
	});
	return {
		startedAt,
		at: new Date(startedAt).toISOString(),
		durationMs: 5,
		stats: { nodes: 1, chains: 0 },
		stages: {
			extractor: { model: "unknown:fixture", steps: [usage(10, 5)] },
			auditor: { model: "unknown:fixture", steps: [usage(4, 2)] },
		},
	};
}

function syntheticMessages(prefix: string, count: number): Array<Record<string, unknown>> {
	return Array.from({ length: count }, (_, index) => ({
		id: `${prefix}_m_${index}`,
		role: index % 2 === 0 ? "user" : "assistant",
		content: index % 2 === 0
			? `Synthetic transcript ${prefix} question ${index} with enough content to represent a real turn.`
			: [{ type: "text", text: `Synthetic transcript ${prefix} answer ${index} with enough content to represent a real turn.` }],
		timestamp: index + 1,
	}));
}

test("graph provenance labels use validated summaries and reflect renames without full chat reads", async () => {
	const chats = [];
	for (let index = 0; index < 12; index++) {
		const chat = stores.chatStore.createChat(`Graph source ${index}`);
		stores.chatStore.saveMessages(chat.id, syntheticMessages(`src${index}`, 80) as never);
		chats.push(chat);
	}
	stores.chatStore.listChats(); // warm summaries

	const noteId = "src_synthetic_note";
	stores.graphStore.upsertSource({ id: noteId, filePath: "/vault/synthetic note.md", importedAt: "2026-01-01T00:00:00.000Z" });
	for (const [index, sourceId] of [chats[0]!.id, chats[1]!.id, noteId].entries()) {
		stores.graphStore.appendNode({
			id: `n_provenance_${index}`,
			name: `Provenance ${index}`,
			statement: `Provenance statement ${index}`,
			aliases: [],
			createdAt: "2026-01-01T00:00:00.000Z",
			provenance: [{ chatId: sourceId, messageId: "m1" }],
		});
	}

	let getChatCalls = 0;
	const deps = {
		chatStore: {
			...stores.chatStore,
			getChat: (id: string) => {
				getChatCalls++;
				return stores.chatStore.getChat(id);
			},
		},
		graphStore: stores.graphStore,
	};
	const snapshot = graphSnapshot(deps);
	assert.equal(getChatCalls, 0, "provenance labels never open full transcripts");
	assert.equal(snapshot.sessions[chats[0]!.id], "Graph source 0");
	assert.equal(snapshot.sessions[chats[1]!.id], "Graph source 1");
	assert.equal(snapshot.fileSources[noteId], "/vault/synthetic note.md");
	assert.equal(snapshot.sessions[noteId], undefined);

	stores.chatStore.renameChat(chats[0]!.id, "Renamed graph source");
	const refreshed = graphSnapshot(deps);
	assert.equal(getChatCalls, 0);
	assert.equal(refreshed.sessions[chats[0]!.id], "Renamed graph source", "rename invalidates the summary used by provenance");
	assert.equal(snapshot.sessions[chats[0]!.id], "Graph source 0", "previous snapshots stay stable");
});

test("graphCosts reuses validated compact extraction entries and revalidates file changes", (t) => {
	const chats = [];
	for (let index = 0; index < 24; index++) {
		const chat = stores.chatStore.createChat(`Cost source ${index}`);
		stores.chatStore.saveMessages(chat.id, syntheticMessages(`cost${index}`, 40) as never);
		chats.push(chat);
	}
	for (const index of [0, 3, 7, 15]) {
		stores.chatStore.appendExtractionUsage(chats[index]!.id, extractionRun(1000 + index));
	}

	const cold = countParses(() => graphCosts());
	assert.equal(cold.parses, chats.length, "cold cost read parses each chat once, not list + getChat twice");
	assert.equal(cold.value.runs.length, 4);

	const warm = countParses(() => graphCosts());
	assert.equal(warm.parses, 0, "warm cost read parses no unchanged chat");
	assert.deepEqual(warm.value, cold.value);

	stores.chatStore.appendExtractionUsage(chats[1]!.id, extractionRun(2000));
	const changed = countParses(() => graphCosts());
	assert.equal(changed.parses, 1, "only the changed chat record is re-read");
	assert.equal(changed.value.runs.length, 5);
	assert.equal(changed.value.runs.some((run) => run.startedAt === 2000), true);

	const removedId = chats[15]!.id;
	assert.equal(stores.chatStore.deleteChat(removedId), true);
	const deleted = countParses(() => graphCosts());
	assert.equal(deleted.parses, 0, "deleting a cached chat needs no reread of siblings");
	assert.equal(deleted.value.runs.some((run) => run.startedAt === 1015), false);

	t.mock.method(console, "error", () => {});
	fs.writeFileSync(path.join(chatsDir, `${chats[3]!.id}.json`), "{ not valid json");
	const corrupt = countParses(() => graphCosts());
	assert.equal(corrupt.parses, 1, "corrupt file is re-read and removed from cost cache");
	assert.equal(corrupt.value.runs.length, 3);
	assert.equal(corrupt.value.runs.some((run) => run.startedAt === 1003), false);
});

test("source directory caches graph provenance and sources by file revision", () => {
	const graphStore = stores.graphStore;
	const originalReadNodes = graphStore.readNodes;
	const originalReadChains = graphStore.readChains;
	const originalReadSources = graphStore.readSources;
	let nodeReads = 0;
	let chainReads = 0;
	let sourceReads = 0;
	graphStore.readNodes = () => { nodeReads++; return originalReadNodes(); };
	graphStore.readChains = () => { chainReads++; return originalReadChains(); };
	graphStore.readSources = () => { sourceReads++; return originalReadSources(); };
	try {
		const chat = stores.chatStore.createChat("Source directory chat");
		graphStore.upsertSource({ id: "src_dir_note", filePath: "Dir/note.md", importedAt: "2026-01-01T00:00:00.000Z" });
		graphStore.appendNode({
			id: "n_dir_1",
			name: "Directory node",
			statement: "Directory node statement",
			aliases: [],
			createdAt: "2026-01-01T00:00:00.000Z",
			provenance: [{ chatId: chat.id, messageId: "m1" }, { chatId: "ghost_dir_source", messageId: "m2" }],
		});

		const first = sourceDirectory.read();
		const afterFirst = { nodeReads, chainReads, sourceReads };
		assert.ok(afterFirst.nodeReads >= 1, "first read loads node provenance");
		assert.equal(afterFirst.chainReads, 0, "source inventory never reads chains");
		assert.ok(afterFirst.sourceReads >= 1);
		assert.ok(first.sources.some((source) => source.id === "ghost_dir_source" && source.kind === "missing"));

		const second = sourceDirectory.read();
		assert.equal(nodeReads, afterFirst.nodeReads, "unchanged warm read skips node provenance parse");
		assert.equal(sourceReads, afterFirst.sourceReads, "unchanged warm read skips sources.json parse");
		assert.equal(chainReads, 0);
		assert.deepEqual(second, first);

		graphStore.appendNode({
			id: "n_dir_2",
			name: "Directory node 2",
			statement: "Directory node 2 statement",
			aliases: [],
			createdAt: "2026-01-01T00:00:00.000Z",
			provenance: [{ chatId: "ghost_dir_source_2", messageId: "m3" }],
		});
		const afterNode = sourceDirectory.read();
		assert.equal(nodeReads, afterFirst.nodeReads + 1, "node ledger change invalidates provenance cache");
		assert.equal(sourceReads, afterFirst.sourceReads, "node-only change keeps sources cache warm");
		assert.ok(afterNode.sources.some((source) => source.id === "ghost_dir_source_2" && source.kind === "missing"));

		graphStore.upsertSource({ id: "src_dir_note_2", filePath: "Dir/note2.md", importedAt: "2026-01-02T00:00:00.000Z" });
		const afterSource = sourceDirectory.read();
		assert.equal(sourceReads, afterFirst.sourceReads + 1, "sources change invalidates source cache");
		assert.equal(nodeReads, afterFirst.nodeReads + 1, "source-only change keeps node cache warm");
		assert.ok(afterSource.sources.some((source) => source.id === "src_dir_note_2" && source.kind === "notes"));

		// Replacing a chat file invalidates its title through the summary cache.
		stores.chatStore.renameChat(chat.id, "Renamed source directory chat");
		const renamed = sourceDirectory.read();
		assert.equal(renamed.sources.find((source) => source.id === chat.id)?.label, "Renamed source directory chat");
		assert.equal(nodeReads, afterFirst.nodeReads + 1);
		assert.equal(sourceReads, afterFirst.sourceReads + 1);
	} finally {
		graphStore.readNodes = originalReadNodes;
		graphStore.readChains = originalReadChains;
		graphStore.readSources = originalReadSources;
	}
});

test("server graph views share a revision-validated derived graph cache with detached results", () => {
	const graphStore = stores.graphStore;
	const originalReadNodes = graphStore.readNodes;
	const originalReadChains = graphStore.readChains;
	let nodeReads = 0;
	let chainReads = 0;
	graphStore.readNodes = () => { nodeReads++; return originalReadNodes(); };
	graphStore.readChains = () => { chainReads++; return originalReadChains(); };
	try {
		const node = (id: string, chatId: string) => ({
			id,
			name: id,
			statement: `${id} statement`,
			aliases: [],
			createdAt: "2026-01-01T00:00:00.000Z",
			provenance: [{ chatId, messageId: "" }],
		});
		for (const id of ["n_view_a", "n_view_b", "n_view_c"]) graphStore.appendNode(node(id, "birth-chat"));

		const firstCounts = graphCounts();
		const afterFirst = { nodeReads, chainReads };
		assert.equal(afterFirst.nodeReads, 1);
		assert.equal(afterFirst.chainReads, 1);
		assert.deepEqual(firstCounts, { propositions: 3, clusters: 1 });

		const secondCounts = graphCounts();
		assert.deepEqual(secondCounts, firstCounts);
		assert.equal(nodeReads, afterFirst.nodeReads, "warm count reuses derived graph");
		assert.equal(chainReads, afterFirst.chainReads);

		const view = graphView();
		assert.equal(view.propositions.length, firstCounts.propositions);
		assert.equal(view.clusters.length, firstCounts.clusters);
		assert.equal(nodeReads, afterFirst.nodeReads, "graphView reuses the same cached derived graph");
		assert.equal(chainReads, afterFirst.chainReads);

		const detached = cachedDerivedGraph();
		const nodeCount = detached.nodes.length;
		detached.nodes.length = 0;
		assert.equal(cachedDerivedGraph().nodes.length, nodeCount, "callers cannot mutate the cached graph");
		assert.equal(graphCounts().propositions, firstCounts.propositions);

		graphStore.appendNode(node("n_view_d", "birth-chat"));
		const updated = graphCounts();
		assert.deepEqual(updated, { propositions: 4, clusters: 1 });
		assert.equal(nodeReads, afterFirst.nodeReads + 1, "ledger write invalidates derived graph cache");
		assert.equal(chainReads, afterFirst.chainReads + 1);
	} finally {
		graphStore.readNodes = originalReadNodes;
		graphStore.readChains = originalReadChains;
	}
});

