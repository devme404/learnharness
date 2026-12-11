#!/usr/bin/env node
/**
 * Screenshot regression baseline (frontend-redesign P1, plan §4.6).
 *
 * Captures every core route at 1440×900 under the redesign's default themes
 * (Warm Paper, Warm Charcoal) plus Catppuccin Mocha, using the repository's
 * puppeteer-core and a system Chromium. Themes are INJECTED as the theme's
 * CSS variables on <html> after load — the script never writes the user's
 * settings record, so it is safe beside a live development profile.
 *
 * Usage (needs `npm run dev` running):
 *   npx tsx scripts/ui-snapshots.mjs
 *   npx tsx scripts/ui-snapshots.mjs --base-url http://localhost:3010 \
 *     --out .ui-snapshots --themes warm-paper,warm-charcoal
 *
 * Output: <out>/<theme>/<route>.png. Compare by eye or with `pixelmatch`
 * in a follow-up; the plan's acceptance is human review per phase.
 */
import fs from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { BUILTIN_THEMES, themeVars } from "../src/core/themes.ts";

const ROUTES = [
	{ name: "today", path: "/" },
	{ name: "courses", path: "/courses" },
	{ name: "graph", path: "/graph" },
	{ name: "drills", path: "/drills" },
	{ name: "code", path: "/code" },
	{ name: "new-session", path: "/chat/new" },
];
const DEFAULT_THEMES = ["warm-paper", "warm-charcoal", "catppuccin-mocha"];
const CHROME_CANDIDATES = [
	process.env.CHROME_PATH,
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
	"/usr/bin/google-chrome",
	"/usr/bin/google-chrome-stable",
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);

function arg(name, fallback) {
	const index = process.argv.indexOf(`--${name}`);
	const value = index >= 0 ? process.argv[index + 1] : undefined;
	return value && !value.startsWith("--") ? value : fallback;
}

const baseUrl = arg("base-url", "http://localhost:3000");
const outDir = path.resolve(arg("out", ".ui-snapshots"));
const themeIds = arg("themes", DEFAULT_THEMES.join(",")).split(",").filter(Boolean);
const onlyRoutes = arg("routes", "")
	.split(",")
	.filter(Boolean);

const executablePath = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!executablePath) {
	console.error("No Chromium/Chrome found. Set CHROME_PATH to an executable path.");
	process.exit(2);
}
for (const id of themeIds) {
	if (!BUILTIN_THEMES.some((theme) => theme.id === id)) {
		console.error(`Unknown theme id "${id}". Available: ${BUILTIN_THEMES.map((t) => t.id).join(", ")}`);
		process.exit(2);
	}
}

const routes = ROUTES.filter((route) => onlyRoutes.length === 0 || onlyRoutes.includes(route.name));
const browser = await puppeteer.launch({
	executablePath,
	headless: "new",
	args: ["--no-sandbox", "--disable-dev-shm-usage", "--force-color-profile=srgb"],
});
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });

const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error)));
page.on("console", (message) => {
	if (message.type() === "error" && !/status of 404|Failed to load resource/.test(message.text())) {
		pageErrors.push(message.text());
	}
});

let shots = 0;
let failed = false;
for (const themeId of themeIds) {
	const theme = BUILTIN_THEMES.find((candidate) => candidate.id === themeId);
	const vars = themeVars(theme.colors, theme.mode);
	const dir = path.join(outDir, themeId);
	fs.mkdirSync(dir, { recursive: true });
	for (const route of routes) {
		const url = `${baseUrl}${route.path}`;
		try {
			await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
			// Let hydration finish, then paint the requested theme directly.
			// (The app's own theme is server-recorded; injection keeps this
			// read-only and makes the matrix deterministic.)
			await new Promise((resolve) => setTimeout(resolve, 1200));
			await page.evaluate(
				({ mode, vars }) => {
					const root = document.documentElement;
					root.classList.remove("light", "dark");
					root.classList.add(mode);
					for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
				},
				{ mode: theme.mode, vars },
			);
			await new Promise((resolve) => setTimeout(resolve, 350));
			const file = path.join(dir, `${route.name}.png`);
			await page.screenshot({ path: file });
			shots += 1;
			console.log(`✓ ${themeId}/${route.name} → ${path.relative(process.cwd(), file)}`);
		} catch (error) {
			failed = true;
			console.error(`✗ ${themeId}/${route.name}: ${error instanceof Error ? error.message : error}`);
		}
	}
}

await browser.close();
if (pageErrors.length > 0) {
	failed = true;
	console.error(`\nConsole/page errors:\n- ${pageErrors.join("\n- ")}`);
}
console.log(`\n${shots} screenshot(s) in ${path.relative(process.cwd(), outDir)}.`);
if (failed) process.exit(1);
