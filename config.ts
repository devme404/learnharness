import path from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root (this file is at <root>/config.ts). */
export const ROOT = path.dirname(fileURLToPath(import.meta.url));

/**
 * Build-time inertness: a production build (direct `next build` sets
 * NEXT_PHASE, wrappers may also set LH_BUILD_ISOLATED=1) must never start
 * server hooks, read user data/auth or write runtime state.
 */
export function isBuildInert(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return (
		env.NEXT_PHASE === "phase-production-build" ||
		env.LH_BUILD_ISOLATED === "1"
	);
}

/** Throwaway test/check runtime: private fixtures plus explicit external
 * integration boundaries. Normal dev/production never sets this. */
export function isIsolatedRuntime(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return env.LH_ISOLATED_RUNTIME === "1";
}

/**
 * THE data-location seam (the Electron contract, 2026-09-17): LH_DATA_DIR
 * relocates every MUTABLE record — chat sessions, graph ledgers, the
 * embedding model cache — when set. The desktop shell points it at
 * userData so nothing is written inside the read-only .app bundle
 * (macOS translocation guarantees the bundle is read-only anyway).
 * Unset (plain web dev / repo work) it resolves to the repo's data/,
 * byte-for-byte as before. Read-only assets (prompts) stay ROOT-anchored
 * on purpose: they ship inside the app bundle by design.
 */
// Mutable runtime paths are not deployment assets. Turbopack analyzes each
// path-producing call independently, so derived paths need their own opt-out.
// Keep ROOT/teacherPrompt traceable: read-only shipped assets still belong.
const DATA_ROOT = process.env.LH_DATA_DIR
	? path.resolve(/* turbopackIgnore: true */ process.env.LH_DATA_DIR)
	: path.join(/* turbopackIgnore: true */ ROOT, "data");

/**
 * Personal System's loopback service, read-only (B2). A local port, defaulting
 * to the one the owner's service already serves; nothing else about that host
 * is configurable here — never a remote URL and never credentials.
 */
function parsePersonalSystemPort(raw: string | undefined): number | null {
	const value = raw?.trim();
	if (!value) return null;
	const port = Number(value);
	return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/** Live port resolution; tests may set PERSONAL_SYSTEM_PORT after import. */
export function personalSystemPort(
	env: NodeJS.ProcessEnv = process.env,
): number {
	return parsePersonalSystemPort(env.PERSONAL_SYSTEM_PORT) ?? 3456;
}

/** True only when a valid PERSONAL_SYSTEM_PORT is explicitly supplied. */
export function personalSystemPortConfigured(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return parsePersonalSystemPort(env.PERSONAL_SYSTEM_PORT) !== null;
}

export const PS_SOURCE_PORT = personalSystemPort();
export const PS_SOURCE_TIMEOUT_MS = 2000;

export const PATHS = {
	root: ROOT,
	/** Teacher system prompt — the agent's instructions (src/agent/). */
	teacherPrompt: path.join(ROOT, "src", "agent", "system-prompt.md"),
	data: DATA_ROOT,
	/** Chat sessions (AI SDK UIMessage transcripts, one JSON file per chat). */
	chats: path.join(/* turbopackIgnore: true */ DATA_ROOT, "chats"),
	graph: path.join(/* turbopackIgnore: true */ DATA_ROOT, "graph"),
	/** Debug artifacts (env-gated): data/debug/provider-events/<chatId>.jsonl
	 * raw provider stream recordings (src/agent/provider-events.ts). */
	debug: path.join(/* turbopackIgnore: true */ DATA_ROOT, "debug"),
	/** Append-only learner epistemic ledger and recurring error log. */
	epistemic: path.join(/* turbopackIgnore: true */ DATA_ROOT, "epistemic"),
	/** L0 curriculum skeleton, milestones, and active schedule constraints. */
	curriculum: path.join(/* turbopackIgnore: true */ DATA_ROOT, "curriculum"),
	/** Offline pre-compiled & verified drill bank. */
	drills: path.join(/* turbopackIgnore: true */ DATA_ROOT, "drills"),
	/** Local IDE project registrations, snapshots, and atomic inbox queue. */
	localProjects: path.join(/* turbopackIgnore: true */ DATA_ROOT, "local-projects"),
	/** Rebuildable derived index artifacts (SQLite / fallback vector bins). */
	index: path.join(/* turbopackIgnore: true */ DATA_ROOT, "index"),
	/** Rebuildable Mini-Lab incremental compilation caches. */
	labCache: path.join(/* turbopackIgnore: true */ DATA_ROOT, "lab-cache"),
} as const;

// ─── Models ────────────────────────────────────────────────────────────────
// BYOK ALL THE WAY DOWN (owner, 2026-09-22): there are NO factory default
// models. Every engine resolves from the user's model slots (settings.json
// models section: strong/cheap/vision) over per-role/ChatSettings overrides,
// and a chain that ends empty REFUSES honestly (503 models_not_configured).
// .env stays for secrets (API keys) only. What remains here are ENGINE
// CONSTRUCTION FACTS: the thinking-level scale and the default order.

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Every agent role in the app. The conversation pair (prober/teacher)
 *  resolves chat.model → strong slot; background roles resolve their own
 *  override → tier slot (core/settings-resolution.ts ROLE_SLOT). */
export type ModelRole =
	| "prober"
	| "teacher"
	| "researcher"
	| "demoBuilder"
	| "visualMaker"
	| "pdfReader"
	| "extractor"
	| "auditor"
	| "sideQuestion";

/**
 * The LIVE graph store (src/store/graph.ts) — owned by the app's extraction
 * pipeline. Line shapes: src/core/contracts.ts. CHAINS ARE THE STORED
 * TRUTH (owner, 2026-09-30): edges are a derived view, never stored.
 */
export const LEDGER_FILES = {
	nodes: path.join(/* turbopackIgnore: true */ PATHS.graph, "nodes.jsonl"),
	chains: path.join(/* turbopackIgnore: true */ PATHS.graph, "chains.jsonl"),
	sessions: path.join(/* turbopackIgnore: true */ PATHS.graph, "sessions.jsonl"),
	/** Per-message extraction coverage (contracts/graph.ts CoverageEntry;
	 *  the checkpoint's replacement for chat extractions — notes keep
	 *  sessions.jsonl, whole-file as they are). */
	coverage: path.join(/* turbopackIgnore: true */ PATHS.graph, "coverage.jsonl"),
} as const;

/** Hypergraph extension ledgers under data/graph/ (kept separate from v1 LEDGER_FILES). */
export const HYPERGRAPH_FILES = {
	crossEdges: path.join(/* turbopackIgnore: true */ PATHS.graph, "cross-edges.jsonl"),
	tombstones: path.join(/* turbopackIgnore: true */ PATHS.graph, "tombstones.jsonl"),
} as const;

/** Epistemic source-of-truth ledger files under data/epistemic/. */
export const EPISTEMIC_FILES = {
	events: path.join(/* turbopackIgnore: true */ PATHS.epistemic, "events.jsonl"),
	errorLog: path.join(/* turbopackIgnore: true */ PATHS.epistemic, "error-log.jsonl"),
	archiveDir: PATHS.epistemic,
	archivePrefix: "events-archive-",
} as const;

/** Curriculum & scheduling files under data/curriculum/. */
export const CURRICULUM_FILES = {
	terms: path.join(/* turbopackIgnore: true */ PATHS.curriculum, "terms.json"),
	courses: path.join(/* turbopackIgnore: true */ PATHS.curriculum, "courses.json"),
	constraints: path.join(/* turbopackIgnore: true */ PATHS.curriculum, "constraints.json"),
} as const;

/** Compiled drill bank files under data/drills/. */
export const DRILL_FILES = {
	compiled: path.join(/* turbopackIgnore: true */ PATHS.drills, "compiled.jsonl"),
} as const;

/** Local project integration files under data/local-projects/. */
export const LOCAL_PROJECT_FILES = {
	registry: path.join(/* turbopackIgnore: true */ PATHS.localProjects, "registry.json"),
	snapshots: path.join(/* turbopackIgnore: true */ PATHS.localProjects, "snapshots.jsonl"),
	inboxDir: path.join(/* turbopackIgnore: true */ PATHS.localProjects, "inbox"),
} as const;

/** Rebuildable derived index paths under data/index/. */
export const INDEX_FILES = {
	indexDir: PATHS.index,
	derivedSqlite: path.join(/* turbopackIgnore: true */ PATHS.index, "derived.sqlite"),
} as const;

/** Rebuildable Mini-Lab incremental compile cache root under data/lab-cache/. */
export const LAB_CACHE_DIR = PATHS.labCache;

/**
 * Notes-import bookkeeping (NOT a ledger): one JSON map, src-id → NotesSource
 * record (contracts/graph.ts) — the file path + import time + the run's usage
 * log. Read-modify-write like a chat file, not append-only like the ledgers.
 */
export const SOURCES_FILE = path.join(/* turbopackIgnore: true */ PATHS.graph, "sources.json");
/** Presentation-only source names/folder placement; never extraction identity. */
export const SOURCE_ORGANIZATION_FILE = path.join(/* turbopackIgnore: true */ PATHS.graph, "source-organization.json");
/** The layout ledger (read-modify-write like sources.json): nodeId →
 *  {x,y} resting positions from the incremental settle (core/layout.ts).
 *  Carries an updatedAt stamp for future live-physics conflict handling. */
export const POSITIONS_FILE = path.join(/* turbopackIgnore: true */ PATHS.graph, "positions.json");

/**
 * Graph render settings (the settings-panel controls): one small JSON blob,
 * read-modify-write. Shared shape/sanitizer: src/core/render-settings.ts.
 */
export const RENDER_SETTINGS_FILE = path.join(/* turbopackIgnore: true */ PATHS.graph, "render-settings.json");

/** The graph-family FORMAT STAMP sidecar (schema-versioning wave,
 *  2026-10-10): one version for the whole family — the four JSONL ledgers,
 *  sources.json, render-settings.json. LAZY v1: absent = v1; the first
 *  graph-family write creates it. positions.json is REBUILDABLE and rides
 *  along unversioned by design (owner ruling). */
export const GRAPH_FORMAT_FILE = path.join(/* turbopackIgnore: true */ PATHS.graph, "format.json");

/**
 * THE USER SETTINGS RECORD (settings-storage wave, 2026-09-19): one
 * versioned, DELTA-shaped JSON blob at the data-dir seam holding every
 * non-secret product preference — general, agent (background
 * model/thinking overrides + tool toggles + prompt-override switches),
 * appearance, graph. Explicit user choices only: ABSENT keys resolve to the
 * factory defaults compiled into src/core/settings.ts (FACTORY_SETTINGS), so
 * a software update that adds a knob (new tool, new role, new appearance
 * field) needs no migration — old records simply lack the new keys. The
 * version field is a PRIVATE schema counter for breaking shape changes
 * only (field renamed/meaning changed), unrelated to the app release
 * version. Secrets (API keys, login tokens) NEVER live here — auth.json /
 * .env.local keep that role. (The `chat` default-settings section died
 * with per-session models, owner 2026-09-28 — sessions own their model
 * from birth, stamped from the strong slot.)
 */
export const SETTINGS_FILE = path.join(/* turbopackIgnore: true */ DATA_ROOT, "settings.json");

/**
 * User prompt-override files (settings-storage wave, 2026-09-19): the
 * per-segment system-prompt overrides mirroring the SOURCE layout
 * (src/agent/prompts/) — the shared base as prompts/system-prompt.md,
 * fragments as prompts/teacher/<file> / prompts/prober/<file>. File
 * PRESENCE alone is not the override: settings.json's agent.prompts map
 * (segmentPath → boolean) is the explicit switch, so a user can keep a
 * customized file on disk but run the source default to compare. The
 * segment list itself is ALWAYS derived from source at runtime (the
 * loader in src/store/prompt-overrides.ts) — code updates that add,
 * remove, or reorder fragments adapt automatically; an override keyed to
 * a vanished segment stops composing but stays on disk.
 */
export const PROMPTS_OVERRIDE_DIR = path.join(/* turbopackIgnore: true */ DATA_ROOT, "prompts");

/**
 * Imported custom themes (theme wave, 2026-11-04): one `<id>.json` per
 * theme (core/themes.ts ThemeFile shape), written by POST /api/themes and
 * listed beside the built-in presets. The settings record names the
 * active one by id (appearance.theme).
 */
export const THEMES_DIR = path.join(/* turbopackIgnore: true */ DATA_ROOT, "themes");

/** Explicitly downloaded speech models; never packaged with the app. */
export const DICTATION_MODELS_DIR = path.join(/* turbopackIgnore: true */ DATA_ROOT, "dictation", "models");

/**
 * THE AUTH/KEY STORE (auth-keys wave, 2026-09-19): BYOK provider keys in a
 * flat {VAR: value} JSON map — the SAME file the Electron app has always
 * hand-edited (owner decision: option A, zero migration). Desktop main.cjs
 * passes LH_AUTH_FILE pointing at userData/auth.json (mode 0600); in dev
 * (no Electron) the default is the repo-root auth.json (gitignored, same
 * pattern as .env.local — a worktree may symlink it to the master copy).
 * The SERVER reads/writes this file directly at call time (no restart to
 * change a key); it reflects the values into process.env at boot with
 * FILL-GAP precedence — real environment variables (incl. .env.local in
 * dev) always win (src/server/keys.ts). Hand-edits still work: the file is
 * re-read from disk on every API access. Secrets NEVER go in settings.json
 * — this file keeps that role, alongside .env.local.
 */
export const AUTH_FILE = process.env.LH_AUTH_FILE
	? path.resolve(/* turbopackIgnore: true */ process.env.LH_AUTH_FILE)
	: path.join(/* turbopackIgnore: true */ ROOT, "auth.json");
