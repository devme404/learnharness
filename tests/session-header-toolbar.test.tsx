/**
 * The session header's actual-width toolbar pin.
 *
 * At a 1100px window with the 240px sidebar and 352px companion open, the
 * session column is only 508px. The old single-row header overflowed into the
 * companion, burying the plugin action under its hit surface. These tests pin
 * the planner, the compact inline plugin/Finish controls, the complete overflow
 * dialog, and live adaptation from the allocated header width — not viewport
 * media queries.
 */

import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderWithInteractionLayers } from "./interaction-layer-render.tsx";
import { SessionHeader, sessionHeaderLayoutForWidth } from "../components/session/session-header.tsx";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";
import { createPluginSessionActionContext } from "../src/core/plugin-view-context.ts";
import type { PluginSurfaceTarget } from "../src/core/plugin-ui.ts";

type HeaderProps = React.ComponentProps<typeof SessionHeader>;

function header(overrides: Partial<HeaderProps> = {}) {
	return (
		<SessionHeader
			renaming={false}
			titleDraft=""
			setTitleDraft={() => {}}
			titleInputRef={{ current: null }}
			titleText="Chain rule"
			setRenaming={() => {}}
			commitRename={() => {}}
			controller={null}
			chatId="c_lifecycle"
			kind="teach"
			sidecarKind={null}
			planTree={null}
			planOpen={false}
			setPlanOpen={() => {}}
			coverageTick={0}
			phases={["teach"]}
			studioOpen={false}
			setStudioOpen={() => {}}
			effectiveStudioTab="plan"
			setStudioTab={() => {}}
			examActive={false}
			handleToggleExam={() => {}}
			codeDefenseContext={undefined}
			diffOpen={false}
			setDiffOpen={() => {}}
			setDiffUserToggled={() => {}}
			studioHasIndicator={false}
			actionContext={() => undefined}
			captureActionContext={() => undefined}
			refreshPluginActions={{ current: null }}
			{...overrides}
		/>
	);
}

const surfaceTarget = Object.freeze({}) as PluginSurfaceTarget;
const sessionContext = createPluginSessionActionContext(
	{ placement: "top-bar", surface: "session", sessionId: "c_lifecycle", kind: "teaching", sessionKindId: "teach", surfaceTarget },
	() => ({
		sessionId: "c_lifecycle",
		kind: "teaching",
		sessionKindId: "teach",
		title: "Chain rule",
		messages: [],
		transcript: [],
		status: "ready",
		reconciliation: "ready",
		busy: false,
		compacting: false,
		phase: "teach",
		contextTokens: null,
		queuedSteers: [],
		composer: { text: "" },
		input: {
			type: "text",
			sessionId: "c_lifecycle",
			sessionKind: "teaching",
			sessionKindId: "teach",
			surfaceTarget,
			channels: ["content"],
		},
	}),
);

describe("sessionHeaderLayoutForWidth", () => {
	it("uses actual allocated width with SSR keeping the full toolbar", () => {
		assert.equal(sessionHeaderLayoutForWidth(null).density, "full");
		assert.equal(sessionHeaderLayoutForWidth(0).density, "full");
		assert.equal(sessionHeaderLayoutForWidth(440).density, "compact");
		assert.equal(sessionHeaderLayoutForWidth(508).density, "compact");
		assert.equal(sessionHeaderLayoutForWidth(719).density, "compact");
		assert.equal(sessionHeaderLayoutForWidth(720).density, "medium");
		assert.equal(sessionHeaderLayoutForWidth(919).density, "medium");
		assert.equal(sessionHeaderLayoutForWidth(920).density, "wide");
		assert.equal(sessionHeaderLayoutForWidth(1279).density, "wide");
		assert.equal(sessionHeaderLayoutForWidth(1280).density, "full");
	});

	it("keeps every action reachable at every density", () => {
		const compact = sessionHeaderLayoutForWidth(440);
		assert.equal(compact.inlineTools, false);
		assert.equal(compact.paceInline, false);
		assert.equal(compact.skipInline, false);
		assert.equal(compact.scopeInline, false);
		assert.equal(compact.phase, "chip");
		assert.ok((compact.identityMaxWidthPx ?? Infinity) <= 160, "compact title cap leaves plugin-action slack at 440px");

		const medium = sessionHeaderLayoutForWidth(720);
		assert.equal(medium.inlineTools, true);
		assert.equal(medium.labels, false);
		assert.equal(medium.paceInline, true);
		assert.equal(medium.skipInline, false);

		const wide = sessionHeaderLayoutForWidth(920);
		assert.equal(wide.inlineTools, true);
		assert.equal(wide.labels, true);
		assert.equal(wide.phase, "chip");

		const full = sessionHeaderLayoutForWidth(1280);
		assert.equal(full.inlineTools, true);
		assert.equal(full.labels, true);
		assert.equal(full.phase, "stepper");
		assert.equal(full.skipInline, true);
		assert.equal(full.scopeInline, true);
		assert.ok((full.identityMaxWidthPx ?? Infinity) > 0);
	});
});

describe("SessionHeader — responsive toolbar", () => {
	it("SSR renders the full toolbar and English scope copy", () => {
		const html = renderWithInteractionLayers(
			header({
				planTree: { nodes: [{ id: "n1", title: "Node" }], edges: [], version: 1 },
				codeDefenseContext: {},
				canSkipProbe: true,
				onSkipProbe: () => {},
				teachingPace: "standard",
				onChangePace: () => {},
				canFinish: true,
				onOpenFinish: () => {},
				scopeLabel: "Physics · Chapter 3",
			}),
		);
		assert.match(html, /data-session-layout="full"/);
		for (const testid of [
			"phase-stepper",
			"plan-chip",
			"code-diff-toggle",
			"studio-panel-toggle",
			"session-pace-select",
			"skip-probe-btn",
			"finish-session-btn",
			"session-scope",
			"session-scope-new",
			"session-overflow-trigger",
		]) {
			assert.match(html, new RegExp(`data-testid="${testid}"`), testid);
		}
		assert.match(html, />New session</);
		assert.doesNotMatch(html, /另开会话/);
		assert.doesNotMatch(html, /data-testid="reading-summary-toggle"/);
		assert.doesNotMatch(html, /data-testid="exam-simulation-toggle"/, "Exam mode stays in the closed overflow menu");
	});

	it("shows an inline active warning chip only while exam mode is active", () => {
		const inactive = renderWithInteractionLayers(header({ examActive: false }));
		assert.doesNotMatch(inactive, /data-testid="exam-simulation-active-chip"/);
		assert.doesNotMatch(inactive, /data-testid="exam-simulation-toggle"/);

		const active = renderWithInteractionLayers(header({ examActive: true }));
		assert.match(active, /data-testid="exam-simulation-active-chip"/);
		assert.match(active, /data-testid="session-overflow-trigger"/);
		assert.doesNotMatch(active, /data-testid="reading-summary-toggle"/);
	});

	it("keeps plugin and Finish inline at 508/440px and folds every other control into an accessible dialog", async () => {
		let headerWidth = 508;
		let planToggles = 0;
		let finishOpens = 0;
		let skipCalls = 0;
		let studioToggles = 0;
		const f = await mountPluginChrome(
			{
				activate(ctx) {
					ctx.registerAction({ id: "open-notes", name: "Open Notes", run() {} });
					ctx.placeAction({
						id: "open-notes",
						actionId: "open-notes",
						location: "top-bar",
						sessions: ["teaching"],
						iconOnly: true,
					});
				},
			},
			header({
				kind: "teach",
				phases: ["teach"],
				titleText: "Chain rule",
				planTree: { nodes: [{ id: "n1", title: "Node" }], edges: [], version: 1 },
				codeDefenseContext: {},
				canSkipProbe: true,
				onSkipProbe: () => {
					skipCalls += 1;
				},
				teachingPace: "standard",
				onChangePace: () => {},
				canFinish: true,
				onOpenFinish: () => {
					finishOpens += 1;
				},
				scopeLabel: "Physics · Chapter 3",
				setPlanOpen: () => {
					planToggles += 1;
				},
				setStudioOpen: () => {
					studioToggles += 1;
				},
				actionContext: () => sessionContext,
				captureActionContext: () => sessionContext,
				companionReveal: (
					<button type="button" data-right-panel-reveal="" hidden>
						Show right panel
					</button>
				),
			}),
			{
				pathname: "/chat/c_lifecycle",
				prepareDom(dom) {
					const prototype = dom.window.HTMLElement.prototype;
					const previous = Object.getOwnPropertyDescriptor(prototype, "clientWidth");
					Object.defineProperty(prototype, "clientWidth", {
						configurable: true,
						get() {
							return this.tagName === "HEADER" ? headerWidth : 36;
						},
					});
					return () => {
						if (previous) Object.defineProperty(prototype, "clientWidth", previous);
						else Reflect.deleteProperty(prototype, "clientWidth");
					};
				},
			},
		);
		try {
			const doc = f.document;
			const chrome = doc.querySelector<HTMLElement>("header");
			assert.ok(chrome);
			const flow = chrome.querySelector<HTMLElement>("[data-top-bar-flow]");
			assert.ok(flow);
			const identity = chrome.querySelector<HTMLElement>("[data-session-identity]");
			assert.ok(identity);
			assert.equal(identity.getAttribute("data-session-layout"), "compact", "508px header is compact even while the viewport stays wide");
			assert.equal(identity.style.maxWidth, "178px");

			const pluginRoot = chrome.querySelector<HTMLElement>('[data-testid="plugin-top-bar-actions"]');
			assert.ok(pluginRoot, "plugin actions render in compact chrome");
			assert.equal(pluginRoot.parentElement, flow, "plugin slot stays a direct flow child, outside the collapsing rail");
			assert.equal(pluginRoot.closest("[data-session-toolbar]"), null);
			const pluginButton = pluginRoot.querySelector<HTMLButtonElement>('button[data-plugin-action="fixture/open-notes"]');
			assert.ok(pluginButton, "plugin action stays inline and clickable in compact chrome");
			assert.equal(pluginButton.getAttribute("aria-label"), "Open Notes");
			assert.equal(pluginButton.hidden, false);

			assert.ok(chrome.querySelector('[data-testid="finish-session-btn"]'), "Finish remains inline");
			assert.equal(chrome.querySelector('[data-testid="plan-chip"]'), null, "secondary tools are folded at compact width");
			assert.equal(chrome.querySelector('[data-testid="session-scope"]'), null, "scope folds into the dialog");

			const trigger = chrome.querySelector<HTMLButtonElement>('[data-testid="session-overflow-trigger"]');
			assert.ok(trigger);
			assert.equal(trigger.getAttribute("aria-expanded"), "false");
			await f.click(trigger);
			const menu = () => doc.querySelector<HTMLElement>('[data-testid="session-toolbar-menu"]');
			assert.ok(menu(), "More opens the session controls dialog");
			assert.equal(trigger.getAttribute("aria-expanded"), "true");
			for (const testid of [
				"plan-chip",
				"exam-simulation-toggle",
				"code-diff-toggle",
				"studio-panel-toggle",
				"session-pace-select",
				"skip-probe-btn",
				"session-scope",
			]) {
				assert.ok(menu()!.querySelector(`[data-testid="${testid}"]`), testid);
			}
			assert.equal(menu()!.querySelector('[data-testid="reading-summary-toggle"]'), null, "standalone Recall is gone from overflow");
			const scopeLink = menu()!.querySelector<HTMLAnchorElement>('[data-testid="session-scope-new"]');
			assert.equal(scopeLink?.textContent, "New session");
			assert.equal(scopeLink?.getAttribute("href"), "/chat/new");
			assert.ok(menu()!.querySelectorAll("[data-session-menu-control]").length >= 7);

			await f.click(menu()!.querySelector<HTMLButtonElement>('[data-testid="plan-chip"]')!);
			assert.equal(planToggles, 1);
			assert.equal(menu(), null, "choosing a tool closes the dialog");

			await f.click(trigger);
			await f.click(menu()!.querySelector<HTMLButtonElement>('[data-testid="skip-probe-btn"]')!);
			assert.equal(skipCalls, 1);
			assert.equal(menu(), null);

			await f.click(trigger);
			await f.click(menu()!.querySelector<HTMLButtonElement>('[data-testid="studio-panel-toggle"]')!);
			assert.equal(studioToggles, 1);
			assert.equal(menu(), null);

			await f.click(trigger);
			assert.ok(menu());
			const escape = new window.Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperty(escape, "key", { value: "Escape" });
			await act(async () => {
				doc.body.dispatchEvent(escape);
			});
			assert.equal(menu(), null, "Escape closes the dialog");
			assert.equal(doc.activeElement, trigger, "Escape returns focus to the trigger");

			await f.click(chrome.querySelector<HTMLButtonElement>('[data-testid="finish-session-btn"]')!);
			assert.equal(finishOpens, 1);

			// The header reacts to its own allocated width, not window.innerWidth
			// (the fixture deliberately keeps innerWidth at 900).
			headerWidth = 440;
			await act(async () => {
				window.dispatchEvent(new window.Event("resize"));
			});
			assert.equal(identity.getAttribute("data-session-layout"), "compact");
			assert.equal(identity.style.maxWidth, "160px");
			assert.ok(chrome.querySelector('[data-testid="session-overflow-trigger"]'));
			assert.ok(pluginButton.isConnected);
			assert.ok(chrome.querySelector('[data-testid="finish-session-btn"]'));

			headerWidth = 1280;
			await act(async () => {
				window.dispatchEvent(new window.Event("resize"));
			});
			assert.equal(identity.getAttribute("data-session-layout"), "full");
			assert.ok(chrome.querySelector('[data-testid="phase-stepper"]'));
			assert.ok(chrome.querySelector('[data-testid="plan-chip"]'));
			assert.equal(chrome.querySelector('[data-testid="reading-summary-toggle"]'), null);
			assert.ok(chrome.querySelector('[data-testid="session-pace-select"]'));
			assert.ok(chrome.querySelector('[data-testid="skip-probe-btn"]'));
			assert.match(chrome.querySelector('[data-testid="session-scope"]')?.textContent ?? "", /New session/);
			assert.ok(chrome.querySelector('[data-testid="session-overflow-trigger"]'), "More stays available at full width for Exam mode");
			assert.equal(chrome.querySelector('[data-testid="exam-simulation-toggle"]'), null, "Exam mode stays in the closed overflow menu");
			assert.ok(chrome.querySelector('[data-testid="plugin-top-bar-actions"]'), "plugin action survives resize back to full");

		} finally {
			await f.close();
		}
	});
});
