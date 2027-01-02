#!/usr/bin/env node
/** Review a fork change range against an exact local upstream commit. */
import { execFileSync } from "node:child_process";

const [baseRef, upstreamRef = "upstream/main", headRef = "HEAD", ...flags] = process.argv.slice(2);
if (!baseRef || flags.some((flag) => flag !== "--patch")) {
	console.error("Usage: node scripts/check-dtudy-upstream-diff.mjs <base> [upstream] [head] [--patch]");
	process.exit(2);
}

function git(args) {
	return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}
function commit(ref) {
	return git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
}
function mustBeAncestor(ancestor, descendant) {
	try { git(["merge-base", "--is-ancestor", ancestor, descendant]); }
	catch { throw new Error(`${ancestor} is not an ancestor of ${descendant}`); }
}
function pathsAt(ref) {
	return new Set(git(["ls-tree", "-r", "--name-only", "-z", ref]).split("\0").filter(Boolean));
}
function stats(from, to, paths = []) {
	const result = new Map();
	for (const row of git(["--literal-pathspecs", "diff", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", from, to, "--", ...paths]).split("\0")) {
		if (!row) continue;
		const [added, removed, ...parts] = row.split("\t");
		result.set(parts.join("\t"), `+${added}/-${removed}`);
	}
	return result;
}

try {
	const base = commit(baseRef);
	const upstream = commit(upstreamRef);
	const head = commit(headRef);
	mustBeAncestor(upstream, base);
	mustBeAncestor(base, head);
	mustBeAncestor(upstream, head);
	const upstreamPaths = pathsAt(upstream);
	const basePaths = pathsAt(base);
	const phase = stats(base, head);
	const shared = [...phase.keys()].filter((file) => upstreamPaths.has(file));
	const forkOnly = [...phase.keys()].filter((file) => !upstreamPaths.has(file));
	const drift = shared.length ? stats(upstream, head, shared) : new Map();
	console.log(`Upstream ${upstream}\nRange ${base}..${head}\nAncestry verified (upstream → base → head).`);
	console.log(`\nShared upstream paths (${shared.length}) — change in range | complete upstream-to-head difference`);
	for (const file of shared) console.log(`${JSON.stringify(file)}  ${phase.get(file)} | ${drift.get(file) ?? "+0/-0"}`);
	console.log(`\nFork-only paths (${forkOnly.length}) — change in range`);
	for (const file of forkOnly) console.log(`${JSON.stringify(file)}  ${phase.get(file)}  ${basePaths.has(file) ? "existing fork path" : "new fork path"}`);
	if (flags.includes("--patch") && shared.length) process.stdout.write(git(["--literal-pathspecs", "diff", "--no-renames", "--no-ext-diff", "--no-textconv", base, head, "--", ...shared]));
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
}
