/**
 * Phase 2 tool-guidance gating (docs/context-optimization-plan.md §7).
 *
 * Source prompt fragments describe capabilities that may not be registered
 * on a given turn (user tool toggles, restricted/material scope, optional
 * graph/lab/memory wiring, quiz-vs-explain mechanics, practice's narrower
 * registry). This module removes or swaps only whole semantic blocks whose
 * required builtin capabilities are absent. It never rewrites overrides and
 * never changes the registered tool set or permissions.
 *
 * Opt-in first: LH_CONTEXT_TOOL_GUIDANCE=1. Absent/other values preserve the
 * original prompt byte-for-byte. Full default registration also returns each
 * source fragment unchanged.
 */

import type { PromptAgent } from "../core/prompt-segments.ts";

export const TOOL_GUIDANCE_ENV = "LH_CONTEXT_TOOL_GUIDANCE";

export function toolGuidanceEnabled(): boolean {
	return process.env[TOOL_GUIDANCE_ENV] === "1";
}

export interface ToolGuidanceContext {
	agent: PromptAgent;
	tools: ReadonlySet<string>;
}

const FILE_TOOLS = ["read", "ls", "find", "grep"] as const;
const QUESTION_TOOL_NAMES = ["quiz", "explain", "probe", "recall"] as const;
const GRAPH_QUERY_TOOLS = ["query_learner_anchors", "query_misconception_history"] as const;

function hasAll(tools: ReadonlySet<string>, names: readonly string[]): boolean {
	return names.every((name) => tools.has(name));
}

function hasAny(tools: ReadonlySet<string>, names: readonly string[]): boolean {
	return names.some((name) => tools.has(name));
}

/** Apply capability gating to ONE SOURCE segment. Overrides are handled by
 *  the composer and never enter this function. */
export function applyToolGuidance(segmentPath: string, text: string, ctx: ToolGuidanceContext): string {
	if (!text) return text;
	const tools = ctx.tools;
	const has = (name: string) => tools.has(name);
	const hasFiles = hasAll(tools, FILE_TOOLS);
	const hasResearch = has("research");
	const hasPdf = has("pdf");
	const hasDemo = has("demo");
	const hasVisual = has("visual");
	const hasShowImage = has("show_image");
	const hasMap = has("list_sessions") && has("list_propositions");
	const hasMemory = has("query_sessions") && has("grep_sessions");
	const hasGraphQueries = hasAll(tools, GRAPH_QUERY_TOOLS);
	const hasLab = has("run_lab_probe");
	const activeQuestion = QUESTION_TOOL_NAMES.find((name) => has(name)) ?? null;
	const explainArmed = ctx.agent === "teacher" && activeQuestion === "explain";

	switch (segmentPath) {
		case "shared/17-learning-evidence.md":
			return hasMap ? text : filterParagraphs(text, (p) => !p.startsWith("The knowledge graph (`list_sessions`, `list_propositions`)"));
		case "shared/18-saved-session-evidence.md":
			return hasMemory ? text : "";
		case "shared/30-learner-files.md":
			return hasFiles ? text : "";
		case "shared/20-question-tools.md":
			return gateQuestionToolsFragment(text, hasAny(tools, QUESTION_TOOL_NAMES), has("ask_user_question"));
		case "teacher/10-planning.md":
			return gateTeacherPlanning(text, { hasResearch, explainArmed });
		case "teacher/20-teaching.md":
			return gateTeacherTeaching(text, { explainArmed, hasDemo, hasGraphQueries });
		case "teacher/40-jobs.md":
			return gateTeacherJobs(text, { hasResearch, hasPdf, hasFiles });
		case "teacher/50-demos.md":
			return gateTeacherDemos(text, { hasResearch, hasDemo, hasVisual });
		case "teacher/55-images.md":
			return gateTeacherImages(text, { hasShowImage, hasVisual, hasPdf, hasFiles, hasRead: has("read") });
		case "practice/00-base.md":
			return gatePracticeBase(text, {
				hasResearch,
				hasPdf,
				hasFiles,
				hasShowImage,
			});
		case "practice/10-doctrine.md":
			return hasLab
				? text
				: filterLines(text, (line) => !line.startsWith("- When `run_lab_probe` is available"));
		case "prober/10-probe-doctrine.md":
			return gateProberDoctrine(text, {
				hasRead: has("read"),
				hasPdf,
				hasResearch,
			});
		default:
			return text;
	}
}

function filterParagraphs(text: string, keep: (paragraph: string) => boolean): string {
	const parts = text.split(/\n{2,}/);
	const kept = parts.filter((part) => keep(part.trim()));
	return kept.join("\n\n");
}

function filterLines(text: string, keep: (line: string) => boolean): string {
	return text
		.split("\n")
		.filter(keep)
		.join("\n")
		.replace(/\n{3,}/g, "\n\n");
}

function gateQuestionToolsFragment(text: string, hasQuestion: boolean, hasAsk: boolean): string {
	if (hasQuestion && hasAsk) return text;
	if (!hasQuestion && !hasAsk) return "";
	const askMarker = "### `ask_user_question`";
	const askIndex = text.indexOf(askMarker);
	if (!hasAsk && askIndex !== -1) return text.slice(0, askIndex).trimEnd();
	if (!hasQuestion && askIndex !== -1) return text.slice(askIndex).trim();
	return text;
}

function gateTeacherPlanning(text: string, caps: { hasResearch: boolean; explainArmed: boolean }): string {
	let changed = false;
	const lines = text.split("\n").map((line) => {
		if (!caps.hasResearch && line.startsWith("- Scope the field from your own knowledge:")) {
			changed = true;
			return "- Scope the field from your own knowledge: its core concepts, the real first principles, standard framings, common gotchas.";
		}
		if (caps.explainArmed && line.includes("the quizzing tool is one of `quiz` or `explain` depending on the mechanic the learner chose")) {
			changed = true;
			return line.replace(
				"the quizzing tool is one of `quiz` or `explain` depending on the mechanic the learner chose",
				"the quizzing tool is `explain`",
			);
		}
		return line;
	});
	return changed ? lines.join("\n") : text;
}

function gateTeacherTeaching(text: string, caps: { explainArmed: boolean; hasDemo: boolean; hasGraphQueries: boolean }): string {
	let changed = false;
	const lines = text.split("\n").flatMap((line) => {
		if (caps.explainArmed && line.startsWith("4. **Check that the step landed")) {
			changed = true;
			return [line.replace("with `quiz`", "with `explain`")];
		}
		if (caps.explainArmed && line.startsWith("A Socratic step is about *who* speaks first")) {
			changed = true;
			return [
				"A Socratic step is about *who* speaks first, not about grading: a question with a definite right answer is still gradable — use `explain`, not `ask_user_question` — even when it's an open-ended prompt he answers freely. Reserve `ask_user_question` for genuine no-right-answer forks (preferences, direction, what he wants next). When unsure, lean Socratic for things he can clearly reason about; otherwise narrate.",
			];
		}
		if (!caps.hasDemo && line.startsWith("- **Finish the thought before you fire.**")) {
			changed = true;
			return ["- **Finish the thought before you fire.** Never call a check mid-explanation. If a step needs three paragraphs, it gets all three before the check lands."];
		}
		if (!caps.hasGraphQueries && line.startsWith("- When `query_learner_anchors` and `query_misconception_history` are available")) {
			changed = true;
			return [];
		}
		if (caps.explainArmed && line.includes("do not fire another `quiz`")) {
			changed = true;
			return [line.replace("`quiz`", "`explain`")];
		}
		return [line];
	});
	return changed ? lines.join("\n").replace(/\n{3,}/g, "\n\n") : text;
}

function gateTeacherJobs(text: string, caps: { hasResearch: boolean; hasPdf: boolean; hasFiles: boolean }): string {
	if (caps.hasResearch && caps.hasPdf && caps.hasFiles) return text;
	const researchMarker = "## Background research";
	const filesMarker = "## Learner source files";
	const researchStart = text.indexOf(researchMarker);
	const filesStart = text.indexOf(filesMarker);
	if (researchStart === -1 || filesStart === -1 || filesStart < researchStart) return text;
	const researchSection = text.slice(researchStart, filesStart).trimEnd();
	const parts: string[] = [];
	if (caps.hasResearch) parts.push(researchSection);
	const fileLines = [
		"His files: find/ls/grep/read, home-anchored — the file doctrine.",
	];
	const pdfTail = caps.hasResearch ? ", the same fire-and-forget discipline as research" : "";
	const pdfSentence =
		"One addition is yours alone: for **PDFs**, dispatch a `pdf` job instead of `read` — a background reader (triage, targeted extraction, visual page reading) returns a **brief with page citations** as a new message" +
		pdfTail +
		". Give it the path plus the specific question you need answered.";
	const pdfOnlySentence =
		"For **PDFs**, dispatch a `pdf` job — a background reader (triage, targeted extraction, visual page reading) returns a **brief with page citations** as a new message" +
		pdfTail +
		". Give it the path plus the specific question you need answered.";
	if (caps.hasFiles && caps.hasPdf) {
		parts.push(`${filesMarker}\n\n${fileLines[0]} ${pdfSentence}`);
	} else if (caps.hasFiles) {
		parts.push(`${filesMarker}\n\n${fileLines[0]}`);
	} else if (caps.hasPdf) {
		parts.push(`${filesMarker}\n\n${pdfOnlySentence}`);
	}
	return parts.join("\n\n");
}

function splitHeadingChunks(text: string): string[] {
	return text.split(/(?=^#{2,3} )/m).filter((chunk) => chunk.length > 0);
}

function replaceLinePrefix(text: string, prefix: string, replacement: string | null): string {
	let changed = false;
	const lines = text.split("\n").flatMap((line) => {
		if (!line.startsWith(prefix)) return [line];
		changed = true;
		return replacement === null ? [] : [replacement];
	});
	return changed ? lines.join("\n").replace(/\n{3,}/g, "\n\n") : text;
}

function gateTeacherDemos(text: string, caps: { hasResearch: boolean; hasDemo: boolean; hasVisual: boolean }): string {
	if (caps.hasDemo && caps.hasVisual && caps.hasResearch) return text;
	if (!caps.hasDemo && !caps.hasVisual) return "";
	const chunks = splitHeadingChunks(text);
	const introIndex = chunks.findIndex((chunk) => chunk.startsWith("## Interactive demos and precise figures"));
	const demoIndex = chunks.findIndex((chunk) => chunk.startsWith("### `demo`"));
	const visualIndex = chunks.findIndex((chunk) => chunk.startsWith("### `visual`"));
	const asyncIndex = chunks.findIndex((chunk) => chunk.startsWith("### The async discipline"));
	if (introIndex === -1 || demoIndex === -1 || visualIndex === -1 || asyncIndex === -1) return text;
	const out: string[] = [];
	for (let i = 0; i < chunks.length; i++) {
		let chunk = chunks[i]!;
		if (i === demoIndex) {
			if (!caps.hasDemo) continue;
		} else if (i === visualIndex) {
			if (!caps.hasVisual) continue;
		} else if (i === introIndex) {
			const newline = chunk.indexOf("\n");
			const heading = newline === -1 ? chunk.trim() : chunk.slice(0, newline).trim();
			const suffix = caps.hasResearch ? " (same async discipline as research)" : "";
			let body: string;
			if (caps.hasDemo && caps.hasVisual) {
				body = "If the concept is DYNAMIC — a parameter to sweep, a process to animate, a distribution to sample, a system to simulate — build the learner the instrument rather than describing its behavior in prose. Ten seconds of dragging a slider teaches more than a paragraph about frequency response. Two artifact tools, both fire-and-forget" +
					suffix + ".";
			} else if (caps.hasDemo) {
				body = "If the concept is DYNAMIC — a parameter to sweep, a process to animate, a distribution to sample, a system to simulate — build the learner the instrument rather than describing its behavior in prose. Ten seconds of dragging a slider teaches more than a paragraph about frequency response. One artifact tool, fire-and-forget" +
					suffix + ".";
			} else {
				body = "Use a precise static figure when the concept needs one — coordinate geometry, number lines, vectors, function plots, physical layouts. One artifact tool, fire-and-forget" +
					suffix + ".";
			}
			chunk = `${heading}\n\n${body}\n\n`;
		} else if (i === asyncIndex) {
			const both = caps.hasDemo && caps.hasVisual;
			let next = chunk;
			const researchDiscipline = caps.hasResearch ? " — the research discipline above" : "";
			const asyncIntro = both
				? `Both calls resolve immediately with an ack and your turn continues${researchDiscipline} (announce what's coming, keep teaching, never wait or poll, never fabricate; failures and aborts arrive as messages). What's specific to artifacts:`
				: `The call resolves immediately with an ack and your turn continues${researchDiscipline} (announce what's coming, keep teaching, never wait or poll, never fabricate; failures and aborts arrive as messages). What's specific to artifacts:`;
			next = replaceLinePrefix(next, "Both calls resolve immediately", asyncIntro);
			if (!caps.hasDemo && caps.hasVisual) {
				next = replaceLinePrefix(
					next,
					"1. **A bare tool call with no surrounding text is a failed turn**",
					'1. **A bare tool call with no surrounding text is a failed turn** — set up the concept first ("I\'m having a figure drawn for this — meanwhile, the idea itself…").',
				);
				next = replaceLinePrefix(
					next,
					"2. **Dispatch freely.**",
					"2. **Dispatch freely.** Parallel jobs are encouraged when genuinely independent — several figures for a multi-step construction. Keep each brief self-contained.",
				);
				next = replaceLinePrefix(
					next,
					"4. **On failure**",
					"4. **On failure** — say so plainly, fall back to explaining in prose, and if the brief was the problem, re-call with a tighter one. A re-call produces a new version of the artifact; use that to fix a figure that misbehaves in the field.",
				);
			} else if (caps.hasDemo && !caps.hasVisual) {
				next = replaceLinePrefix(
					next,
					"2. **Dispatch freely.**",
					"2. **Dispatch freely.** Parallel jobs are encouraged when genuinely independent — several demos for a multi-step construction. Keep each brief self-contained.",
				);
			}
			chunk = next;
		}
		out.push(chunk);
	}
	return out.join("").replace(/\n{3,}/g, "\n\n").trim();
}

function gateTeacherImages(
	text: string,
	caps: { hasShowImage: boolean; hasVisual: boolean; hasPdf: boolean; hasFiles: boolean; hasRead: boolean },
): string {
	if (caps.hasShowImage && caps.hasVisual && caps.hasPdf && caps.hasRead) return text;
	if (!caps.hasShowImage && !caps.hasVisual) return "";
	const parts: string[] = [];
	parts.push(
		caps.hasPdf
			? "## The learner's own images and PDF figures — show them, mark them up"
			: caps.hasVisual
				? "## The learner's own images — show them, mark them up"
				: "## The learner's own images — show them",
	);
	parts.push(
		"When the lesson turns on something in one of the learner's pictures — a photo of their circuit, a textbook page, a screenshot, a whiteboard — put the picture in the lesson instead of describing it, and when the point is one part of it, mark that part.",
	);
	const bullets: string[] = [];
	if (caps.hasShowImage) {
		bullets.push(
			caps.hasRead
				? "- `show_image` puts a local image file into the lesson as-is, instantly, with an optional `caption`. Use it for the first useful display of a picture, or to bring an earlier picture alongside a later explanation when that genuinely helps. If it is already available in the current teaching context, reference it rather than duplicate it. Its result only confirms what was shown — to see the picture yourself, `read` it. It does not retrieve generated SVG figures."
				: "- `show_image` puts a local image file into the lesson as-is, instantly, with an optional `caption`. Use it for the first useful display of a picture, or to bring an earlier picture alongside a later explanation when that genuinely helps. If it is already available in the current teaching context, reference it rather than duplicate it. Its result only confirms what was shown. It does not retrieve generated SVG figures.",
		);
	}
	if (caps.hasVisual) {
		bullets.push(
			"- `visual` with `image` set to the file's path has its maker annotate the picture: arrows, outlines, and labels on the features you name. The `brief` says which features to mark and what each label reads; the maker sees the picture but nothing of the lesson. Same fire-and-forget discipline as any visual.",
		);
		if (caps.hasPdf) {
			bullets.push(
				"- `visual` with `pdf: { path, page }` does the same for a figure inside one of the learner's PDFs — a diagram on a lecture slide, a plot in a paper. The maker sees that one page, crops the figure out, and marks up the crop, so the learner never has to screenshot it. Give the exact page (from the learner, or from a `pdf` brief's page citations), and open the `brief` by saying which figure it is so the maker can tell it from everything else on the page. If the figure isn't on that page, the maker says so instead of drawing.",
			);
		}
	}
	if (bullets.length > 0) parts.push(bullets.join("\n"));
	if (caps.hasVisual) {
		parts.push(
			caps.hasShowImage
				? "Visual results, including annotated images, display automatically when delivered. Teach from the delivered card; do not call `show_image` to repeat it, and do not regenerate a figure merely to reference it again."
				: "Visual results, including annotated images, display automatically when delivered. Teach from the delivered card; do not regenerate a figure merely to reference it again.",
		);
		const grounds: string[] = [];
		if (caps.hasRead) grounds.push("what you saw through `read`");
		if (caps.hasPdf) grounds.push("what a `pdf` brief described");
		grounds.push("what the learner told you is there");
		const list = grounds.length === 1 ? grounds[0] : `${grounds.slice(0, -1).join(", ")}, or ${grounds[grounds.length - 1]}`;
		parts.push(
			`Brief only marks you can ground — in ${list}. A label on the wrong part teaches something false; if the maker can't find a feature, its notes say so.`,
		);
	}
	return parts.join("\n\n");
}

function gatePracticeBase(
	text: string,
	caps: { hasResearch: boolean; hasPdf: boolean; hasFiles: boolean; hasShowImage: boolean },
): string {
	let out = text;
	if (!caps.hasFiles || !caps.hasPdf) {
		let freeForm: string;
		if (caps.hasFiles && caps.hasPdf) {
			freeForm = "";
		} else if (caps.hasFiles) {
			freeForm =
				"- **Free-form** — a topic in the learner's own words, course material, files they reference. Read what they point at (the side tools below); a topic description is already material enough to pose against. Never balk at a free-form start — never refuse it, never ask the learner to restate it in some other form, never treat picked propositions as the only legitimate entry.";
		} else if (caps.hasPdf) {
			freeForm =
				"- **Free-form** — a topic in the learner's own words, course material, PDFs they reference. Read what they point at (the side tools below); a topic description is already material enough to pose against. Never balk at a free-form start — never refuse it, never ask the learner to restate it in some other form, never treat picked propositions as the only legitimate entry.";
		} else {
			freeForm =
				"- **Free-form** — a topic in the learner's own words, course material. A topic description is already material enough to pose against. Never balk at a free-form start — never refuse it, never ask the learner to restate it in some other form, never treat picked propositions as the only legitimate entry.";
		}
		if (freeForm) out = replaceLinePrefix(out, "- **Free-form** —", freeForm);
	}
	if (!caps.hasResearch) {
		out = replaceLinePrefix(
			out,
			"**Fact checks.**",
			"**Fact checks.** If a fact you're about to put into a problem, model solution, verdict, or hint feels even slightly unsure, verify it before posing. A wrong model solution grades the learner against a lie.",
		);
	}
	const clauses: string[] = [];
	if (caps.hasFiles) {
		clauses.push(
			caps.hasPdf
				? "Read learner-referenced material directly (`read`, `ls`, `find`, `grep`; PDFs through a PDF job)."
				: "Read learner-referenced material directly (`read`, `ls`, `find`, `grep`).",
		);
	} else if (caps.hasPdf) {
		clauses.push("Read learner-provided PDFs through a PDF job.");
	}
	if (caps.hasShowImage) clauses.push("Use `show_image` for allowed local images.");
	const filesLine = clauses.length === 0
		? null
		: `${caps.hasFiles || caps.hasPdf ? "**Files and images.**" : "**Images.**"} ${clauses.join(" ")}`;
	const before = out;
	out = replaceLinePrefix(out, "**Files and images.**", filesLine);
	if (before === out && filesLine === null) {
		// Paragraph absent already — nothing to remove.
	}
	return out;
}

function gateProberDoctrine(
	text: string,
	caps: { hasRead: boolean; hasPdf: boolean; hasResearch: boolean },
): string {
	if (caps.hasRead && caps.hasPdf && caps.hasResearch) return text;
	const marker = "## Grounding — the learner's material, not their description of it";
	const start = text.indexOf(marker);
	if (start === -1) return text;
	const next = text.indexOf("\n## ", start + marker.length);
	const before = text.slice(0, start).trimEnd();
	const after = next === -1 ? "" : text.slice(next + 1);
	let clause: string;
	if (caps.hasRead && caps.hasPdf) {
		clause = "If the learner references a local file, the `read` tool can inspect it directly; PDFs go through the `pdf` tool (cited brief).";
	} else if (caps.hasRead && caps.hasResearch) {
		clause = "If the learner references a local file, the `read` tool can inspect it directly; use `research` sparingly — probing is measurement, not exploration.";
	} else if (caps.hasPdf && caps.hasResearch) {
		clause = "PDFs go through the `pdf` tool (cited brief); use `research` sparingly — probing is measurement, not exploration.";
	} else if (caps.hasRead) {
		clause = "If the learner references a local file, the `read` tool can inspect it directly.";
	} else if (caps.hasPdf) {
		clause = "PDFs go through the `pdf` tool (cited brief).";
	} else if (caps.hasResearch) {
		clause = "Use `research` sparingly — probing is measurement, not exploration.";
	} else {
		clause = "";
	}
	const section = clause ? `${marker}\n\n${clause}` : "";
	return [before, section, after].filter(Boolean).join("\n\n");
}
