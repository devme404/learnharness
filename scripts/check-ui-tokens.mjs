#!/usr/bin/env node
/**
 * Static style guard (frontend-redesign P1, plan §4.6).
 *
 * Tailwind makes it trivial to re-introduce the noise this redesign removed:
 * one-off pixel sizes, ad-hoc hex inks, a fifth radius, a deep shadow on an
 * in-page card, or the old `editorial-*` helpers. This script fails `npm run
 * lint` on the hard rules and freezes the remaining "soft" counts in a
 * baseline, so a surface can shrink its noise but never grow it without an
 * explicit baseline edit (which is the reviewable act).
 *
 * Run: node scripts/check-ui-tokens.mjs [--update-baseline]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
/** Dtudy-owned UI surfaces only: stock upstream components keep upstream's
 *  own style contract instead of this design system's token rules. */
const SCAN_TARGETS = [
	"components/harness",
	"components/workspace",
	"components/session",
	"components/ui",
	"components/settings/appearance-section.tsx",
	"components/settings/theme-cards.tsx",
	"components/settings/local-engine-section.tsx",
	"components/dev-preview",
	"app/courses",
	"app/drills",
	"app/code",
	"app/dev",
];
const BASELINE_PATH = path.join(ROOT, "scripts", "ui-token-baseline.json");

/** Renderers that paint literal colors into canvas/SVG by design, and the
 *  files allowed to read the raw type scale for math/prose surfaces. */
const ALLOW_HEX = new Set([
	"components/graph-view.tsx", // canvas fillStyle needs resolvable literals
]);
/** Files where a deep shadow is a canvas/overlay paint, not an in-page card. */
const ALLOW_DEEP_SHADOW = new Set();
const ALLOW_ARBITRARY_TEXT = new Set();
const ALLOW_SOFT = new Set([
	"components/graph-view.tsx",
	"components/md-blocks.tsx", // markdown surface: upper-case lives in content
	"components/dev-preview/preview-shell.tsx", // prototype shell documents state
	"components/ui/primitives.tsx", // <Kbd> intentionally uses font-mono per design system v2
]);

/** Every color the theme actually defines (`--color-*` in app/globals.css and,
 *  when present, the Dtudy override sheet app/dtudy-theme.css).
 *  A utility naming any other token emits NO css at all: the paint silently
 *  disappears. Added after a mechanical rename shipped
 *  `bg-surface-hover-subtle` (an invisible progress-bar fill) past eslint,
 *  the type checker and the whole test suite. */
const THEME_CSS_FILES = ["globals.css", "dtudy-theme.css"];
const KNOWN_COLORS = new Set(
	THEME_CSS_FILES.flatMap((name) => {
		const file = path.join(ROOT, "app", name);
		if (!fs.existsSync(file)) return [];
		return [...fs.readFileSync(file, "utf8").matchAll(/--color-([a-z0-9-]+):/g)].map(
			(match) => match[1],
		);
	}),
);
/** The token families this design system owns; everything else (white,
 *  green-500, transparent) is a Tailwind builtin and out of scope. */
const TOKEN_FAMILY =
	/^(?:surface|ink|accent|border|line|success|warning|danger|info|primary|secondary|muted|card|popover|input|ring|background|foreground|destructive|error|sidebar)\b/;
/** `bg-surface-elevated`, `md:hover:text-ink-primary`, `fill-success-fg`, … */
const COLOR_UTILITY =
	/(?:^|[\s"'`])(?:[a-z-]+:)*!?(?:bg|text|border|ring|from|via|to|fill|stroke|decoration|outline|divide|placeholder)-([a-z][a-z0-9-]*)/g;

/** token → uses for every color utility the theme does not define. */
function unknownColorTokens(source) {
	const found = new Map();
	for (const match of source.matchAll(COLOR_UTILITY)) {
		const token = match[1];
		if (!TOKEN_FAMILY.test(token) || KNOWN_COLORS.has(token)) continue;
		found.set(token, (found.get(token) ?? 0) + 1);
	}
	return found;
}

const RULES = {
	"font-mono": /\bfont-mono\b/g,
	uppercase: /\buppercase\b/g,
	"shadow-xs": /\bshadow-xs\b/g,
	"shadow-sm": /\bshadow-sm\b/g,
	"shadow-md": /\bshadow-md\b/g,
	"surface-alpha":
		/\b(?:text-muted-foreground|bg-background|text-foreground|bg-card|border-border)\/\d{2,3}\b/g,
};

const HARD = [
	{
		id: "arbitrary-text-size",
		pattern: /text-\[\d+(?:\.\d+)?(?:px|rem|em)\]/g,
		message: "use the type ladder (text-xs/sm/base/lg/xl/2xl/3xl), never arbitrary pixels",
	},
	{
		id: "editorial-helper",
		pattern: /\beditorial-(?:card|panel|pill|hero)\b/g,
		message: "the editorial-* helpers were removed in design system v2; use tokens/components",
	},
	{
		id: "off-ladder-radius",
		pattern: /\brounded-(?:sm|md|lg|xl|2xl)\b|\brounded-\[\d+px\]/g,
		message: "use rounded-control / rounded-card / rounded-overlay",
	},
	{
		id: "deep-shadow",
		pattern: /\bshadow-(?:lg|xl|2xl)\b/g,
		message: "use shadow-[var(--shadow-popover)] or shadow-[var(--shadow-dialog)]",
	},
	{
		id: "hardcoded-hex",
		pattern: /#[0-9a-fA-F]{6}\b/g,
		message: "use a semantic token (surface/ink/border/accent/status), not a hex literal",
	},
	{
		id: "backdrop-blur",
		pattern: /\bbackdrop-blur(?:-\[[^\]]+\]|-[\w-]+)?\b/g,
		message: "use an opaque surface or the existing overlay scrim; backdrop blur is retired",
	},
	{
		id: "misnested-border-token",
		pattern: /\bborder-border-(?:subtle|default)-(?:subtle|default)\b/g,
		message: "border-border-* takes one suffix (border-border-subtle / border-border-default)",
	},
];

function* walk(target) {
	const absolute = path.join(ROOT, target);
	if (!fs.existsSync(absolute)) return;
	if (fs.statSync(absolute).isFile()) {
		if (/\.(?:ts|tsx)$/.test(absolute)) yield target.split(path.sep).join("/");
		return;
	}
	for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
		const rel = path.join(target, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
			yield* walk(rel);
		} else if (/\.(?:ts|tsx)$/.test(entry.name)) {
			yield rel.split(path.sep).join("/");
		}
	}
}

/** Strip comments so prose and doc-blocks never count as implementation. */
function classSurface(source) {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^\s*\/\/.*$/gm, "");
}

function count(source, pattern) {
	const matches = source.match(pattern);
	return matches ? matches.length : 0;
}

const updateBaseline = process.argv.includes("--update-baseline");
const baseline = fs.existsSync(BASELINE_PATH)
	? JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"))
	: {};

let failures = 0;
const nextBaseline = {};
const stale = [];

for (const file of SCAN_TARGETS.flatMap((target) => [...walk(target)])) {
	const raw = fs.readFileSync(path.join(ROOT, file), "utf8");
	const source = classSurface(raw);
	const soft = {};

	for (const rule of HARD) {
		if (rule.id === "hardcoded-hex" && ALLOW_HEX.has(file)) continue;
		if (rule.id === "deep-shadow" && ALLOW_DEEP_SHADOW.has(file)) continue;
		if (rule.id === "arbitrary-text-size" && ALLOW_ARBITRARY_TEXT.has(file)) continue;
		const n = count(raw, rule.pattern);
		if (n === 0) continue;
		failures += n;
		console.error(`${file}: ${n} × ${rule.id} — ${rule.message}`);
	}

	// A color utility whose token the theme never defines paints nothing.
	for (const [token, n] of unknownColorTokens(source)) {
		failures += n;
		console.error(
			`${file}: ${n} × unknown-color-token (${token}) — no --color-${token} in app/globals.css or app/dtudy-theme.css; this utility emits no css`,
		);
	}

	for (const [rule, pattern] of Object.entries(RULES)) {
		if (ALLOW_SOFT.has(file)) continue;
		const n = count(source, pattern);
		if (n > 0) soft[rule] = n;
		const allowed = baseline[file]?.[rule] ?? 0;
		if (n > allowed) {
			failures += n - allowed;
			console.error(
				`${file}: ${n} × ${rule} (baseline ${allowed}) — new style noise; shrink the baseline or use the component token`,
			);
		} else if (n < allowed) {
			stale.push(`${file}: ${rule} ${allowed} → ${n}`);
		}
	}

	if (Object.keys(soft).length > 0) nextBaseline[file] = soft;
}

if (updateBaseline) {
	fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(nextBaseline, null, "\t")}\n`);
	console.log(`Wrote ${path.relative(ROOT, BASELINE_PATH)} (${Object.keys(nextBaseline).length} files).`);
	if (failures > 0) {
		console.error(`Hard-rule violations remain: ${failures}. Fix them; the baseline only covers soft rules.`);
		process.exit(1);
	}
	process.exit(0);
}

if (failures > 0) {
	console.error(`\n${failures} UI token violation(s). See scripts/check-ui-tokens.mjs.`);
	process.exit(1);
}
if (stale.length > 0) {
	console.log(`${stale.length} baseline entr${stale.length === 1 ? "y is" : "ies are"} stale (counts only ever shrink — nice).`);
	console.log("Refresh with: node scripts/check-ui-tokens.mjs --update-baseline");
}
console.log("UI tokens OK.");
