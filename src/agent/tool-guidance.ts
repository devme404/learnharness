/**
 * Phase 2 tool-guidance gating (docs/context-optimization-plan.md §7).
 *
 * Source prompt fragments describe capabilities that may not be registered
 * on a given turn (user tool toggles, restricted/material scope, optional
 * graph/lab/memory wiring, quiz-vs-explain mechanics, practice's narrower
 * registry). This module filters missing-capability operations out of the
 * source Markdown itself, preferring source paragraphs/lines/sentences over
 * rewritten copies. Independent safety and teaching constraints stay intact.
 * It never rewrites overrides and never changes the registered tool set or
 * permissions.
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
			return hasMap ? text : replaceOnce(text, " (`list_sessions`, `list_propositions`)", "");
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
			return gateTeacherImages(text, {
				hasShowImage,
				hasVisual,
				hasPdf,
				hasRead: has("read"),
			});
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

/** Conservative one-step source filtering: if the source no longer contains
 *  the expected fragment, leave the text untouched rather than guessing. */
function replaceOnce(text: string, search: string, replacement: string): string {
	const index = text.indexOf(search);
	if (index === -1) return text;
	return text.slice(0, index) + replacement + text.slice(index + search.length);
}

function removeOnce(text: string, search: string): string {
	return replaceOnce(text, search, "");
}

function filterLines(text: string, keep: (line: string) => boolean): string {
	const lines = text.split("\n");
	let changed = false;
	const kept = lines.filter((line) => {
		if (keep(line)) return true;
		changed = true;
		return false;
	});
	return changed ? kept.join("\n").replace(/\n{3,}/g, "\n\n") : text;
}

function mapLine(text: string, startsWith: string, transform: (line: string) => string | null): string {
	const lines = text.split("\n");
	let changed = false;
	const next: string[] = [];
	for (const line of lines) {
		if (!line.startsWith(startsWith)) {
			next.push(line);
			continue;
		}
		changed = true;
		const transformed = transform(line);
		if (transformed !== null) next.push(transformed);
	}
	return changed ? next.join("\n").replace(/\n{3,}/g, "\n\n") : text;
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
	let out = text;
	if (!caps.hasResearch) {
		out = removeOnce(
			out,
			" — and where your picture of the field is less than clear, dispatch research to check it: planning is the natural moment for verification, and a clear picture of the ideas is what the lesson stands on",
		);
	}
	if (caps.explainArmed) {
		out = replaceOnce(
			out,
			"the quizzing tool is one of `quiz` or `explain` depending on the mechanic the learner chose",
			"the quizzing tool is `explain`",
		);
	}
	return out;
}

function gateTeacherTeaching(
	text: string,
	caps: { explainArmed: boolean; hasDemo: boolean; hasGraphQueries: boolean },
): string {
	let out = text;
	if (caps.explainArmed) {
		out = replaceOnce(out, "with `quiz`", "with `explain`");
		out = out.includes("use the quizzing tool, not `ask_user_question`")
			? replaceOnce(out, "use the quizzing tool, not `ask_user_question`", "use `explain`, not `ask_user_question`")
			: replaceOnce(out, "use `quiz`, not `ask_user_question`", "use `explain`, not `ask_user_question`");
		out = replaceOnce(out, "do not fire another `quiz`", "do not fire another `explain`");
	}
	if (!caps.hasDemo) {
		out = replaceOnce(
			out,
			" If a step needs three paragraphs and a demo, it gets all three before the check lands.",
			" If a step needs three paragraphs, it gets all three before the check lands.",
		);
	}
	if (!caps.hasGraphQueries) {
		out = filterLines(
			out,
			(line) => !line.startsWith("- When `query_learner_anchors` and `query_misconception_history` are available"),
		);
	}
	return out;
}

function gateTeacherJobs(text: string, caps: { hasResearch: boolean; hasPdf: boolean; hasFiles: boolean }): string {
	if (caps.hasResearch && caps.hasPdf && caps.hasFiles) return text;
	const researchMarker = "## Background research";
	const filesMarker = "## Learner source files";
	const researchStart = text.indexOf(researchMarker);
	const filesStart = text.indexOf(filesMarker);
	if (researchStart === -1 || filesStart === -1 || filesStart < researchStart) return text;

	const researchSection = text.slice(researchStart, filesStart).trimEnd();
	const filesBlock = text.slice(filesStart).trim();
	const headingEnd = filesBlock.indexOf("\n");
	if (headingEnd === -1) return text;
	const filesHeading = filesBlock.slice(0, headingEnd).trim();
	const filesBody = filesBlock.slice(headingEnd).trim();
	const sentenceBreak = filesBody.indexOf(". ");
	if (sentenceBreak === -1) return text;
	const filesSentence = filesBody.slice(0, sentenceBreak + 1);
	let pdfSentence = filesBody.slice(sentenceBreak + 2);
	if (!caps.hasFiles) {
		pdfSentence = removeOnce(pdfSentence, "One addition is yours alone: ");
		pdfSentence = removeOnce(pdfSentence, " instead of `read`");
		pdfSentence = pdfSentence.charAt(0).toUpperCase() + pdfSentence.slice(1);
	}
	if (!caps.hasResearch) {
		pdfSentence = removeOnce(pdfSentence, ", the same fire-and-forget discipline as research");
	}

	const sections: string[] = [];
	if (caps.hasResearch) sections.push(researchSection);
	if (caps.hasFiles || caps.hasPdf) {
		const body: string[] = [];
		if (caps.hasFiles) body.push(filesSentence);
		if (caps.hasPdf) body.push(pdfSentence);
		if (body.length > 0) sections.push(`${filesHeading}\n\n${body.join(" ")}`);
	}
	return sections.join("\n\n");
}

function splitHeadingChunks(text: string): string[] {
	return text.split(/(?=^#{2,3} )/m).filter((chunk) => chunk.length > 0);
}

function gateTeacherDemos(text: string, caps: { hasResearch: boolean; hasDemo: boolean; hasVisual: boolean }): string {
	if (caps.hasDemo && caps.hasVisual && caps.hasResearch) return text;
	const chunks = splitHeadingChunks(text);
	const introIndex = chunks.findIndex((chunk) => chunk.startsWith("## Interactive demos and precise figures"));
	const demoIndex = chunks.findIndex((chunk) => chunk.startsWith("### `demo`"));
	const visualIndex = chunks.findIndex((chunk) => chunk.startsWith("### `visual`"));
	const asyncIndex = chunks.findIndex((chunk) => chunk.startsWith("### The async discipline"));
	if (introIndex === -1 || demoIndex === -1 || visualIndex === -1 || asyncIndex === -1) return text;
	if (!caps.hasDemo && !caps.hasVisual) return "";
	const out: string[] = [];
	for (let i = 0; i < chunks.length; i++) {
		let chunk = chunks[i]!;
		if (i === demoIndex) {
			if (!caps.hasDemo) continue;
		} else if (i === visualIndex) {
			if (!caps.hasVisual) continue;
		} else if (i === introIndex) {
			if (!(caps.hasDemo && caps.hasVisual)) {
				chunk = replaceOnce(chunk, "Two artifact tools, both fire-and-forget", "One artifact tool, fire-and-forget");
			}
			if (!caps.hasResearch) {
				chunk = removeOnce(chunk, " (same async discipline as research)");
			}
		} else if (i === asyncIndex) {
			if (!(caps.hasDemo && caps.hasVisual)) {
				chunk = replaceOnce(chunk, "Both calls resolve immediately", "The call resolves immediately");
			}
			if (!caps.hasResearch) {
				chunk = removeOnce(chunk, " — the research discipline above");
			}
			if (!caps.hasDemo) {
				chunk = removeOnce(
					chunk,
					' ("I\'m having an interactive demo built for this — meanwhile, the idea itself…")',
				);
			}
			if (!caps.hasVisual) {
				chunk = removeOnce(
					chunk,
					" — a demo and a figure for the same concept, several figures for a multi-step construction",
				);
			} else if (!caps.hasDemo) {
				chunk = removeOnce(chunk, "a demo and a figure for the same concept, ");
			}
			if (!caps.hasDemo) {
				chunk = replaceOnce(chunk, "fix a demo that misbehaves in the field", "fix a figure that misbehaves in the field");
			}
		}
		out.push(chunk);
	}
	return out.join("").replace(/\n{3,}/g, "\n\n").trim();
}

function gateTeacherImages(
	text: string,
	caps: { hasShowImage: boolean; hasVisual: boolean; hasPdf: boolean; hasRead: boolean },
): string {
	if (caps.hasShowImage && caps.hasVisual && caps.hasPdf && caps.hasRead) return text;
	const blocks = text.split(/\n{2,}/);
	const headingIndex = blocks.findIndex((block) => block.startsWith("## The learner's own images"));
	const bulletsIndex = blocks.findIndex((block) => block.startsWith("- `show_image`"));
	const resultsIndex = blocks.findIndex((block) => block.startsWith("Visual results"));
	const groundingIndex = blocks.findIndex((block) => block.startsWith("Brief only marks"));
	if (headingIndex === -1 || bulletsIndex === -1 || resultsIndex === -1 || groundingIndex === -1) return text;
	if (!caps.hasShowImage && !caps.hasVisual) return "";

	const out: string[] = [];
	for (let i = 0; i < blocks.length; i++) {
		let block = blocks[i]!;
		if (i === headingIndex) {
			if (!caps.hasPdf) block = removeOnce(block, " and PDF figures");
			if (!caps.hasVisual) block = removeOnce(block, ", mark them up");
			out.push(block);
		} else if (i === bulletsIndex) {
			const bullets: string[] = [];
			for (const line of block.split("\n")) {
				if (line.startsWith("- `show_image`")) {
					if (!caps.hasShowImage) continue;
					let kept = line;
					if (!caps.hasRead) kept = removeOnce(kept, " — to see the picture yourself, `read` it");
					bullets.push(kept);
				} else if (line.startsWith("- `visual` with `image`")) {
					if (caps.hasVisual) bullets.push(line);
				} else if (line.startsWith("- `visual` with `pdf:")) {
					if (caps.hasVisual && caps.hasPdf) bullets.push(line);
				} else {
					bullets.push(line);
				}
			}
			if (bullets.length > 0) out.push(bullets.join("\n"));
		} else if (i === resultsIndex) {
			if (!caps.hasVisual) continue;
			if (!caps.hasShowImage) block = removeOnce(block, "do not call `show_image` to repeat it, and ");
			out.push(block);
		} else if (i === groundingIndex) {
			if (!caps.hasVisual) continue;
			if (!caps.hasRead && caps.hasPdf) {
				block = removeOnce(block, "what you saw through `read`, ");
			} else if (caps.hasRead && !caps.hasPdf) {
				block = replaceOnce(block, ", what a `pdf` brief described, or ", " or ");
			} else if (!caps.hasRead && !caps.hasPdf) {
				block = removeOnce(block, "what you saw through `read`, what a `pdf` brief described, or ");
			}
			out.push(block);
		} else {
			out.push(block);
		}
	}
	return out.join("\n\n");
}

function gatePracticeBase(
	text: string,
	caps: { hasResearch: boolean; hasPdf: boolean; hasFiles: boolean; hasShowImage: boolean },
): string {
	let out = text;
	out = mapLine(out, "- **Free-form** —", (line) => {
		let kept = line;
		if (!caps.hasFiles && !caps.hasPdf) {
			kept = removeOnce(kept, ", files or PDFs they reference");
			kept = replaceOnce(
				kept,
				" Read what they point at (the side tools below); a topic description",
				" A topic description",
			);
		} else if (caps.hasFiles && !caps.hasPdf) {
			kept = removeOnce(kept, " or PDFs");
		} else if (!caps.hasFiles && caps.hasPdf) {
			kept = removeOnce(kept, "files or ");
		}
		return kept;
	});
	if (!caps.hasResearch) {
		out = mapLine(out, "**Fact checks.**", (line) =>
			replaceOnce(
				line,
				" research it before posing. The check runs in the background and arrives as a message — pose the problem once it lands.",
				" check it before posing.",
			),
		);
	}
	if (!(caps.hasFiles && caps.hasPdf && caps.hasShowImage)) {
		out = mapLine(out, "**Files and images.**", (line) => {
			let kept = line;
			if (!caps.hasFiles && !caps.hasPdf) {
				kept = removeOnce(
					kept,
					"Read learner-referenced material directly (`read`, `ls`, `find`, `grep`; PDFs through a PDF job). ",
				);
			} else if (!caps.hasFiles && caps.hasPdf) {
				kept = replaceOnce(
					kept,
					"(`read`, `ls`, `find`, `grep`; PDFs through a PDF job)",
					"(PDFs through a PDF job)",
				);
			} else if (caps.hasFiles && !caps.hasPdf) {
				kept = removeOnce(kept, "; PDFs through a PDF job");
			}
			if (!caps.hasShowImage) {
				kept = removeOnce(kept, " Use `show_image` for allowed local images.");
			}
			return kept.trim() === "**Files and images.**" ? null : kept;
		});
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
	const sectionEnd = next === -1 ? text.length : next;
	const body = text.slice(start + marker.length, sectionEnd).trim();
	const clauses = body.replace(/\.$/, "").split("; ");
	if (clauses.length !== 3) return text;
	const kept: string[] = [];
	if (caps.hasRead) kept.push(clauses[0]!);
	if (caps.hasPdf) kept.push(clauses[1]!);
	if (caps.hasResearch) {
		kept.push(clauses[2]!);
	} else {
		const dash = clauses[2]!.indexOf(" — ");
		if (dash === -1) return text;
		kept.push(clauses[2]!.slice(dash + 3));
	}
	let sentence = kept.join("; ") + ".";
	if (kept.every((clause) => clause === clauses[2]!.slice(clauses[2]!.indexOf(" — ") + 3))) {
		sentence = sentence.charAt(0).toUpperCase() + sentence.slice(1);
	}
	const section = `${marker}\n\n${sentence}`;
	return [before, section, after].filter(Boolean).join("\n\n");
}
