#!/usr/bin/env node
/**
 * Reusable synthetic browser verification harness for the Dtudy UI.
 *
 * It reuses the repository's existing production build (.next) — it never
 * runs `next build` or `next dev`, never talks to an already-running app
 * server, and never contacts a provider or other network service. For each
 * fixture it starts its own isolated `next start` on a random loopback port
 * with throwaway HOME/XDG/LH_DATA_DIR/LH_AUTH_FILE directories, drives a
 * clean Chromium profile with puppeteer-core, and writes PNG screenshots.
 *
 * Usage:
 *   node scripts/preview-dtudy.mjs --out <dir> [--chrome <path>] [--interact]
 *
 * Defaults to /usr/bin/chromium (or CHROME_PATH). Requires an existing .next
 * build from the current checkout. With --interact, also drives real browser
 * clicks/typing on the populated fixture (Today, chat, Courses, Graph) at
 * 1440x900 and 1024x768. Exits non-zero if overflow, page/console errors,
 * failed requests, blocked network/write attempts, fixture checks, or
 * interaction checks fail; screenshots are still written for inspection.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import puppeteer from "puppeteer-core";
import { stopOwnedSmokeServer } from "./lib/owned-smoke-lifetime.mjs";
import {
	PREVIEW_CHAT_ID,
	PREVIEW_EXTERNAL_CHAPTER_ID,
	PREVIEW_FINISHED_CHAT_IDS,
	PREVIEW_MILESTONE_ID,
	writeEmptyFixture,
	writePopulatedFixture,
} from "./lib/dtudy-preview-fixture.mjs";

const root = path.resolve(import.meta.dirname, "..");
const DEFAULT_CHROME = "/usr/bin/chromium";
const PREVIEW_COURSE_ID = "course_preview_prob";
const PREVIEW_OPEN_CHAPTER_ID = "ch_preview_prob_003";
const PREVIEW_HERO_CHAPTER_ID = "ch_preview_prob_006";
const PENDING_QUIZ_TEXT = "When A and B are independent, which expression equals P(A and B)?";
const CONFIDENT_MISS_TEXT = "A factory line has P(A) = 0.6 and P(B | A) = 0.7. What is P(A and B)?";
const VIEWPORTS = [
	{ width: 1440, height: 900, slug: "1440x900" },
	{ width: 1024, height: 768, slug: "1024x768" },
];

function usage() {
	return `Usage: node scripts/preview-dtudy.mjs --out <dir> [--chrome <path>] [--interact]\n\n` +
		`Captures populated and empty first-run Today, Courses, in-progress chat,\n` +
		`New Session, and Graph at 1440x900 and 1024x768 into <dir>.\n` +
		`--interact also verifies real browser interactions on the populated fixture.\n` +
		`Reuses the existing .next production build; never builds or uses a live server.`;
}

function parseArgs(argv) {
	let outDir;
	let interact = false;
	let chromePath = process.env.CHROME_PATH || DEFAULT_CHROME;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			console.log(usage());
			process.exit(0);
		}
		if (arg === "--interact") {
			interact = true;
			continue;
		}
		if (arg === "--out") {
			outDir = argv[++i];
			if (!outDir || outDir.startsWith("--")) throw new Error("--out requires a directory path");
			continue;
		}
		if (arg === "--chrome") {
			chromePath = argv[++i];
			if (!chromePath || chromePath.startsWith("--")) throw new Error("--chrome requires an executable path");
			continue;
		}
		throw new Error(`Unknown argument: ${arg}`);
	}
	if (!outDir) throw new Error("Missing required --out <dir>");
	return { outDir: path.resolve(outDir), chromePath, interact };
}

async function freeLoopbackPort() {
	const listener = net.createServer();
	listener.listen(0, "127.0.0.1");
	await once(listener, "listening");
	const port = listener.address().port;
	await new Promise((resolve) => listener.close(resolve));
	return port;
}

function makeDirs(...parts) {
	const dir = path.join(...parts);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function cleanEnv({ home, tmp, xdgData, xdgConfig, xdgCache, xdgRuntime, dataDir, authFile }) {
	return {
		PATH: process.env.PATH || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		HOME: home,
		TMPDIR: tmp,
		TZ: "Asia/Shanghai",
		XDG_DATA_HOME: xdgData,
		XDG_CONFIG_HOME: xdgConfig,
		XDG_CACHE_HOME: xdgCache,
		XDG_RUNTIME_DIR: xdgRuntime,
		LH_DATA_DIR: dataDir,
		LH_AUTH_FILE: authFile,
		LH_IGNORE_ENV_KEYS: "1",
		// Keep the optional Personal System reader off any real local service.
		PERSONAL_SYSTEM_PORT: "1",
		NEXT_TELEMETRY_DISABLED: "1",
		NODE_ENV: "production",
	};
}

async function fetchJson(origin, route) {
	const response = await fetch(`${origin}${route}`, { signal: AbortSignal.timeout(20000) });
	const text = await response.text();
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		throw new Error(`GET ${route}: expected JSON (status ${response.status})`);
	}
	if (!response.ok) throw new Error(`GET ${route}: HTTP ${response.status}: ${text.slice(0, 300)}`);
	return body;
}

async function verifyFixtureViaApi(origin, fixtureName) {
	if (fixtureName === "empty-first-run") {
		const [curriculum, queue, chats, graph] = await Promise.all([
			fetchJson(origin, "/api/curriculum"),
			fetchJson(origin, "/api/queue"),
			fetchJson(origin, "/api/chats"),
			fetchJson(origin, "/api/graph"),
		]);
		assert.equal(curriculum.courses.length, 0, "empty fixture has no courses");
		assert.equal(curriculum.chapters.length, 0, "empty fixture has no chapters");
		assert.equal(queue.items.length, 0, "empty fixture has no queue items");
		assert.equal(queue.externalSyncPrompt, null, "empty fixture has no external prompt");
		assert.equal(chats.chats.length, 0, "empty fixture has no chats");
		assert.equal(graph.propositions.length, 0, "empty fixture has no graph propositions");
		return { fixture: fixtureName, courses: 0, chapters: 0, queueItems: 0, chats: 0, graphNodes: 0 };
	}
	const [curriculum, queue, chats, graph] = await Promise.all([
		fetchJson(origin, "/api/curriculum"),
		fetchJson(origin, "/api/queue"),
		fetchJson(origin, "/api/chats"),
		fetchJson(origin, "/api/graph"),
	]);
	assert.equal(curriculum.courses.length, 3, "populated fixture has 3 courses");
	assert.ok(curriculum.chapters.length >= 100, `populated fixture has 100+ chapters (got ${curriculum.chapters.length})`);
	assert.ok(curriculum.milestones.some((milestone) => milestone.milestoneId === PREVIEW_MILESTONE_ID && milestone.kind === "exam"), "populated fixture has an upcoming exam");
	const reviewKinds = new Set(["warmup_review", "review_recall", "practice_interleave", "micro_repair", "closed_book_drill"]);
	const reviewItems = queue.items.filter((item) => reviewKinds.has(item.actionKind));
	assert.ok(reviewItems.length >= 1, `populated fixture queue includes due review work (got ${JSON.stringify(queue.items.map((item) => item.actionKind))})`);
	assert.ok(queue.items.length >= 3, `populated fixture queue has multiple items (got ${queue.items.length})`);
	assert.ok(queue.externalSyncPrompt && queue.externalSyncPrompt.pendingChapters.some((chapter) => chapter.chapterId === PREVIEW_EXTERNAL_CHAPTER_ID), "populated fixture has a pending external chapter");
	assert.ok(queue.milestoneForecasts.some((forecast) => forecast.milestoneId === PREVIEW_MILESTONE_ID), "populated fixture queue carries the upcoming exam forecast");
	const open = chats.chats.find((chat) => chat.id === PREVIEW_CHAT_ID);
	assert.ok(open && !open.completedAt && open.pendingQuestion, "populated fixture has one open session waiting on a quiz");
	const finished = chats.chats.filter((chat) => chat.completedAt);
	assert.ok(finished.length >= 2, `populated fixture has finished sessions (got ${finished.length})`);
	assert.ok(finished.some((chat) => chat.id === PREVIEW_FINISHED_CHAT_IDS.practice && chat.kind === "practice"), "populated fixture has a finished practice session");
	assert.ok(graph.propositions.length >= 12, `populated graph has propositions (got ${graph.propositions.length})`);
	assert.ok(graph.chains.length >= 6, `populated graph has chains (got ${graph.chains.length})`);
	assert.ok(graph.clusters.length >= 3, `populated graph has three birth-session clusters (got ${graph.clusters.length})`);
	return {
		fixture: fixtureName,
		courses: curriculum.courses.length,
		chapters: curriculum.chapters.length,
		queueItems: queue.items.length,
		dueReviewItems: reviewItems.map((item) => `${item.actionKind}:${item.nodeId}`),
		pendingExternal: queue.externalSyncPrompt.pendingChapters.map((chapter) => chapter.chapterId),
		upcomingExam: curriculum.milestones.find((milestone) => milestone.milestoneId === PREVIEW_MILESTONE_ID)?.title,
		chats: chats.chats.length,
		finishedChats: finished.length,
		openChatId: open.id,
		graphNodes: graph.propositions.length,
		graphChains: graph.chains.length,
		graphClusters: graph.clusters.length,
	};
}

async function settlePage(page, ms = 300) {
	await page.evaluate(async () => {
		await document.fonts.ready;
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
	});
	await delay(ms);
}

async function waitFor(page, description, predicate, ...args) {
	try {
		await page.waitForFunction(predicate, { timeout: 20_000 }, ...args);
	} catch (error) {
		throw new Error(`Timed out waiting for ${description}: ${error instanceof Error ? error.message : error}`);
	}
}

async function openRoute(page, origin, route, ready) {
	await page.goto(`${origin}${route}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
	await ready(page);
	await settlePage(page);
}

async function waitForPopulatedToday(page) {
	await waitFor(page, "Today desk", () => Boolean(document.querySelector('[data-testid="today-queue-home"]')));
	await waitFor(page, "Today hero", () => Boolean(document.querySelector('[data-testid="today-queue-hero"]')));
	await waitFor(page, "Today external prompt", () => Boolean(document.querySelector('[data-testid="external-sync-prompt"]')));
	await waitFor(page, "Today open-loop continue link", () => {
		const link = document.querySelector('[data-testid="today-continue-return"]');
		return Boolean(link) && link.getAttribute("href") === "/chat/chat_preview_open";
	});
}

async function waitForPopulatedCourses(page) {
	await waitFor(page, "Courses workspace", () => Boolean(document.querySelector('[data-testid="courses-workspace"]')));
	await waitFor(page, "course chapter rows", () => document.querySelectorAll('[data-testid^="workspace-chapter-"]').length > 0);
	await waitFor(page, "populated course detail", () => Boolean(document.querySelector('[data-testid="course-detail-course_preview_prob"]')));
	await waitFor(page, "chapter spine", () => Boolean(document.querySelector('[data-testid="chapter-spine"]')));
	assert.equal(await page.$('[data-testid="courses-error"]'), null, "courses view shows no error");
}

async function waitForPopulatedChat(page) {
	await waitFor(page, "answered cards", () => document.querySelectorAll('[data-testid="answered-card"]').length >= 2);
	await waitFor(page, "question dock", () => {
		const dock = document.querySelector('[data-testid="question-dock"]');
		if (!dock) return false;
		const rect = dock.getBoundingClientRect();
		return rect.width > 0 && rect.height > 0;
	});
	await waitFor(page, "answered confidence", () => Boolean(document.querySelector('[data-testid="answered-confidence"]')));
	await waitFor(page, "session evidence confident miss", () => {
		const link = document.querySelector('[data-testid="evidence-miss-link"]');
		return Boolean(link) && (link.textContent ?? "").includes("95%");
	});
	await waitFor(page, "pending quiz question and actual options", (question) => {
		const dock = document.querySelector('[data-testid="question-dock"]');
		if (!dock || !(dock.textContent ?? "").replace(/\s+/g, " ").includes(question)) return false;
		return dock.querySelectorAll('[data-question-options] button[role="radio"]').length >= 2;
	}, PENDING_QUIZ_TEXT);
}

async function waitForPopulatedGraph(page) {
	await waitFor(page, "graph not busy", () => !document.querySelector('[aria-busy="true"]'));
	await waitFor(page, "graph canvas", () => {
		const canvas = document.querySelector("canvas");
		return Boolean(canvas) && canvas.width > 0 && canvas.height > 0;
	});
	await waitFor(page, "chain table button", () => Boolean(document.querySelector('[data-testid="open-chain-table"]')));
	await waitFor(page, "node search input", () => Boolean(document.querySelector('input[aria-label="Search nodes"]')));
}

async function locateCenter(page, selector) {
	const missing = await page.evaluate((sel) => {
		const el = document.querySelector(sel);
		if (!el) return true;
		const rect = el.getBoundingClientRect();
		const fullyVisible = rect.width > 0 && rect.height > 0
			&& rect.left >= 0 && rect.top >= 0
			&& rect.right <= innerWidth && rect.bottom <= innerHeight;
		if (!fullyVisible) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
		return false;
	}, selector);
	if (missing) return { ok: false, selector, reason: "element not found" };
	await delay(80);
	return page.evaluate((sel) => {
		const describe = (el) => {
			if (!el) return "none";
			const testid = el.getAttribute("data-testid");
			const label = el.getAttribute("aria-label");
			const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
			return `<${el.tagName.toLowerCase()}${testid ? ` data-testid="${testid}"` : ""}${label ? ` aria-label="${label}"` : ""}>${text}`;
		};
		const el = document.querySelector(sel);
		if (!el) return { ok: false, selector: sel, reason: "element disappeared" };
		const style = getComputedStyle(el);
		if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
			return { ok: false, selector: sel, reason: "element not rendered", target: describe(el) };
		}
		const rect = el.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) {
			return { ok: false, selector: sel, reason: "zero-size element", target: describe(el) };
		}
		const x = rect.left + rect.width / 2;
		const y = rect.top + rect.height / 2;
		const roundedRect = {
			left: Math.round(rect.left * 10) / 10,
			top: Math.round(rect.top * 10) / 10,
			right: Math.round(rect.right * 10) / 10,
			bottom: Math.round(rect.bottom * 10) / 10,
			width: Math.round(rect.width * 10) / 10,
			height: Math.round(rect.height * 10) / 10,
		};
		if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) {
			return {
				ok: false,
				selector: sel,
				x: Math.round(x * 10) / 10,
				y: Math.round(y * 10) / 10,
				rect: roundedRect,
				reason: `center outside viewport (${innerWidth}x${innerHeight})`,
				target: describe(el),
			};
		}
		const hit = document.elementFromPoint(x, y);
		const hitInside = Boolean(hit && (hit === el || el.contains(hit)));
		return {
			ok: hitInside,
			selector: sel,
			x: Math.round(x * 10) / 10,
			y: Math.round(y * 10) / 10,
			rect: roundedRect,
			target: describe(el),
			hit: describe(hit),
			reason: hitInside ? undefined : "center point is occluded by another element",
		};
	}, selector);
}

function hitFailure(label, hit) {
	const where = Number.isFinite(hit.x) && Number.isFinite(hit.y) ? ` at (${hit.x}, ${hit.y})` : "";
	return `${label}: ${hit.reason ?? "center hit failed"}${where}; hit ${hit.hit ?? "none"} (target ${hit.target ?? hit.selector})`;
}

async function clickReal(page, selector, label) {
	const hit = await locateCenter(page, selector);
	if (!hit.ok) throw new Error(hitFailure(label, hit));
	await page.mouse.click(hit.x, hit.y);
	return hit;
}

async function runInteraction({ name, page, instrument, viewport, outDir, results, failures, fn }) {
	const captureName = `interact-${name}-${viewport.slug}`;
	const file = path.join(outDir, `${captureName}.png`);
	instrument.activeCapture = captureName;
	let actionError = null;
	let metrics = null;
	try {
		await fn();
	} catch (error) {
		actionError = error instanceof Error ? error.message : String(error);
	}
	try {
		metrics = await measurePage(page);
	} catch (error) {
		if (!actionError) actionError = `measure failed: ${error instanceof Error ? error.message : error}`;
	}
	try {
		await page.screenshot({ path: file, type: "png" });
	} catch (error) {
		if (!actionError) actionError = `screenshot failed: ${error instanceof Error ? error.message : error}`;
	}
	const errors = {
		pageErrors: instrument.pageErrors.filter((entry) => entry.capture === captureName).map((entry) => entry.message),
		consoleErrors: instrument.consoleErrors.filter((entry) => entry.capture === captureName).map((entry) => entry.message),
		failedResponses: instrument.failedResponses.filter((entry) => entry.capture === captureName),
		blockedRequests: instrument.blockedRequests.filter((entry) => entry.capture === captureName),
		forbiddenWrites: instrument.forbiddenWrites.filter((entry) => entry.capture === captureName),
	};
	const problems = [];
	if (actionError) problems.push(actionError);
	if (!fs.existsSync(file) || fs.statSync(file).size === 0) problems.push("screenshot file missing or empty");
	if (metrics?.horizontalOverflow) problems.push(`horizontal overflow: scrollWidth ${metrics.scrollWidth} > viewport ${metrics.innerWidth}`);
	if (errors.pageErrors.length) problems.push(`page errors: ${errors.pageErrors.join(" | ")}`);
	if (errors.consoleErrors.length) problems.push(`console errors: ${errors.consoleErrors.join(" | ")}`);
	if (errors.failedResponses.length) problems.push(`failed HTTP responses: ${errors.failedResponses.map((entry) => `${entry.status} ${entry.url}`).join(" | ")}`);
	if (errors.blockedRequests.length) problems.push(`blocked external requests: ${errors.blockedRequests.map((entry) => entry.url).join(" | ")}`);
	if (errors.forbiddenWrites.length) problems.push(`blocked non-GET requests: ${errors.forbiddenWrites.map((entry) => `${entry.method} ${entry.url}`).join(" | ")}`);
	const record = {
		fixture: "populated",
		interaction: name,
		viewport: { width: viewport.width, height: viewport.height },
		file,
		ok: problems.length === 0,
		failures: problems,
		errors,
		metrics,
	};
	results.interactions.push(record);
	if (problems.length > 0) {
		failures.push({ interaction: captureName, failures: problems });
		console.error(`✗ ${captureName} -> ${path.relative(outDir, file)}`);
		for (const problem of problems) console.error(`  - ${problem}`);
	} else {
		console.log(`✓ ${captureName} -> ${path.relative(outDir, file)}  (${viewport.width}x${viewport.height}, errors=0)`);
	}
	instrument.activeCapture = null;
}

async function runInteractions({ page, origin, instrument, outDir, results, failures }) {
	for (const viewport of VIEWPORTS) {
		await page.setViewport({ width: viewport.width, height: viewport.height, deviceScaleFactor: 1 });
		const check = (name, fn) => runInteraction({ name, page, instrument, viewport, outDir, results, failures, fn });

		await check("today-return-question", async () => {
			await openRoute(page, origin, "/", waitForPopulatedToday);
			const info = await page.evaluate(() => {
				const card = document.querySelector('[data-testid="today-continue-card"]');
				const link = document.querySelector('[data-testid="today-continue-return"]');
				return {
					cardText: (card?.textContent ?? "").replace(/\s+/g, " ").trim(),
					href: link?.getAttribute("href"),
					label: (link?.textContent ?? "").trim(),
				};
			});
			assert.match(info.cardText, /Conditional probability and independence/);
			assert.match(info.cardText, /Unanswered check waiting/);
			assert.equal(info.href, `/chat/${PREVIEW_CHAT_ID}`);
			assert.match(info.label, /Return to question/);
			await clickReal(page, '[data-testid="today-continue-return"]', "Today Return to question");
			await waitFor(page, "pending quiz with actual options", (question, chatId) => {
				if (location.pathname !== `/chat/${chatId}`) return false;
				const dock = document.querySelector('[data-testid="question-dock"]');
				if (!dock || !(dock.textContent ?? "").replace(/\s+/g, " ").includes(question)) return false;
				const labels = [...dock.querySelectorAll('[data-question-options] button[role="radio"]')]
					.map((button) => (button.textContent ?? "").replace(/\s+/g, " ").trim());
				return labels.length >= 2
					&& labels.some((label) => label.includes("P(A) P(B)"))
					&& labels.some((label) => label.includes("P(A) + P(B)"));
			}, PENDING_QUIZ_TEXT, PREVIEW_CHAT_ID);
			await settlePage(page);
		});

		await check("today-open-chapter", async () => {
			const openAndVerify = async (selector, chapterId, title) => {
				await openRoute(page, origin, "/", waitForPopulatedToday);
				const link = await page.$eval(selector, (el) => ({
					href: el.getAttribute("href"),
					label: (el.textContent ?? "").replace(/\s+/g, " ").trim(),
				}));
				assert.equal(link.href, `/courses?course=${PREVIEW_COURSE_ID}&chapter=${chapterId}`);
				assert.match(link.label, /Open chapter/);
				await clickReal(page, selector, "Today Open chapter");
				await waitFor(page, `located chapter ${chapterId}`, (cid, courseId) => {
					if (location.pathname !== "/courses") return false;
					const params = new URLSearchParams(location.search);
					if (params.get("course") !== courseId || params.get("chapter") !== cid) return false;
					const row = document.querySelector(`[data-testid="workspace-chapter-${cid}"]`);
					return Boolean(row) && row.getAttribute("data-located") === "true";
				}, chapterId, PREVIEW_COURSE_ID);
				await settlePage(page);
				const state = await page.evaluate((cid) => {
					const row = document.querySelector(`[data-testid="workspace-chapter-${cid}"]`);
					const rect = row?.getBoundingClientRect();
					const switcher = document.querySelector('[data-testid="courses-course-switcher"]');
					return {
						selectedCourse: switcher instanceof HTMLSelectElement ? switcher.value : null,
						located: row?.getAttribute("data-located") ?? null,
						text: (row?.textContent ?? "").replace(/\s+/g, " ").trim(),
						notFound: Boolean(document.querySelector('[data-testid="course-chapter-not-found"]')),
						inViewport: rect
							? rect.top >= -1 && rect.bottom <= innerHeight + 1 && rect.left >= 0 && rect.right <= innerWidth + 1
							: false,
					};
				}, chapterId);
				assert.equal(state.selectedCourse, PREVIEW_COURSE_ID, "intended course selected");
				assert.equal(state.located, "true", "target chapter row marked located");
				assert.equal(state.notFound, false, "no chapter-not-found alert");
				assert.ok(state.text.includes(title), `target chapter row names ${title}: ${state.text.slice(0, 160)}`);
				assert.ok(state.inViewport, `target chapter row ${chapterId} is visible in viewport`);
			};
			await openAndVerify('[data-testid="today-continue-chapter"]', PREVIEW_OPEN_CHAPTER_ID, "Conditional Probability");
			await openAndVerify('[data-testid="today-queue-chapter-hero"]', PREVIEW_HERO_CHAPTER_ID, "Markov Chains");
		});

		await check("today-key-controls", async () => {
			await openRoute(page, origin, "/", waitForPopulatedToday);
			for (const [label, selector] of [
				["Return to question", '[data-testid="today-continue-return"]'],
				["Open chapter", '[data-testid="today-continue-chapter"]'],
				["Start session", '[data-testid="today-queue-start-hero"]'],
				["Energy low", '[data-testid="energy-low"]'],
			]) {
				const hit = await locateCenter(page, selector);
				if (!hit.ok) throw new Error(hitFailure(`Today ${label}`, hit));
			}
			const energyResponse = page.waitForResponse((response) => {
				try {
					const url = new URL(response.url());
					return url.origin === origin
						&& url.pathname === "/api/queue"
						&& url.searchParams.get("energyLevel") === "low"
						&& response.request().method() === "GET"
						&& response.status() === 200;
				} catch {
					return false;
				}
			}, { timeout: 20_000 });
			await clickReal(page, '[data-testid="energy-low"]', "Today Energy low");
			assert.ok(await energyResponse, "Energy low click should refresh the queue with a GET");
			await waitFor(page, "energy low pressed", () => document.querySelector('[data-testid="energy-low"]')?.getAttribute("aria-pressed") === "true");
			await settlePage(page, 200);
		});

		await check("chat-evidence-jump", async () => {
			await openRoute(page, origin, `/chat/${PREVIEW_CHAT_ID}`, waitForPopulatedChat);
			const before = await page.evaluate(() => [...document.querySelectorAll('[data-testid="answered-card"]')]
				.map((card) => card.getAttribute("data-evidence-active")));
			assert.equal(before.length >= 2, true, "two answered cards present");
			assert.equal(before.filter((value) => value === "true").length, 0, "no card highlighted before the evidence jump");
			await clickReal(page, '[data-testid="evidence-miss-link"]', "Session evidence confident miss link");
			await waitFor(page, "exact previous answered card focused and highlighted", (question) => {
				const cards = [...document.querySelectorAll('[data-testid="answered-card"]')];
				const target = cards.find((card) => (card.textContent ?? "").replace(/\s+/g, " ").includes(question));
				if (!target) return false;
				const activeCards = cards.filter((card) => card.getAttribute("data-evidence-active") === "true");
				return activeCards.length === 1 && activeCards[0] === target && document.activeElement === target;
			}, CONFIDENT_MISS_TEXT);
			await settlePage(page, 250);
			const evidence = await page.evaluate((question) => {
				const describe = (el) => {
					if (!el) return "none";
					const testid = el.getAttribute("data-testid");
					const label = el.getAttribute("aria-label");
					return `<${el.tagName.toLowerCase()}${testid ? ` data-testid="${testid}"` : ""}${label ? ` aria-label="${label}"` : ""}>${(el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60)}`;
				};
				const cards = [...document.querySelectorAll('[data-testid="answered-card"]')];
				const target = cards.find((card) => (card.textContent ?? "").replace(/\s+/g, " ").includes(question));
				const other = cards.find((card) => card !== target);
				if (!target) return null;
				const rect = target.getBoundingClientRect();
				const centerX = rect.left + rect.width / 2;
				const centerY = rect.top + rect.height / 2;
				const centerHit = document.elementFromPoint(centerX, centerY);
				const centerVisible = Boolean(centerHit && (centerHit === target || target.contains(centerHit)));
				const style = getComputedStyle(target);
				const otherStyle = other ? getComputedStyle(other) : null;
				return {
					evidenceActive: target.getAttribute("data-evidence-active"),
					focused: document.activeElement === target,
					inViewport: rect.top >= -1 && rect.bottom <= innerHeight + 1 && rect.left >= 0 && rect.right <= innerWidth + 1,
					centerVisible,
					centerHit: describe(centerHit),
					rect: {
						top: Math.round(rect.top),
						bottom: Math.round(rect.bottom),
						left: Math.round(rect.left),
						right: Math.round(rect.right),
						innerHeight,
					},
					borderColor: style.borderColor,
					otherBorderColor: otherStyle?.borderColor ?? null,
					boxShadow: style.boxShadow,
				};
			}, CONFIDENT_MISS_TEXT);
			assert.ok(evidence, "confident miss card remains present");
			assert.equal(evidence.evidenceActive, "true", "target card is the active evidence card");
			assert.equal(evidence.focused, true, "target card owns focus");
			assert.ok(evidence.inViewport, `target card fully in viewport: ${JSON.stringify(evidence.rect)}`);
			assert.ok(evidence.centerVisible, `target card center is visibly unobstructed: center hit ${evidence.centerHit}, rect ${JSON.stringify(evidence.rect)}`);
			assert.ok(
				evidence.boxShadow !== "none" || evidence.borderColor !== evidence.otherBorderColor,
				`target card has a visible highlight (border ${evidence.borderColor}, other ${evidence.otherBorderColor}, shadow ${evidence.boxShadow})`,
			);
		});

		await check("chat-key-controls", async () => {
			await openRoute(page, origin, `/chat/${PREVIEW_CHAT_ID}`, waitForPopulatedChat);
			const optionSelector = '[data-testid="question-dock"] [data-question-options] button[role="radio"]';
			const optionHit = await locateCenter(page, optionSelector);
			if (!optionHit.ok) throw new Error(hitFailure("pending question option", optionHit));
			assert.equal(await page.$eval(optionSelector, (el) => el.getAttribute("aria-checked")), "false");
			await page.mouse.click(optionHit.x, optionHit.y);
			await waitFor(page, "pending option selected", (sel) => document.querySelector(sel)?.getAttribute("aria-checked") === "true", optionSelector);
			await delay(200);
			const editorSelector = '[data-testid="thinking-field"] [contenteditable="true"]';
			const editorHit = await locateCenter(page, editorSelector);
			if (!editorHit.ok) throw new Error(hitFailure("thinking field", editorHit));
			await page.mouse.click(editorHit.x, editorHit.y);
			await page.keyboard.type("synthetic reasoning");
			await waitFor(page, "thinking field accepted typed input", (sel) => (document.querySelector(sel)?.textContent ?? "").includes("synthetic reasoning"), editorSelector);
			await clickReal(page, '[data-testid="session-overflow-trigger"]', "session overflow trigger");
			await waitFor(page, "session controls menu open", () => Boolean(document.querySelector('[data-testid="session-toolbar-menu"]')));
			await page.keyboard.press("Escape");
			await waitFor(page, "session controls menu closed", () => !document.querySelector('[data-testid="session-toolbar-menu"]'));
			await settlePage(page, 200);
		});

		await check("courses-spine-filter", async () => {
			await openRoute(page, origin, "/courses", waitForPopulatedCourses);
			const layout = await page.$eval('[data-testid="courses-workspace"]', (el) => el.getAttribute("data-layout"));
			if (viewport.width === 1024) assert.equal(layout, "narrow", "1024px courses uses narrow layout");
			else assert.equal(layout, "wide", "1440px courses uses wide layout");
			assert.equal(await page.$eval('[data-testid="courses-course-switcher"]', (el) => el.value), PREVIEW_COURSE_ID);

			await clickReal(page, '[data-testid="chapter-spine-ch_preview_prob_012"]', "chapter spine tick 12");
			await waitFor(page, "chapter 12 located", () => {
				const row = document.querySelector('[data-testid="workspace-chapter-ch_preview_prob_012"]');
				return Boolean(row) && row.getAttribute("data-located") === "true";
			});
			await settlePage(page, 200);
			const spineState = await page.evaluate(() => {
				const row = document.querySelector('[data-testid="workspace-chapter-ch_preview_prob_012"]');
				const rect = row?.getBoundingClientRect();
				const previous = document.querySelector('[data-testid="workspace-chapter-ch_preview_prob_003"]');
				return {
					text: (row?.textContent ?? "").replace(/\s+/g, " ").trim(),
					located: row?.getAttribute("data-located") ?? null,
					previousLocated: previous?.getAttribute("data-located") ?? null,
					inViewport: rect ? rect.top >= -1 && rect.bottom <= innerHeight + 1 : false,
				};
			});
			assert.ok(spineState.text.includes("Limit Theorems"), `spine jumped to chapter 12: ${spineState.text.slice(0, 120)}`);
			assert.equal(spineState.located, "true");
			assert.notEqual(spineState.previousLocated, "true", "only the jumped-to row is marked located");
			assert.ok(spineState.inViewport, "spine target row is visible in viewport");

			const waitFilter = async (description, predicate) => {
				try {
					await waitFor(page, description, predicate);
				} catch (error) {
					const state = await page.evaluate(() => ({
						pressed: [...document.querySelectorAll('[data-testid^="course-filter-"]')]
							.map((button) => `${button.getAttribute("data-testid")}=${button.getAttribute("aria-pressed")}`),
						rows: [...document.querySelectorAll('li[data-testid^="workspace-chapter-ch_"]')]
							.map((row) => row.getAttribute("data-testid")),
					}));
					throw new Error(`${error instanceof Error ? error.message : error}; state ${JSON.stringify(state)}`);
				}
			};
			await clickReal(page, '[data-testid="course-filter-overdue"]', "overdue filter");
			await waitFilter("overdue filter applied", () => {
				const button = document.querySelector('[data-testid="course-filter-overdue"]');
				const rows = [...document.querySelectorAll('li[data-testid^="workspace-chapter-ch_"]')]
					.map((row) => row.getAttribute("data-testid"));
				return button?.getAttribute("aria-pressed") === "true"
					&& rows.length === 1
					&& rows[0] === "workspace-chapter-ch_preview_prob_005";
			});
			await clickReal(page, '[data-testid="course-filter-covered"]', "lecture covered filter");
			await waitFilter("covered filter applied", () => {
				const button = document.querySelector('[data-testid="course-filter-covered"]');
				const rows = [...document.querySelectorAll('li[data-testid^="workspace-chapter-ch_"]')]
					.map((row) => row.getAttribute("data-testid"));
				return button?.getAttribute("aria-pressed") === "true"
					&& rows.length === 1
					&& rows[0] === "workspace-chapter-ch_preview_prob_004";
			});
			await clickReal(page, '[data-testid="course-filter-all"]', "all chapters filter");
			await waitFilter("all filter restored", () => {
				const button = document.querySelector('[data-testid="course-filter-all"]');
				const rows = [...document.querySelectorAll('li[data-testid^="workspace-chapter-ch_"]')]
					.map((row) => row.getAttribute("data-testid"));
				return button?.getAttribute("aria-pressed") === "true"
					&& rows.includes("workspace-chapter-ch_preview_prob_003")
					&& rows.includes("workspace-chapter-ch_preview_prob_005")
					&& rows.includes("workspace-chapter-ch_preview_prob_006");
			});
			await clickReal(page, '[data-testid="course-toggle-completed"]', "show completed toggle");
			await waitFilter("completed chapters revealed", () => Boolean(document.querySelector('[data-testid="workspace-chapter-ch_preview_prob_001"]'))
				&& (document.querySelector('[data-testid="course-toggle-completed"]')?.textContent ?? "").includes("Hide"));
			await settlePage(page, 200);
		});

		await check("graph-controls", async () => {
			await openRoute(page, origin, "/graph", waitForPopulatedGraph);
			await settlePage(page, 500);
			const issues = [];
			const search = await locateCenter(page, 'input[aria-label="Search nodes"]');
			if (!search.ok) issues.push(hitFailure("Graph node search", search));
			const chains = await locateCenter(page, '[data-testid="open-chain-table"]');
			if (!chains.ok) issues.push(hitFailure("Graph Chains button", chains));
			const importButton = await locateCenter(page, '[data-testid="import-notes"]');
			if (!importButton.ok) issues.push(hitFailure("Graph notes import button", importButton));
			if (search.ok) {
				const occlusion = await page.evaluate(() => {
					const input = document.querySelector('input[aria-label="Search nodes"]');
					const root = input?.parentElement;
					if (!input || !root) return { ok: false, blocked: [{ frac: 0, x: 0, hit: "search input missing" }] };
					const rect = input.getBoundingClientRect();
					const blocked = [];
					for (const fraction of [0.08, 0.25, 0.5, 0.75, 0.92]) {
						const x = rect.left + rect.width * fraction;
						const y = rect.top + rect.height / 2;
						const hit = document.elementFromPoint(x, y);
						if (!hit || !root.contains(hit)) {
							const testid = hit?.getAttribute("data-testid");
							const label = hit?.getAttribute("aria-label");
							blocked.push({
								frac: fraction,
								x: Math.round(x * 10) / 10,
								hit: `<${hit?.tagName.toLowerCase() ?? "none"}${testid ? ` data-testid="${testid}"` : ""}${label ? ` aria-label="${label}"` : ""}>${(hit?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40)}`,
							});
						}
					}
					return { ok: blocked.length === 0, blocked };
				});
				if (!occlusion.ok) {
					issues.push(`Graph node search is partially occluded (center hit passed): ${occlusion.blocked.map((point) => `${Math.round(point.frac * 100)}% at x=${point.x} hits ${point.hit}`).join(", ")}`);
				}
				await page.mouse.click(search.x, search.y);
				await waitFor(page, "node search focused", () => document.activeElement === document.querySelector('input[aria-label="Search nodes"]'));
				await page.keyboard.type("Bayes");
				await waitFor(page, "node search accepted query", () => document.querySelector('input[aria-label="Search nodes"]')?.value === "Bayes");
			}
			if (chains.ok) {
				await page.mouse.click(chains.x, chains.y);
				await waitFor(page, "chain table overlay open", () => Boolean(document.querySelector('[data-testid="chain-table-overlay"]')));
				await page.keyboard.press("Escape");
				await waitFor(page, "chain table overlay closed", () => !document.querySelector('[data-testid="chain-table-overlay"]'));
			}
			if (importButton.ok) {
				await page.mouse.click(importButton.x, importButton.y);
				await waitFor(page, "notes import menu open", () => Boolean(document.querySelector('[data-testid="notes-import-menu"]')));
				await page.keyboard.press("Escape");
				await waitFor(page, "notes import menu closed", () => !document.querySelector('[data-testid="notes-import-menu"]'));
			}
			if (issues.length > 0) throw new Error(issues.join(" | "));
			await settlePage(page, 200);
		});
	}
}

function surfaceSpecs() {
	const withPrefix = (prefix, entries) => entries.map((entry) => ({ ...entry, prefix }));
	return {
		populated: withPrefix("populated", [
			{
				key: "today",
				route: "/",
				apis: ["/api/queue"],
				async ready(page) {
					await waitForPopulatedToday(page);
				},
			},
			{
				key: "courses",
				route: "/courses",
				async ready(page) {
					await waitForPopulatedCourses(page);
				},
			},
			{
				key: "in-progress-chat",
				route: `/chat/${PREVIEW_CHAT_ID}`,
				async ready(page) {
					await waitForPopulatedChat(page);
				},
				settleMs: 600,
			},
			{
				key: "new-session",
				route: "/chat/new",
				apis: ["/api/models"],
				async ready(page) {
					await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="composer"]')));
					await page.waitForFunction(() => Boolean(document.querySelector("h1")));
				},
			},
			{
				key: "graph",
				route: "/graph",
				apis: ["/api/graph"],
				async ready(page) {
					await waitForPopulatedGraph(page);
				},
				settleMs: 900,
			},
		]),
		"empty-first-run": withPrefix("empty-first-run", [
			{
				key: "today",
				route: "/",
				apis: ["/api/queue"],
				async ready(page) {
					await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="today-queue-home"]')));
					await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="today-queue-empty"]')));
				},
			},
			{
				key: "courses",
				route: "/courses",
				async ready(page) {
					await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="courses-workspace"]')));
					await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="courses-empty-state"]')));
				},
			},
			{
				key: "new-session",
				route: "/chat/new",
				apis: ["/api/models"],
				async ready(page) {
					await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="composer"]')));
					await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="setup-cta-keys"], [data-testid="setup-cta"]')));
				},
			},
			{
				key: "graph",
				route: "/graph",
				apis: ["/api/graph"],
				async ready(page) {
					await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
					await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="open-chain-table"]')));
					await page.waitForFunction(() => !document.querySelector("canvas"));
				},
				settleMs: 500,
			},
		]),
	};
}

async function startOwnedServer({ env, logsRef }) {
	const port = await freeLoopbackPort();
	const origin = `http://127.0.0.1:${port}`;
	const server = spawn(
		process.execPath,
		["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)],
		{ cwd: root, env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
	);
	const capture = (chunk) => {
		logsRef.value = (logsRef.value + String(chunk)).slice(-28000);
	};
	server.stdout?.on("data", capture);
	server.stderr?.on("data", capture);
	const deadline = Date.now() + 60_000;
	try {
		for (;;) {
			if (server.exitCode !== null) {
				throw new Error(`Owned Next server exited with ${server.exitCode}:\n${logsRef.value.slice(-4000)}`);
			}
			if (/Ready in|started server|Local:\s+http:\/\//i.test(logsRef.value)) {
				try {
					const response = await fetch(`${origin}/`, { signal: AbortSignal.timeout(5000) });
					await response.arrayBuffer();
					if (response.ok) break;
				} catch {
					/* retry until the listener is ready */
				}
			}
			if (Date.now() > deadline) {
				throw new Error(`Owned Next server did not become ready:\n${logsRef.value.slice(-4000)}`);
			}
			await delay(150);
		}
		return { server, port, origin };
	} catch (error) {
		try { await stopOwnedSmokeServer(server); } catch { /* best-effort cleanup of this owned process group */ }
		throw error;
	}
}

async function launchBrowser({ chromePath, env, browserProfile }) {
	return puppeteer.launch({
		executablePath: chromePath,
		headless: true,
		pipe: true,
		userDataDir: browserProfile,
		env,
		args: [
			"--no-sandbox",
			"--disable-dev-shm-usage",
			"--disable-background-networking",
			"--disable-component-update",
			"--disable-sync",
			"--no-first-run",
			"--disable-default-apps",
			"--disable-features=Translate,OptimizationHints",
			"--force-color-profile=srgb",
		],
	});
}

async function instrumentPage(page, origin) {
	const state = {
		activeCapture: null,
		pageErrors: [],
		consoleErrors: [],
		failedResponses: [],
		blockedRequests: [],
		forbiddenWrites: [],
	};
	page.setDefaultTimeout(30_000);
	page.on("pageerror", (error) => {
		state.pageErrors.push({ capture: state.activeCapture, message: error instanceof Error ? error.message : String(error) });
	});
	page.on("console", (message) => {
		if (message.type() === "error") {
			state.consoleErrors.push({ capture: state.activeCapture, message: message.text() });
		}
	});
	page.on("response", (response) => {
		if (response.status() >= 400) {
			state.failedResponses.push({ capture: state.activeCapture, status: response.status(), url: response.url() });
		}
	});
	await page.setRequestInterception(true);
	page.on("request", async (request) => {
		try {
			const url = request.url();
			if (/^(data|blob|about):/.test(url)) {
				await request.continue();
				return;
			}
			let parsed;
			try {
				parsed = new URL(url);
			} catch {
				state.blockedRequests.push({ capture: state.activeCapture, url });
				await request.abort();
				return;
			}
			if (parsed.origin !== origin) {
				state.blockedRequests.push({ capture: state.activeCapture, url });
				await request.abort();
				return;
			}
			const method = request.method().toUpperCase();
			if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
				state.forbiddenWrites.push({ capture: state.activeCapture, method, url });
				await request.abort();
				return;
			}
			await request.continue();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!/Target closed|Session closed|Invalid InterceptionId|already handled|Request is already handled/i.test(message)) {
				state.consoleErrors.push({ capture: state.activeCapture, message: `request interception: ${message}` });
			}
		}
	});
	return state;
}

async function measurePage(page) {
	return page.evaluate(() => {
		const doc = document.documentElement;
		const body = document.body;
		const visibleText = (body?.innerText ?? "").replace(/\s+/g, " ").trim();
		const overflowElements = [];
		const viewportWidth = window.innerWidth;
		for (const element of document.querySelectorAll("body *")) {
			const style = getComputedStyle(element);
			if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) continue;
			const rect = element.getBoundingClientRect();
			if (rect.width <= 0 || rect.height <= 0) continue;
			if (rect.right > viewportWidth + 1.5 || rect.left < -1.5) {
				overflowElements.push({
					tag: element.tagName.toLowerCase(),
					testid: element.getAttribute("data-testid") ?? undefined,
					left: Math.round(rect.left * 10) / 10,
					right: Math.round(rect.right * 10) / 10,
					width: Math.round(rect.width * 10) / 10,
				});
				if (overflowElements.length >= 8) break;
			}
		}
		return {
			url: location.href,
			title: document.title,
			innerWidth: viewportWidth,
			innerHeight: window.innerHeight,
			scrollWidth: doc.scrollWidth,
			scrollHeight: doc.scrollHeight,
			horizontalOverflow: doc.scrollWidth > viewportWidth + 1,
			bodyTextChars: visibleText.length,
			bodyTextSample: visibleText.slice(0, 220),
			canvasCount: document.querySelectorAll("canvas").length,
			interactiveCount: document.querySelectorAll('button, a[href], input, textarea, [contenteditable="true"], [role="button"]').length,
			testids: [...new Set([...document.querySelectorAll("[data-testid]")].map((el) => el.getAttribute("data-testid")))].slice(0, 30),
			overflowElements,
		};
	});
}

async function captureFixture({ fixtureName, outDir, chromePath, specs, results, failures, interact }) {
	const tempRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "dtudy-preview-"));
	const home = makeDirs(tempRoot, "home");
	const tmp = makeDirs(tempRoot, "tmp");
	const xdgData = makeDirs(tempRoot, "xdg-data");
	const xdgConfig = makeDirs(tempRoot, "xdg-config");
	const xdgCache = makeDirs(tempRoot, "xdg-cache");
	const xdgRuntime = path.join(tempRoot, "xdg-runtime");
	fs.mkdirSync(xdgRuntime, { recursive: true, mode: 0o700 });
	fs.chmodSync(xdgRuntime, 0o700);
	const dataDir = path.join(tempRoot, "data");
	const authFile = path.join(tempRoot, "auth.json");
	const browserProfile = path.join(tempRoot, "browser");
	const fixtureMeta = fixtureName === "populated"
		? writePopulatedFixture({ dataDir, authFile })
		: writeEmptyFixture({ dataDir, authFile });
	const env = cleanEnv({ home, tmp, xdgData, xdgConfig, xdgCache, xdgRuntime, dataDir, authFile });
	const logsRef = { value: "" };
	let server;
	let browser;
	let exitedCleanly = false;
	try {
		const started = await startOwnedServer({ env, logsRef });
		server = started.server;
		const { origin, port } = started;
		console.log(`\n[${fixtureName}] owned next start at ${origin} (temp data: ${dataDir})`);
		try {
			const verified = await verifyFixtureViaApi(origin, fixtureName);
			results.fixtures.push(verified);
			console.log(`[${fixtureName}] fixture verified: ${JSON.stringify(verified)}`);
		} catch (error) {
			failures.push({ fixture: fixtureName, stage: "fixture-api", message: error instanceof Error ? error.message : String(error) });
			console.error(`✗ [${fixtureName}] fixture API check failed: ${error instanceof Error ? error.message : error}`);
		}
		browser = await launchBrowser({ chromePath, env, browserProfile });
		const page = await browser.newPage();
		const instrument = await instrumentPage(page, origin);
		for (const viewport of VIEWPORTS) {
			await page.setViewport({ width: viewport.width, height: viewport.height, deviceScaleFactor: 1 });
			for (const spec of specs) {
				const shotName = `${spec.prefix}-${spec.key}-${viewport.slug}`;
				const file = path.join(outDir, `${shotName}.png`);
				const apiWaits = (spec.apis ?? []).map((apiPath) =>
					page.waitForResponse((response) => {
						try {
							const url = new URL(response.url());
							return url.origin === origin && url.pathname === apiPath && response.request().method() === "GET" && response.status() === 200;
						} catch {
							return false;
						}
					}, { timeout: 20_000 }).catch((error) => ({ waitError: `GET ${apiPath}: ${error instanceof Error ? error.message : error}` })));
				instrument.activeCapture = shotName;
				let captureError = null;
				let metrics = null;
				try {
					await page.goto(`${origin}${spec.route}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
					for (const response of await Promise.all(apiWaits)) {
						if (response && response.waitError) throw new Error(response.waitError);
					}
					await spec.ready(page);
					await page.evaluate(async () => {
						await document.fonts.ready;
						await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
					});
					await delay(spec.settleMs ?? 350);
				} catch (error) {
					captureError = error instanceof Error ? error.message : String(error);
				}
				try {
					metrics = await measurePage(page);
				} catch (error) {
					if (!captureError) captureError = `measure failed: ${error instanceof Error ? error.message : error}`;
				}
				try {
					await page.screenshot({ path: file, type: "png" });
				} catch (error) {
					if (!captureError) captureError = `screenshot failed: ${error instanceof Error ? error.message : error}`;
				}
				const errors = {
					pageErrors: instrument.pageErrors.filter((entry) => entry.capture === shotName).map((entry) => entry.message),
					consoleErrors: instrument.consoleErrors.filter((entry) => entry.capture === shotName).map((entry) => entry.message),
					failedResponses: instrument.failedResponses.filter((entry) => entry.capture === shotName),
					blockedRequests: instrument.blockedRequests.filter((entry) => entry.capture === shotName),
					forbiddenWrites: instrument.forbiddenWrites.filter((entry) => entry.capture === shotName),
				};
				const shotFailures = [];
				if (captureError) shotFailures.push(`route readiness: ${captureError}`);
				if (!fs.existsSync(file) || fs.statSync(file).size === 0) shotFailures.push("screenshot file missing or empty");
				if (metrics) {
					if (metrics.horizontalOverflow) shotFailures.push(`horizontal overflow: scrollWidth ${metrics.scrollWidth} > viewport ${metrics.innerWidth}`);
					if (metrics.bodyTextChars < 40) shotFailures.push(`blank or near-empty page: ${metrics.bodyTextChars} text chars`);
					if (errors.pageErrors.length) shotFailures.push(`page errors: ${errors.pageErrors.join(" | ")}`);
					if (errors.consoleErrors.length) shotFailures.push(`console errors: ${errors.consoleErrors.join(" | ")}`);
					if (errors.failedResponses.length) shotFailures.push(`failed HTTP responses: ${errors.failedResponses.map((entry) => `${entry.status} ${entry.url}`).join(" | ")}`);
					if (errors.blockedRequests.length) shotFailures.push(`blocked external requests: ${errors.blockedRequests.map((entry) => entry.url).join(" | ")}`);
					if (errors.forbiddenWrites.length) shotFailures.push(`blocked non-GET requests: ${errors.forbiddenWrites.map((entry) => `${entry.method} ${entry.url}`).join(" | ")}`);
				}
				const record = {
					fixture: fixtureName,
					surface: spec.key,
					viewport: { width: viewport.width, height: viewport.height },
					route: spec.route,
					file,
					ok: shotFailures.length === 0,
					failures: shotFailures,
					errors,
					metrics,
				};
				results.captures.push(record);
				if (shotFailures.length > 0) {
					failures.push({ shot: shotName, failures: shotFailures });
					console.error(`✗ ${shotName} -> ${path.relative(outDir, file)}`);
					for (const failure of shotFailures) console.error(`  - ${failure}`);
					if (metrics?.overflowElements?.length) {
						console.error(`  overflow elements: ${JSON.stringify(metrics.overflowElements)}`);
					}
				} else {
					console.log(
						`✓ ${shotName} -> ${path.relative(outDir, file)}  ` +
						`(${metrics.innerWidth}x${metrics.innerHeight}, scrollWidth=${metrics.scrollWidth}, text=${metrics.bodyTextChars}ch, errors=0)`,
					);
				}
			}
		}
		if (interact && fixtureName === "populated") {
			await runInteractions({ page, origin, instrument, outDir, results, failures });
		}
		await browser.close();
		browser = null;
		await stopOwnedSmokeServer(server);
		exitedCleanly = true;
		server = null;
		console.log(`[${fixtureName}] fixture complete; owned server stopped.`);
	} catch (error) {
		failures.push({ fixture: fixtureName, stage: "fixture-run", message: error instanceof Error ? error.message : String(error) });
		console.error(`✗ [${fixtureName}] failed: ${error instanceof Error ? error.message : error}`);
		if (logsRef.value) console.error(`--- last server log ---\n${logsRef.value.slice(-4000)}`);
	} finally {
		if (browser) {
			try { await browser.close(); } catch (error) { console.error(`browser cleanup: ${error instanceof Error ? error.message : error}`); }
		}
		if (server) {
			try { await stopOwnedSmokeServer(server); } catch (error) {
				failures.push({ fixture: fixtureName, stage: "server-cleanup", message: error instanceof Error ? error.message : String(error) });
				console.error(`server cleanup: ${error instanceof Error ? error.message : error}`);
			}
		}
		if (exitedCleanly || server === null) {
			try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
		}
	}
	return fixtureMeta;
}

async function main() {
	let options;
	try {
		options = parseArgs(process.argv.slice(2));
	} catch (error) {
		console.error(`${error instanceof Error ? error.message : error}\n\n${usage()}`);
		process.exit(2);
	}
	const { outDir, chromePath, interact } = options;
	if (process.platform === "win32") {
		console.error("This harness requires POSIX owned process groups and cannot run on Windows.");
		process.exit(2);
	}
	if (!fs.existsSync(path.join(root, ".next", "BUILD_ID"))) {
		console.error("No compiled .next build found. Run `npm run build` separately; this harness only reuses an existing build.");
		process.exit(2);
	}
	if (!fs.existsSync(chromePath)) {
		console.error(`Chromium executable not found at ${chromePath}. Pass --chrome <path> or set CHROME_PATH.`);
		process.exit(2);
	}
	fs.mkdirSync(outDir, { recursive: true });
	const specs = surfaceSpecs();
	const results = { outDir, startedAt: new Date().toISOString(), fixtures: [], captures: [], interactions: [] };
	const failures = [];
	await captureFixture({
		fixtureName: "populated",
		outDir,
		chromePath,
		specs: specs.populated,
		results,
		failures,
		interact,
	});
	await captureFixture({
		fixtureName: "empty-first-run",
		outDir,
		chromePath,
		specs: specs["empty-first-run"],
		results,
		failures,
		interact: false,
	});
	results.finishedAt = new Date().toISOString();
	results.failures = failures;
	console.log("\n=== preview summary ===");
	console.log(`out: ${outDir}`);
	console.log(`fixtures: ${results.fixtures.length}, screenshots: ${results.captures.length}, interactions: ${results.interactions.length}, failures: ${failures.length}`);
	for (const fixture of results.fixtures) {
		console.log(`fixture ${fixture.fixture}: ${JSON.stringify(fixture)}`);
	}
	const allRecords = [...results.captures, ...results.interactions];
	const allBlocked = allRecords.flatMap((record) => record.errors.blockedRequests ?? []);
	const allForbidden = allRecords.flatMap((record) => record.errors.forbiddenWrites ?? []);
	console.log(`blocked external requests: ${allBlocked.length}; blocked non-GET requests: ${allForbidden.length}`);
	if (failures.length > 0) {
		console.error(`\n${failures.length} check(s) failed. Screenshots were still written to ${outDir}.`);
		process.exitCode = 1;
	} else {
		console.log("All overflow/error/fixture checks passed.");
	}
}

await main();
