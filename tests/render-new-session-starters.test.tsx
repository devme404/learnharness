import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderWithInteractionLayers as renderToStaticMarkup } from "./interaction-layer-render.tsx";
import { DraftShell } from "../components/new-session.tsx";
import { StatsBar } from "../components/stats-bar.tsx";

/**
 * The draft opening (polish P3): the three starter prompts fill the composer
 * but never send, and they retire the moment a draft exists. Plus the label
 * contract that keeps `model-control` legible while nothing is picked — the
 * label is a SIBLING of the pill, so the pill's own text stays "—▾"
 * (tests/model-catalog-setup.test.tsx pins that exact string).
 */

const STARTERS = [
	"Explain a concept from first principles",
	"Walk me through a tricky proof",
	"Quiz me on my weak spots",
] as const;

function draft(overrides: Partial<React.ComponentProps<typeof DraftShell>> = {}) {
	return renderToStaticMarkup(
		<DraftShell busy={false} text="" onChange={() => {}} onSend={() => {}} {...overrides} />,
	);
}

describe("the draft's starter prompts", () => {
	it("offers three openers under the composer while the draft is empty", () => {
		const html = draft();
		for (const prompt of STARTERS) assert.ok(html.includes(prompt), prompt);
		// They FILL the composer, never submit it: plain buttons, and the
		// composer form closes before the prompt row starts.
		for (const prompt of STARTERS) {
			const button = html.match(new RegExp(`<button[^>]*>[^<]*${prompt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
			assert.ok(button, `${prompt}: rendered as a button`);
			assert.ok(button[0].includes('type="button"'), `${prompt}: not a submit`);
		}
		const formEnd = html.indexOf("</form>");
		const promptRow = html.indexOf(STARTERS[0]);
		assert.ok(formEnd !== -1 && promptRow > formEnd, "the prompts sit OUTSIDE the composer form");
		assert.ok(html.includes("New session"), "the welcome title");
		assert.ok(html.includes("The teacher will open by probing what you already know."));
	});

	it("retires them as soon as the learner types (they fill, they never compete)", () => {
		const html = draft({ text: "I want to understand convolution" });
		for (const prompt of STARTERS) assert.ok(!html.includes(prompt), prompt);
	});

	it("practice drafts do not get them — the node picker is that page's opener", () => {
		const html = draft({ mode: "practice" });
		for (const prompt of STARTERS) assert.ok(!html.includes(prompt), prompt);
		assert.ok(html.includes("New practice session"), "practice keeps its own welcome");
	});
});

describe("the model control's unselected labels", () => {
	const html = renderToStaticMarkup(<StatsBar turns={[]} />);

	it("names the two fields instead of leaving a bare — ▾", () => {
		assert.match(html, /data-testid="model-control"/);
		assert.ok(html.includes(">Model</span>"), "the Model field label");
		assert.ok(html.includes(">Thinking</span>"), "the Thinking field label");
	});

	it("keeps the labels OUTSIDE the pill, so the pill still reads exactly —▾", () => {
		const pill = html.match(/<button[^>]*data-testid="stats-model"[^>]*>([\s\S]*?)<\/button>/);
		assert.ok(pill, "the model pill");
		assert.equal(pill[1]!.replace(/<[^>]+>/g, ""), "—▾", "the pill keeps its value + chevron contract");
	});
});
