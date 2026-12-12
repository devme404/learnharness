/**
 * THE DOCK SKIP (owner, 2026-12-12): the explicit one-click exits.
 *
 * `QuestionDock` renders "Skip & reply" and `PracticeDock` renders "Skip
 * problem" only when the host passes `onSkip` — optional props, so every
 * existing render seam stays untouched. A click calls the skip and never
 * the submit lane. The teach-check reveal is now an OPTIONAL setting
 * (`AppearanceSettings.collapseTeachChecks`, factory false): the
 * collapsed-state rendering below still works when the learner opts in.
 */

import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { QuestionDock } from "../components/question-dock.tsx";
import { PracticeDock } from "../components/practice-dock.tsx";
import { FACTORY_SETTINGS } from "../src/core/settings.ts";
import { resolveSettings } from "../src/core/settings-resolution.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	HTMLElement: dom.window.HTMLElement,
	IS_REACT_ACT_ENVIRONMENT: true,
});

const QUIZ_INPUT = {
	question: "Which planet is closest to the sun?",
	options: [
		{ label: "Venus", value: "venus" },
		{ label: "Mercury", value: "mercury" },
	],
	correctAnswer: "mercury",
	explanation: "Mercury is the innermost planet.",
	type: "check",
	nodeId: "planet-order",
};

async function mount(node: React.ReactNode) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(node));
	return { host, root };
}

async function settle() {
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});
}

describe("the teach-check reveal default", () => {
	it("collapsed teaching checks are OFF by default", () => {
		assert.equal(FACTORY_SETTINGS.appearance.collapseTeachChecks, false);
		assert.equal(resolveSettings(null).appearance.collapseTeachChecks, false);
	});
});

describe("QuestionDock — Skip & reply", () => {
	it("renders the ghost skip button and calls onSkip, never onSubmit", async () => {
		let skipped = 0;
		let submitted = 0;
		const { host, root } = await mount(
			<QuestionDock
				toolName="quiz"
				toolCallId="call_skip_q"
				input={QUIZ_INPUT}
				expanded
				onExpand={() => {}}
				onSubmit={() => {
					submitted += 1;
				}}
				onSkip={() => {
					skipped += 1;
				}}
			/>,
		);
		try {
			const button = host.querySelector<HTMLButtonElement>('[data-testid="question-skip-btn"]');
			assert.ok(button, "the skip button renders");
			assert.equal(button!.type, "button", "it must never submit the form");
			await act(async () => {
				button!.click();
			});
			await settle();
			assert.equal(skipped, 1);
			assert.equal(submitted, 0);
		} finally {
			await act(async () => root.unmount());
			host.remove();
		}
	});

	it("omitting onSkip keeps the old bar (optional prop, zero break)", async () => {
		const { host, root } = await mount(
			<QuestionDock toolName="quiz" toolCallId="call_no_skip" input={QUIZ_INPUT} expanded onExpand={() => {}} onSubmit={() => {}} />,
		);
		try {
			assert.equal(host.querySelector('[data-testid="question-skip-btn"]'), null);
		} finally {
			await act(async () => root.unmount());
			host.remove();
		}
	});
});

describe("PracticeDock — Skip problem", () => {
	it("renders the ghost skip button and calls onSkip, never onSubmit", async () => {
		let skipped = 0;
		let submitted = 0;
		const { host, root } = await mount(
			<PracticeDock
				problemCallId="call_skip_p"
				input={{ statement: "Show that the sum is even." }}
				expanded
				onExpand={() => {}}
				onSubmit={() => {
					submitted += 1;
				}}
				onSkip={() => {
					skipped += 1;
				}}
			/>,
		);
		try {
			const button = host.querySelector<HTMLButtonElement>('[data-testid="practice-skip-btn"]');
			assert.ok(button, "the skip button renders");
			await act(async () => {
				button!.click();
			});
			await settle();
			assert.equal(skipped, 1);
			assert.equal(submitted, 0);
		} finally {
			await act(async () => root.unmount());
			host.remove();
		}
	});
});
