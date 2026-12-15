/**
 * THE GRAPH-CONTEXT MARKER (owner, 2026-10-04 late): a session started
 * with map picks gets its context as a SEPARATE custom message BEFORE
 * the learner's first user message — the picked propositions plus the
 * reasoning chains among them (formatChainLine lines), no more seed
 * text glued into the opening prompt. The model reads the marker's
 * content (toLlmMessages flattens it to a user message like every
 * marker); `details` feeds the transcript's collapsible
 * GraphContextCard (render-practice pins live in the render suite).
 *
 * The route pin drives POST /api/chats under an isolated LH_DATA_DIR
 * (the birth-stamp discipline): picks ride the CREATION, the marker
 * lands as message[0], and the chains derive from the live graph
 * snapshot.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

// ── the seam, BEFORE any config-loading import ──────────────────────────────
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-graph-context-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { newGraphContextMessage } = await import("../src/core/native-messages.ts");
const { toLlmMessages } = await import("../src/core/native-messages.ts");
import type { LhMessage } from "../src/core/native-messages.ts";
const { projectView } = await import("../src/core/view.ts");
const { POST } = await import("../app/api/chats/route.ts");
const { initialPromptOwed } = await import("../components/chat.tsx");
const { chatStore } = await import("../src/store/chats.ts");
const { graphStore } = await import("../src/store/graph.ts");

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

const PICKS = [
	{ id: "n_a", name: "Modus ponens", statement: "If P implies Q and P holds, Q holds." },
	{ id: "n_b", name: "Soundness", statement: "A valid argument from true premises has a true conclusion." },
];

// ── the pure marker ─────────────────────────────────────────────────────────

describe("newGraphContextMessage", () => {
	it("frames the context for the model: propositions listed, chains appended", () => {
		const m = newGraphContextMessage(PICKS, ["Modus ponens → Soundness"]);
		assert.equal(m.customType, "graph-context");
		assert.match(m.content, /\[Session context\] — picked from the learner's knowledge map/);
		// IDS FIRST (owner round 9): every pick carries its id — the problem
		// tool's target field references these; names alone no longer.
		assert.ok(m.content.includes(`- [${PICKS[0]!.id}] Modus ponens: If P implies Q and P holds, Q holds.`));
		assert.ok(m.content.includes("Reasoning chains among them"));
		assert.ok(m.content.includes("- Modus ponens → Soundness"));
		// the UI payload is the structured pick, not the flattened text
		assert.deepEqual(m.details, { propositions: PICKS, chains: ["Modus ponens → Soundness"] });
	});

	it("no chains: the chains section stays out entirely", () => {
		const m = newGraphContextMessage(PICKS, []);
		assert.ok(!m.content.includes("Reasoning chains"));
		assert.deepEqual(m.details, { propositions: PICKS, chains: [] });
	});

	it("toLlmMessages flattens it to a user message (the model's face)", () => {
		const m = newGraphContextMessage(PICKS, ["Modus ponens → Soundness"]);
		const wire = toLlmMessages([m as unknown as LhMessage] as never);
		assert.equal(wire.length, 1);
		assert.equal(wire[0]!.role, "user");
		assert.ok(String((wire[0]!.content as { text?: string }[])[0]!.text).includes("[Session context]"));
	});

	it("projectView: a user-side data part — never a text bubble", () => {
		const m = newGraphContextMessage(PICKS, []);
		const view = projectView([m as unknown as LhMessage] as never);
		assert.equal(view.length, 1);
		assert.equal(view[0]!.role, "user");
		const part = view[0]!.parts[0] as { type: string; data: unknown };
		assert.equal(part.type, "data-graph-context");
		assert.deepEqual(part.data, m.details);
	});
});

// ── the first-send gate (the dead first turn, owner report 2026-10-04) ──────

describe("initialPromptOwed", () => {
	it("a marker-only record still owes the prompt — scaffolding is not conversation", () => {
		const marker = newGraphContextMessage(PICKS, []);
		assert.equal(initialPromptOwed([marker as never], "drill me on logic"), true);
	});

	it("once a user or assistant message exists, the prompt is spent", () => {
		const marker = newGraphContextMessage(PICKS, []);
		const user = { role: "user" } as never;
		assert.equal(initialPromptOwed([marker as never, user], "drill me"), false);
		assert.equal(initialPromptOwed([{ role: "assistant" } as never], "drill me"), false);
	});

	it("no prompt → nothing owed (the empty-draft case)", () => {
		assert.equal(initialPromptOwed([], undefined), false);
	});
});

// ── the route (picks ride the creation) ─────────────────────────────────────

describe("POST /api/chats — graphContext becomes message[0]", () => {
	it("writes the marker before any user message; chains derive from the live graph", async () => {
		// Seed the map: two picked nodes joined by one chain.
		const node = (id: string, name: string, statement: string) => ({
			id, name, statement, aliases: [] as string[], createdAt: "2026-10-01T00:00:00.000Z", provenance: [],
		});
		graphStore.appendNode(node("n_a", "Modus ponens", "If P implies Q and P holds, Q holds."));
		graphStore.appendNode(node("n_b", "Soundness", "A valid argument from true premises has a true conclusion."));
		graphStore.appendChain({
			id: "arg_1", premises: ["n_a"], conclusion: "n_b",
			provenance: [], createdAt: "2026-10-01T00:00:00.000Z",
		});

		const res = await POST(new Request("http://test/api/chats", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "drill me on logic",
				kind: "practice",
				graphContext: { propositions: PICKS },
			}),
		}));
		assert.equal(res.status, 200);
		const { id } = (await res.json()) as { id: string };

		const record = chatStore.getChat(id)!;
		assert.equal(record.messages.length, 1, "the marker is message[0], alone until the first turn");
		const m = record.messages[0] as { role: string; customType: string; content: string };
		assert.equal(m.role, "custom");
		assert.equal(m.customType, "graph-context");
		assert.ok(m.content.includes("- [n_a] Modus ponens: If P implies Q and P holds, Q holds."));
		// the chain AMONG the picks rides the marker (formatChainLine shape — names)
		assert.ok(m.content.includes("- Modus ponens → Soundness"));
	});

	it("no picks → no marker; malformed picks are rejected before creating a record", async () => {
		const plain = await POST(new Request("http://test/api/chats", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "t" }),
		}));
		assert.equal(plain.status, 200);
		const { id } = (await plain.json()) as { id: string };
		assert.equal(chatStore.getChat(id)!.messages.length, 0);
		const before = chatStore.listChats().length;
		const malformed = await POST(new Request("http://test/api/chats", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "t", graphContext: { propositions: "junk" } }),
		}));
		assert.equal(malformed.status, 400);
		assert.equal(chatStore.listChats().length, before);
	});
});

// ── server-side hydration (the title-only pick, 2026-12-13) ─────────────────

describe("POST /api/chats — server hydrates a title-only pick from the canonical graph", () => {
	it("replaces statement === name with the first-line statement and canonical name", async () => {
		graphStore.appendNode({
			id: "n_title_only",
			name: "Damped Oscillation Decay",
			statement: "An underdamped oscillator's amplitude decays exponentially at rate gamma over two.",
			aliases: [],
			createdAt: "2026-10-01T00:00:00.000Z",
			provenance: [],
		});

		const res = await POST(new Request("http://test/api/chats", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "damped motion",
				kind: "practice",
				graphContext: {
					propositions: [{ id: "n_title_only", name: "Damped Oscillation Decay", statement: "Damped Oscillation Decay" }],
				},
			}),
		}));
		assert.equal(res.status, 200);
		const { id } = (await res.json()) as { id: string };
		const record = chatStore.getChat(id)!;
		const marker = record.messages[0] as { details: { propositions: Array<{ id: string; name: string; statement: string }> } };
		assert.deepEqual(marker.details.propositions, [
			{
				id: "n_title_only",
				name: "Damped Oscillation Decay",
				statement: "An underdamped oscillator's amplitude decays exponentially at rate gamma over two.",
			},
		]);
	});

	it("ignores a client-supplied custom statement and rebuilds canonical facts from the graph", async () => {
		const res = await POST(new Request("http://test/api/chats", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "custom pick",
				kind: "practice",
				graphContext: {
					propositions: [
						{ id: "n_title_only", name: "Damping", statement: "Decay rate is set by gamma, so amplitude falls exponentially." },
					],
				},
			}),
		}));
		const { id } = (await res.json()) as { id: string };
		const marker = chatStore.getChat(id)!.messages[0] as { details: { propositions: Array<{ id: string; statement: string }> } };
		assert.equal(
			marker.details.propositions[0]!.statement,
			"An underdamped oscillator's amplitude decays exponentially at rate gamma over two.",
		);
		assert.equal(marker.details.propositions[0]!.id, "n_title_only");
	});
});

// ── the DAG-CAT candidate scope (2026-12-13) ───────────────────────────────

const { selectDagCatCandidateIds } = await import("../src/server/chat-handler.ts");

describe("selectDagCatCandidateIds", () => {
	const edges = [
		{ from: "prereq", to: "picked" },
		{ from: "picked", to: "downstream" },
		{ from: "mastered_pre", to: "picked" },
		{ from: "supporting_pre", to: "picked" },
	];

	it("expands only direct, unmastered, non-supporting prerequisites of a pick", () => {
		const candidateIds = selectDagCatCandidateIds({
			nodeIds: ["prereq", "picked", "downstream", "mastered_pre", "supporting_pre"],
			supportingNodeIds: new Set(["supporting_pre"]),
			edges,
			pickedIds: ["picked"],
			beliefs: { prereq: 0.3, picked: 0.5, downstream: 0.5, mastered_pre: 0.9, supporting_pre: 0.2 },
		});
		assert.deepEqual([...candidateIds].sort(), ["picked", "prereq"]);
	});

	it("returns no candidates when nothing is picked (no whole-graph fallback)", () => {
		const candidateIds = selectDagCatCandidateIds({
			nodeIds: ["prereq", "picked", "supporting_pre"],
			supportingNodeIds: new Set(["supporting_pre"]),
			edges,
			pickedIds: [],
			beliefs: {},
		});
		assert.deepEqual([...candidateIds], []);
	});
});
