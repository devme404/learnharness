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

describe("FinishSessionDialog — next steps", () => {
	const curriculum = {
		courses: [
			{
				courseId: "MATH1207",
				title: "Probability",
				currentChapterId: "ch_1",
			},
		],
		chapters: [
			{ chapterId: "ch_1", courseId: "MATH1207", order: 1, title: "Conditioning" },
			{ chapterId: "ch_2", courseId: "MATH1207", order: 2, title: "Expectation" },
		],
	};

	it("offers practice, advance and later after finishing a chapter session", async () => {
		const posts: Array<Record<string, unknown>> = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.startsWith("/api/curriculum") && (!init?.method || init.method === "GET")) {
				return Response.json(curriculum);
			}
			if (url.startsWith("/api/chats/") && url.endsWith("/complete")) {
				return Response.json({
					completedAt: "2026-12-13T10:00:00.000Z",
					settledNodeIds: [],
					extractionStarted: false,
				});
			}
			if (url.startsWith("/api/curriculum") && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as Record<string, unknown>;
				posts.push(body);
				return Response.json({ ok: true, curriculum: { ...curriculum, courses: [] } });
			}
			return Response.json({});
		}) as typeof fetch;

		const pushed: string[] = [];
		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => {}}
				chatId="c_lifecycle"
				kind="teach"
				targetNodes={[{ id: "n1", name: "Conditioning" }]}
				sidecarCandidateCount={0}
				learningContext={{ courseId: "MATH1207", chapterId: "ch_1" }}
				onCompleted={() => {}}
			/>,
			pushed,
		);
		try {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			await act(async () => {
				document
					.querySelector('[data-testid="finish-session-confirm"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			assert.ok(document.querySelector('[data-testid="finish-next-steps"]'));
			assert.ok(document.querySelector('[data-testid="finish-next-practice"]'));
			assert.ok(document.querySelector('[data-testid="finish-next-advance"]'));
			assert.ok(document.querySelector('[data-testid="finish-next-later"]'));

			await act(async () => {
				document
					.querySelector('[data-testid="finish-next-advance"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			assert.deepEqual(posts, [
				{
					action: "completeAndAdvance",
					courseId: "MATH1207",
					chapterId: "ch_1",
				},
			]);
			assert.deepEqual(pushed, ["/courses?course=MATH1207"]);
		} finally {
			await unmount(handle);
		}
	});

	it("does not offer advancing once the chapter is no longer current", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.startsWith("/api/curriculum") && (!init?.method || init.method === "GET")) {
				return Response.json({
					...curriculum,
					courses: [{ ...curriculum.courses[0], currentChapterId: "ch_2" }],
				});
			}
			if (url.startsWith("/api/chats/") && url.endsWith("/complete")) {
				return Response.json({
					completedAt: "2026-12-13T10:00:00.000Z",
					settledNodeIds: [],
					extractionStarted: false,
				});
			}
			return Response.json({});
		}) as typeof fetch;

		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => {}}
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
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			await act(async () => {
				document
					.querySelector('[data-testid="finish-session-confirm"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			assert.equal(document.querySelector('[data-testid="finish-next-advance"]'), null);
			assert.ok(document.querySelector('[data-testid="finish-next-later"]'));
			assert.match(
				document.body.textContent ?? "",
				/The course pointer moved, so advance it from the course page./,
			);
		} finally {
			await unmount(handle);
		}
	});
});

describe("FinishSessionDialog — handoff and recall opt-in", () => {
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

	it("finishing with a blank recall summary sends no summary or confidence", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).includes("/complete")) {
				bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return Response.json({
					completedAt: "2026-12-13T10:00:00.000Z",
					settledNodeIds: [],
					extractionStarted: false,
				});
			}
			return Response.json({});
		}) as typeof fetch;

		let closed = 0;
		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => (closed += 1)}
				chatId="c_lifecycle"
				kind="teach"
				targetNodes={[{ id: "n1", name: "Chain rule" }]}
				sidecarCandidateCount={0}
				onCompleted={() => {}}
			/>,
		);
		try {
			const confidence = document.querySelector<HTMLButtonElement>(
				'[data-testid="finish-confidence-4"]',
			)!;
			assert.equal(confidence.disabled, true);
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

	it("keeps recorded recall facts separate from chapter state and sends opted-in confidence", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		const curriculum = {
			courses: [{ courseId: "MATH1207", title: "Probability", currentChapterId: "ch_1" }],
			chapters: [
				{ chapterId: "ch_1", courseId: "MATH1207", order: 1, title: "Conditioning" },
				{ chapterId: "ch_2", courseId: "MATH1207", order: 2, title: "Expectation" },
			],
		};
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.startsWith("/api/curriculum") && (!init?.method || init.method === "GET")) {
				return Response.json(curriculum);
			}
			if (url.includes("/complete")) {
				bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return Response.json({
					completedAt: "2026-12-13T10:00:00.000Z",
					settledNodeIds: ["n1"],
					extractionStarted: false,
					summaryRecordedEvents: 2,
				});
			}
			return Response.json({});
		}) as typeof fetch;

		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => {}}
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
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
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
			const facts = document.querySelector('[data-testid="finish-session-facts"]');
			assert.ok(facts);
			assert.match(facts!.textContent ?? "", /Recall summary saved/);
			assert.match(facts!.textContent ?? "", /1 target concept/);
			assert.doesNotMatch(facts!.textContent ?? "", /Manual|Pointer|Chapter marked/);
			const chapter = document.querySelector('[data-testid="finish-next-steps"]');
			assert.ok(chapter);
			assert.match(chapter!.textContent ?? "", /Chapter completion is manual/);
			assert.match(chapter!.textContent ?? "", /This is the current chapter/);
		} finally {
			await unmount(handle);
		}
	});

	it("offers manual completion and explicit set-current when no chapter pointer exists", async () => {
		const posts: Array<Record<string, unknown>> = [];
		type MutableCurriculum = {
			courses: Array<{
				courseId: string;
				title: string;
				currentChapterId?: string;
			}>;
			chapters: Array<{
				chapterId: string;
				courseId: string;
				order: number;
				title: string;
				completedAt?: string;
			}>;
		};
		let curriculum: MutableCurriculum = {
			courses: [{ courseId: "MATH1207", title: "Probability" }],
			chapters: [
				{ chapterId: "ch_1", courseId: "MATH1207", order: 1, title: "Conditioning" },
				{ chapterId: "ch_2", courseId: "MATH1207", order: 2, title: "Expectation" },
			],
		};
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.startsWith("/api/curriculum") && (!init?.method || init.method === "GET")) {
				return Response.json(curriculum);
			}
			if (url.includes("/complete")) {
				return Response.json({
					completedAt: "2026-12-13T10:00:00.000Z",
					settledNodeIds: [],
					extractionStarted: false,
				});
			}
			if (url.startsWith("/api/curriculum") && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as Record<string, unknown>;
				posts.push(body);
				if (body.action === "completeChapter") {
					curriculum = {
						...curriculum,
						chapters: curriculum.chapters.map((chapter) =>
							chapter.chapterId === body.chapterId
								? { ...chapter, completedAt: "2026-12-13T10:05:00.000Z" }
								: chapter,
						),
					};
				}
				if (body.action === "setCurrentChapter") {
					curriculum = {
						...curriculum,
						courses: curriculum.courses.map((course) => ({
							...course,
							currentChapterId: String(body.chapterId),
						})),
					};
				}
				return Response.json({ ok: true, curriculum });
			}
			return Response.json({});
		}) as typeof fetch;

		const pushed: string[] = [];
		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => {}}
				chatId="c_lifecycle"
				kind="teach"
				targetNodes={[{ id: "n1", name: "Conditioning" }]}
				sidecarCandidateCount={0}
				learningContext={{ courseId: "MATH1207", chapterId: "ch_1" }}
				onCompleted={() => {}}
			/>,
			pushed,
		);
		try {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			await act(async () => {
				document
					.querySelector('[data-testid="finish-session-confirm"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			const text = document.body.textContent ?? "";
			assert.match(text, /No current chapter is set for this course/);
			assert.doesNotMatch(text, /The course pointer moved/);
			assert.equal(document.querySelector('[data-testid="finish-next-advance"]'), null);
			assert.ok(document.querySelector('[data-testid="finish-next-complete"]'));
			assert.ok(document.querySelector('[data-testid="finish-next-set-current"]'));
			assert.ok(document.querySelector('[data-testid="finish-next-practice"]'));
			assert.ok(document.querySelector('[data-testid="finish-next-later"]'));

			await act(async () => {
				document
					.querySelector('[data-testid="finish-next-complete"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			assert.deepEqual(posts[0], {
				action: "completeChapter",
				courseId: "MATH1207",
				chapterId: "ch_1",
				completed: true,
			});
			assert.match(
				document.querySelector('[data-testid="finish-next-status"]')!.textContent ?? "",
				/Chapter marked done\. No current chapter is set/,
			);
			assert.equal(document.querySelector('[data-testid="finish-next-complete"]'), null);
			assert.match(
				document.querySelector('[data-testid="finish-next-set-current"]')!.textContent ?? "",
				/Make next current/,
			);

			await act(async () => {
				document
					.querySelector('[data-testid="finish-next-set-current"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			assert.deepEqual(posts[1], {
				action: "setCurrentChapter",
				courseId: "MATH1207",
				chapterId: "ch_2",
				expectedCurrentChapterId: null,
			});
			assert.deepEqual(pushed, ["/courses?course=MATH1207"]);
		} finally {
			await unmount(handle);
		}
	});

	it("refreshes to pointer-moved state when a stale advance is rejected", async () => {
		const posts: Array<Record<string, unknown>> = [];
		let currentChapterId = "ch_1";
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.startsWith("/api/curriculum") && (!init?.method || init.method === "GET")) {
				return Response.json({
					courses: [
						{ courseId: "MATH1207", title: "Probability", currentChapterId },
					],
					chapters: [
						{ chapterId: "ch_1", courseId: "MATH1207", order: 1, title: "Conditioning" },
						{ chapterId: "ch_2", courseId: "MATH1207", order: 2, title: "Expectation" },
					],
				});
			}
			if (url.includes("/complete")) {
				return Response.json({
					completedAt: "2026-12-13T10:00:00.000Z",
					settledNodeIds: [],
					extractionStarted: false,
				});
			}
			if (url.startsWith("/api/curriculum") && init?.method === "POST") {
				posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
				currentChapterId = "ch_2";
				return Response.json(
					{
						error: "Only the current chapter can be completed and advanced",
						code: "not_current_chapter",
					},
					{ status: 409 },
				);
			}
			return Response.json({});
		}) as typeof fetch;

		const pushed: string[] = [];
		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => {}}
				chatId="c_lifecycle"
				kind="teach"
				targetNodes={[{ id: "n1", name: "Conditioning" }]}
				sidecarCandidateCount={0}
				learningContext={{ courseId: "MATH1207", chapterId: "ch_1" }}
				onCompleted={() => {}}
			/>,
			pushed,
		);
		try {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			await act(async () => {
				document
					.querySelector('[data-testid="finish-session-confirm"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			await act(async () => {
				document
					.querySelector('[data-testid="finish-next-advance"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			assert.deepEqual(posts, [
				{
					action: "completeAndAdvance",
					courseId: "MATH1207",
					chapterId: "ch_1",
				},
			]);
			assert.equal(document.querySelector('[data-testid="finish-next-advance"]'), null);
			assert.match(
				document.body.textContent ?? "",
				/Only the current chapter can be completed and advanced/,
			);
			assert.match(
				document.querySelector('[data-testid="finish-next-status"]')!.textContent ?? "",
				/The course pointer moved, so advance it from the course page\./,
			);
			assert.match(
				document.querySelector('[data-testid="finish-next-steps"]')!.textContent ?? "",
				/Current chapter: “Expectation”/,
			);
			assert.deepEqual(pushed, []);
		} finally {
			await unmount(handle);
		}
	});

	it("refuses to override a pointer moved after an absent-pointer snapshot", async () => {
		const posts: Array<Record<string, unknown>> = [];
		let currentChapterId: string | undefined;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.startsWith("/api/curriculum") && (!init?.method || init.method === "GET")) {
				return Response.json({
					courses: [
						{ courseId: "MATH1207", title: "Probability", currentChapterId },
					],
					chapters: [
						{ chapterId: "ch_1", courseId: "MATH1207", order: 1, title: "Conditioning" },
						{ chapterId: "ch_2", courseId: "MATH1207", order: 2, title: "Expectation" },
					],
				});
			}
			if (url.includes("/complete")) {
				return Response.json({
					completedAt: "2026-12-13T10:00:00.000Z",
					settledNodeIds: [],
					extractionStarted: false,
				});
			}
			if (url.startsWith("/api/curriculum") && init?.method === "POST") {
				posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
				currentChapterId = "ch_2";
				return Response.json(
					{
						error: "The current chapter changed; refresh and review it again",
						code: "stale_current_chapter",
					},
					{ status: 409 },
				);
			}
			return Response.json({});
		}) as typeof fetch;

		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => {}}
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
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			await act(async () => {
				document
					.querySelector('[data-testid="finish-session-confirm"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			await act(async () => {
				document
					.querySelector('[data-testid="finish-next-set-current"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			assert.deepEqual(posts, [
				{
					action: "setCurrentChapter",
					courseId: "MATH1207",
					chapterId: "ch_1",
					expectedCurrentChapterId: null,
				},
			]);
			assert.match(
				document.body.textContent ?? "",
				/The current chapter changed; refresh and review it again/,
			);
			assert.match(
				document.querySelector('[data-testid="finish-next-status"]')!.textContent ?? "",
				/The course pointer moved, so advance it from the course page\./,
			);
			assert.equal(document.querySelector('[data-testid="finish-next-set-current"]'), null);
		} finally {
			await unmount(handle);
		}
	});

	it("labels the final chapter honestly and keeps practice and later available", async () => {
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.startsWith("/api/curriculum") && (!init?.method || init.method === "GET")) {
				return Response.json({
					courses: [
						{ courseId: "MATH1207", title: "Probability", currentChapterId: "ch_2" },
					],
					chapters: [
						{
							chapterId: "ch_1",
							courseId: "MATH1207",
							order: 1,
							title: "Conditioning",
							completedAt: "2026-12-12T10:00:00.000Z",
						},
						{ chapterId: "ch_2", courseId: "MATH1207", order: 2, title: "Expectation" },
					],
				});
			}
			if (url.includes("/complete")) {
				return Response.json({
					completedAt: "2026-12-13T10:00:00.000Z",
					settledNodeIds: [],
					extractionStarted: false,
				});
			}
			return Response.json({});
		}) as typeof fetch;

		let closed = 0;
		const handle = await mount(
			<FinishSessionDialog
				open
				onClose={() => (closed += 1)}
				chatId="c_lifecycle"
				kind="teach"
				targetNodes={[{ id: "n2", name: "Expectation" }]}
				sidecarCandidateCount={0}
				learningContext={{ courseId: "MATH1207", chapterId: "ch_2" }}
				onCompleted={() => {}}
			/>,
		);
		try {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			await act(async () => {
				document
					.querySelector('[data-testid="finish-session-confirm"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			const advance = document.querySelector('[data-testid="finish-next-advance"]');
			assert.ok(advance);
			assert.match(advance!.textContent ?? "", /Mark done & finish outline/);
			assert.equal(document.querySelector('[data-testid="finish-next-complete"]'), null);
			assert.match(
				document.querySelector('[data-testid="finish-next-status"]')!.textContent ?? "",
				/last remaining chapter/,
			);
			assert.ok(document.querySelector('[data-testid="finish-next-practice"]'));
			assert.ok(document.querySelector('[data-testid="finish-next-later"]'));
			await act(async () => {
				document
					.querySelector('[data-testid="finish-next-later"]')!
					.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			});
			assert.equal(closed, 1);
		} finally {
			await unmount(handle);
		}
	});
});
