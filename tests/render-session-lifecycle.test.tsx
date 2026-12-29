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
import { DtudyCompletedSessionBanner } from "../components/harness/dtudy-chat-slots.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { installModalDom } from "./modal-dom.ts";
import type { ChatListItem, QuestionAnswerData } from "../src/core/index.ts";

// ── the linkedom seam (ports need a real document) ──────────────────────────
const dom = parseHTML("<html><body><div id='root'></div></body></html>");
// Enable React's input-event path before loading react-dom (controlled textarea).
Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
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

const { AppRouterContext } = await import(
	"next/dist/shared/lib/app-router-context.shared-runtime.js"
);
const { PathnameContext } = await import(
	"next/dist/shared/lib/hooks-client-context.shared-runtime.js"
);

function testRouter(pushed: string[] = []) {
	return {
		bfcacheId: "fixture",
		back() {},
		forward() {},
		refresh() {},
		hmrRefresh() {},
		push(path: string) {
			pushed.push(path);
		},
		replace() {},
		async prefetch() {},
	};
}

async function mount(node: React.ReactNode, pushed: string[] = []) {
	const { createRoot } = await import("react-dom/client");
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			<AppRouterContext.Provider value={testRouter(pushed)}>
				<PathnameContext.Provider value="/chat/c_lifecycle">
					<InteractionLayersProvider>{node}</InteractionLayersProvider>
				</PathnameContext.Provider>
			</AppRouterContext.Provider>,
		);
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
			assert.match(document.body.textContent ?? "", /Recall summary/);
			assert.match(document.body.textContent ?? "", /\(optional\)/);
			assert.match(document.body.textContent ?? "", /Leave blank to skip/);
			assert.match(document.body.textContent ?? "", /records a recall\s+check/);
			assert.ok(document.querySelector('[data-testid="finish-recall-textarea"]'));
			assert.ok(document.querySelector('[data-testid="finish-confidence-1"]'));
			assert.ok(document.querySelector('[data-testid="finish-confidence-5"]'));
			assert.equal(
				document.querySelector<HTMLButtonElement>('[data-testid="finish-confidence-1"]')!.disabled,
				true,
				"confidence is only available once the learner opts in with a summary",
			);
			assert.ok(document.querySelector('[data-testid="finish-session-confirm"]'));
			assert.doesNotMatch(document.body.textContent ?? "", /Review candidates in Studio/);
		} finally {
			await unmount(handle);
		}
	});

	it("shows concise session evidence only when graded quiz answers exist", async () => {
		const graded = (correct: boolean, confidence: number): QuestionAnswerData => ({
			kind: "quiz",
			questionText: "Which planet?",
			dontKnow: false,
			answers: [],
			correct,
			confidence,
			answeredAt: "2026-12-18T00:00:00.000Z",
		});
		const withAnswers = await mount(
			<FinishSessionDialog
				open
				onClose={() => {}}
				chatId="c_lifecycle"
				kind="teach"
				targetNodes={[{ id: "n1", name: "Chain rule" }]}
				sidecarCandidateCount={0}
				evidenceAnswers={[graded(true, 100), graded(false, 90), graded(true, 50)]}
				onCompleted={() => {}}
			/>,
		);
		try {
			const summary = document.querySelector('[data-testid="session-evidence-summary"]');
			assert.ok(summary, "graded answers render the Finish summary");
			assert.equal(
				summary!.textContent,
				"Evidence from this session: 3 checks · 1 confident miss · 1 unsure but right",
			);
			assert.doesNotMatch(summary!.textContent ?? "", /time not measured|0 /i);
		} finally {
			await unmount(withAnswers);
		}
		const withoutAnswers = await mount(
			<FinishSessionDialog
				open
				onClose={() => {}}
				chatId="c_lifecycle"
				kind="teach"
				targetNodes={[{ id: "n1", name: "Chain rule" }]}
				sidecarCandidateCount={0}
				evidenceAnswers={[]}
				onCompleted={() => {}}
			/>,
		);
		try {
			assert.equal(document.querySelector('[data-testid="session-evidence-summary"]'), null);
		} finally {
			await unmount(withoutAnswers);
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

describe("FinishSessionDialog — streamlined one-step finish", () => {
	function setSummaryText(value: string) {
		const textarea = document.querySelector<HTMLTextAreaElement>(
			'[data-testid="finish-recall-textarea"]',
		)!;
		Object.getOwnPropertyDescriptor(
			dom.window.HTMLTextAreaElement.prototype,
			"value",
		)!.set!.call(textarea, value);
		textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	}

	it("finishes in one click, closes immediately, and forwards chapter progress results", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		const chapterProgress = {
			chapterId: "ch_1",
			totalNodes: 2,
			demonstratedNodes: 2,
			externallyCoveredOnlyNodes: 0,
			groundedNodes: 2,
			unseenNodes: 0,
			misconceptionNodes: 0,
			percentDemonstrated: 100,
			readyToMarkDone: true,
			reasons: [],
		};
		const autoCompletedChapter = {
			courseId: "MATH1207",
			chapterId: "ch_1",
			chapterTitle: "Conditioning",
			nextChapterId: "ch_2",
			nextChapterTitle: "Expectation",
		};
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/complete")) {
				bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return Response.json({
					completedAt: "2026-12-13T10:00:00.000Z",
					settledNodeIds: ["n1"],
					extractionStarted: false,
					chapterProgress,
					autoCompletedChapter,
				});
			}
			throw new Error(`unexpected fetch ${url}`);
		}) as typeof fetch;

		let closed = 0;
		let completed: Record<string, unknown> | null = null;
		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => (closed += 1)}
				chatId="c_lifecycle"
				kind="teach"
				targetNodes={[{ id: "n1", name: "Conditioning" }]}
				sidecarCandidateCount={0}
				learningContext={{ courseId: "MATH1207", chapterId: "ch_1" }}
				onCompleted={(result) => {
					completed = result as unknown as Record<string, unknown>;
				}}
			/>,
		);
		try {
			assert.match(document.body.textContent ?? "", /Save your progress and update Today\./);
			assert.doesNotMatch(
				document.body.textContent ?? "",
				/Chapter completion is manual|Mark chapter done|Set as current|Continue practicing|Open course/,
			);
			await act(async () => {
				document
					.querySelector('[data-testid="finish-session-confirm"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			assert.deepEqual(bodies, [{}]);
			assert.equal(closed, 1, "finishing closes the dialog immediately");
			assert.deepEqual(completed, {
				completedAt: "2026-12-13T10:00:00.000Z",
				settledNodeIds: ["n1"],
				extractionStarted: false,
				chapterProgress,
				autoCompletedChapter,
			});
			assert.equal(document.querySelector('[data-testid="finish-next-steps"]'), null);
			assert.equal(document.querySelector('[data-testid="finish-next-advance"]'), null);
			assert.doesNotMatch(document.body.textContent ?? "", /manual/i);
		} finally {
			await unmount(handle);
		}
	});

	it("sends opted-in recall summary and confidence, then closes without a manual handoff stage", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/complete")) {
				bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return Response.json({
					completedAt: "2026-12-13T10:00:00.000Z",
					settledNodeIds: ["n1"],
					extractionStarted: false,
					summaryRecordedEvents: 2,
					chapterProgress: {
						chapterId: "ch_1",
						totalNodes: 2,
						demonstratedNodes: 1,
						externallyCoveredOnlyNodes: 1,
						groundedNodes: 2,
						unseenNodes: 0,
						misconceptionNodes: 0,
						percentDemonstrated: 50,
						readyToMarkDone: false,
						reasons: ["external_coverage_only"],
					},
				});
			}
			throw new Error(`unexpected fetch ${url}`);
		}) as typeof fetch;

		let closed = 0;
		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => (closed += 1)}
				chatId="c_lifecycle"
				kind="teach"
				targetNodes={[{ id: "n1", name: "Conditioning" }]}
				sidecarCandidateCount={0}
				learningContext={{ courseId: "MATH1207", chapterId: "ch_1" }}
				onCompleted={() => {}}
			/>,
		);
		try {
			await act(async () => {
				setSummaryText("  Conditioning updates belief in proportion to likelihood.  ");
			});
			assert.equal(
				document.querySelector<HTMLButtonElement>('[data-testid="finish-confidence-4"]')!
					.disabled,
				false,
			);
			await act(async () => {
				document
					.querySelector('[data-testid="finish-confidence-4"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				document
					.querySelector('[data-testid="finish-session-confirm"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			assert.deepEqual(bodies, [
				{
					summaryText: "Conditioning updates belief in proportion to likelihood.",
					confidence: 0.75,
				},
			]);
			assert.equal(closed, 1);
			assert.equal(document.querySelector('[data-testid="finish-session-facts"]'), null);
			assert.equal(document.querySelector('[data-testid="finish-next-steps"]'), null);
		} finally {
			await unmount(handle);
		}
	});

	it("hides the recall form and omits summary fields when a recall summary is already recorded", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/complete")) {
				bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return Response.json({
					completedAt: "2026-12-13T10:00:00.000Z",
					settledNodeIds: ["n1"],
					extractionStarted: false,
					summaryRecordedEvents: 0,
				});
			}
			throw new Error(`unexpected fetch ${url}`);
		}) as typeof fetch;

		let closed = 0;
		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => (closed += 1)}
				chatId="c_lifecycle"
				kind="teach"
				targetNodes={[{ id: "n1", name: "Conditioning" }]}
				sidecarCandidateCount={0}
				recallSummarySubmitted
				onCompleted={() => {}}
			/>,
		);
		try {
			assert.equal(document.querySelector('[data-testid="finish-recall-textarea"]'), null);
			assert.equal(document.querySelector('[data-testid="finish-confidence-1"]'), null);
			const recorded = document.querySelector('[data-testid="finish-recall-already-recorded"]');
			assert.ok(recorded);
			assert.equal(recorded!.textContent, "Recall summary already recorded for this session.");
			await act(async () => {
				document
					.querySelector('[data-testid="finish-session-confirm"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			assert.deepEqual(bodies, [{}]);
			assert.equal(closed, 1);
		} finally {
			await unmount(handle);
		}
	});

	it("shows the server error and stays open when finishing fails", async () => {
		globalThis.fetch = (async () =>
			Response.json({ error: "A response is still running" }, { status: 409 })) as typeof fetch;
		let closed = 0;
		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => (closed += 1)}
				chatId="c_lifecycle"
				kind="teach"
				targetNodes={[{ id: "n1", name: "Conditioning" }]}
				sidecarCandidateCount={0}
				onCompleted={() => {}}
			/>,
		);
		try {
			await act(async () => {
				document
					.querySelector('[data-testid="finish-session-confirm"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			assert.equal(closed, 0);
			assert.match(document.body.textContent ?? "", /A response is still running/);
		} finally {
			await unmount(handle);
		}
	});
});

function bannerLifecycle(
	completionNotice: React.ComponentProps<typeof DtudyCompletedSessionBanner>["lifecycle"]["completionNotice"] = null,
) {
	return {
		completedAt: "2026-12-13T10:00:00.000Z",
		completionNotice,
		handleReopen: async () => {},
	} as unknown as React.ComponentProps<typeof DtudyCompletedSessionBanner>["lifecycle"];
}

describe("DtudyCompletedSessionBanner — auto-completion and progress", () => {
	it("shows the auto-completed chapter notice with Undo and advances to the paused state", async () => {
		const posts: Array<Record<string, unknown>> = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).startsWith("/api/curriculum") && init?.method === "POST") {
				posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
				return Response.json({ ok: true });
			}
			return Response.json({});
		}) as typeof fetch;

		const handle = await mount(
			<DtudyCompletedSessionBanner
				lifecycle={bannerLifecycle({
					settledNodeIds: ["n1"],
					extractionStarted: false,
					autoCompletedChapter: {
						courseId: "MATH1207",
						chapterId: "ch_1",
						chapterTitle: "Conditioning",
						nextChapterId: "ch_2",
						nextChapterTitle: "Expectation",
					},
				})}
				onBackToToday={() => {}}
			/>,
		);
		try {
			const notice = document.querySelector('[data-testid="banner-auto-complete-notice"]');
			assert.ok(notice);
			assert.match(
				notice!.textContent ?? "",
				/Chapter "Conditioning" mastered — marked done and advanced to "Expectation"\./,
			);
			assert.ok(document.querySelector('[data-testid="banner-undo-auto-complete"]'));
			assert.equal(document.querySelector('[data-testid="banner-chapter-progress"]'), null);

			await act(async () => {
				document
					.querySelector('[data-testid="banner-undo-auto-complete"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			assert.deepEqual(posts, [
				{
					action: "completeChapter",
					courseId: "MATH1207",
					chapterId: "ch_1",
					completed: false,
				},
			]);
			const undone = document.querySelector('[data-testid="banner-auto-complete-undone"]');
			assert.ok(undone);
			assert.match(
				undone!.textContent ?? "",
				/Chapter marked incomplete — automatic completion paused for this chapter\./,
			);
			assert.equal(document.querySelector('[data-testid="banner-undo-auto-complete"]'), null);
		} finally {
			await unmount(handle);
		}
	});

	it("omits the advance phrase when no next chapter remains", async () => {
		const handle = await mount(
			<DtudyCompletedSessionBanner
				lifecycle={bannerLifecycle({
					settledNodeIds: [],
					extractionStarted: false,
					autoCompletedChapter: {
						courseId: "MATH1207",
						chapterId: "ch_2",
						chapterTitle: "Expectation",
						nextChapterId: null,
						nextChapterTitle: null,
					},
				})}
				onBackToToday={() => {}}
			/>,
		);
		try {
			const notice = document.querySelector('[data-testid="banner-auto-complete-notice"]');
			assert.ok(notice);
			assert.match(notice!.textContent ?? "", /Chapter "Expectation" mastered — marked done\./);
			assert.doesNotMatch(notice!.textContent ?? "", /advanced to/);
		} finally {
			await unmount(handle);
		}
	});

	it("shows a compact chapter progress line when no auto-completion occurred", async () => {
		const handle = await mount(
			<DtudyCompletedSessionBanner
				lifecycle={bannerLifecycle({
					settledNodeIds: [],
					extractionStarted: false,
					chapterProgress: {
						chapterId: "ch_1",
						totalNodes: 4,
						demonstratedNodes: 2,
						totalAllConceptNodes: 4,
						demonstratedAllConceptNodes: 2,
						uncoveredNodeIds: ["n_3", "n_4"],
						underCoveredCompleted: false,
						externallyCoveredOnlyNodes: 0,
						groundedNodes: 2,
						unseenNodes: 2,
						misconceptionNodes: 1,
						percentDemonstrated: 50,
						readyToMarkDone: false,
						reasons: ["unseen_nodes", "active_misconceptions"],
					},
				})}
				onBackToToday={() => {}}
			/>,
		);
		try {
			const progress = document.querySelector('[data-testid="banner-chapter-progress"]');
			assert.ok(progress);
			assert.equal(
				progress!.textContent,
				"Chapter progress: 2/4 concepts demonstrated · 1 misconception to repair",
			);
		} finally {
			await unmount(handle);
		}
	});

	it("offers the next diagnostic batch and navigates to the new session", async () => {
		const posts: Array<Record<string, unknown>> = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === "/api/diagnostics" && init?.method === "POST") {
				posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
				return Response.json({
					ok: true,
					action: "advance",
					session: { chatId: "chat_next_batch", title: "Next", openingPrompt: "Start batch 2 now." },
				});
			}
			return Response.json({});
		}) as typeof fetch;
		const pushed: string[] = [];
		const handle = await mount(
			<DtudyCompletedSessionBanner
				lifecycle={bannerLifecycle({
					settledNodeIds: [],
					extractionStarted: false,
					diagnosticBatch: {
						courseId: "course_1",
						courseTitle: "Course 1",
						runId: "run_1",
						batchIndex: 0,
						totalBatches: 4,
						isLastBatch: false,
					},
				})}
				onBackToToday={() => {}}
			/>,
			pushed,
		);
		try {
			const advance = document.querySelector('[data-testid="banner-diagnostic-advance"]');
			assert.ok(advance);
			assert.equal(advance!.textContent, "Next batch (2/4)");
			await act(async () => {
				advance!.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			assert.deepEqual(posts, [{ action: "advance", courseId: "course_1" }]);
			assert.deepEqual(pushed, ["/chat/chat_next_batch"]);
		} finally {
			await unmount(handle);
		}
	});

	it("completes the diagnostic on the last batch and clears the action", async () => {
		const posts: Array<Record<string, unknown>> = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === "/api/diagnostics" && init?.method === "POST") {
				posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
				return Response.json({ ok: true, action: "advance", overview: null });
			}
			return Response.json({});
		}) as typeof fetch;
		const handle = await mount(
			<DtudyCompletedSessionBanner
				lifecycle={bannerLifecycle({
					settledNodeIds: [],
					extractionStarted: false,
					diagnosticBatch: {
						courseId: "course_1",
						courseTitle: "Course 1",
						runId: "run_1",
						batchIndex: 3,
						totalBatches: 4,
						isLastBatch: true,
					},
				})}
				onBackToToday={() => {}}
			/>,
		);
		try {
			const advance = document.querySelector('[data-testid="banner-diagnostic-advance"]');
			assert.ok(advance);
			assert.equal(advance!.textContent, "Complete diagnostic");
			await act(async () => {
				advance!.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			assert.deepEqual(posts, [{ action: "advance", courseId: "course_1" }]);
			assert.equal(document.querySelector('[data-testid="banner-diagnostic-advance"]'), null);
			assert.equal(
				document.querySelector('[data-testid="banner-diagnostic-complete"]')?.textContent,
				"Whole-course diagnostic complete.",
			);
		} finally {
			await unmount(handle);
		}
	});
});

describe("recall summary exact per-chat hydration", () => {
	it("finds a chat summary beyond 200 events and serves GET ?chatId=", async () => {
		const { stores } = await import("../src/server/stores.ts");
		const { hasReadingSummaryForChat } = await import(
			"../src/server/queue-service.ts"
		);
		const readingRoute = await import(
			"../app/api/reading/summarize/route.ts"
		);
		try {
			const chatId = "chat_recall_beyond_200";
			assert.equal(hasReadingSummaryForChat(chatId), false);
			const filler = Array.from({ length: 220 }, (_, index) => ({
				eventId: `section_summary:other_${index}:n_${index}:2026-01-01`,
				timestamp: "2026-01-01T00:00:00.000Z",
				courseId: "course_recall",
				sourceKind: "section_summary" as const,
				nodeId: `n_other_${index}`,
				status: "demonstrated" as const,
				tierEvaluated: 1 as const,
				directAttempt: true,
				hintRung: 0 as const,
			}));
			stores.epistemicStore.appendEvents([
				...filler,
				{
					eventId: `section_summary:${chatId}:n_target:2026-01-02`,
					timestamp: "2026-01-02T00:00:00.000Z",
					courseId: "course_recall",
					sourceKind: "section_summary",
					nodeId: "n_target",
					status: "demonstrated",
					tierEvaluated: 1,
					directAttempt: true,
					hintRung: 0 as const,
				},
			]);
			assert.equal(hasReadingSummaryForChat(chatId), true);
			assert.equal(hasReadingSummaryForChat("chat_missing"), false);

			const foundRes = await readingRoute.GET(
				new Request(
					`http://test/api/reading/summarize?chatId=${encodeURIComponent(chatId)}`,
				),
			);
			assert.equal(foundRes.status, 200);
			assert.deepEqual(await foundRes.json(), { submitted: true });

			const missingRes = await readingRoute.GET(
				new Request(
					"http://test/api/reading/summarize?chatId=chat_missing",
				),
			);
			assert.equal(missingRes.status, 200);
			assert.deepEqual(await missingRes.json(), { submitted: false });
		} finally {
			await stores.derivedIndex.close();
		}
	});
});
