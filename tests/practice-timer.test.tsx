/**
 * Native practice stopwatch UI + lifecycle wiring.
 * Static render pins the controls/budget/overtime and plugin omission; the
 * mounted hook pins explicit manual starts, absence of idle gaps, pause on
 * leaving, reload hydration paused, committed submission, and no wall-time
 * inference before a manual start.
 */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderWithInteractionLayers as renderToStaticMarkup } from "./interaction-layer-render.tsx";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";
import { PracticeDock } from "../components/practice-dock.tsx";
import {
	PracticeTimer,
	formatPracticeClock,
	readPracticeBudgetMinutes,
	usePracticeStopwatch,
	type PracticeStopwatchController,
	type PracticeTimerView,
	type UsePracticeStopwatchOptions,
} from "../components/practice-timer.tsx";

function timerView(overrides: Partial<PracticeTimerView> = {}): PracticeTimerView {
	return {
		problemCallId: "call_p1",
		activeMs: 65_000,
		running: false,
		submitted: false,
		onStart() {},
		onPause() {},
		...overrides,
	};
}

describe("PracticeTimer rendering", () => {
	it("formats elapsed time and reads only valid optional budget minutes", () => {
		assert.equal(formatPracticeClock(0), "00:00");
		assert.equal(formatPracticeClock(65_900), "01:05");
		assert.equal(formatPracticeClock(3_661_000), "1:01:01");
		assert.equal(readPracticeBudgetMinutes({ budgetMinutes: 12 }), 12);
		assert.equal(readPracticeBudgetMinutes({ budgetMinutes: 0 }), 0);
		assert.equal(readPracticeBudgetMinutes({ budgetMinutes: -1 }), undefined);
		assert.equal(readPracticeBudgetMinutes({ budgetMinutes: "10" }), undefined);
		assert.equal(readPracticeBudgetMinutes(undefined), undefined);
	});

	it("shows Start, Pause and Resume controls with elapsed vs optional budget", () => {
		const start = renderToStaticMarkup(<PracticeTimer timer={timerView({ activeMs: 0 })} />);
		assert.match(start, /data-testid="practice-timer-start"/);
		assert.match(start, /Start/);
		assert.match(start, /00:00/);

		const withBudget = renderToStaticMarkup(
			<PracticeTimer timer={timerView({ activeMs: 65_000, budgetMinutes: 5 })} />,
		);
		assert.match(withBudget, /data-testid="practice-timer-resume"/);
		assert.match(withBudget, /Resume/);
		assert.match(withBudget, /01:05/);
		assert.match(withBudget, /\/ 05:00/);
		assert.doesNotMatch(withBudget, /practice-timer-overtime/);

		const running = renderToStaticMarkup(
			<PracticeTimer timer={timerView({ activeMs: 30_000, running: true })} />,
		);
		assert.match(running, /data-testid="practice-timer-pause"/);
		assert.match(running, /Pause/);
	});

	it("allows overtime and marks submitted without hiding the measured duration", () => {
		const overtime = renderToStaticMarkup(
			<PracticeTimer timer={timerView({ activeMs: 366_000, budgetMinutes: 5, submitted: true })} />,
		);
		assert.match(overtime, /data-testid="practice-timer-overtime"/);
		assert.match(overtime, /Overtime \+01:06/);
		assert.match(overtime, /data-testid="practice-timer-submitted"/);
		assert.match(overtime, /06:06/);
		assert.match(overtime, /data-testid="practice-timer-resume"/);
	});

	it("is omitted for plugin custom editors and when no timer view is supplied", () => {
		const plain = renderToStaticMarkup(
			<PracticeDock problemCallId="call_p1" input={{ statement: "S." }} expanded onExpand={() => {}} onSubmit={() => {}} />,
		);
		assert.doesNotMatch(plain, /practice-timer/);
		const plugin = renderToStaticMarkup(
			<PracticeDock
				problemCallId="call_p1"
				input={{ statement: "S." }}
				expanded
				onExpand={() => {}}
				onSubmit={() => {}}
				timer={timerView()}
				customInput={{
					editor: <div data-testid="plugin-editor" />,
					thinking: "",
					onThinkingChange() {},
					ready: true,
					prepare() {},
				}}
			/>,
		);
		assert.match(plugin, /plugin-editor/);
		assert.doesNotMatch(plugin, /practice-timer/);
	});

	it("native practice dock renders the supplied timer", () => {
		const html = renderToStaticMarkup(
			<PracticeDock
				problemCallId="call_p1"
				input={{ statement: "S." }}
				expanded
				onExpand={() => {}}
				onSubmit={() => {}}
				timer={timerView({ activeMs: 12_000, budgetMinutes: 1 })}
			/>,
		);
		assert.match(html, /data-testid="practice-timer"/);
		assert.match(html, /00:12/);
		assert.match(html, /\/ 01:00/);
	});
});

interface PostedTiming {
	problemCallId: string;
	activeMs: number;
	submitted: boolean;
}

async function flush(): Promise<void> {
	await act(async () => {
		await Promise.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

describe("usePracticeStopwatch lifecycle", () => {
	it("tracks only explicit active time, pauses when hidden, and persists committed submissions", async () => {
		const originalNow = Date.now;
		let now = 1_000_000;
		Date.now = () => now;
		let serverTimings: PostedTiming[] = [];
		const posts: PostedTiming[] = [];
		let controller: PracticeStopwatchController | undefined;
		const fetchMock = async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/practice-timing")) {
				if ((init?.method ?? "GET") === "POST") {
					const body = JSON.parse(String(init?.body)) as PostedTiming;
					posts.push(body);
					const existing = serverTimings.find((entry) => entry.problemCallId === body.problemCallId);
					if (existing) {
						existing.activeMs = Math.max(existing.activeMs, body.activeMs);
						existing.submitted = existing.submitted || body.submitted;
					} else {
						serverTimings.push({ ...body });
					}
					return Response.json({ ok: true, timings: serverTimings });
				}
				return Response.json({ timings: serverTimings });
			}
			if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
			return Response.json({});
		};
		const options: UsePracticeStopwatchOptions = {
			chatId: "chat_timer",
			problemCallId: "call_p1",
			budgetMinutes: 5,
		};
		function Harness({ opts }: { opts: UsePracticeStopwatchOptions }) {
			controller = usePracticeStopwatch(opts);
			return controller.view ? <PracticeTimer timer={controller.view} /> : <div data-testid="no-timer" />;
		}
		const mounted = await mountPluginChrome({ activate() {} }, <Harness opts={options} />, {
			fetch: fetchMock,
			prepareDom(dom) {
				Object.defineProperty(dom.window.HTMLElement.prototype, "offsetWidth", {
					configurable: true,
					get() {
						return this.clientWidth;
					},
				});
				dom.window.HTMLElement.prototype.getAnimations = () => [];
				dom.window.HTMLElement.prototype.animate = () =>
					({ playState: "finished", cancel() {}, finished: Promise.resolve() }) as unknown as Animation;
			},
		});
		const element = (id: string) =>
			mounted.document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
		const click = async (id: string) => {
			const target = element(id);
			assert.ok(target, `${id} is rendered`);
			await mounted.click(target);
			await flush();
		};
		const setHidden = async (hidden: boolean) => {
			Object.defineProperty(mounted.document, "visibilityState", {
				configurable: true,
				value: hidden ? "hidden" : "visible",
			});
			await act(async () => {
				mounted.document.dispatchEvent(new mounted.document.defaultView!.Event("visibilitychange"));
			});
			await flush();
		};
		try {
			await flush();
			assert.equal(element("practice-timer-elapsed")?.textContent, "00:00");
			assert.ok(element("practice-timer-start"), "starts paused before any manual start");
			assert.equal(serverTimings.length, 0);
			assert.equal(posts.length, 0);

			// Wall time passing before Start never counts and never persists.
			now += 10_000;
			await setHidden(true);
			await setHidden(false);
			assert.equal(posts.length, 0, "no report when the timer was never started");
			assert.equal(element("practice-timer-elapsed")?.textContent, "00:00");

			// Manual start then pause: only the measured active segment persists.
			await click("practice-timer-start");
			now += 3_000;
			await click("practice-timer-pause");
			assert.equal(element("practice-timer-elapsed")?.textContent, "00:03");
			assert.ok(element("practice-timer-resume"));
			assert.equal(serverTimings[0]?.activeMs, 3_000);
			assert.equal(serverTimings[0]?.submitted, false);

			// Resume, then leave the page: pauses and flushes; idle time after
			// hiding is not added.
			await click("practice-timer-resume");
			now += 2_000;
			await setHidden(true);
			assert.equal(element("practice-timer-elapsed")?.textContent, "00:05");
			assert.ok(element("practice-timer-resume"), "hidden page pauses instead of running");
			now += 7_000;
			await setHidden(false);
			assert.equal(element("practice-timer-elapsed")?.textContent, "00:05");
			assert.equal(serverTimings[0]?.activeMs, 5_000);

			// Committed submission stops the timer and marks submitted, keeping
			// the final measured duration (including the pending tick segment).
			await click("practice-timer-resume");
			now += 1_000;
			await act(async () => {
				controller?.commitSubmission("call_p1");
			});
			await flush();
			assert.equal(element("practice-timer-elapsed")?.textContent, "00:06");
			assert.ok(element("practice-timer-submitted"));
			assert.ok(element("practice-timer-resume"), "stopped after committed submission");
			assert.deepEqual(serverTimings, [{ problemCallId: "call_p1", activeMs: 6_000, submitted: true }]);

			// A second submission/retry is safe and cannot clear the maximum.
			await act(async () => {
				controller?.commitSubmission("call_p1");
			});
			await flush();
			assert.deepEqual(serverTimings, [{ problemCallId: "call_p1", activeMs: 6_000, submitted: true }]);

			// Reload: hydration restores persisted time in a paused state — no
			// auto-run and no idle gap.
			await mounted.render(<Harness opts={options} />);
			await flush();
			assert.equal(element("practice-timer-elapsed")?.textContent, "00:06");
			assert.ok(element("practice-timer-submitted"));
			assert.ok(element("practice-timer-resume"), "reload stays paused");
			assert.doesNotMatch(element("practice-timer")?.textContent ?? "", /Pause/);
		} finally {
			await mounted.close();
			Date.now = originalNow;
		}
	});

	it("flushes the active segment when unmounting/navigating away", async () => {
		const originalNow = Date.now;
		let now = 2_000_000;
		Date.now = () => now;
		const posts: PostedTiming[] = [];
		const fetchMock = async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/practice-timing")) {
				if ((init?.method ?? "GET") === "POST") posts.push(JSON.parse(String(init?.body)) as PostedTiming);
				return Response.json({ timings: [] });
			}
			if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
			return Response.json({});
		};
		let controller: PracticeStopwatchController | undefined;
		function Harness() {
			controller = usePracticeStopwatch({ chatId: "chat_unmount", problemCallId: "call_p1" });
			return controller.view ? <PracticeTimer timer={controller.view} /> : null;
		}
		const mounted = await mountPluginChrome({ activate() {} }, <Harness />, {
			fetch: fetchMock,
			prepareDom(dom) {
				Object.defineProperty(dom.window.HTMLElement.prototype, "offsetWidth", {
					configurable: true,
					get() {
						return this.clientWidth;
					},
				});
				dom.window.HTMLElement.prototype.getAnimations = () => [];
				dom.window.HTMLElement.prototype.animate = () =>
					({ playState: "finished", cancel() {}, finished: Promise.resolve() }) as unknown as Animation;
			},
		});
		try {
			await flush();
			const start = mounted.document.querySelector<HTMLElement>('[data-testid="practice-timer-start"]');
			assert.ok(start);
			await mounted.click(start);
			await flush();
			now += 2_500;
			await mounted.close();
			await Promise.resolve();
			assert.ok(
				posts.some((post) => post.problemCallId === "call_p1" && post.activeMs === 2_500),
				"leaving flushes the measured active segment",
			);
			assert.ok(posts.every((post) => post.submitted === false));
		} finally {
			Date.now = originalNow;
		}
	});
});
