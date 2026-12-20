/**
 * Phase 2 tool-guidance gating (docs/context-optimization-plan.md §7).
 *
 * Verifies the opt-in flag: default behavior is byte-identical; full builtin
 * registration keeps source text unchanged; restricted/partial registrations
 * stop guiding unavailable builtins without changing the tool registry,
 * permissions, overrides, plugin isolation, or teaching semantics.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { PiEngine } from "../src/agent/models.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-context-tool-guidance-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { composeInstructions, createPracticeAgent, createProberAgent, createTeacherAgent } = await import(
	"../src/agent/teacher-agent.ts"
);
const { promptOverrides } = await import("../src/store/prompt-overrides.ts");
const { TOOL_GUIDANCE_ENV, applyToolGuidance } = await import("../src/agent/tool-guidance.ts");

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

function engine(): PiEngine {
	const faux = createFauxCore({});
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

const chatStore = { getChat: () => null } as never;
const jobStore = { findJobByToolCallId: () => undefined, createJob: () => ({ id: "job-fixture" }) } as never;
const spawn = (() => {}) as never;
const graphStore = {
	readTombstones: () => [],
	readNodes: () => [],
	readChains: () => [],
	readCheckpoints: () => [],
	readCoverage: () => [],
	readSources: () => [],
	readPositions: () => ({}),
} as never;
const restrictedScope = {
	chatId: "chat-guidance",
	status: "restricted",
	source: "material",
	courseBound: true,
	materialOnly: true,
	allowedNodeIds: new Set<string>(),
	graphReadable: false,
	graphWritable: false,
} as never;

function teacherCtx(options: { restricted?: boolean; graph?: boolean } = {}) {
	return {
		chatId: "chat-guidance",
		chatStore,
		jobStore,
		spawn,
		...(options.restricted ? { toolScope: restrictedScope } : {}),
		...(options.graph ? { graph: { chatStore, graphStore } } : {}),
	} as never;
}

function proberCtx(options: { restricted?: boolean; graph?: boolean } = {}) {
	return {
		chatId: "chat-guidance",
		chatStore,
		deliver: () => {},
		jobStore,
		spawn,
		...(options.restricted ? { toolScope: restrictedScope } : {}),
		...(options.graph ? { graphStore } : {}),
	} as never;
}

function practiceCtx(options: { restricted?: boolean; full?: boolean; jobs?: boolean } = {}) {
	const fullChatStore = {
		getChat: () => ({ messages: [], kind: "practice" }),
		...(options.full ? { saveImageSnapshot: () => {} } : {}),
	};
	return {
		chatId: "chat-guidance",
		chatStore: fullChatStore as never,
		...(options.restricted ? { toolScope: restrictedScope } : {}),
		...(options.full
			? {
					jobs: { chatId: "chat-guidance", jobStore, spawn },
					graph: { chatStore, graphStore },
					labRunner: { runLab: async () => ({ ok: true }) } as never,
				}
			: options.jobs
				? { jobs: { chatId: "chat-guidance", jobStore, spawn } }
				: {}),
	} as never;
}

function toolNames(agent: { state: { tools: readonly { name: string }[] } }): string[] {
	return agent.state.tools.map((tool) => tool.name);
}

function withGuidance<T>(fn: () => T): T {
	const previous = process.env[TOOL_GUIDANCE_ENV];
	process.env[TOOL_GUIDANCE_ENV] = "1";
	try {
		return fn();
	} finally {
		if (previous === undefined) delete process.env[TOOL_GUIDANCE_ENV];
		else process.env[TOOL_GUIDANCE_ENV] = previous;
	}
}

function withoutGuidance<T>(fn: () => T): T {
	const previous = process.env[TOOL_GUIDANCE_ENV];
	delete process.env[TOOL_GUIDANCE_ENV];
	try {
		return fn();
	} finally {
		if (previous !== undefined) process.env[TOOL_GUIDANCE_ENV] = previous;
	}
}

const ALL_TEACHER_CAPABILITIES = [
	"quiz", "ask_user_question", "read", "ls", "find", "grep", "show_image",
	"research", "demo", "visual", "pdf", "plan_init",
	"query_learner_anchors", "query_misconception_history",
	"list_sessions", "list_propositions",
] as const;

describe("tool guidance fallback and byte-identical full registration", () => {
	it("flag off preserves the original prompt and registry even for restricted sessions", () => {
		withoutGuidance(() => {
			const teacher = createTeacherAgent(teacherCtx({ restricted: true }), { engine: engine() });
			assert.equal(teacher.state.systemPrompt, composeInstructions("teacher"));
			assert.match(teacher.state.systemPrompt, /`research` tool/);
			assert.match(teacher.state.systemPrompt, /`demo`/);
			assert.equal(toolNames(teacher).includes("research"), false);
		});
	});

	it("flag on with every referenced builtin capability keeps the original source text", () => {
		withGuidance(() => {
			assert.equal(
				composeInstructions("teacher", undefined, false, ALL_TEACHER_CAPABILITIES),
				composeInstructions("teacher"),
			);
			const prober = createProberAgent(proberCtx({ graph: true }), { engine: engine() });
			assert.equal(prober.state.systemPrompt, composeInstructions("prober"));
			const practice = createPracticeAgent(practiceCtx({ full: true }), { engine: engine() });
			assert.equal(practice.state.systemPrompt, composeInstructions("practice"));
		});
	});
});

describe("teacher capability gating", () => {
	it("partial toggles remove research/pdf/demo/visual guidance but keep the same registered tool set rule", () => {
		const toggles = { research: false, pdf: false, demo: false, visual: false };
		const baseline = createTeacherAgent(teacherCtx(), { engine: engine(), toolToggles: toggles });
		withGuidance(() => {
			const gated = createTeacherAgent(teacherCtx(), { engine: engine(), toolToggles: toggles });
			assert.deepEqual(toolNames(gated), toolNames(baseline));
			assert.doesNotMatch(gated.state.systemPrompt, /## Background research/);
			assert.doesNotMatch(gated.state.systemPrompt, /`research` tool/);
			assert.doesNotMatch(gated.state.systemPrompt, /\bpdf\b/i);
			assert.doesNotMatch(gated.state.systemPrompt, /`demo`|### `visual`|Interactive demos/);
			assert.match(gated.state.systemPrompt, /## Learner source files/);
			assert.match(gated.state.systemPrompt, /every landing is self-evident/);
			assert.match(gated.state.systemPrompt, /Never build on a step he hasn't demonstrated/);
		});
	});

	it("explain mechanics swap explicit quiz instructions without changing teaching doctrine", () => {
		const toggles = { explain: true };
		const baseline = createTeacherAgent(teacherCtx(), { engine: engine(), toolToggles: toggles });
		withGuidance(() => {
			const gated = createTeacherAgent(teacherCtx(), { engine: engine(), toolToggles: toggles });
			assert.deepEqual(toolNames(gated), toolNames(baseline));
			assert.ok(toolNames(gated).includes("explain"));
			assert.equal(toolNames(gated).includes("quiz"), false);
			assert.match(gated.state.systemPrompt, /with `explain`/);
			assert.match(gated.state.systemPrompt, /use `explain`, not `ask_user_question`/);
			assert.match(gated.state.systemPrompt, /do not fire another `explain`/);
			assert.doesNotMatch(gated.state.systemPrompt, /with `quiz`|use `quiz`, not|another `quiz`/);
			assert.match(gated.state.systemPrompt, /Check that the step landed/);
			assert.match(gated.state.systemPrompt, /Never build on a step he hasn't demonstrated/);
		});
	});

	it("restricted scope removes files, images, and jobs guidance while retaining question/plan/prohibition blocks", () => {
		withGuidance(() => {
			const gated = createTeacherAgent(teacherCtx({ restricted: true }), { engine: engine() });
			assert.doesNotMatch(gated.state.systemPrompt, /## Background research|## Interactive demos/);
			assert.doesNotMatch(gated.state.systemPrompt, /## Learner files|## Learner source files/);
			assert.doesNotMatch(gated.state.systemPrompt, /`show_image`|`visual`|`demo`|`research`|`pdf`/);
			assert.doesNotMatch(gated.state.systemPrompt, /`read`|`ls`|`find`|`grep`/);
			assert.doesNotMatch(gated.state.systemPrompt, /`list_sessions`|`list_propositions`|`query_learner_anchors`/);
			assert.match(gated.state.systemPrompt, /The plan is the landscape/);
			assert.match(gated.state.systemPrompt, /Every check names the plan node/);
			assert.match(gated.state.systemPrompt, /Never build on a step he hasn't demonstrated/);
			assert.match(gated.state.systemPrompt, /`plan_init`/);
			assert.match(gated.state.systemPrompt, /`ask_user_question`/);
		});
	});

	it("show_image-only and visual-only states guide only the available image operations", () => {
		withGuidance(() => {
			const base = createTeacherAgent(teacherCtx(), { engine: engine(), toolToggles: { visual: false, pdf: false } });
			assert.match(base.state.systemPrompt, /`show_image` puts a local image file/);
			assert.doesNotMatch(base.state.systemPrompt, /`visual` with `image`|### `visual`|annotate the picture/);
			assert.doesNotMatch(base.state.systemPrompt, /`pdf` brief/);
		});
	});
});

describe("practice and prober capability gating", () => {
	it("practice restricted keeps problem/conclude doctrine and drops unavailable side tools", () => {
		withGuidance(() => {
			const gated = createPracticeAgent(practiceCtx({ restricted: true }), { engine: engine() });
			assert.deepEqual(toolNames(gated).sort(), ["conclude", "problem"]);
			assert.doesNotMatch(gated.state.systemPrompt, /`read`|`ls`|`find`|`grep`|`show_image`|`research`|`pdf`|`run_lab_probe`/);
			assert.doesNotMatch(gated.state.systemPrompt, /Files and images|Background research|The check runs in the background/);
			assert.match(gated.state.systemPrompt, /\*\*`problem`\*\* — poses one problem/);
			assert.match(gated.state.systemPrompt, /\*\*`conclude`\*\* — ends the active problem/);
			assert.match(gated.state.systemPrompt, /Never pose a problem you have not solved/);
			assert.match(gated.state.systemPrompt, /Concluding ends your turn/);
		});
	});

	it("practice without optional ports drops lab/show_image/map guidance but keeps available files/jobs", () => {
		withGuidance(() => {
			const gated = createPracticeAgent(practiceCtx({ jobs: true }), { engine: engine() });
			assert.ok(toolNames(gated).includes("research"));
			assert.ok(toolNames(gated).includes("pdf"));
			assert.equal(toolNames(gated).includes("show_image"), false);
			assert.equal(toolNames(gated).includes("run_lab_probe"), false);
			assert.match(gated.state.systemPrompt, /`research`|research it before posing/);
			assert.match(gated.state.systemPrompt, /PDFs through a PDF job/);
			assert.doesNotMatch(gated.state.systemPrompt, /`show_image`|`run_lab_probe`|`list_sessions`/);
		});
	});

	it("prober restricted drops grounding tools and keeps the principle, probe_done, and prohibitions", () => {
		withGuidance(() => {
			const gated = createProberAgent(proberCtx({ restricted: true }), { engine: engine() });
			assert.doesNotMatch(gated.state.systemPrompt, /`read`|`pdf`|`research`|`list_sessions`|`list_propositions`/);
			assert.match(gated.state.systemPrompt, /## Grounding — the learner's material, not their description of it/);
			assert.match(gated.state.systemPrompt, /Probing is measurement, not exploration\./);
			assert.match(gated.state.systemPrompt, /`probe_done`/);
			assert.match(gated.state.systemPrompt, /Don't present an untested boundary as a finding/);
			assert.match(gated.state.systemPrompt, /`ask_user_question`/);
		});
	});

	it("query_sessions/grep_sessions guidance still follows actual memory registration", () => {
		const sessionMemory = {
			query: async () => ({ rows: [] }),
			grep: async () => ({ hits: [] }),
		} as never;
		withGuidance(() => {
			const withMemory = createTeacherAgent(teacherCtx(), {
				engine: engine(),
				chatId: "chat-guidance",
				sessionMemory,
			});
			assert.match(withMemory.state.systemPrompt, /## Evidence from saved sessions/);
			assert.match(withMemory.state.systemPrompt, /`grep_sessions`/);
			const withoutMemory = createTeacherAgent(teacherCtx(), {
				engine: engine(),
				chatId: "chat-guidance",
				sessionMemory,
				toolToggles: { query_sessions: false },
			});
			assert.doesNotMatch(withoutMemory.state.systemPrompt, /## Evidence from saved sessions|`query_sessions`|`grep_sessions`/);
		});
	});
});

describe("overrides, settings and plugins remain safe", () => {
	it("enabled override text stays verbatim and immediate under gating, including restricted sessions", () => {
		const segment = "teacher/40-jobs.md";
		const overrideText = "MY OVERRIDE: use `research` and `pdf` exactly as written.";
		promptOverrides.writeOverride(segment, overrideText);
		try {
			withGuidance(() => {
				const off = createTeacherAgent(teacherCtx({ restricted: true }), {
					engine: engine(),
					promptSwitches: {},
				});
				assert.equal(off.state.systemPrompt.includes(overrideText), false);
				assert.equal(off.state.systemPrompt.includes("## Background research"), false);

				const on = createTeacherAgent(teacherCtx({ restricted: true }), {
					engine: engine(),
					promptSwitches: { [segment]: true },
				});
				assert.ok(on.state.systemPrompt.includes(overrideText), "the override is not rewritten or filtered");
				assert.equal(on.state.systemPrompt.includes("## Background research"), false, "source block stays replaced, not duplicated");
			});
		} finally {
			promptOverrides.deleteOverride(segment);
		}
	});

	it("a plugin tool sharing a builtin name cannot authorize builtin guidance", () => {
		const pluginTool = (name: string): AgentTool<any> => ({
			name,
			label: name,
			description: "plugin tool",
			parameters: { type: "object", properties: {} } as never,
			execute: async () => ({ content: [], details: {} }),
		});
		withGuidance(() => {
			const teacher = createTeacherAgent(teacherCtx({ restricted: true }), {
				engine: engine(),
				chatId: "chat-guidance",
				pluginContributions: () => ({
					instructions: ["PLUGIN APPENDIX"],
					tools: [pluginTool("research"), pluginTool("show_image")],
				}),
			});
			assert.ok(teacher.state.systemPrompt.includes("PLUGIN APPENDIX"));
			assert.deepEqual(
				toolNames(teacher).filter((name) => name === "research" || name === "show_image"),
				["research", "show_image"],
				"the plugin tools themselves are still registered (the seam adds them)",
			);
			assert.doesNotMatch(teacher.state.systemPrompt, /## Background research|`show_image` puts a local image/);
		});
	});
});


function promptSource(segmentPath: string): string {
	return fs.readFileSync(path.join(process.cwd(), "src", "agent", "prompts", segmentPath), "utf-8");
}

function gatedSource(segmentPath: string, agent: "teacher" | "practice" | "prober", tools: string[]): string {
	return applyToolGuidance(segmentPath, promptSource(segmentPath), { agent, tools: new Set(tools) });
}

describe("source-derived filtering keeps independent teaching and safety constraints", () => {
	it("learning evidence without graph tools only drops the tool names, keeping its principle", () => {
		const gated = gatedSource("shared/17-learning-evidence.md", "teacher", ["read"]);
		assert.match(gated, /The knowledge graph is a compact map of what has been covered\./);
		assert.match(gated, /A proposition in the graph says nothing by itself about whether or how the learner understands it\./);
		assert.match(gated, /\*\*Diagnose first\.\*\*/);
		assert.doesNotMatch(gated, /list_sessions|list_propositions/);
	});

	it("jobs keeps file doctrine or PDF constraints from source while dropping unavailable tools", () => {
		const pdfOnly = gatedSource("teacher/40-jobs.md", "teacher", ["pdf"]);
		assert.match(pdfOnly, /For \*\*PDFs\*\*, dispatch a `pdf` job/);
		assert.match(pdfOnly, /brief with page citations/);
		assert.match(pdfOnly, /Give it the path plus the specific question you need answered\./);
		assert.doesNotMatch(pdfOnly, /research|`read`|find\/ls\/grep\/read/i);
		const filesOnly = gatedSource("teacher/40-jobs.md", "teacher", ["read", "ls", "find", "grep"]);
		assert.match(filesOnly, /His files: find\/ls\/grep\/read, home-anchored — the file doctrine\./);
		assert.doesNotMatch(filesOnly, /PDFs|`pdf`/);
		assert.equal(gatedSource("teacher/40-jobs.md", "teacher", []), "");
	});

	it("demos filtering keeps async discipline, setup, brief, and failure constraints", () => {
		const visualOnly = gatedSource("teacher/50-demos.md", "teacher", ["visual"]);
		assert.match(visualOnly, /build the learner the instrument rather than describing its behavior in prose/);
		assert.match(visualOnly, /never wait or poll, never fabricate; failures and aborts arrive as messages/);
		assert.match(visualOnly, /A bare tool call with no surrounding text is a failed turn/);
		assert.match(visualOnly, /Keep each brief self-contained\./);
		assert.match(visualOnly, /fall back to explaining in prose/);
		assert.doesNotMatch(visualOnly, /### `demo`|`demo`|research/);
		const demoOnly = gatedSource("teacher/50-demos.md", "teacher", ["demo"]);
		assert.match(demoOnly, /### `demo`/);
		assert.match(demoOnly, /interactive demo built for this/);
		assert.match(demoOnly, /never wait or poll, never fabricate/);
		assert.doesNotMatch(demoOnly, /### `visual`|`visual`/);
	});

	it("images filters original source items by capability and keeps grounding constraints", () => {
		const showOnly = gatedSource("teacher/55-images.md", "teacher", ["show_image", "read"]);
		assert.match(showOnly, /## The learner's own images — show them\n/);
		assert.match(showOnly, /`show_image` puts a local image file into the lesson as-is/);
		assert.match(showOnly, /to see the picture yourself, `read` it/);
		assert.doesNotMatch(showOnly, /`visual`|`pdf`|Visual results|Brief only marks/);
		const visualOnly = gatedSource("teacher/55-images.md", "teacher", ["visual"]);
		assert.match(visualOnly, /`visual` with `image` set to the file's path/);
		assert.match(visualOnly, /do not regenerate a figure merely to reference it again/);
		assert.match(visualOnly, /in what the learner told you is there\. A label on the wrong part teaches something false/);
		assert.doesNotMatch(visualOnly, /`show_image`|`pdf`|`read`/);
		const visualReadPdf = gatedSource("teacher/55-images.md", "teacher", ["visual", "read", "pdf"]);
		assert.match(visualReadPdf, /`visual` with `pdf: \{ path, page \}`/);
		assert.match(visualReadPdf, /in what you saw through `read`, what a `pdf` brief described, or what the learner told you is there\./);
		assert.doesNotMatch(visualReadPdf, /`show_image`/);
	});

	it("practice free-form only prunes tool clauses and keeps non-refusal and fact-check constraints", () => {
		const restricted = gatedSource("practice/00-base.md", "practice", []);
		assert.match(restricted, /- \*\*Free-form\*\* — a topic in the learner's own words, course material\. A topic description is already material enough to pose against\./);
		assert.match(restricted, /Never balk at a free-form start — never refuse it, never ask the learner to restate it in some other form, never treat picked propositions as the only legitimate entry\./);
		assert.doesNotMatch(restricted, /files or PDFs|side tools below|Read learner-referenced|Files and images|`research`|\bresearch it\b/);
		assert.match(restricted, /check it before posing\. A wrong model solution grades the learner against a lie\./);
		const pdfOnly = gatedSource("practice/00-base.md", "practice", ["pdf"]);
		assert.match(pdfOnly, /course material, PDFs they reference\. Read what they point at \(the side tools below\);/);
		assert.doesNotMatch(pdfOnly, /files or PDFs|`read`, `ls`/);
		assert.match(pdfOnly, /\(PDFs through a PDF job\)/);
		const filesOnly = gatedSource("practice/00-base.md", "practice", ["read", "ls", "find", "grep"]);
		assert.match(filesOnly, /course material, files they reference\./);
		assert.doesNotMatch(filesOnly, /PDFs|`pdf`/);
	});

	it("prober grounding drops unavailable clauses but keeps the measurement principle", () => {
		const none = gatedSource("prober/10-probe-doctrine.md", "prober", []);
		assert.match(none, /## Grounding — the learner's material, not their description of it/);
		assert.match(none, /Probing is measurement, not exploration\./);
		assert.doesNotMatch(none, /`read`|`pdf`|`research`/);
		const readOnly = gatedSource("prober/10-probe-doctrine.md", "prober", ["read"]);
		assert.match(readOnly, /the `read` tool can inspect it directly; probing is measurement, not exploration\./);
		assert.doesNotMatch(readOnly, /`pdf`|`research`/);
		const pdfOnly = gatedSource("prober/10-probe-doctrine.md", "prober", ["pdf"]);
		assert.match(pdfOnly, /PDFs go through the `pdf` tool \(cited brief\); probing is measurement, not exploration\./);
	});

	it("unrecognized source layout is preserved conservatively", () => {
		assert.equal(
			applyToolGuidance("teacher/55-images.md", "custom unchanged text", { agent: "teacher", tools: new Set() }),
			"custom unchanged text",
		);
		assert.equal(
			applyToolGuidance("teacher/40-jobs.md", "custom unchanged text", { agent: "teacher", tools: new Set() }),
			"custom unchanged text",
		);
		assert.equal(
			applyToolGuidance("teacher/50-demos.md", "custom unchanged text", { agent: "teacher", tools: new Set(["visual"]) }),
			"custom unchanged text",
		);
	});
});

describe("actual Agent prompt size before and after enabling guidance", () => {
	it("restricted teacher, prober, and practice agents shrink while disabled prompts stay full", () => {
		const teacherOff = withoutGuidance(() =>
			createTeacherAgent(teacherCtx({ restricted: true }), { engine: engine() }),
		);
		const teacherOn = withGuidance(() =>
			createTeacherAgent(teacherCtx({ restricted: true }), { engine: engine() }),
		);
		assert.ok(teacherOn.state.systemPrompt.length < teacherOff.state.systemPrompt.length);
		assert.deepEqual(toolNames(teacherOn), toolNames(teacherOff));
		assert.match(teacherOn.state.systemPrompt, /A proposition in the graph says nothing by itself/);
		assert.match(teacherOn.state.systemPrompt, /Never build on a step he hasn't demonstrated/);

		const proberOff = withoutGuidance(() =>
			createProberAgent(proberCtx({ restricted: true }), { engine: engine() }),
		);
		const proberOn = withGuidance(() =>
			createProberAgent(proberCtx({ restricted: true }), { engine: engine() }),
		);
		assert.ok(proberOn.state.systemPrompt.length < proberOff.state.systemPrompt.length);
		assert.deepEqual(toolNames(proberOn), toolNames(proberOff));
		assert.match(proberOn.state.systemPrompt, /Probing is measurement, not exploration\./);

		const practiceOff = withoutGuidance(() =>
			createPracticeAgent(practiceCtx({ restricted: true }), { engine: engine() }),
		);
		const practiceOn = withGuidance(() =>
			createPracticeAgent(practiceCtx({ restricted: true }), { engine: engine() }),
		);
		assert.ok(practiceOn.state.systemPrompt.length < practiceOff.state.systemPrompt.length);
		assert.deepEqual(toolNames(practiceOn), toolNames(practiceOff));
		assert.match(practiceOn.state.systemPrompt, /Never balk at a free-form start — never refuse it/);
		assert.match(practiceOn.state.systemPrompt, /A wrong model solution grades the learner against a lie\./);
	});
});
