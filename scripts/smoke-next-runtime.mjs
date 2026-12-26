/** Shared helpers for isolated smoke/test Next.js runs.
 *
 * `createIsolatedRuntime` owns the private HOME/XDG/LH/tmp tree. Next's
 * `distDir` must stay inside the workspace, so per-run test output and staged
 * production bundles live in uniquely named directories under the ignored
 * `.next/` tree and are removed by both explicit cleanup and the parent exit
 * hook. `next start` must consume a staged copy, never the shared build output
 * that another process may be writing.
 *
 * `next dev` also rewrites tsconfig defaults, `next-env.d.ts`, `AGENTS.md` and
 * creates `.next/` next to its config, so development smokes run it in a
 * private working copy under the isolated runtime instead of the checkout.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const ROOT = path.resolve(import.meta.dirname, "..");

/** Run a synchronous cleanup once, and also on normal parent exit. */
export function cleanupOnExit(cleanup) {
	let fired = false;
	const run = () => {
		if (fired) return;
		fired = true;
		process.removeListener("exit", run);
		try { cleanup(); } catch { /* best-effort scratch cleanup */ }
	};
	process.once("exit", run);
	return run;
}

function nextScratchPath(label, root) {
	if (typeof label !== "string" || !/^[a-z0-9-]+$/i.test(label)) {
		throw new TypeError("Next test scratch label must contain only letters, digits and dashes");
	}
	const relative = path.join(".next", `dtudy-test-${label}-${process.pid}-${randomBytes(6).toString("hex")}`);
	return { relative, absolute: path.join(root, relative) };
}

/** Reserve a unique, ignored Next distDir inside the workspace. */
export function createNextTestOutput(label, { root = ROOT } = {}) {
	const { relative, absolute } = nextScratchPath(label, root);
	return {
		relative,
		absolute,
		cleanup: cleanupOnExit(() => fs.rmSync(absolute, { recursive: true, force: true })),
	};
}

/** Copy the existing production build into a private staged distDir. */
export function stageProductionBuild(label, { root = ROOT } = {}) {
	const source = path.join(root, ".next");
	if (!fs.existsSync(path.join(source, "BUILD_ID"))) {
		throw new Error("No production build found at .next/BUILD_ID; run `npm run build` first (next start is refused without an isolated staged bundle).");
	}
	const output = createNextTestOutput(label, { root });
	const excluded = new Set(["cache", "standalone", "dev"]);
	const copy = (from, to) => {
		if (from === output.absolute) return;
		const stat = fs.lstatSync(from);
		if (stat.isSymbolicLink()) {
			fs.mkdirSync(path.dirname(to), { recursive: true });
			fs.symlinkSync(fs.readlinkSync(from), to);
			return;
		}
		if (stat.isDirectory()) {
			fs.mkdirSync(to, { recursive: true });
			for (const name of fs.readdirSync(from)) {
				if (excluded.has(name)) continue;
				if (from === source && name.startsWith("dtudy-test-")) continue;
				copy(path.join(from, name), path.join(to, name));
			}
			return;
		}
		fs.mkdirSync(path.dirname(to), { recursive: true });
		fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
	};
	try {
		copy(source, output.absolute);
	} catch (error) {
		output.cleanup();
		throw error;
	}
	return output;
}


const DEV_WORKSPACE_FILES = [
	"package.json",
	"package-lock.json",
	"next.config.ts",
	"tsconfig.json",
	"next-env.d.ts",
	"postcss.config.mjs",
	"proxy.ts",
	"instrumentation.ts",
	"config.ts",
	"core-plugins.json",
	"components.json",
];

// Runtime inputs only. Deliberately excludes .env*, credentials, auth, data,
// .next, dist, tests, docs and plugin source/node_modules trees.
const DEV_WORKSPACE_DIRECTORIES = [
	"app",
	"components",
	"lib",
	"src",
	"public",
	"core-plugins",
	"electron",
	"plugins",
	"scripts",
	"types",
];

const DEV_WORKSPACE_SKIPPED_NAMES = new Set([
	"node_modules",
	".next",
	".git",
	".sdk",
	"dist",
]);

function copyWorkspaceTree(from, to) {
	const stat = fs.lstatSync(from);
	if (stat.isSymbolicLink()) {
		fs.mkdirSync(path.dirname(to), { recursive: true });
		fs.symlinkSync(fs.readlinkSync(from), to);
		return;
	}
	if (stat.isDirectory()) {
		fs.mkdirSync(to, { recursive: true });
		for (const name of fs.readdirSync(from)) {
			if (DEV_WORKSPACE_SKIPPED_NAMES.has(name) || name === ".env" || name.startsWith(".env.")) continue;
			copyWorkspaceTree(path.join(from, name), path.join(to, name));
		}
		return;
	}
	if (!stat.isFile()) return;
	fs.mkdirSync(path.dirname(to), { recursive: true });
	fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
	fs.chmodSync(to, stat.mode & 0o777);
}

/**
 * Create a private working copy of the app for `next dev` inside an isolated
 * runtime. Next writes into this copy only; the checkout's tsconfig.json,
 * next-env.d.ts, AGENTS.md and .next are never touched. Dependencies are
 * exposed through a read-only node_modules symlink to the checkout.
 * @param {{ root: string, env: Record<string, string> }} runtime
 * @param {{ root?: string, label?: string }} [options]
 * @returns {{ dir: string, nextBin: string }}
 */
export function createIsolatedNextWorkspace(runtime, { root = ROOT, label = "workspace" } = {}) {
	if (!runtime || typeof runtime.root !== "string" || typeof runtime.env !== "object") {
		throw new TypeError("createIsolatedNextWorkspace requires an isolated runtime");
	}
	if (typeof label !== "string" || !/^[a-z0-9-]+$/i.test(label)) {
		throw new TypeError("Next dev workspace label must contain only letters, digits and dashes");
	}
	const projectRoot = path.resolve(root);
	if (!fs.existsSync(projectRoot)) throw new Error(`Project root does not exist: ${projectRoot}`);
	const modules = path.join(projectRoot, "node_modules");
	if (!fs.existsSync(modules)) throw new Error(`Project node_modules is missing: ${modules}`);
	const workspace = path.join(runtime.root, label);
	fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
	fs.chmodSync(workspace, 0o700);
	for (const name of DEV_WORKSPACE_FILES) {
		const from = path.join(projectRoot, name);
		if (!fs.existsSync(from)) continue;
		copyWorkspaceTree(from, path.join(workspace, name));
	}
	for (const name of DEV_WORKSPACE_DIRECTORIES) {
		const from = path.join(projectRoot, name);
		if (!fs.existsSync(from)) continue;
		copyWorkspaceTree(from, path.join(workspace, name));
	}
	fs.symlinkSync(modules, path.join(workspace, "node_modules"), process.platform === "win32" ? "junction" : "dir");
	const copiedConfig = path.join(workspace, "next.config.ts");
	if (fs.existsSync(copiedConfig)) {
		// Turbopack only resolves files inside its root. Dependencies are a
		// symlink to the checkout's node_modules, so register the checkout as an
		// additional root in this private config wrapper only.
		const originalConfig = path.join(workspace, "next.config.original.ts");
		fs.renameSync(copiedConfig, originalConfig);
		const dependencyRoot = JSON.stringify(projectRoot);
		fs.writeFileSync(copiedConfig, `import originalConfig from "./next.config.original.ts";

const dependencyRoot = ${dependencyRoot};
function addWorkspaceRoots(config) {
	const value = config && typeof config === "object" ? config : {};
	const experimental = value.experimental ?? {};
	return {
		...value,
		experimental: {
			...experimental,
			turbopackAdditionalRoots: {
				...(experimental.turbopackAdditionalRoots ?? {}),
				dtudy_dependencies: { path: dependencyRoot },
			},
		},
	};
}
export default function isolatedNextConfig(phase, context) {
	const value = typeof originalConfig === "function" ? originalConfig(phase, context) : originalConfig;
	return addWorkspaceRoots(value);
}
`);
	}
	return {
		dir: workspace,
		nextBin: path.join(projectRoot, "node_modules", "next", "dist", "bin", "next"),
	};
}
