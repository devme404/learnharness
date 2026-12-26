/**
 * Native Q4 Parsons practice integration: the ordering editor lives inside the
 * PracticeDock measured statement scroll/fold region, combined primary
 * delivery (order + exclusions + thinking + attachments), thinking-only
 * preservation, busy/stale/failure guards, exam grading suppression, skip
 * undo isolation and safe legacy display.
 */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";

const dom = parseHTML("<!doctype html><html><body></body></html>");
Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
Object.defineProperty(dom.document, "compatMode", { value: "CSS1Compat" });
const focusedEntries: HTMLElement[] = [];
dom.window.HTMLElement.prototype.focus = function (this: HTMLElement) {
	focusedEntries.push(this);
};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
const storageMap = new Map<string, string>();
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	Node: dom.window.Node,
	HTMLInputElement: dom.window.HTMLInputElement,
	HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
	CustomEvent: dom.window.CustomEvent,
	location: { hash: "", pathname: "/", search: "" },
	localStorage: {
		getItem: (k: string) => storageMap.get(k) ?? null,
		setItem: (k: string, v: string) => { storageMap.set(k, v); },
		removeItem: (k: string) => { storageMap.delete(k); },
	},
	ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
	IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
	getComputedStyle: () => ({
		overflowY: "visible",
		fontSize: "16px",
		lineHeight: "24px",
		borderTopWidth: "0px",
		borderBottomWidth: "0px",
		paddingTop: "0px",
		paddingBottom: "0px",
		getPropertyValue: () => "",
	}),
	IS_REACT_ACT_ENVIRONMENT: true,
	requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.assign(dom.window, {
	location: (globalThis as Record<string, unknown>).location,
	ResizeObserver: (globalThis as Record<string, unknown>).ResizeObserver,
	IntersectionObserver: (globalThis as Record<string, unknown>).IntersectionObserver,
	getComputedStyle: (globalThis as Record<string, unknown>).getComputedStyle,
});
if (!URL.createObjectURL) {
	(URL as unknown as { createObjectURL: () => string }).createObjectURL = () => "blob:fixture";
	(URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => {};
}

const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
const { PracticeDock } = await import("../components/practice-dock.tsx");
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { DockOverlay } = await import("../components/session/composer-dock.tsx");
const { StickToBottom } = await import("use-stick-to-bottom");
const { mountPluginChrome } = await import("./helpers/plugin-chrome.tsx");
type ParsonsItem = import("../src/core").ParsonsItem;
type CaptureClipboardSubmission = import("../components/plugin-submission-adapters.ts").CaptureClipboardSubmission;

const SAMPLE_PARSONS: ParsonsItem[] = [
	{ id: "s2", text: "Acquire mutex_B after mutex_A", orderIndex: 1 },
	{ id: "s1", text: "Acquire mutex_A first", orderIndex: 0 },
	{ id: "d1", text: "Spin forever without unlocking", isDistractor: true },
	{ id: "s3", text: "Release mutex_B then mutex_A", orderIndex: 2 },
];

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
	await act(async () => { root?.unmount(); });
	root = null;
	host?.remove();
	host = null;
});

async function mountNode(node: React.ReactNode) {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(<InteractionLayersProvider>{node}</InteractionLayersProvider>);
	});
	return {
		host,
		render: async (next: React.ReactNode) => {
			await act(async () => { root!.render(<InteractionLayersProvider>{next}</InteractionLayersProvider>); });
		},
	};
}

const byTestId = (id: string, scope: ParentNode = document) =>
	scope.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const takeFocusedTestIds = () =>
	focusedEntries.splice(0).map((el) => el.getAttribute("data-testid"));

async function click(el: Element | null) {
	assert.ok(el, "expected clickable element");
	await act(async () => {
		el.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
	});
}

async function press(el: Element | null, key: string) {
	assert.ok(el, "expected key target");
	await act(async () => {
		const event = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
		Object.assign(event, { key });
		el.dispatchEvent(event);
	});
}

async function typeThinking(value: string) {
	const field = byTestId("practice-thinking-field")?.querySelector<HTMLElement>("[data-file-path-input]");
	assert.ok(field, "thinking field mounted");
	await act(async () => {
		field.textContent = value;
		field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
}

const thinkingText = () =>
	byTestId("practice-thinking-field")?.querySelector<HTMLElement>("[data-file-path-input]")?.textContent ?? "";

const stepIds = () =>
	Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="parsons-step-"]'))
		.map((el) => el.getAttribute("data-testid")!.replace("parsons-step-", ""));

const excludedIds = () =>
	Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="parsons-excluded-"]'))
		.map((el) => el.getAttribute("data-testid")!.replace("parsons-excluded-", ""));

const imageData = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const photo = (name: string) => new File([Buffer.from(imageData, "base64")], name, { type: "image/gif" });

async function pasteImage(name: string) {
	const field = byTestId("practice-thinking-field")?.querySelector<HTMLElement>("[data-file-path-input]");
	assert.ok(field, "thinking field mounted");
	const file = photo(name);
	const event = new dom.window.Event("paste", { bubbles: true, cancelable: true });
	Object.defineProperty(event, "clipboardData", {
		value: {
			files: [file],
			items: [{ kind: "file", type: file.type, getAsFile: () => file }],
			getData: () => "",
		},
	});
	await act(async () => { field.dispatchEvent(event); });
	assert.equal(event.defaultPrevented, true);
}

describe("PracticeDock native Parsons editor", () => {
	it("renders the editor inside the measured statement scroll region and preserves reorder/exclude keyboard behavior", async () => {
		const { host: mounted } = await mountNode(
			<PracticeDock
				problemCallId="call_q4"
				input={{ statement: "Order the deadlock-free lock protocol.", questionKind: "Q4", parsonsItems: SAMPLE_PARSONS }}
				expanded
				onExpand={() => {}}
				onSubmit={() => {}}
				onPrepareSubmission={() => {}}
			/>,
		);
		const scrollArea = mounted.querySelector<HTMLElement>("[data-dock-scroll-area]");
		assert.ok(scrollArea);
		assert.match(scrollArea.textContent ?? "", /Order the deadlock-free lock protocol\./);
		const card = scrollArea.querySelector<HTMLElement>('[data-testid="parsons-order-card"]');
		assert.ok(card, "the Parsons editor is inside the measured scroll/fold region");
		const ordered = Array.from(scrollArea.querySelectorAll("*"));
		assert.ok(ordered.indexOf(scrollArea.querySelector(".lh-prose")!) < ordered.indexOf(card), "statement precedes the answer editor");
		assert.equal(scrollArea.contains(byTestId("practice-thinking-field")), false);
		assert.ok(byTestId("practice-send"));
		assert.ok(byTestId("practice-thinking-only"));

		assert.deepEqual(stepIds(), ["s2", "s1", "d1", "s3"]);
		await press(byTestId("parsons-step-s1"), "ArrowUp");
		assert.deepEqual(stepIds(), ["s1", "s2", "d1", "s3"]);
		await press(byTestId("parsons-step-s2"), "ArrowDown");
		assert.deepEqual(stepIds(), ["s1", "d1", "s2", "s3"]);
		await press(byTestId("parsons-step-d1"), "Delete");
		assert.deepEqual(stepIds(), ["s1", "s2", "s3"]);
		assert.deepEqual(excludedIds(), ["d1"]);
		await press(byTestId("parsons-excluded-d1"), "Enter");
		assert.ok(stepIds().includes("d1"));
		assert.deepEqual(excludedIds(), []);
		await click(byTestId("parsons-exclude-d1"));
		assert.deepEqual(excludedIds(), ["d1"]);
	});

	it("keeps long unbroken identifiers inside the base grid and wraps the submit row controls", async () => {
		const longId = "step_without_any_break_opportunities_0123456789_abcdefghijklmnopqrstuvwxyz";
		const longText = "Identifier_Without_Any_Break_Opportunity_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";
		const { host: mounted } = await mountNode(
			<PracticeDock
				problemCallId="call_q4"
				input={{
					statement: "Order the long identifiers.",
					questionKind: "Q4",
					parsonsItems: [
						{ id: longId, text: longText, isDistractor: false, orderIndex: 0 },
						{ id: "d1", text: "Short decoy", isDistractor: true },
					],
				}}
				initialParsonsDraft={{ sequenceIds: [longId], excludedIds: ["d1"] }}
				expanded
				onExpand={() => {}}
				onSubmit={() => {}}
				onPrepareSubmission={() => {}}
				onSkip={() => {}}
			/>,
		);
		assert.ok(mounted);
		const grid = byTestId("parsons-sequence-zone")!.parentElement!;
		assert.match(grid.className, /\bgrid-cols-\[minmax\(0,1fr\)\]/);
		assert.match(grid.className, /\bmd:grid-cols-\[minmax\(0,1\.4fr\)_minmax\(0,1fr\)\]/);
		assert.match(grid.className, /\bmin-w-0\b/);
		for (const zoneId of ["parsons-sequence-zone", "parsons-distractor-zone"]) {
			assert.match(byTestId(zoneId)!.className, /\bmin-w-0\b/);
		}
		const step = byTestId(`parsons-step-${longId}`)!;
		assert.match(step.className, /\bmin-w-0\b/);
		const stepText = step.querySelector("span.flex-1.font-mono")!;
		assert.match(stepText.className, /\bmin-w-0\b/);
		assert.match(stepText.className, /\[overflow-wrap:anywhere\]/);
		const excluded = byTestId("parsons-excluded-d1")!;
		assert.match(excluded.className, /\bmin-w-0\b/);
		assert.match(excluded.querySelector("span.flex-1.font-mono")!.className, /\[overflow-wrap:anywhere\]/);

		const row = byTestId("practice-send")!.parentElement!;
		assert.match(row.className, /\bflex-wrap\b/);
		assert.match(row.className, /\bmin-w-0\b/);
		const hint = row.querySelector("span")!;
		assert.match(hint.className, /\bmin-w-0\b/);
		assert.match(hint.className, /\bflex-1\b/);
		assert.match(hint.className, /\bbasis-40\b/);
		assert.match(hint.className, /\bsm:flex-none\b/);
		for (const id of ["practice-skip-btn", "practice-thinking-only", "practice-send"]) {
			assert.ok(row.querySelector(`[data-testid="${id}"]`), `${id} stays in the wrapped submit row`);
		}
	});

	it("moves keyboard focus with transferred Parsons rows without letting restore Enter submit", async () => {
		let submits = 0;
		await mountNode(
			<PracticeDock
				problemCallId="call_q4"
				input={{ statement: "Order the steps.", questionKind: "Q4", parsonsItems: SAMPLE_PARSONS }}
				expanded
				onExpand={() => {}}
				onSubmit={() => { submits++; }}
			/>,
		);
		focusedEntries.length = 0;
		await press(byTestId("parsons-step-d1"), "Delete");
		assert.deepEqual(stepIds(), ["s2", "s1", "s3"]);
		assert.deepEqual(excludedIds(), ["d1"]);
		assert.deepEqual(takeFocusedTestIds(), ["parsons-excluded-d1"]);

		await press(byTestId("parsons-excluded-d1"), "Enter");
		assert.deepEqual(stepIds(), ["s2", "s1", "s3", "d1"]);
		assert.deepEqual(excludedIds(), []);
		assert.deepEqual(takeFocusedTestIds(), ["parsons-step-d1"]);
		assert.equal(submits, 0, "Enter that restores a distractor must not submit the order");

		await press(byTestId("parsons-step-d1"), "ArrowRight");
		assert.deepEqual(takeFocusedTestIds(), ["parsons-excluded-d1"]);
		await press(byTestId("parsons-excluded-d1"), " ");
		assert.deepEqual(takeFocusedTestIds(), ["parsons-step-d1"]);
		assert.equal(submits, 0);

		await click(byTestId("parsons-exclude-d1"));
		assert.deepEqual(takeFocusedTestIds(), ["parsons-excluded-d1"]);
		await click(byTestId("parsons-restore-d1"));
		assert.deepEqual(takeFocusedTestIds(), ["parsons-step-d1"]);
	});

	it("combines order, exclusions, thinking and attachments through prepareThinking, clears only on acceptance, grades practice after acceptance, and never leaks grading into the message", async () => {
		let captured = "";
		let capturedImages: ReturnType<CaptureClipboardSubmission> | undefined;
		let clear: ((captured: string) => void) | undefined;
		let accept!: (value: boolean) => void;
		let calls = 0;
		const pending = new Promise<boolean>((resolve) => { accept = resolve; });
		const { host: mounted } = await mountNode(
			<PracticeDock
				problemCallId="call_q4"
				input={{ statement: "Order the steps.", questionKind: "Q4", parsonsItems: SAMPLE_PARSONS }}
				expanded
				onExpand={() => {}}
				onSubmit={() => assert.fail("prepare pipeline owns delivery")}
				onPrepareSubmission={(capture, accepted, files) => {
					calls++;
					captured = capture();
					capturedImages = files?.();
					clear = accepted;
					return pending;
				}}
			/>,
		);
		assert.ok(mounted);
		await press(byTestId("parsons-step-s1"), "ArrowUp");
		await press(byTestId("parsons-step-d1"), "Delete");
		await typeThinking("lock order avoids circular wait");
		await pasteImage("lock.gif");
		assert.deepEqual(Array.from(mounted.querySelectorAll('[data-testid="pending-images"] img')).map((img) => img.getAttribute("alt")), ["lock.gif"]);

		await click(byTestId("practice-send"));
		assert.equal(calls, 1);
		assert.match(captured, /^Parsons order submission:/);
		assert.match(captured, /1\. \[s1\] Acquire mutex_A first/);
		assert.match(captured, /2\. \[s2\] Acquire mutex_B after mutex_A/);
		assert.match(captured, /3\. \[s3\] Release mutex_B then mutex_A/);
		assert.match(captured, /Excluded distractors: d1/);
		assert.match(captured, /lock order avoids circular wait/);
		assert.equal(capturedImages?.files.map((file) => file.name).join(","), "lock.gif");
		assert.doesNotMatch(captured, /Exact order match|Accuracy|passed|100%/i, "learner message carries no grading verdict");

		// Busy/double-submit: pending preparation blocks another send/Enter.
		assert.equal((byTestId("practice-send") as HTMLButtonElement).disabled, true);
		await click(byTestId("practice-send"));
		await press(byTestId("practice-thinking-field")?.querySelector("[data-file-path-input]") ?? null, "Enter").catch(() => {});
		assert.equal(calls, 1);
		assert.deepEqual(stepIds(), ["s1", "s2", "s3"]);
		assert.equal(thinkingText(), "lock order avoids circular wait");

		// Acceptance clears the captured draft, consumes captured attachments,
		// resets the ordering, and shows practice grading after acceptance.
		await act(async () => {
			clear?.(captured);
			capturedImages?.accepted();
			accept(true);
		});
		await act(async () => { await Promise.resolve(); });
		assert.equal(thinkingText(), "");
		assert.deepEqual(stepIds(), ["s2", "s1", "d1", "s3"]);
		assert.deepEqual(excludedIds(), []);
		assert.equal(mounted.querySelector('[data-testid="pending-images"]'), null);
		assert.match(byTestId("parsons-evaluation-feedback")?.textContent ?? "", /100%/);
		assert.equal(byTestId("practice-send")?.hasAttribute("disabled"), false);
	});

	it("secondary thinking-only delivery preserves the ordering draft", async () => {
		const captured: string[] = [];
		let clear: ((value: string) => void) | undefined;
		await mountNode(
			<PracticeDock
				problemCallId="call_q4"
				input={{ statement: "Order the steps.", questionKind: "Q4", parsonsItems: SAMPLE_PARSONS }}
				expanded
				onExpand={() => {}}
				onSubmit={() => assert.fail("prepare pipeline owns delivery")}
				onPrepareSubmission={(capture, accepted) => {
					captured.push(capture());
					clear = accepted;
				}}
			/>,
		);
		await press(byTestId("parsons-step-s1"), "ArrowUp");
		await press(byTestId("parsons-step-d1"), "Delete");
		await typeThinking("only thinking now");
		await click(byTestId("practice-thinking-only"));
		assert.deepEqual(captured, ["only thinking now"]);
		await act(async () => { clear?.("only thinking now"); });
		assert.equal(thinkingText(), "");
		assert.deepEqual(stepIds(), ["s1", "s2", "s3"]);
		assert.deepEqual(excludedIds(), ["d1"]);
	});

	it("exam mode hides grading feedback while the message still omits grading", async () => {
		let captured = "";
		let clear: ((value: string) => void) | undefined;
		await mountNode(
			<PracticeDock
				problemCallId="call_q4"
				input={{ statement: "Order the steps.", questionKind: "Q4", parsonsItems: SAMPLE_PARSONS }}
				expanded
				examMode
				onExpand={() => {}}
				onSubmit={() => {}}
				onPrepareSubmission={(cap, accepted) => { captured = cap(); clear = accepted; }}
			/>,
		);
		await click(byTestId("practice-send"));
		assert.doesNotMatch(captured, /Exact order match|Accuracy|passed|100%/i);
		await act(async () => { clear?.(captured); });
		assert.equal(byTestId("parsons-evaluation-feedback"), null);
		assert.ok(byTestId("parsons-exam-recorded"));
	});

	it("guards busy/failure/double submit, preserves the draft on failure, and isolates problem changes from stale acceptance", async () => {
		let failResolve!: (value: boolean) => void;
		let staleClear: ((value: string) => void) | undefined;
		let failClear: ((value: string) => void) | undefined;
		let calls = 0;
		let mode: "fail" | "stale" = "fail";
		const { render } = await mountNode(
			<PracticeDock
				problemCallId="call_a"
				input={{ statement: "Problem A", questionKind: "Q4", parsonsItems: SAMPLE_PARSONS }}
				expanded
				onExpand={() => {}}
				onSubmit={() => {}}
				onPrepareSubmission={(capture, accepted) => {
					calls++;
					capture();
					if (mode === "fail") {
						failClear = accepted;
						return new Promise<boolean>((resolve) => { failResolve = resolve; });
					}
					staleClear = accepted;
					return new Promise<boolean>(() => {});
				}}
			/>,
		);
		// Busy prop disables both submission actions.
		await render(
			<PracticeDock
				problemCallId="call_a"
				input={{ statement: "Problem A", questionKind: "Q4", parsonsItems: SAMPLE_PARSONS }}
				expanded
				preparing
				onExpand={() => {}}
				onSubmit={() => {}}
				onPrepareSubmission={() => { calls++; }}
			/>,
		);
		assert.equal((byTestId("practice-send") as HTMLButtonElement).disabled, true);
		assert.equal((byTestId("practice-thinking-only") as HTMLButtonElement).disabled, true);
		await click(byTestId("practice-send"));
		assert.equal(calls, 0);

		await render(
			<PracticeDock
				problemCallId="call_a"
				input={{ statement: "Problem A", questionKind: "Q4", parsonsItems: SAMPLE_PARSONS }}
				expanded
				onExpand={() => {}}
				onSubmit={() => {}}
				onPrepareSubmission={(capture, accepted) => {
					calls++;
					capture();
					if (mode === "fail") {
						failClear = accepted;
						return new Promise<boolean>((resolve) => { failResolve = resolve; });
					}
					staleClear = accepted;
					return new Promise<boolean>(() => {});
				}}
			/>,
		);
		await press(byTestId("parsons-step-s1"), "ArrowUp");
		await press(byTestId("parsons-step-d1"), "Delete");
		await typeThinking("keep this on failure");
		// Same-tick double invite must only reserve one preparation attempt.
		const primary = byTestId("practice-send")!;
		await act(async () => {
			primary.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			primary.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
		});
		assert.equal(calls, 1);
		await act(async () => { failResolve(false); await Promise.resolve(); });
		assert.equal(thinkingText(), "keep this on failure");
		assert.deepEqual(stepIds(), ["s1", "s2", "s3"]);
		assert.deepEqual(excludedIds(), ["d1"]);
		assert.equal(byTestId("practice-send")?.hasAttribute("disabled"), false, "failure releases the latch for retry");
		assert.equal(failClear && typeof failClear, "function");

		// Pending submission on problem A must not clear/modify problem B.
		mode = "stale";
		await click(byTestId("practice-send"));
		const oldClear = staleClear;
		assert.ok(oldClear);
		await render(
			<PracticeDock
				problemCallId="call_b"
				input={{ statement: "Problem B", questionKind: "Q4", parsonsItems: SAMPLE_PARSONS }}
				expanded
				onExpand={() => {}}
				onSubmit={() => {}}
				onPrepareSubmission={() => {}}
			/>,
		);
		assert.equal(thinkingText(), "", "problem change clears the old thinking draft");
		assert.deepEqual(stepIds(), ["s2", "s1", "d1", "s3"]);
		await press(byTestId("parsons-step-s1"), "ArrowUp");
		await typeThinking("fresh problem B draft");
		await act(async () => { oldClear?.("stale acceptance"); });
		assert.equal(thinkingText(), "fresh problem B draft");
		assert.deepEqual(stepIds(), ["s1", "s2", "d1", "s3"]);
	});

	it("preserves order and thinking through rerenders with fresh item arrays and folding, without reset loops", async () => {
		const { render } = await mountNode(
			<PracticeDock
				problemCallId="call_q4"
				input={{ statement: "Order the steps.", questionKind: "Q4", parsonsItems: SAMPLE_PARSONS.map((item) => ({ ...item })) }}
				expanded
				onExpand={() => {}}
				onSubmit={() => {}}
				onPrepareSubmission={() => {}}
			/>,
		);
		await press(byTestId("parsons-step-s1"), "ArrowUp");
		await press(byTestId("parsons-step-d1"), "Delete");
		await typeThinking("draft survives folding");
		for (let index = 0; index < 5; index++) {
			await render(
				<PracticeDock
					problemCallId="call_q4"
					input={{ statement: "Order the steps.", questionKind: "Q4", parsonsItems: SAMPLE_PARSONS.map((item) => ({ ...item })) }}
					expanded={index % 2 === 0 ? false : true}
					onExpand={() => {}}
					onSubmit={() => {}}
					onPrepareSubmission={() => {}}
				/>,
			);
		}
		await render(
			<PracticeDock
				problemCallId="call_q4"
				input={{ statement: "Order the steps.", questionKind: "Q4", parsonsItems: SAMPLE_PARSONS.map((item) => ({ ...item })) }}
				expanded
				onExpand={() => {}}
				onSubmit={() => {}}
				onPrepareSubmission={() => {}}
			/>,
		);
		assert.equal(thinkingText(), "draft survives folding");
		assert.deepEqual(stepIds(), ["s1", "s2", "s3"]);
		assert.deepEqual(excludedIds(), ["d1"]);
	});

	it("renders legacy Parsons items without explicit order indices safely and still grades them", async () => {
		const legacy: ParsonsItem[] = [
			{ id: "legacy_b", text: "Second old step" },
			{ id: "legacy_a", text: "First old step" },
		];
		let captured = "";
		let clear: ((value: string) => void) | undefined;
		await mountNode(
			<PracticeDock
				problemCallId="call_legacy"
				input={{ statement: "Legacy problem", parsonsItems: legacy }}
				expanded
				onExpand={() => {}}
				onSubmit={() => {}}
				onPrepareSubmission={(cap, accepted) => { captured = cap(); clear = accepted; }}
			/>,
		);
		assert.ok(byTestId("parsons-order-card"));
		assert.deepEqual(stepIds(), ["legacy_b", "legacy_a"]);
		await click(byTestId("parsons-move-up-legacy_a"));
		assert.deepEqual(stepIds(), ["legacy_a", "legacy_b"]);
		await click(byTestId("practice-send"));
		assert.match(captured, /1\. \[legacy_a\] First old step/);
		await act(async () => { clear?.(captured); });
		assert.ok(byTestId("parsons-evaluation-feedback"));
	});
});

describe("DockOverlay native Parsons skip/undo isolation", () => {
	it("preserves and restores ordering + thinking through Skip/Undo and clears on accepted", async () => {
		type Practice = { toolCallId: string; input: { statement: string; parsonsItems: ParsonsItem[] } };
		const practiceA: Practice = { toolCallId: "call_a", input: { statement: "Problem A", parsonsItems: SAMPLE_PARSONS } };
		const state = {
			practice: practiceA as Practice | null,
			practiceDraftKey: "occ-a",
			chatId: "chat-a",
			examShieldActive: false,
			skipped: [] as string[],
			submitted: [] as string[],
		};
		let bump!: () => void;
		function Overlay() {
			const [, force] = React.useReducer((value) => value + 1, 0);
			bump = () => force();
			return (
				<StickToBottom initial={false}>
					<StickToBottom.Content>{null}</StickToBottom.Content>
					<DockOverlay
						pending={null}
						practice={state.practice}
						practiceDraftKey={state.practice ? state.practiceDraftKey : undefined}
						chatId={state.chatId}
						examShieldActive={state.examShieldActive}
						onSkipProblem={() => {
							if (state.practice) state.skipped.push(state.practice.toolCallId);
							state.practice = null;
							bump();
						}}
						onPrepareThinking={(capture, clear) => {
							const captured = capture();
							state.submitted.push(captured);
							clear(captured);
						}}
						pendingThinkingInput={false}
						preparing={false}
						preparationStatus={null}
						pluginAvailable={false}
						pluginReady
						unreadablePlugin={false}
						reconciliation="ready"
						onPluginMicAvailable={() => {}}
						onPluginSend={async () => false}
						onPluginDismiss={async () => {}}
						onRetrySync={() => {}}
						onPrepareBuiltin={() => {}}
						onBuiltinPendingInput={() => false}
						onPreparePluginQuestion={async () => false}
						onSaveQuestionDraft={() => {}}
						compactionRunning={false}
						onSubmitThinking={(text) => { state.submitted.push(text); }}
						requiresReveal={false}
						readingThinking=""
						readingThinkingRevision={0}
						onReadingThinking={() => {}}
						phase="probe"
						turns={[]}
						contextTokens={null}
						cliContextWindow={null}
						composer={<div data-testid="plain-composer" />}
						onSubmitAnswer={() => {}}
						onModelChange={() => {}}
						onReserve={() => {}}
						onOpenPlan={() => {}}
						queuedSteers={[]}
					/>
				</StickToBottom>
			);
		}
		const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
		Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
		const app = await mountPluginChrome({ activate() {} }, <Overlay />, {
			fetch: async (input) => Response.json(String(input) === "/api/models" ? { providers: [], models: [], slots: {} } : {}),
			prepareDom(dom) {
				Object.defineProperty(dom.window.HTMLElement.prototype, "offsetWidth", { configurable: true, get() { return this.clientWidth; } });
				dom.window.HTMLElement.prototype.getAnimations = () => [];
				dom.window.HTMLElement.prototype.animate = () => ({ playState: "finished", cancel() {}, finished: Promise.resolve() }) as unknown as Animation;
			},
		});
		try {
			const editor = () => app.document.querySelector<HTMLElement>('[data-testid="practice-thinking-field"] [data-file-path-input]');
			const click = async (selector: string) => {
				const element = app.document.querySelector<HTMLElement>(selector);
				assert.ok(element, `${selector} rendered`);
				await app.click(element);
				await act(async () => { await Promise.resolve(); });
			};
			const press = async (selector: string, key: string) => {
				const element = app.document.querySelector<HTMLElement>(selector);
				assert.ok(element, `${selector} rendered`);
				await act(async () => {
					const event = new window.Event("keydown", { bubbles: true, cancelable: true });
					Object.assign(event, { key });
					element.dispatchEvent(event);
				});
			};
			const stepIdsIn = () => Array.from(app.document.querySelectorAll<HTMLElement>('[data-testid^="parsons-step-"]'))
				.map((el) => el.getAttribute("data-testid")!.replace("parsons-step-", ""));
			await press('[data-testid="parsons-step-s1"]', "ArrowUp");
			await press('[data-testid="parsons-step-d1"]', "Delete");
			await act(async () => {
				const field = editor()!;
				field.textContent = "skip rescue thinking";
				field.dispatchEvent(new window.Event("input", { bubbles: true }));
			});
			await click('[data-testid="practice-skip-btn"]');
			assert.deepEqual(state.skipped, ["call_a"]);
			assert.ok(app.document.querySelector('[data-testid="plain-composer"]'));
			await act(async () => { state.practice = practiceA; bump(); });
			assert.equal(editor()?.textContent, "skip rescue thinking");
			assert.deepEqual(stepIdsIn(), ["s1", "s2", "s3"]);
			assert.ok(app.document.querySelector('[data-testid="parsons-excluded-d1"]'));
			await click('[data-testid="practice-send"]');
			assert.equal(state.submitted.length, 1);
			assert.match(state.submitted[0]!, /1\. \[s1\]/);
			assert.match(state.submitted[0]!, /Excluded distractors: d1/);
			assert.match(state.submitted[0]!, /skip rescue thinking/);
			assert.equal(editor()?.textContent, "", "accepted submit clears restored thinking");
			assert.deepEqual(stepIdsIn(), ["s2", "s1", "d1", "s3"], "accepted primary resets the ordering draft");
		} finally {
			await app.close();
			if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver);
			else Reflect.deleteProperty(globalThis, "ResizeObserver");
		}
	});
});
