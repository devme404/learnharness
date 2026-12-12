/**
 * THE SESSION LIFECYCLE SURFACE (owner, 2026-12-12): the render pins.
 *
 * The completed header, the probe fast-lane and finish controls, the pace
 * select, the finish dialog's optional recall form, the sidebar's completed
 * state, and the context menu's finish/reopen item. Pure bodies are pinned
 * with SSR; the dialog and the menu (portaled through the interaction
 * layers) mount under linkedom like the popup suite.
 */

import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { renderWithInteractionLayers } from "./interaction-layer-render.tsx";
import { parseHTML } from "linkedom";
import { PhaseStepper } from "../components/phase-divider.tsx";
import { SessionHeader } from "../components/session/session-header.tsx";
import { SessionRow } from "../components/sidebar-session-rows.tsx";
import { SessionContextMenu } from "../components/sidebar-session-menus.tsx";
import { FinishSessionDialog } from "../components/session/finish-session-dialog.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { installModalDom } from "./modal-dom.ts";
import type { ChatListItem } from "../src/core/index.ts";

// ── the linkedom seam (ports need a real document) ──────────────────────────
const dom = parseHTML("<html><body><div id='root'></div></body></html>");
const globals = {
	window: dom.window,
	document: dom.document,
	HTMLElement: dom.window.HTMLElement,
	Element: dom.window.Element,
	Event: dom.window.Event,
	IS_REACT_ACT_ENVIRONMENT: true,
	getSelection: () => ({ anchorNode: null, focusNode: null, anchorOffset: 0, focusOffset: 0 }),
};
Object.assign(globalThis, globals);
const restoreDom = installModalDom(dom);
(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0);
(globalThis as Record<string, unknown>).cancelAnimationFrame = (id: number) => clearTimeout(id);

async function mount(node: React.ReactNode) {
	const { createRoot } = await import("react-dom/client");
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(<InteractionLayersProvider>{node}</InteractionLayersProvider>);
	});
	return { host, root };
}

async function unmount(handle: { host: HTMLElement; root: { unmount: () => void } }) {
	await act(async () => {
		handle.root.unmount();
		await new Promise((resolve) => setTimeout(resolve, 5));
	});
	handle.host.remove();
}

void restoreDom;

function chatItem(overrides: Partial<ChatListItem>): ChatListItem {
	return {
		id: "c_lifecycle",
		title: "Test session",
		kind: "teach",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-02T00:00:00.000Z",
		messageCount: 4,
		phase: "probe",
		pendingQuestion: false,
		pendingProblem: false,
		busy: false,
		compacting: false,
		...overrides,
	};
}

function header(overrides: Partial<React.ComponentProps<typeof SessionHeader>> = {}) {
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
			phases={["probe"]}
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

describe("PhaseStepper — completed", () => {
	it("shows one quiet completed state instead of the track", () => {
		const html = renderToStaticMarkup(<PhaseStepper phase="teach" completed />);
		assert.match(html, /data-testid="phase-stepper"/);
		assert.match(html, /data-completed="true"/);
		assert.match(html, /aria-label="Session phase: Completed"/);
		assert.match(html, /Completed/);
		// The three-step track is history, not a current phase.
		assert.doesNotMatch(html, />Probing</);
		assert.doesNotMatch(html, />Teaching</);
	});

	it("without the flag the track is byte-for-byte the old one", () => {
		const html = renderToStaticMarkup(<PhaseStepper phase="plan" />);
		assert.doesNotMatch(html, /data-completed/);
		assert.match(html, /aria-label="Session phase: Planning"/);
		assert.match(html, />Probing</);
		assert.match(html, />Planning</);
		assert.match(html, />Teaching</);
	});
});

describe("SessionHeader — lifecycle controls", () => {
	it("probe stage offers Skip to teaching", () => {
		let skipped = 0;
		const html = renderWithInteractionLayers(header({ canSkipProbe: true, onSkipProbe: () => (skipped += 1) }));
		assert.match(html, /data-testid="skip-probe-btn"/);
		assert.match(html, /Skip to teaching/);
		assert.equal(skipped, 0, "rendering never fires the action");
	});

	it("a non-empty unfinished teach session offers Finish and the pace select", () => {
		const html = renderWithInteractionLayers(
			header({ canFinish: true, onOpenFinish: () => {}, teachingPace: "concise", onChangePace: () => {} }),
		);
		assert.match(html, /data-testid="finish-session-btn"/);
		assert.match(html, /data-testid="session-pace-select"/);
		assert.match(html, /aria-label="Teaching pace"/);
		assert.match(html, /value="concise" selected/);
	});

	it("a completed session offers Reopen and hides Finish + the pace select", () => {
		const html = renderWithInteractionLayers(
			header({
				completedAt: "2026-01-03T00:00:00.000Z",
				canFinish: false,
				onReopen: () => {},
				teachingPace: "standard",
				onChangePace: () => {},
			}),
		);
		assert.match(html, /data-testid="reopen-session-btn"/);
		assert.doesNotMatch(html, /data-testid="finish-session-btn"/);
		assert.doesNotMatch(html, /data-testid="session-pace-select"/);
		assert.match(html, /Completed/);
	});
});

describe("SessionRow — completed state", () => {
	it("meta reads Completed and the check icon rides the row", () => {
		const html = renderToStaticMarkup(
			<SessionRow chat={chatItem({ completedAt: "2026-01-02T00:00:00.000Z", pendingQuestion: true })} active={false} onOpen={() => {}} />,
		);
		assert.match(html, /Completed ·/);
		assert.doesNotMatch(html, /Waiting for input/, "a finished session is not waiting");
		assert.match(html, /aria-label="Completed session"/);
	});

	it("a compact completed row still carries the icon", () => {
		const html = renderToStaticMarkup(
			<SessionRow chat={chatItem({ completedAt: "2026-01-02T00:00:00.000Z" })} active={false} onOpen={() => {}} compact />,
		);
		assert.match(html, /aria-label="Completed session"/);
	});
});

describe("SessionContextMenu — finish/reopen", () => {
	it("renders the toggle item with the state-appropriate label", async () => {
		const anchor = document.createElement("button");
		document.body.append(anchor);
		const done = chatItem({ completedAt: "2026-01-02T00:00:00.000Z" });
		const handle = await mount(
			<SessionContextMenu
				chatId={done.id}
				anchorRef={{ current: anchor }}
				chats={[done]}
				onClose={() => {}}
				onRename={() => {}}
				onDelete={() => {}}
				onToggleComplete={() => {}}
			/>,
		);
		try {
			const item = document.querySelector('[data-testid="ctx-toggle-complete"]');
			assert.ok(item, "the toggle item renders");
			assert.match(item!.textContent ?? "", /Reopen session/);
		} finally {
			await unmount(handle);
			anchor.remove();
		}
	});
});

describe("FinishSessionDialog", () => {
	it("renders the target chips and the optional recall form", async () => {
		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => {}}
				chatId="c_lifecycle"
				kind="teach"
				targetNodes={[
					{ id: "n1", name: "Chain rule" },
					{ id: "n2", name: "Product rule" },
				]}
				sidecarCandidateCount={0}
				onCompleted={() => {}}
			/>,
		);
		try {
			assert.ok(document.querySelector('[data-testid="finish-target-nodes"]'), "target chips render");
			assert.match(document.body.textContent ?? "", /Chain rule/);
			assert.match(document.body.textContent ?? "", /Quick recall summary \(optional\)/);
			assert.ok(document.querySelector('[data-testid="finish-recall-textarea"]'));
			assert.ok(document.querySelector('[data-testid="finish-confidence-1"]'));
			assert.ok(document.querySelector('[data-testid="finish-confidence-5"]'));
			assert.ok(document.querySelector('[data-testid="finish-session-confirm"]'));
			assert.doesNotMatch(document.body.textContent ?? "", /Review candidates in Studio/);
		} finally {
			await unmount(handle);
		}
	});

	it("a session without graph targets hides the recall field and says why", async () => {
		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => {}}
				chatId="c_lifecycle"
				kind="teach"
				targetNodes={[]}
				sidecarCandidateCount={0}
				onCompleted={() => {}}
			/>,
		);
		try {
			assert.equal(document.querySelector('[data-testid="finish-recall-textarea"]'), null);
			assert.ok(document.querySelector('[data-testid="finish-no-targets-note"]'));
			assert.match(document.body.textContent ?? "", /no map targets/);
			assert.ok(document.querySelector('[data-testid="finish-session-confirm"]'));
		} finally {
			await unmount(handle);
		}
	});

	it("a sidecar with pending candidates offers the Studio jump instead of recall", async () => {
		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => {}}
				chatId="c_lifecycle"
				kind="free_explore"
				targetNodes={[]}
				sidecarCandidateCount={2}
				onOpenPromote={() => {}}
				onCompleted={() => {}}
			/>,
		);
		try {
			assert.ok(document.querySelector('[data-testid="finish-sidecar-hint"]'));
			assert.match(document.body.textContent ?? "", /Review candidates in Studio/);
			assert.equal(document.querySelector('[data-testid="finish-recall-textarea"]'), null);
		} finally {
			await unmount(handle);
		}
	});
});
