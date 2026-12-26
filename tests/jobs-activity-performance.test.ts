/**
 * Jobs/activity performance regressions — isolated temp data, zero network.
 *
 * Covers: single global job scan for activity/sweep, bounded version-validated
 * reuse for unchanged job/plugin records, lightweight UI projections that omit
 * large/private payloads, cache invalidation on writes/external edits/deletion,
 * and preservation of full default API payloads + live status.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-jobs-activity-perf-"));
process.env.LH_DATA_DIR = path.join(root, "data");
process.env.LH_AUTH_FILE = path.join(root, "auth.json");
process.env.HOME = path.join(root, "home");
process.env.PI_CODING_AGENT_DIR = path.join(root, "pi");
process.env.OPENROUTER_API_KEY ??= "test-key-jobs-activity-catalog";
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { stores } = await import("../src/server/stores.ts");
const { recoverStaleJobs, setJobRespawn } = await import("../src/server/jobs.ts");
const { activityFeed: feedDirect } = await import("../src/server/observability.ts");
const { registerPluginWorkerActivity: registerWorker } = await import("../src/server/plugin-worker-activity.ts");
const { GET: jobsGET } = await import("../app/api/jobs/route.ts");
const { GET: activityGET } = await import("../app/api/activity/route.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { createPluginTaskRecordStore, readPluginTaskRecord } = await import("../src/store/plugin-task-records.ts");
const { createPluginAgentRecordStore } = await import("../src/store/plugin-agent-records.ts");
const { PATHS } = await import("../config.ts");
const jobsDir = path.join(PATHS.data, "jobs");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

after(() => fs.rmSync(root, { recursive: true, force: true }));

function countParses<T>(fn: () => T): { value: T; parses: number } {
	const original = JSON.parse;
	let parses = 0;
	JSON.parse = ((...args: unknown[]) => {
		parses++;
		return (original as (...args: unknown[]) => unknown)(...args);
	}) as typeof JSON.parse;
	try {
		return { value: fn(), parses };
	} finally {
		JSON.parse = original;
	}
}

function resetSweepThrottle(): void {
	const global = globalThis as { __lhWakePipeline?: { lastSweepAt: number } };
	if (global.__lhWakePipeline) global.__lhWakePipeline.lastSweepAt = 0;
}

const usageWithCalls = (model = "openrouter:z-ai/glm-5.3-flash") => ({
	model,
	inputTokens: 1000,
	outputTokens: 100,
	cacheReadTokens: 0,
	cacheWriteTokens: 0,
	reasoningTokens: 0,
	steps: 2,
	calls: [
		{ inputTokens: 400, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
		{ inputTokens: 600, outputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
	],
	lastStep: { inputTokens: 600, outputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
});

test("activity feed and stale sweep use one global job scan, not per-chat listJobs/getChat", async () => {
	const chats = ["perf_a", "perf_b", "perf_c"].map((name) => stores.chatStore.createChat(`Scan ${name}`));
	const jobs = chats.map((chat, index) => {
		const job = stores.jobStore.createJob({ kind: "research", chatId: chat.id, toolCallId: `scan-${index}` });
		stores.jobStore.updateJob(job.id, { status: "done" });
		return job;
	});
	const orphan = stores.jobStore.createJob({ kind: "research", chatId: chats[0]!.id, toolCallId: "scan-orphan" });

	const originalListJobs = stores.jobStore.listJobs;
	const originalGetChat = stores.chatStore.getChat;
	let listJobsCalls = 0;
	let listAllCalls = 0;
	let getChatCalls = 0;
	const originalListAll = stores.jobStore.listAllJobs;
	stores.jobStore.listJobs = (chatId) => { listJobsCalls++; return originalListJobs(chatId); };
	stores.jobStore.listAllJobs = () => { listAllCalls++; return originalListAll(); };
	stores.chatStore.getChat = (id) => { getChatCalls++; return originalGetChat(id); };
	const originalRespawn = () => {};
	setJobRespawn(() => {});
	try {
		const feed = feedDirect();
		assert.equal(listJobsCalls, 0, "activity must not scan per chat");
		assert.equal(listAllCalls, 1, "activity scans the job directory once");
		assert.equal(getChatCalls, 0, "activity must not read full chat records");
		assert.ok(feed.jobs.some((job) => job.id === orphan.id));

		resetSweepThrottle();
		recoverStaleJobs();
		assert.equal(listJobsCalls, 0, "stale sweep must not scan per chat");
		assert.equal(listAllCalls, 2, "sweep adds one global job scan");
		assert.equal(getChatCalls, 0, "sweep must not re-read every chat per job");
		const recovered = stores.jobStore.getJob(orphan.id)!;
		assert.equal(recovered.activity, "recovering: re-running");
	} finally {
		stores.jobStore.listJobs = originalListJobs;
		stores.jobStore.listAllJobs = originalListAll;
		stores.chatStore.getChat = originalGetChat;
		setJobRespawn(originalRespawn);
		for (const job of [...jobs, orphan]) stores.jobStore.updateJob(job.id, { status: "done" });
		for (const chat of chats) {
			stores.jobStore.deleteJobsForChat(chat.id);
			stores.chatStore.deleteChat(chat.id);
		}
	}
});

test("unchanged job reads reuse bounded versioned records; writes, external edits and deletion invalidate", async () => {
	const job = stores.jobStore.createJob({
		kind: "research",
		chatId: "cache_chat",
		toolCallId: "cache-call",
		input: { question: "Synthetic input" },
	});
	stores.jobStore.updateJob(job.id, {
		status: "done",
		result: { brief: "Synthetic result", sources: [] },
		usage: usageWithCalls(),
		activity: "alpha",
	});

	const first = countParses(() => stores.jobStore.listJobs("cache_chat"));
	assert.equal(first.parses, 1, "first read parses the job file once");
	assert.equal(first.value[0]?.id, job.id);
	// Cold-read results are detached from the cache too.
	first.value[0]!.result = { brief: "COLD_MUTATED", sources: [] };
	assert.deepEqual(stores.jobStore.getJob(job.id)!.result, { brief: "Synthetic result", sources: [] });
	const second = countParses(() => stores.jobStore.listJobs("cache_chat"));
	assert.equal(second.parses, 0, "unchanged repeat list parses zero files");
	const get = countParses(() => stores.jobStore.getJob(job.id));
	assert.equal(get.parses, 0, "unchanged getJob also reuses the cached record");

	// Returned records are clones: caller mutation cannot poison later reads.
	second.value[0]!.result = { brief: "MUTATED", sources: [] };
	assert.deepEqual(stores.jobStore.getJob(job.id)!.result, { brief: "Synthetic result", sources: [] });

	// A store write invalidates only that file; the next read sees fresh truth.
	stores.jobStore.updateJob(job.id, { activity: "beta" });
	const afterUpdate = countParses(() => stores.jobStore.listJobs("cache_chat"));
	assert.equal(afterUpdate.parses, 1);
	assert.equal(afterUpdate.value[0]?.activity, "beta");

	// Same-size/same-mtime in-place external rewrite is caught by ctime/version.
	await sleep(20);
	const file = path.join(jobsDir, `${job.id}.json`);
	const raw = fs.readFileSync(file, "utf8");
	const replaced = raw.replace('"beta"', '"zeta"');
	assert.equal(Buffer.byteLength(replaced), Buffer.byteLength(raw));
	const fixed = new Date("2026-01-01T00:00:00.000Z");
	fs.writeFileSync(file, replaced);
	fs.utimesSync(file, fixed, fixed);
	const inPlace = countParses(() => stores.jobStore.listJobs("cache_chat"));
	assert.equal(inPlace.parses, 1, "same-size/mtime in-place edit forces a reparse");
	assert.equal(inPlace.value[0]?.activity, "zeta");

	// Atomic replacement keeps size/mtime but changes inode/identity.
	await sleep(20);
	const atomic = raw.replace('"beta"', '"omega"');
	const temp = `${file}.tmp-fixture`;
	fs.writeFileSync(temp, atomic);
	fs.utimesSync(temp, fixed, fixed);
	fs.renameSync(temp, file);
	const afterAtomic = countParses(() => stores.jobStore.listJobs("cache_chat"));
	assert.equal(afterAtomic.parses, 1);
	assert.equal(afterAtomic.value[0]?.activity, "omega");

	// Deletion invalidates the cache and removes the record.
	assert.equal(stores.jobStore.deleteJobsForChat("cache_chat"), 1);
	const afterDelete = countParses(() => stores.jobStore.listJobs("cache_chat"));
	assert.equal(afterDelete.parses, 0);
	assert.equal(afterDelete.value.length, 0);
});

test("jobs API default stays full while opt-in projections omit large/private fields and preserve live status", async () => {
	const chat = stores.chatStore.createChat("Projection chat");
	const secretInput = "SECRET_JOB_INPUT_SENTINEL";
	const secretPluginInput = "SECRET_PLUGIN_INPUT_SENTINEL";
	const secretResult = "SECRET_JOB_RESULT_SENTINEL";
	const job = stores.jobStore.createJob({
		kind: "plugin",
		chatId: chat.id,
		toolCallId: "projection-call",
		input: { prompt: secretInput },
		plugin: {
			pluginId: "fixture",
			toolName: "fixture_tool",
			workerId: "worker",
			requestId: "request",
			taskId: "task",
			label: "Fixture label",
			input: { prompt: secretPluginInput },
		},
	});
	stores.jobStore.updateJob(job.id, {
		status: "error",
		error: "Projection error",
		activity: "projection activity",
		result: { text: secretResult },
		usage: usageWithCalls(),
	});

	const request = (headers: Record<string, string> = {}, query = "") => jobsGET(
		new Request(`http://fixture/api/jobs?chatId=${encodeURIComponent(chat.id)}${query}`, { headers }),
	);
	const full = await (await request()).json() as { jobs: Record<string, unknown>[]; turnInFlight: boolean };
	assert.equal(full.turnInFlight, false);
	assert.equal(full.jobs[0]?.input !== undefined, true, "default keeps input");
	assert.equal(typeof full.jobs[0]?.result, "object", "default keeps result");
	assert.ok(Array.isArray((full.jobs[0]?.usage as { calls?: unknown[] }).calls), "default keeps usage.calls");

	for (const response of [
		await request({ "x-lh-jobs-view": "summary" }),
		await request({}, "&view=summary"),
	]) {
		const body = await response.json() as { jobs: Record<string, unknown>[]; turnInFlight: boolean };
		const row = body.jobs[0]!;
		const serialized = JSON.stringify(row);
		assert.equal(row.id, job.id);
		assert.equal(row.status, "error");
		assert.equal(row.error, "Projection error");
		assert.equal(row.activity, "projection activity");
		assert.equal(row.toolCallId, "projection-call");
		assert.equal(row.kind, "plugin");
		assert.equal(row.chatId, chat.id);
		assert.equal((row.plugin as Record<string, unknown>).label, "Fixture label");
		assert.equal((row.plugin as Record<string, unknown>).toolName, "fixture_tool");
		assert.equal((row.usage as Record<string, unknown>).steps, 2);
		assert.equal((row.usage as { lastStep?: { inputTokens?: number } }).lastStep?.inputTokens, 600);
		assert.equal("input" in row, false, "summary omits top-level input");
		assert.equal("result" in row, false, "summary omits result");
		assert.equal("input" in (row.plugin as Record<string, unknown>), false, "summary omits plugin.input");
		assert.equal("calls" in (row.usage as Record<string, unknown>), false, "summary omits usage.calls");
		for (const sentinel of [secretInput, secretPluginInput, secretResult]) {
			assert.equal(serialized.includes(sentinel), false, `summary never leaks ${sentinel}`);
		}
	}

	// Liveness-only projection avoids reading/listing the job store at all.
	const originalListJobs = stores.jobStore.listJobs;
	let listJobsCalls = 0;
	stores.jobStore.listJobs = (id) => { listJobsCalls++; return originalListJobs(id); };
	try {
		beginTurn(chat.id);
		const turn = await (await request({ "x-lh-jobs-view": "turn" })).json() as { jobs: unknown[]; turnInFlight: boolean };
		assert.equal(turn.turnInFlight, true, "live turn status stays correct");
		assert.deepEqual(turn.jobs, []);
		assert.equal(listJobsCalls, 0, "turnInFlight poll skips job listing");
	} finally {
		endTurn(chat.id);
		stores.jobStore.listJobs = originalListJobs;
	}

	// Deletion is visible immediately through the projection.
	stores.jobStore.updateJob(job.id, { status: "done" });
	stores.jobStore.deleteJobsForChat(chat.id);
	const afterDelete = await (await request({ "x-lh-jobs-view": "summary" })).json() as { jobs: unknown[] };
	assert.deepEqual(afterDelete.jobs, []);
});

test("activity API default stays full while opt-in summary omits inputs/results/usage.calls for jobs and workers", async () => {
	const chat = stores.chatStore.createChat("Activity projection chat");
	const job = stores.jobStore.createJob({
		kind: "research",
		chatId: chat.id,
		toolCallId: "activity-projection",
		input: { prompt: "ACTIVITY_SECRET_INPUT" },
	});
	stores.jobStore.updateJob(job.id, {
		result: { brief: "ACTIVITY_SECRET_RESULT", sources: [] },
		usage: usageWithCalls(),
		activity: "running projection",
	});
	const activation = new AbortController();
	const announce = registerWorker({
		pluginId: "activity-fixture",
		pluginName: "Activity fixture",
		signal: activation.signal,
		cancel() {},
	});
	announce({
		id: "task-1",
		definitionId: "worker-1",
		status: "running",
		model: { provider: "offline-fixture", id: "held" },
		createdAt: "2026-10-01T00:00:00.000Z",
		updatedAt: "2026-10-01T00:00:00.000Z",
		activity: "working",
		usage: usageWithCalls("offline-fixture:held"),
	});
	try {
		const full = feedDirect();
		const fullJob = full.jobs.find((row) => row.id === job.id)!;
		assert.equal(fullJob.input !== undefined, true, "default activity keeps input");
		assert.equal(typeof fullJob.result, "object", "default activity keeps result");
		assert.ok(Array.isArray(fullJob.usage?.calls), "default activity keeps usage.calls");
		assert.ok(Array.isArray(full.pluginWorkers[0]?.usage?.calls), "default worker keeps usage.calls");

		const responses = [
			await activityGET(new Request("http://fixture/api/activity", { headers: { "x-lh-activity-view": "summary" } })),
			await activityGET(new Request("http://fixture/api/activity?view=summary")),
		];
		for (const response of responses) {
			const body = await response.json() as {
				jobs: Record<string, unknown>[];
				pluginWorkers: Record<string, unknown>[];
			};
			const row = body.jobs.find((item) => item.id === job.id)!;
			const serialized = JSON.stringify(row);
			assert.equal(row.title, "Activity projection chat");
			assert.equal(row.status, "running");
			assert.equal(row.activity, "running projection");
			assert.equal(typeof row.costUsd, "number", "server still computes cost from full usage");
			assert.ok(row.contextLimit !== null, "server still joins live catalog limit");
			assert.equal((row.usage as Record<string, unknown>).steps, 2);
			assert.equal((row.usage as { lastStep?: { inputTokens?: number } }).lastStep?.inputTokens, 600);
			assert.equal("input" in row, false);
			assert.equal("result" in row, false);
			assert.equal("calls" in (row.usage as Record<string, unknown>), false);
			assert.equal(serialized.includes("ACTIVITY_SECRET_INPUT"), false);
			assert.equal(serialized.includes("ACTIVITY_SECRET_RESULT"), false);

			const worker = body.pluginWorkers[0]!;
			assert.equal(worker.id, "activity-fixture:task-1");
			assert.equal(worker.activity, "working");
			assert.equal((worker.usage as Record<string, unknown>).steps, 2);
			assert.equal("calls" in (worker.usage as Record<string, unknown>), false);
		}
	} finally {
		activation.abort();
		stores.jobStore.updateJob(job.id, { status: "done" });
		stores.jobStore.deleteJobsForChat(chat.id);
	}
});

test("plugin task/agent stores reuse unchanged records across instances and invalidate safely", async () => {
	const taskRoot = path.join(root, "task-cache", "data", "tasks");
	const taskRecord = {
		version: 1 as const,
		id: "task_cache",
		definitionId: "worker",
		requestId: "request_cache",
		input: { source: "trusted" },
		prompt: "Explicit instructions",
		model: { provider: "fixture", id: "offline" },
		purpose: "background" as const,
		maxTurns: 3,
		createdAt: "2026-10-31T00:00:00.000Z",
		updatedAt: "2026-10-31T00:00:00.000Z",
		status: "succeeded" as const,
		result: { data: "TASK_SECRET_RESULT" },
		completedAt: "2026-10-31T00:01:00.000Z",
		turns: 1,
		messages: [{ role: "user" as const, content: "Explicit instructions", timestamp: 1 }],
	};
	const taskStore = createPluginTaskRecordStore(taskRoot);
	taskStore.save(taskRecord);
	const firstTaskList = countParses(() => taskStore.list());
	assert.equal(firstTaskList.parses, 1);
	(firstTaskList.value[0]!.result as { data: string }).data = "COLD_MUTATED_TASK";
	const secondTaskList = countParses(() => createPluginTaskRecordStore(taskRoot).list());
	assert.equal(secondTaskList.parses, 0, "fresh store instance reuses unchanged task record");
	assert.equal((secondTaskList.value[0]!.result as { data: string }).data, "TASK_SECRET_RESULT");
	const taskGet = countParses(() => taskStore.get(taskRecord.id));
	assert.equal(taskGet.parses, 0);
	assert.equal((taskGet.value!.result as { data: string }).data, "TASK_SECRET_RESULT");
	(taskGet.value!.result as { data: string }).data = "MUTATED_CALLER";
	assert.equal((taskStore.get(taskRecord.id)!.result as { data: string }).data, "TASK_SECRET_RESULT");

	taskStore.save({ ...taskRecord, result: { data: "UPDATED_TASK_RESULT" } });
	const updatedTask = countParses(() => taskStore.get(taskRecord.id));
	assert.equal(updatedTask.parses, 1, "save invalidates the task record");
	assert.equal((updatedTask.value!.result as { data: string }).data, "UPDATED_TASK_RESULT");

	const pluginRoot = path.join(root, "plugin-cache");
	const pluginTaskDir = path.join(pluginRoot, "fixture-plugin", "data", "tasks");
	createPluginTaskRecordStore(pluginTaskDir).save(taskRecord);
	const lookupFirst = countParses(() => readPluginTaskRecord(pluginRoot, "fixture-plugin", undefined, "request_cache"));
	assert.equal(lookupFirst.parses, 1);
	const lookupSecond = countParses(() => readPluginTaskRecord(pluginRoot, "fixture-plugin", undefined, "request_cache"));
	assert.equal(lookupSecond.parses, 0, "recovery lookup reuses unchanged record");
	assert.equal(lookupSecond.value?.id, "task_cache");

	const agentDir = path.join(root, "agent-cache", "agents");
	const agentStore = createPluginAgentRecordStore(agentDir);
	const agentRecord = {
		version: 1 as const,
		id: "agent_cache",
		definitionId: "worker",
		messages: [{ role: "user" as const, content: "AGENT_SECRET_PROMPT", timestamp: 1 }],
		pending: [],
		acceptedInputs: [],
		createdAt: "2026-10-31T00:00:00.000Z",
		updatedAt: "2026-10-31T00:00:00.000Z",
		status: "idle" as const,
	};
	agentStore.save(agentRecord);
	const agentFirst = countParses(() => agentStore.list());
	assert.equal(agentFirst.parses, 1);
	agentFirst.value[0]!.messages.push({ role: "user", content: "COLD_MUTATED_AGENT", timestamp: 2 } as never);
	const agentSecond = countParses(() => createPluginAgentRecordStore(agentDir).list());
	assert.equal(agentSecond.parses, 0, "fresh agent store instance reuses unchanged record");
	assert.equal(agentSecond.value[0]!.messages.length, 1);
	const agentGet = countParses(() => agentStore.get("agent_cache"));
	assert.equal(agentGet.parses, 0);
	agentGet.value!.messages.push({ role: "user", content: "MUTATED", timestamp: 2 } as never);
	assert.equal(agentStore.get("agent_cache")!.messages.length, 1, "caller mutation cannot poison agent cache");
	agentStore.save({ ...agentRecord, status: "idle", updatedAt: "2026-10-31T00:02:00.000Z" });
	const agentUpdated = countParses(() => agentStore.get("agent_cache"));
	assert.equal(agentUpdated.parses, 1, "agent save invalidates its cache");
	assert.equal(agentUpdated.value?.updatedAt, "2026-10-31T00:02:00.000Z");

	// External same-size/mtime rewrite invalidates task cache too.
	await sleep(20);
	const taskFile = path.join(taskRoot, `${taskRecord.id}.json`);
	const raw = fs.readFileSync(taskFile, "utf8");
	const changed = raw.replace("UPDATED_TASK_RESULT", "REVISED_TASK_RESULT");
	assert.equal(Buffer.byteLength(changed), Buffer.byteLength(raw));
	const fixed = new Date("2026-01-01T00:00:00.000Z");
	fs.writeFileSync(taskFile, changed);
	fs.utimesSync(taskFile, fixed, fixed);
	const externalTask = countParses(() => taskStore.get(taskRecord.id));
	assert.equal(externalTask.parses, 1);
	assert.equal((externalTask.value!.result as { data: string }).data, "REVISED_TASK_RESULT");

	// Corrupt external writes surface as errors rather than stale cached data.
	fs.writeFileSync(taskFile, "{ not valid json");
	assert.throws(() => taskStore.get(taskRecord.id), /Corrupt/);
	assert.throws(() => taskStore.list(), /Corrupt/);
});
