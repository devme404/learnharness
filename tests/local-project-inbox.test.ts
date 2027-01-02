import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { LocalProjectSnapshot } from "../src/core/contracts/lab.ts";
import { subscribe } from "../src/core/events.ts";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-local-project-inbox-"));
const TMP_DATA = path.join(TMP_ROOT, "data");
process.env.LH_DATA_DIR = TMP_DATA;

const { LOCAL_PROJECT_FILES, PATHS } = await import("../config.ts");
const { formatCodeDefenseCliCommands } = await import("../src/core/code-defense/index.ts");
const { createLocalProjectStore, writeInboxSnapshotAtomic } = await import(
	"../src/store/local-project.ts"
);
const { chatStore } = await import("../src/store/chats.ts");
const { createLocalProjectService, attachLocalProjectQueueHook, localProjectService } = await import(
	"../src/server/local-project-service.ts"
);
const { registerQueueReadHook } = await import("../src/server/queue-service.ts");
const { stores } = await import("../src/server/stores.ts");
const defendRoute = await import("../app/api/local-projects/defend/route.ts");
const queueRoute = await import("../app/api/queue/route.ts");
const localProjectsRoute = await import("../app/api/local-projects/route.ts");
const { runCli } = await import("../bin/dtudy.ts");

after(() => {
	registerQueueReadHook(undefined);
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function makeSnapshot(overrides: Partial<LocalProjectSnapshot> = {}): LocalProjectSnapshot {
	return {
		snapshotId: `snap_${Math.random().toString(36).slice(2, 10)}`,
		projectId: "proj_demo",
		capturedAt: new Date().toISOString(),
		source: "post_commit",
		commitSha: "abc123def456",
		branch: "main",
		diffSlices: [
			{
				filePath: "src/lock_queue.c",
				hunkHeader: "@@ -10,4 +10,16 @@ void enqueue_locked(int v) {",
				diffText: [
					"@@ -10,4 +10,16 @@ void enqueue_locked(int v) {",
					"+  pthread_mutex_lock(&q_mu);",
					"+  if (count <= capacity) { buf[tail++] = v; }",
					"+  pthread_mutex_unlock(&q_mu);",
				].join("\n"),
				addedLines: 3,
				removedLines: 0,
			},
		],
		...overrides,
	};
}

describe("LocalProjectStore atomic inbox & Windows EPERM/EBUSY lock resilience", () => {
	it("writes atomically, ignores dotfiles and *.tmp-* files, and never double-records on EPERM unlink failure", (t) => {
		const dir = path.join(TMP_ROOT, "store-lock-test");
		const paths = {
			registry: path.join(dir, "registry.json"),
			snapshots: path.join(dir, "snapshots.jsonl"),
			inboxDir: path.join(dir, "inbox"),
		};
		const store1 = createLocalProjectStore(paths);

		// Seed noise files that must be ignored
		fs.mkdirSync(paths.inboxDir, { recursive: true });
		fs.writeFileSync(path.join(paths.inboxDir, ".DS_Store"), "noise", "utf-8");
		fs.writeFileSync(
			path.join(paths.inboxDir, "1700000000000-snap.json.tmp-1234"),
			JSON.stringify(makeSnapshot({ snapshotId: "snap_tmp_ignored" })),
			"utf-8",
		);
		fs.writeFileSync(path.join(paths.inboxDir, "broken.json"), "{not-valid-json", "utf-8");

		const snap = makeSnapshot({ snapshotId: "snap_win_lock_1" });
		const deliveredPath = writeInboxSnapshotAtomic(snap, paths.inboxDir);
		assert.ok(fs.existsSync(deliveredPath));
		assert.equal(
			fs.readdirSync(paths.inboxDir).filter((n) => n.includes(".tmp-")).length,
			1,
			"only pre-seeded tmp marker exists; writeInboxSnapshotAtomic leaves none",
		);

		// Simulate Windows AV holding the delivered file open so unlinkSync throws EPERM
		const originalUnlink = fs.unlinkSync.bind(fs);
		t.mock.method(fs, "unlinkSync", (p: fs.PathLike) => {
			if (String(p) === deliveredPath) {
				throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
			}
			return originalUnlink(p);
		});

		const firstDrain = store1.drainInboxSnapshots();
		assert.equal(firstDrain.consumed.length, 1);
		assert.equal(firstDrain.consumed[0]?.snapshotId, "snap_win_lock_1");
		assert.equal(firstDrain.failedUnlinks, 1);
		assert.equal(firstDrain.invalidFiles, 1);
		assert.ok(fs.existsSync(deliveredPath), "locked file remains in inbox after EPERM");
		assert.equal(store1.readSnapshots().length, 1);

		// Release lock and simulate a fresh store instance (e.g. after server restart)
		t.mock.restoreAll();
		const store2 = createLocalProjectStore(paths);
		const secondDrain = store2.drainInboxSnapshots();
		assert.equal(secondDrain.consumed.length, 0, "knownSnapshotIds prevents double-recording");
		assert.equal(secondDrain.skippedDuplicates, 1);
		assert.equal(secondDrain.failedUnlinks, 0);
		assert.ok(!fs.existsSync(deliveredPath), "unlocked file is cleaned up on retry");
		assert.equal(store2.readSnapshots().length, 1, "snapshots.jsonl still contains exactly 1 record");
	});
});

describe("LocalProjectService watcher, daily aggregation, and Code Defense session creation", () => {
	it("watches inbox with 300ms debounce, aggregates daily summary to 1 item, and creates bound Code Defense session", async () => {
		const dir = path.join(TMP_ROOT, "service-test");
		const paths = {
			registry: path.join(dir, "registry.json"),
			snapshots: path.join(dir, "snapshots.jsonl"),
			inboxDir: path.join(dir, "inbox"),
		};
		const store = createLocalProjectStore(paths);
		store.writeRegistry([
			{
				projectId: "proj_rtos",
				name: "MiniRTOS",
				repoPath: "/tmp/minirtos",
				registeredAt: "2026-12-07T00:00:00.000Z",
			},
		]);

		const events: Array<{ type: string; projectId?: string }> = [];
		const unsubscribe = subscribe((ev) => {
			if (ev.type === "code-defense-changed") {
				events.push({ type: ev.type, projectId: ev.projectId });
			}
		});

		const fixedToday = new Date("2026-12-07T12:00:00.000Z");
		const service = createLocalProjectService({
			localProjectStore: store,
			chatStore,
			inboxDir: paths.inboxDir,
			debounceMs: 80,
			autoWatch: true,
			now: () => fixedToday,
		});

		try {
			assert.equal(service.isWatching(), true);

			// Drop 2 snapshots on the same day into inbox
			const snap1 = makeSnapshot({
				snapshotId: "snap_day_1",
				projectId: "proj_rtos",
				capturedAt: "2026-12-07T08:30:00.000Z",
				commitSha: "commit_111",
				diffSlices: [
					{
						filePath: "src/sched.c",
						hunkHeader: "@@ -1,2 +1,40 @@ void schedule_next() {",
						diffText: Array.from(
							{ length: 38 },
							(_, i) => `+  if (ready[${i}] <= prio) pick = ${i};`,
						).join("\n"),
						addedLines: 38,
						removedLines: 0,
					},
				],
			});
			const snap2 = makeSnapshot({
				snapshotId: "snap_day_2",
				projectId: "proj_rtos",
				capturedAt: "2026-12-07T10:15:00.000Z",
				commitSha: "commit_222",
				diffSlices: [
					{
						filePath: "src/idle.c",
						hunkHeader: "@@ -1,2 +1,4 @@ void idle_hook() {",
						diffText: "+  tick_count = tick_count + 1;",
						addedLines: 1,
						removedLines: 0,
					},
				],
			});

			writeInboxSnapshotAtomic(snap1, paths.inboxDir);
			writeInboxSnapshotAtomic(snap2, paths.inboxDir);

			// Wait for debounced fs.watch flush (fallback poll up to 1.5s)
			const deadline = Date.now() + 1500;
			while (store.readSnapshots().length < 2 && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 40));
			}
			// Idempotent explicit flush still yields 0 duplicates
			const extraFlush = await service.flushInbox();
			assert.equal(extraFlush.appended.length, 0);
			assert.equal(store.readSnapshots().length, 2);

			const summary = await service.getDailyDefenseSummary({ date: "2026-12-07", flush: false });
			assert.equal(summary.hasRecommendation, true);
			assert.equal(summary.projectId, "proj_rtos");
			assert.equal(summary.projectName, "MiniRTOS");
			assert.equal(summary.commitCount, 2);
			assert.equal(summary.snapshotId, "snap_day_1");
			assert.equal(summary.primarySymbol, "schedule_next");
			assert.ok(summary.recommendationText.includes("MiniRTOS"));
			assert.ok(summary.recommendationText.includes("2 次提交"));

			const beforeEvents = events.length;
			const started = await service.startCodeDefenseSession({ snapshotId: "snap_day_1" });
			assert.equal(started.sessionKind, "code_defense");
			assert.equal(started.snapshot.snapshotId, "snap_day_1");
			assert.equal(started.selectedHotspots[0]?.symbolName, "schedule_next");
			assert.ok(started.chat.messages.length === 1);
			assert.equal(started.chat.messages[0]?.role, "user");
			assert.ok(
				events.length > beforeEvents,
				"startCodeDefenseSession should broadcast code-defense-changed",
			);
			const binding = service.getSessionBinding(started.chat.id);
			assert.equal(binding?.snapshotId, "snap_day_1");
			assert.equal(binding?.sessionKind, "code_defense");
		} finally {
			service.stopWatcher();
			unsubscribe();
		}
	});
});

describe("bin/dtudy.ts CLI (capture, hook-install, post-commit, defend)", () => {
	it("executes capture, hook-install, post-commit, and defend in a real git repo with zero workspace writes", async () => {
		const repoDir = path.join(TMP_ROOT, "cli-git-repo");
		fs.mkdirSync(repoDir, { recursive: true });
		execFileSync("git", ["init"], { cwd: repoDir });
		execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: repoDir });
		execFileSync("git", ["config", "user.name", "Dev"], { cwd: repoDir });
		execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repoDir });

		const srcDir = path.join(repoDir, "src");
		fs.mkdirSync(srcDir, { recursive: true });
		fs.writeFileSync(
			path.join(srcDir, "ring.c"),
			"int ring_init(int n) {\n  return n;\n}\n",
			"utf-8",
		);
		execFileSync("git", ["add", "."], { cwd: repoDir });
		execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoDir });

		const cliOpts = {
			inboxDir: LOCAL_PROJECT_FILES.inboxDir,
			registryFile: LOCAL_PROJECT_FILES.registry,
			snapshotsFile: LOCAL_PROJECT_FILES.snapshots,
			telemetryDir: path.join(TMP_DATA, "local-projects", "telemetry"),
		};

		// 1. Capture 2 failing runs (> 8 KiB output) followed by 1 passing run
		const failScript = "console.error('TRACE:' + 'X'.repeat(12000)); process.exit(2);";
		const code1 = await runCli(
			["capture", "--repo", repoDir, "--", process.execPath, "-e", failScript],
			cliOpts,
		);
		assert.equal(code1, 2);
		const code2 = await runCli(
			["capture", "--repo", repoDir, "--", process.execPath, "-e", failScript],
			cliOpts,
		);
		assert.equal(code2, 2);
		const passCode = await runCli(
			["capture", "--repo", repoDir, "--", process.execPath, "-e", "process.exit(0);"],
			cliOpts,
		);
		assert.equal(passCode, 0);

		// 2. Make a commit touching concurrency primitive and run post-commit directly
		fs.writeFileSync(
			path.join(srcDir, "ring.c"),
			[
				"#include <pthread.h>",
				"static pthread_mutex_t ring_mu;",
				"int ring_push(int *buf, int val, int idx, int cap) {",
				"  pthread_mutex_lock(&ring_mu);",
				"  if (idx <= cap) { buf[idx] = val; }",
				"  pthread_mutex_unlock(&ring_mu);",
				"  return idx;",
				"}",
			].join("\n"),
			"utf-8",
		);
		execFileSync("git", ["add", "src/ring.c"], { cwd: repoDir });
		execFileSync("git", ["commit", "-m", "feat: add mutex-guarded ring_push"], { cwd: repoDir });

		const postCode = await runCli(["post-commit", "--repo", repoDir], cliOpts);
		assert.equal(postCode, 0);

		const store = createLocalProjectStore(LOCAL_PROJECT_FILES);
		const inboxFiles = store.listInboxFiles();
		assert.ok(inboxFiles.length >= 1, "post-commit delivered snapshot atomically into inbox/");
		const latestSnap = store.readInboxSnapshot(inboxFiles[inboxFiles.length - 1]!)!;
		assert.equal(latestSnap.source, "post_commit");
		assert.ok(latestSnap.stderrExcerpt);
		assert.ok(
			Buffer.byteLength(latestSnap.stderrExcerpt, "utf-8") <= 8192,
			"failure trace must be truncated to <= 8 KiB",
		);

		// 3. [skip-defense] commit must NOT queue an inbox snapshot
		const beforeCount = store.listInboxFiles().length;
		fs.writeFileSync(
			path.join(srcDir, "ring.c"),
			fs.readFileSync(path.join(srcDir, "ring.c"), "utf-8") + "\n// comment\nint extra_fn() { return 42; }\n",
			"utf-8",
		);
		execFileSync("git", ["add", "src/ring.c"], { cwd: repoDir });
		execFileSync("git", ["commit", "-m", "chore: helper [skip-defense]"], { cwd: repoDir });
		assert.equal(await runCli(["post-commit", "--repo", repoDir], cliOpts), 0);
		assert.equal(store.listInboxFiles().length, beforeCount);

		// 4. dtudy defend on dirty working tree delivers manual snapshot
		fs.writeFileSync(
			path.join(srcDir, "ring.c"),
			fs.readFileSync(path.join(srcDir, "ring.c"), "utf-8") +
				"\nvoid *alloc_ring(int n) { return malloc((unsigned long)n); }\n",
			"utf-8",
		);
		assert.equal(await runCli(["defend", "--repo", repoDir], cliOpts), 0);
		const afterDefendFiles = store.listInboxFiles();
		assert.equal(afterDefendFiles.length, beforeCount + 1);
		const manualSnap = store.readInboxSnapshot(afterDefendFiles[afterDefendFiles.length - 1]!)!;
		assert.equal(manualSnap.source, "manual");

		// 5. Install post-commit hook idempotently while preserving pre-existing hook content
		const hookPath = path.join(repoDir, ".git", "hooks", "post-commit");
		fs.mkdirSync(path.dirname(hookPath), { recursive: true });
		fs.writeFileSync(hookPath, "#!/usr/bin/env sh\necho existing-hook\n", "utf-8");
		assert.equal(await runCli(["hook-install", "--repo", repoDir], cliOpts), 0);
		assert.equal(await runCli(["hook-install", "--repo", repoDir], cliOpts), 0);
		const hookContent = fs.readFileSync(hookPath, "utf-8");
		assert.ok(hookContent.includes("echo existing-hook"));
		assert.equal(hookContent.split(">>> dtudy-code-defense >>>").length - 1, 1);

		// 6. Verify direct invocation via `node bin/dtudy.ts` works with Node type stripping
		const helpOut = execFileSync(process.execPath, [path.resolve("bin/dtudy.ts")], {
			encoding: "utf-8",
		});
		assert.ok(helpOut.includes("Usage: dtudy"));

		// 7. Zero workspace pollution check (no .dtudy-active-probe.bak anywhere in repoDir)
		const repoEntries = fs.readdirSync(repoDir);
		assert.ok(!repoEntries.some((name) => name.includes(".dtudy-active-probe")));
	});

	it("formats CLI commands safely and handles positional <repoPath> plus --data-dir", async () => {
		const defaultCmds = formatCodeDefenseCliCommands();
		assert.equal(
			defaultCmds.hookInstall,
			"npm run dtudy -- hook-install --repo <repoPath>",
		);
		assert.equal(
			defaultCmds.capture,
			"npm run dtudy -- capture --repo <repoPath> -- <command>",
		);
		assert.equal(
			defaultCmds.defend,
			"npm run dtudy -- defend --repo <repoPath>",
		);

		const quotedCmds = formatCodeDefenseCliCommands({
			repoPath: "/tmp/my repo",
			dataDir: "/tmp/dtudy data",
		});
		assert.equal(
			quotedCmds.hookInstall,
			'npm run dtudy -- hook-install --repo "/tmp/my repo" --data-dir "/tmp/dtudy data"',
		);
		assert.equal(
			quotedCmds.capture,
			'npm run dtudy -- capture --repo "/tmp/my repo" --data-dir "/tmp/dtudy data" -- <command>',
		);
		assert.equal(
			quotedCmds.defend,
			'npm run dtudy -- defend --repo "/tmp/my repo" --data-dir "/tmp/dtudy data"',
		);

		const repoDir = path.join(TMP_ROOT, "cli-positional-repo");
		const otherCwd = path.join(TMP_ROOT, "cli-other-cwd");
		const customDataA = path.join(TMP_ROOT, "custom-data-a");
		const customDataB = path.join(TMP_ROOT, "custom-data-b");
		fs.mkdirSync(repoDir, { recursive: true });
		fs.mkdirSync(otherCwd, { recursive: true });
		execFileSync("git", ["init"], { cwd: repoDir });
		execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: repoDir });
		execFileSync("git", ["config", "user.name", "Dev"], { cwd: repoDir });
		execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repoDir });

		const srcFile = path.join(repoDir, "queue.c");
		fs.writeFileSync(srcFile, "int q_init(int n) { return n; }\n", "utf-8");
		execFileSync("git", ["add", "."], { cwd: repoDir });
		execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });

		fs.writeFileSync(
			srcFile,
			[
				"#include <pthread.h>",
				"static pthread_mutex_t mu;",
				"int q_push(int *buf, int v, int i) {",
				"  pthread_mutex_lock(&mu);",
				"  buf[i] = v;",
				"  pthread_mutex_unlock(&mu);",
				"  return i;",
				"}",
			].join("\n"),
			"utf-8",
		);
		execFileSync("git", ["add", "queue.c"], { cwd: repoDir });
		execFileSync("git", ["commit", "-m", "feat: add q_push"], { cwd: repoDir });

		const prevCwd = process.cwd();
		try {
			process.chdir(otherCwd);

			// Positional <repoPath> + --data-dir on capture, post-commit, defend, hook-install
			assert.equal(
				await runCli([
					"capture",
					repoDir,
					"--data-dir",
					customDataA,
					"--",
					process.execPath,
					"-e",
					"console.error('boom'); process.exit(3);",
				]),
				3,
			);
			const telemetryDirA = path.join(customDataA, "local-projects", "telemetry");
			assert.equal(
				fs.readdirSync(telemetryDirA).length,
				1,
				"capture --data-dir should write telemetry into custom data dir",
			);

			assert.equal(await runCli(["post-commit", repoDir, "--data-dir", customDataA]), 0);
			const customStoreA = createLocalProjectStore({
				registry: path.join(customDataA, "local-projects", "registry.json"),
				snapshots: path.join(customDataA, "local-projects", "snapshots.jsonl"),
				inboxDir: path.join(customDataA, "local-projects", "inbox"),
			});
			const postCommitFiles = customStoreA.listInboxFiles();
			assert.equal(postCommitFiles.length, 1, "post-commit should write snapshot into customDataA inbox");
			assert.equal(customStoreA.readInboxSnapshot(postCommitFiles[0]!)?.source, "post_commit");

			assert.equal(await runCli(["defend", repoDir, "--data-dir", customDataA]), 0);
			assert.equal(customStoreA.listInboxFiles().length, 2, "defend should write manual snapshot into customDataA inbox");

			assert.equal(await runCli(["hook-install", repoDir, "--data-dir", customDataA]), 0);
			const hookPath = path.join(repoDir, ".git", "hooks", "post-commit");
			assert.ok(fs.existsSync(hookPath), "hook must be installed in target repo, not cwd");
			assert.equal(fs.existsSync(path.join(otherCwd, ".git")), false);
			const hookA = fs.readFileSync(hookPath, "utf-8");
			assert.ok(hookA.includes(`--repo ${JSON.stringify(path.resolve(repoDir))}`));
			assert.ok(hookA.includes(`--data-dir ${JSON.stringify(path.resolve(customDataA))}`));

			// Re-running hook-install with a new --data-dir updates the block idempotently
			assert.equal(await runCli(["hook-install", repoDir, "--data-dir", customDataB]), 0);
			const hookB = fs.readFileSync(hookPath, "utf-8");
			assert.equal(hookB.split(">>> dtudy-code-defense >>>").length - 1, 1);
			assert.ok(!hookB.includes(path.resolve(customDataA)));
			assert.ok(hookB.includes(`--data-dir ${JSON.stringify(path.resolve(customDataB))}`));

			// Inheriting LH_DATA_DIR when --data-dir is omitted embeds LH_DATA_DIR in hook
			assert.equal(await runCli(["hook-install", repoDir]), 0);
			const hookEnv = fs.readFileSync(hookPath, "utf-8");
			assert.ok(hookEnv.includes(`--data-dir ${JSON.stringify(path.resolve(TMP_DATA))}`));
		} finally {
			process.chdir(prevCwd);
		}
	});
});

describe("HTTP /api/local-projects/defend & GET /api/queue registerQueueReadHook integration", () => {
	it("flushes inbox via GET /api/queue hook, exposes summary + snapshots on GET /api/local-projects/defend, and starts session on POST", async () => {
		stores.localProjectStore.writeRegistry([
			{
				projectId: "proj_route_demo",
				name: "RouteDemo",
				repoPath: "/tmp/route-demo",
				registeredAt: "2026-12-07T00:00:00.000Z",
			},
		]);

		const todayIso = new Date().toISOString();
		const snap = makeSnapshot({
			snapshotId: "snap_route_hook_1",
			projectId: "proj_route_demo",
			capturedAt: todayIso,
			commitSha: "deadbeef1234",
			diffSlices: [
				{
					filePath: "src/mutex_ring.c",
					hunkHeader: "@@ -1,2 +1,40 @@ void push_locked(int x) {",
					diffText: [
						"@@ -1,2 +1,40 @@ void push_locked(int x) {",
						"+  pthread_mutex_lock(&mu);",
						...Array.from(
							{ length: 36 },
							(_, i) => `+  if (idx <= cap) { ring[${i}] = x; }`,
						),
						"+  pthread_mutex_unlock(&mu);",
					].join("\n"),
					addedLines: 38,
					removedLines: 0,
					suspicionScore: 10,
				},
			],
		});

		writeInboxSnapshotAtomic(snap, LOCAL_PROJECT_FILES.inboxDir);
		assert.ok(stores.localProjectStore.listInboxFiles().length >= 1);

		const detachHook = attachLocalProjectQueueHook(localProjectService);
		try {
			const queueRes = await queueRoute.GET(new Request("http://localhost/api/queue"));
			assert.equal(queueRes.status, 200);
			const queueBody = (await queueRes.json()) as {
				codeDefenseSummary: {
					pendingHotspots: number;
					recentSnapshots: number;
					projects: Array<{ projectId: string; name: string; pendingHotspots: number }>;
					message: string | null;
				};
			};

			assert.equal(
				stores.localProjectStore.listInboxFiles().length,
				0,
				"GET /api/queue hook lazily drained inbox",
			);
			assert.ok(queueBody.codeDefenseSummary.pendingHotspots >= 1);
			assert.ok(queueBody.codeDefenseSummary.recentSnapshots >= 1);
			assert.equal(queueBody.codeDefenseSummary.projects[0]?.projectId, "proj_route_demo");
			assert.equal(queueBody.codeDefenseSummary.projects[0]?.name, "RouteDemo");
			assert.ok(queueBody.codeDefenseSummary.message?.includes("RouteDemo"));

			// Drop one more snapshot and verify GET /api/local-projects/defend flushes it too
			const snap2 = makeSnapshot({
				snapshotId: "snap_route_get_2",
				projectId: "proj_route_demo",
				capturedAt: todayIso,
				commitSha: "feedface5678",
			});
			writeInboxSnapshotAtomic(snap2, LOCAL_PROJECT_FILES.inboxDir);

			const defendGetRes = await defendRoute.GET(
				new Request("http://localhost/api/local-projects/defend?projectId=proj_route_demo"),
			);
			assert.equal(defendGetRes.status, 200);
			const defendGetBody = (await defendGetRes.json()) as {
				summary: {
					hasRecommendation: boolean;
					projectId?: string;
					snapshotId?: string;
					commitCount: number;
				};
				snapshots: LocalProjectSnapshot[];
			};
			assert.equal(defendGetBody.summary.hasRecommendation, true);
			assert.equal(defendGetBody.summary.projectId, "proj_route_demo");
			assert.ok(
				defendGetBody.snapshots.some((s) => s.snapshotId === "snap_route_get_2"),
				"GET /api/local-projects/defend returns newly flushed snapshot",
			);

			// POST validation checks
			const badRes = await defendRoute.POST(
				new Request("http://localhost/api/local-projects/defend", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({}),
				}),
			);
			assert.equal(badRes.status, 400);

			const missingRes = await defendRoute.POST(
				new Request("http://localhost/api/local-projects/defend", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ snapshotId: "snap_does_not_exist" }),
				}),
			);
			assert.equal(missingRes.status, 404);

			// POST creates a code_defense session bound to the snapshot
			const startRes = await defendRoute.POST(
				new Request("http://localhost/api/local-projects/defend", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ snapshotId: "snap_route_hook_1", symbolName: "push_locked" }),
				}),
			);
			assert.equal(startRes.status, 200);
			const startBody = (await startRes.json()) as {
				chatId: string;
				title: string;
				sessionKind: string;
				snapshotId: string;
				selectedSymbols: string[];
			};
			assert.ok(startBody.chatId.startsWith("chat_"));
			assert.ok(startBody.title.includes("RouteDemo"));
			assert.equal(startBody.sessionKind, "code_defense");
			assert.equal(startBody.snapshotId, "snap_route_hook_1");
			assert.ok(startBody.selectedSymbols.includes("push_locked"));

			const createdChat = chatStore.getChat(startBody.chatId);
			assert.ok(createdChat !== null);
			assert.equal(createdChat.messages.length, 1);
		} finally {
			detachHook();
		}
	});

	it("GET/POST /api/local-projects registers a temp repo dir and rejects missing/invalid paths", async () => {
		const repoDir = path.join(TMP_ROOT, "sample-repo");
		fs.mkdirSync(repoDir, { recursive: true });
		const filePath = path.join(TMP_ROOT, "not-a-dir.txt");
		fs.writeFileSync(filePath, "hello", "utf-8");

		const eventsSeen: Array<{ type: string; projectId?: string }> = [];
		const unsub = subscribe((ev) => {
			if (ev.type === "code-defense-changed") {
				eventsSeen.push({ type: ev.type, projectId: ev.projectId });
			}
		});

		try {
			const missingRes = await localProjectsRoute.POST(
				new Request("http://localhost/api/local-projects", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ repoPath: path.join(TMP_ROOT, "does-not-exist") }),
				}),
			);
			assert.equal(missingRes.status, 404);

			const fileRes = await localProjectsRoute.POST(
				new Request("http://localhost/api/local-projects", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ repoPath: filePath }),
				}),
			);
			assert.equal(fileRes.status, 400);

			const postRes = await localProjectsRoute.POST(
				new Request("http://localhost/api/local-projects", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ repoPath: repoDir, name: "Sample Repo", courseId: "cs_sys" }),
				}),
			);
			assert.equal(postRes.status, 200);
			const postBody = (await postRes.json()) as {
				ok: boolean;
				project: { projectId: string; name: string; repoPath: string; courseId?: string };
			};
			assert.equal(postBody.ok, true);
			assert.ok(postBody.project.projectId.startsWith("proj_"));
			assert.equal(postBody.project.name, "Sample Repo");
			assert.equal(postBody.project.repoPath, path.resolve(repoDir));
			assert.equal(postBody.project.courseId, "cs_sys");
			assert.ok(
				eventsSeen.some((e) => e.projectId === postBody.project.projectId),
				"registering local project should emit code-defense-changed",
			);
			assert.deepEqual(fs.readdirSync(repoDir), [], "must never write files into repoDir");

			const getRes = await localProjectsRoute.GET();
			assert.equal(getRes.status, 200);
			const getBody = (await getRes.json()) as {
				projects: Array<{ projectId: string; name: string }>;
				snapshots: unknown[];
				dailySummary: { date: string; hasRecommendation: boolean };
				cliCommands: { hookInstall: string; capture: string; defend: string };
				dataDir?: string;
			};
			assert.ok(getBody.projects.some((p) => p.projectId === postBody.project.projectId));
			assert.ok(Array.isArray(getBody.snapshots));
			assert.equal(typeof getBody.dailySummary.hasRecommendation, "boolean");
			assert.equal(getBody.dataDir, PATHS.data);
			assert.deepEqual(getBody.cliCommands, formatCodeDefenseCliCommands({ dataDir: PATHS.data }));
		} finally {
			unsub();
		}
	});
});
