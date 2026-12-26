#!/usr/bin/env node
/**
 * Screenshot regression baseline (frontend-redesign P1, plan §4.6).
 *
 * Captures every core route at 1440×900 under the redesign's default themes
 * (Warm Paper, Warm Charcoal) plus Catppuccin Mocha, using the repository's
 * puppeteer-core and a local Chromium.
 *
 * By default it starts its OWN isolated `next start` from a staged copy of the
 * existing production build, seeds a synthetic scratch fixture under a
 * throwaway isolated runtime (private HOME/XDG/LH data/auth + browser profile),
 * and only talks to that loopback origin. It never uses localhost:3000 or an
 * external target by default. An explicit `--base-url` is accepted only for a
 * plain loopback HTTP(S) origin; unsupported targets fail safely.
 *
 * Themes are INJECTED as the theme's CSS variables on <html> after load — the
 * script never writes the app's settings record.
 *
 * Usage:
 *   npx tsx scripts/ui-snapshots.mjs
 *   npx tsx scripts/ui-snapshots.mjs --base-url http://localhost:3010 \
 *     --out .ui-snapshots --themes warm-paper,warm-charcoal
 *
 * Output: <out>/<theme>/<route>.png. Compare by eye or with `pixelmatch`
 * in a follow-up; the plan's acceptance is human review per phase.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import puppeteer from "puppeteer-core";
import { BUILTIN_THEMES, themeVars } from "../src/core/themes.ts";
import { createIsolatedRuntime } from "./lib/isolated-runtime.mjs";
import { isolatedBrowserArgs, isolatedBrowserEnv } from "./lib/isolated-browser.mjs";
import { stopOwnedSmokeServer } from "./lib/owned-smoke-lifetime.mjs";
import { writePopulatedFixture } from "./lib/dtudy-preview-fixture.mjs";
import { stageProductionBuild } from "./smoke-next-runtime.mjs";

const root = path.resolve(import.meta.dirname, "..");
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

function failSafe(message) {
	console.error(message);
	process.exit(2);
}

function loopbackBaseUrl(raw) {
	let url;
	try { url = new URL(raw); } catch { failSafe(`Unsupported --base-url (not a URL): ${raw}`); }
	if (!["http:", "https:"].includes(url.protocol)) failSafe("Unsupported --base-url protocol; expected plain loopback http(s).");
	if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) failSafe(`Unsupported --base-url host "${url.hostname}"; only loopback targets are allowed.`);
	if (url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== "/")) {
		failSafe("Unsupported --base-url shape; provide only a loopback origin.");
	}
	return url.origin;
}

function freeLoopbackPort() {
	return new Promise((resolve, reject) => {
		const listener = net.createServer();
		listener.once("error", reject);
		listener.listen(0, "127.0.0.1", () => {
			const { port } = listener.address();
			listener.close((error) => error ? reject(error) : resolve(port));
		});
	});
}

async function startOwnedServer({ env, logsRef }) {
	const port = await freeLoopbackPort();
	const origin = `http://127.0.0.1:${port}`;
	const detached = process.platform !== "win32";
	const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
		cwd: root, env, detached, stdio: ["ignore", "pipe", "pipe"],
	});
	const capture = (chunk) => { logsRef.value = (logsRef.value + chunk).slice(-28000); };
	server.stdout.on("data", capture);
	server.stderr.on("data", capture);
	const stop = async () => {
		if (!server.pid || server.exitCode !== null || server.signalCode !== null) return;
		if (detached) { await stopOwnedSmokeServer(server); return; }
		const exited = once(server, "exit");
		server.kill("SIGTERM");
		const timer = setTimeout(() => server.kill("SIGKILL"), 5000); timer.unref();
		await exited; clearTimeout(timer);
	};
	const deadline = Date.now() + 60_000;
	try {
		for (;;) {
			if (server.exitCode !== null) throw new Error(`Owned Next server exited with ${server.exitCode}:\n${logsRef.value.slice(-4000)}`);
			try {
				const response = await fetch(`${origin}/`, { signal: AbortSignal.timeout(5000) });
				await response.arrayBuffer();
				if (response.ok) break;
			} catch { /* retry until listener is ready */ }
			if (Date.now() > deadline) throw new Error(`Owned Next server did not become ready:\n${logsRef.value.slice(-4000)}`);
			await new Promise((resolve) => setTimeout(resolve, 150));
		}
		return { server, origin, stop };
	} catch (error) {
		await stop().catch(() => {});
		throw error;
	}
}

const rawBaseUrl = arg("base-url", null);
const explicitBaseUrl = rawBaseUrl ? loopbackBaseUrl(rawBaseUrl) : null;
if (!explicitBaseUrl && !fs.existsSync(path.join(root, ".next", "BUILD_ID"))) {
	failSafe("No compiled .next build found. Run `npm run build` separately; this harness only stages an existing build.");
}
const outDir = path.resolve(arg("out", ".ui-snapshots"));
const themeIds = arg("themes", DEFAULT_THEMES.join(",")).split(",").filter(Boolean);
const onlyRoutes = arg("routes", "")
	.split(",")
	.filter(Boolean);

const executablePath = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!executablePath) failSafe("No Chromium/Chrome found. Set CHROME_PATH to an executable path.");
for (const id of themeIds) {
	if (!BUILTIN_THEMES.some((theme) => theme.id === id)) {
		failSafe(`Unknown theme id "${id}". Available: ${BUILTIN_THEMES.map((t) => t.id).join(", ")}`);
	}
}

const routes = ROUTES.filter((route) => onlyRoutes.length === 0 || onlyRoutes.includes(route.name));
const runtime = createIsolatedRuntime("dtudy-b-ui");
let serverHandle = null;
let stage = null;
let browser = null;
let shots = 0;
let failed = false;
const pageErrors = [];
try {
	let baseUrl = explicitBaseUrl;
	if (!baseUrl) {
		stage = stageProductionBuild("ui-snapshots");
		writePopulatedFixture({ dataDir: runtime.env.LH_DATA_DIR, authFile: runtime.env.LH_AUTH_FILE });
		const logsRef = { value: "" };
		serverHandle = await startOwnedServer({
			env: {
				...runtime.env,
				NODE_ENV: "production",
				NEXT_TELEMETRY_DISABLED: "1",
				LH_TEST_DIST_DIR: stage.absolute,
			},
			logsRef,
		});
		baseUrl = serverHandle.origin;
		console.log(`[ui-snapshots] owned isolated server: ${baseUrl}`);
	}

	browser = await puppeteer.launch({
		executablePath,
		headless: "new",
		env: isolatedBrowserEnv(runtime),
		userDataDir: path.join(runtime.root, "browser-profile"),
		args: isolatedBrowserArgs(["--no-sandbox", "--disable-dev-shm-usage", "--force-color-profile=srgb"]),
	});
	const page = await browser.newPage();
	await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
	const targetOrigin = new URL(baseUrl).origin;
	const blockedExternal = [];
	await page.setRequestInterception(true);
	page.on("request", (request) => {
		const url = request.url();
		let origin = null;
		try { origin = new URL(url).origin; } catch { /* data/blob/about URLs are local */ }
		if (/^(data|blob|about):/.test(url) || origin === targetOrigin) return request.continue();
		blockedExternal.push(url);
		return request.abort();
	});
	page.on("pageerror", (error) => pageErrors.push(String(error)));
	page.on("console", (message) => {
		if (message.type() === "error" && !/status of 404|Failed to load resource/.test(message.text())) {
			pageErrors.push(message.text());
		}
	});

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
	if (blockedExternal.length > 0) {
		failed = true;
		console.error(`Blocked external requests:\n- ${[...new Set(blockedExternal)].slice(0, 20).join("\n- ")}`);
	}
	if (pageErrors.length > 0) {
		failed = true;
		console.error(`\nConsole/page errors:\n- ${pageErrors.join("\n- ")}`);
	}
} catch (error) {
	failed = true;
	console.error(error instanceof Error ? error.message : error);
} finally {
	try { await browser?.close(); } catch { /* best effort cleanup */ }
	try { await serverHandle?.stop(); } catch (error) { failed = true; console.error(`server cleanup: ${error instanceof Error ? error.message : error}`); }
	stage?.cleanup();
	runtime.cleanup();
}
console.log(`\n${shots} screenshot(s) in ${path.relative(process.cwd(), outDir)}.`);
if (failed) process.exitCode = 1;
