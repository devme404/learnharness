/**
 * Native practice undo-skip draft rescue: unsent "Your thinking" text survives
 * an accidental Skip in parent-owned ephemeral memory, returns for the same
 * exact occurrence on the same mounted chat, and never leaks to another
 * problem/chat/exam or after an accepted submit.
 */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { test } from "node:test";
import { StickToBottom } from "use-stick-to-bottom";
import { DockOverlay } from "../components/chat.tsx";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

type Practice = { toolCallId: string; input: { statement: string } };
const problemA: Practice = { toolCallId: "call_a", input: { statement: "Show that A is even." } };
const problemB: Practice = { toolCallId: "call_b", input: { statement: "Show that B is odd." } };
const noop = () => {};
const refuse = async () => false;

async function fixture() {
	const state = {
		practice: problemA as Practice | null,
		practiceDraftKey: "occ-a" as string | undefined,
		chatId: "chat-a",
		examShieldActive: false,
		skipped: [] as string[],
		submitted: [] as string[],
	};
	let bump!: () => void;
	function Overlay() {
		const [, force] = React.useReducer(value => value + 1, 0);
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
					onPluginMicAvailable={noop}
					onPluginSend={refuse}
					onPluginDismiss={async () => {}}
					onRetrySync={noop}
					onPrepareBuiltin={noop}
					onBuiltinPendingInput={() => false}
					onPreparePluginQuestion={refuse}
					onSaveQuestionDraft={noop}
					compactionRunning={false}
					onSubmitThinking={text => { state.submitted.push(text); }}
					requiresReveal={false}
					readingThinking=""
					readingThinkingRevision={0}
					onReadingThinking={noop}
					phase="probe"
					turns={[]}
					contextTokens={null}
					cliContextWindow={null}
					composer={<div data-testid="plain-composer" />}
					onSubmitAnswer={noop}
					onModelChange={noop}
					onReserve={noop}
					onOpenPlan={noop}
					queuedSteers={[]}
				/>
			</StickToBottom>
		);
	}
	const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
	Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
	let app: Awaited<ReturnType<typeof mountPluginChrome>> | undefined;
	try {
		app = await mountPluginChrome({ activate() {} }, <Overlay />, {
			prepareDom(dom) {
				Object.defineProperty(dom.window.HTMLElement.prototype, "offsetWidth", { configurable: true, get() { return this.clientWidth; } });
				dom.window.HTMLElement.prototype.getAnimations = () => [];
				dom.window.HTMLElement.prototype.animate = () => ({ playState: "finished", cancel() {}, finished: Promise.resolve() }) as unknown as Animation;
			},
			fetch: async input => Response.json(String(input) === "/api/models" ? { providers: [], models: [], slots: {} } : {}),
		});
		const mounted = app;
		const editor = () => mounted.document.querySelector<HTMLElement>('[data-testid="practice-thinking-field"] [data-file-path-input]');
		const update = async (next: Partial<typeof state>) => {
			await act(async () => {
				Object.assign(state, next);
				bump();
			});
		};
		const type = async (value: string) => {
			await act(async () => {
				const field = editor();
				assert.ok(field, "practice thinking field is mounted");
				field.textContent = value;
				field.dispatchEvent(new window.Event("input", { bubbles: true }));
			});
		};
		const click = async (selector: string) => {
			const element = mounted.document.querySelector<HTMLElement>(selector);
			assert.ok(element, `${selector} is rendered`);
			await mounted.click(element);
			await act(async () => { await Promise.resolve(); });
		};
		const skip = () => click('[data-testid="practice-skip-btn"]');
		const undo = (practice = problemA, practiceDraftKey = "occ-a") => update({ practice, practiceDraftKey });
		return {
			...mounted,
			state,
			update,
			type,
			click,
			skip,
			undo,
			editor,
			close: async () => {
				try { await mounted.close(); } finally {
					if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver);
					else Reflect.deleteProperty(globalThis, "ResizeObserver");
				}
			},
		};
	} catch (error) {
		await app?.close();
		if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver);
		else Reflect.deleteProperty(globalThis, "ResizeObserver");
		throw error;
	}
}

test("native practice text survives Skip, restores on Undo for the same occurrence, and submit clears it", async () => {
	const f = await fixture();
	try {
		assert.ok(f.editor()?.textContent === "");
		await f.type("my unsent reasoning");
		await f.skip();
		assert.deepEqual(f.state.skipped, ["call_a"]);
		assert.equal(f.editor(), null, "the skipped problem unmounts the practice dock");
		assert.ok(f.document.querySelector('[data-testid="plain-composer"]'));

		await f.undo();
		assert.equal(f.editor()?.textContent, "my unsent reasoning", "the exact occurrence restores on Undo");

		await f.click('[data-testid="practice-send"]');
		assert.deepEqual(f.state.submitted, ["my unsent reasoning"]);
		assert.equal(f.editor()?.textContent, "", "accepted submit clears the field");

		await f.skip();
		await f.undo();
		assert.equal(f.editor()?.textContent, "", "submitted text is never resurrected by Skip/Undo");
	} finally { await f.close(); }
});

test("skipped practice text is scoped to problem occurrence, chat, and exam mode", async () => {
	const f = await fixture();
	try {
		await f.type("draft only for A");
		await f.skip();
		await f.update({ practice: problemB, practiceDraftKey: "occ-b" });
		assert.equal(f.editor()?.textContent, "", "never leaks to the next problem");
		await f.update({ practice: null });
		await f.undo();
		assert.equal(f.editor()?.textContent, "draft only for A");

		await f.skip();
		await f.update({ practice: problemA, practiceDraftKey: "occ-a", examShieldActive: true });
		assert.equal(f.editor()?.textContent, "", "never leaks into exam mode");
		await f.update({ practice: null, examShieldActive: false });
		await f.undo();
		assert.equal(f.editor()?.textContent, "draft only for A", "the normal-mode occurrence still restores");

		await f.skip();
		await f.update({ practice: problemA, practiceDraftKey: "occ-a", chatId: "chat-b" });
		assert.equal(f.editor()?.textContent, "", "never leaks across chats");
	} finally { await f.close(); }
});
