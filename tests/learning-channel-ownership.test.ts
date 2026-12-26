/**
 * Learning channel ownership hardening: never unlink a live socket, fail safe
 * on foreign/ambiguous ownership, allow proven-stale restart, and clean up only
 * our own path even after a replacement race. Synthetic private fixtures only.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import { createIsolatedRuntime } from "../scripts/lib/isolated-runtime.mjs";

// tsx child startup can be slow under a loaded parallel test run; keep waits
// generous while still bounding failures and cleaning children up in finally.
const CHILD_TIMEOUT_MS = 60_000;

function runtimeSocketPath(runtime: ReturnType<typeof createIsolatedRuntime>): string {
	const directory = path.join(runtime.env.XDG_RUNTIME_DIR!, "dtudy");
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	fs.chmodSync(directory, 0o700);
	return path.join(directory, "learning.sock");
}

function runChild(env: NodeJS.ProcessEnv, script: string, timeout = CHILD_TIMEOUT_MS) {
	const result = spawnSync(
		process.execPath,
		["--import", "tsx", "--input-type=module", "-e", script],
		{ cwd: path.resolve(import.meta.dirname, ".."), env, encoding: "utf8", timeout },
	);
	assert.equal(result.status, 0, `child failed\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
	return result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
}

async function listenUnix(server: net.Server, socketPath: string): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => {
			server.off("error", reject);
			resolve();
		});
	});
	fs.chmodSync(socketPath, 0o600);
}

function spawnInteractive(env: NodeJS.ProcessEnv, script: string) {
	const child = spawn(
		process.execPath,
		["--import", "tsx", "--input-type=module", "-e", script],
		{
			cwd: path.resolve(import.meta.dirname, ".."),
			env,
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	let buffer = "";
	const stderr: string[] = [];
	child.stderr.on("data", (chunk) => stderr.push(chunk.toString("utf8")));
	const waiters: Array<() => void> = [];
	child.stdout.on("data", (chunk) => {
		buffer += chunk.toString("utf8");
		for (const waiter of waiters.splice(0)) waiter();
	});
	async function nextLine(timeout = CHILD_TIMEOUT_MS): Promise<Record<string, any>> {
		const deadline = Date.now() + timeout;
		for (;;) {
			const newline = buffer.indexOf("\n");
			if (newline !== -1) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				return JSON.parse(line) as Record<string, any>;
			}
			if (child.exitCode !== null) {
				throw new Error(`child exited early (${child.exitCode})\nstderr: ${stderr.join("")}`);
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new Error(`child line timed out\nstderr: ${stderr.join("")}`);
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, remaining);
				waiters.push(() => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
	}
	return { child, nextLine, stderr };
}

async function waitForExit(child: ChildProcessWithoutNullStreams): Promise<void> {
	if (child.exitCode !== null) return;
	await new Promise<void>((resolve, reject) => {
		child.once("exit", () => resolve());
		child.once("error", reject);
	});
}

async function requestUnix(socketPath: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const client = net.createConnection(socketPath);
		let data = "";
		client.setEncoding("utf8");
		client.on("data", (chunk) => (data += chunk));
		client.on("end", () => resolve(data));
		client.on("error", reject);
	});
}

async function stopChild(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
	if (child.exitCode !== null) return;
	child.kill(signal);
	await new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			resolve();
		}, 5_000);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

describe("learning channel ownership", () => {
	it("never unlinks a preexisting live sentinel listener", async () => {
		const runtime = createIsolatedRuntime("ch-s");
		let sentinel: net.Server | undefined;
		try {
			const socketPath = runtimeSocketPath(runtime);
			let connections = 0;
			sentinel = net.createServer((socket) => {
				connections++;
				socket.end("SENTINEL\n");
			});
			await listenUnix(sentinel, socketPath);
			const before = fs.lstatSync(socketPath, { bigint: true });

			const lines = runChild(runtime.env, `
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				console.log(JSON.stringify({ status }));
				await stopLearningChannel();
				console.log(JSON.stringify({ existsAfterStop: true }));
			`);
			assert.equal(lines[0]!.status.status, "disabled");
			assert.match(String(lines[0]!.status.reason), /active|existing/i);

			const after = fs.lstatSync(socketPath, { bigint: true });
			assert.equal(after.isSocket(), true, "sentinel socket remains");
			assert.equal(after.ino, before.ino, "sentinel inode is untouched");
			assert.equal(connections, 0, "live sentinel is not probed or connected");
			const reply = await new Promise<string>((resolve, reject) => {
				const client = net.createConnection(socketPath);
				let data = "";
				client.on("data", (chunk) => (data += chunk.toString("utf8")));
				client.on("end", () => resolve(data));
				client.on("error", reject);
			});
			assert.equal(reply, "SENTINEL\n", "sentinel still serves after child stop");
			assert.equal(connections, 1);
		} finally {
			if (sentinel?.listening) await new Promise<void>((resolve) => sentinel!.close(() => resolve()));
			runtime.cleanup();
		}
	});

	it("refuses regular files/symlinks without deleting or mutating them", () => {
		const runtime = createIsolatedRuntime("ch-f");
		try {
			const socketPath = runtimeSocketPath(runtime);
			fs.writeFileSync(socketPath, "synthetic regular file", { mode: 0o600 });
			const lines = runChild(runtime.env, `
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				await stopLearningChannel();
				console.log(JSON.stringify({ status }));
			`);
			assert.equal(lines[0]!.status.status, "disabled");
			assert.match(String(lines[0]!.status.reason), /private socket/i);
			assert.equal(fs.readFileSync(socketPath, "utf8"), "synthetic regular file");
			fs.unlinkSync(socketPath);
			fs.symlinkSync("/tmp/not-a-channel-socket", socketPath);
			const linked = runChild(runtime.env, `
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				await stopLearningChannel();
				console.log(JSON.stringify({ status }));
			`);
			assert.equal(linked[0]!.status.status, "disabled");
			assert.equal(fs.lstatSync(socketPath).isSymbolicLink(), true);
			assert.equal(fs.readlinkSync(socketPath), "/tmp/not-a-channel-socket");
		} finally {
			runtime.cleanup();
		}
	});

	it("allows a proven stale socket restart after the owner process dies", () => {
		const runtime = createIsolatedRuntime("ch-st");
		try {
			const socketPath = runtimeSocketPath(runtime);
			const stale = spawnSync(
				process.execPath,
				[
					"--import",
					"tsx",
					"--input-type=module",
					"-e",
					`
						import net from "node:net";
						const server = net.createServer();
						server.listen(process.env.TEST_SOCKET_PATH, () => process.kill(process.pid, "SIGKILL"));
					`,
				],
				{
					cwd: path.resolve(import.meta.dirname, ".."),
					env: { ...runtime.env, TEST_SOCKET_PATH: socketPath },
					encoding: "utf8",
					timeout: CHILD_TIMEOUT_MS,
				},
			);
			assert.equal(stale.signal, "SIGKILL", stale.stderr);
			const staleStat = fs.lstatSync(socketPath, { bigint: true });
			assert.equal(staleStat.isSocket(), true, "crash left a stale socket file");

			const lines = runChild(runtime.env, `
				import fs from "node:fs";
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				const stat = status.status === "listening" ? fs.lstatSync(status.path, { bigint: true }) : null;
				const info = {
					status: status.status,
					previousIno: ${JSON.stringify(staleStat.ino.toString())},
					mode: stat ? Number(stat.mode & 0o777n).toString(8) : null,
					lastIno: stat ? stat.ino.toString() : null,
					uid: stat ? Number(stat.uid) : null,
				};
				await stopLearningChannel();
				info.existsAfterStop = fs.existsSync(${JSON.stringify(socketPath)});
				console.log(JSON.stringify(info));
			`);
			assert.equal(lines[0]!.status, "listening");
			assert.equal(lines[0]!.mode, "600");
			assert.notEqual(lines[0]!.lastIno, lines[0]!.previousIno);
			assert.equal(lines[0]!.uid, process.getuid?.() ?? null);
			assert.equal(lines[0]!.existsAfterStop, false, "owned socket is removed on stop");
		} finally {
			runtime.cleanup();
		}
	});

	it("ignores non-listening client entries when recovering a stale socket", async () => {
		const runtime = createIsolatedRuntime("ch-client");
		let sentinel: net.Server | undefined;
		let client: net.Socket | undefined;
		let accepted: net.Socket | undefined;
		try {
			const socketPath = runtimeSocketPath(runtime);
			const connected = new Promise<net.Socket>((resolve) => {
				sentinel = net.createServer((socket) => resolve(socket));
			});
			await listenUnix(sentinel!, socketPath);
			client = net.createConnection(socketPath);
			await new Promise<void>((resolve, reject) => {
				client!.once("connect", resolve);
				client!.once("error", reject);
			});
			client.on("error", () => {});
			accepted = await connected;
			accepted.on("error", () => {});
			// Closing only the listener leaves its live client entries in the
			// kernel table while the stale filesystem path can be recreated.
			sentinel!.close();
			assert.equal(fs.existsSync(socketPath), false, "closed listener removes its path");

			const stale = spawnSync(
				process.execPath,
				[
					"--import",
					"tsx",
					"--input-type=module",
					"-e",
					`
						import net from "node:net";
						const server = net.createServer();
						server.listen(process.env.TEST_SOCKET_PATH, () => process.kill(process.pid, "SIGKILL"));
					`,
				],
				{
					cwd: path.resolve(import.meta.dirname, ".."),
					env: { ...runtime.env, TEST_SOCKET_PATH: socketPath },
					encoding: "utf8",
					timeout: CHILD_TIMEOUT_MS,
				},
			);
			assert.equal(stale.signal, "SIGKILL", stale.stderr);
			assert.equal(fs.lstatSync(socketPath, { bigint: true }).isSocket(), true);

			const lines = runChild(runtime.env, `
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				await stopLearningChannel();
				console.log(JSON.stringify({ status }));
			`);
			assert.equal(lines[0]!.status.status, "listening");
			assert.equal(client.destroyed, false, "existing client connection is not touched");
		} finally {
			client?.destroy();
			accepted?.destroy();
			if (sentinel?.listening) await new Promise<void>((resolve) => sentinel!.close(() => resolve()));
			runtime.cleanup();
		}
	});

	it("recovers when an unrelated listener closes during the kernel ownership check", () => {
		const runtime = createIsolatedRuntime("ch-race");
		try {
			const socketPath = runtimeSocketPath(runtime);
			const stale = spawnSync(
				process.execPath,
				[
					"--import",
					"tsx",
					"--input-type=module",
					"-e",
					`
						import net from "node:net";
						const server = net.createServer();
						server.listen(process.env.TEST_SOCKET_PATH, () => process.kill(process.pid, "SIGKILL"));
					`,
				],
				{
					cwd: path.resolve(import.meta.dirname, ".."),
					env: { ...runtime.env, TEST_SOCKET_PATH: socketPath },
					encoding: "utf8",
					timeout: CHILD_TIMEOUT_MS,
				},
			);
			assert.equal(stale.signal, "SIGKILL", stale.stderr);
			assert.equal(fs.lstatSync(socketPath, { bigint: true }).isSocket(), true);

			const lines = runChild(runtime.env, `
				import fs from "node:fs";
				import { syncBuiltinESMExports } from "node:module";
				import net from "node:net";
				import path from "node:path";
				const decoyPath = path.join(process.env.XDG_RUNTIME_DIR, "decoy.sock");
				const decoy = net.createServer();
				await new Promise((resolve, reject) => {
					decoy.once("error", reject);
					decoy.listen(decoyPath, () => { decoy.off("error", reject); resolve(); });
				});
				fs.chmodSync(decoyPath, 0o600);
				const realStatSync = fs.statSync;
				let closedDecoy = false;
				fs.statSync = function(target, ...args) {
					if (String(target) === decoyPath && !closedDecoy) {
						closedDecoy = true;
						decoy.close();
					}
					return realStatSync.call(this, target, ...args);
				};
				syncBuiltinESMExports();
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				await stopLearningChannel();
				console.log(JSON.stringify({ closedDecoy, status }));
			`);
			assert.equal(lines[0]!.closedDecoy, true);
			assert.equal(lines[0]!.status.status, "listening");
		} finally {
			runtime.cleanup();
		}
	});

	it("owner-only cleanup leaves a replacement socket alive and serving", async () => {
		const runtime = createIsolatedRuntime("ch-r");
		let sentinel: net.Server | undefined;
		let child: ChildProcessWithoutNullStreams | undefined;
		try {
			const script = `
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				process.stdout.write(JSON.stringify({ status }) + "\\n");
				await new Promise((resolve) => process.stdin.once("data", resolve));
				await stopLearningChannel();
				process.stdout.write(JSON.stringify({ stopped: true }) + "\\n");
			`;
			const interactive = spawnInteractive(runtime.env, script);
			child = interactive.child;
			const started = await interactive.nextLine();
			assert.equal(started.status.status, "listening");
			const socketPath = String(started.status.path);
			const originalIno = fs.lstatSync(socketPath, { bigint: true }).ino;

			// Replace the public path while the child still owns its listener.
			fs.unlinkSync(socketPath);
			let connections = 0;
			sentinel = net.createServer((socket) => {
				connections++;
				socket.end("REPLACEMENT\n");
			});
			await listenUnix(sentinel, socketPath);
			const replacementIno = fs.lstatSync(socketPath, { bigint: true }).ino;
			assert.notEqual(replacementIno, originalIno);

			child!.stdin.end("stop\n");
			const stopped = await interactive.nextLine();
			assert.equal(stopped.stopped, true);
			await waitForExit(child!);
			child = undefined;
			const current = fs.lstatSync(socketPath, { bigint: true });
			assert.equal(current.isSocket(), true);
			assert.equal(current.ino, replacementIno, "replacement inode survives child close/stop");
			const reply = await new Promise<string>((resolve, reject) => {
				const client = net.createConnection(socketPath);
				let data = "";
				client.on("data", (chunk) => (data += chunk.toString("utf8")));
				client.on("end", () => resolve(data));
				client.on("error", reject);
			});
			assert.equal(reply, "REPLACEMENT\n");
			assert.equal(connections, 1);
		} finally {
			if (child) await stopChild(child);
			if (sentinel?.listening) await new Promise<void>((resolve) => sentinel!.close(() => resolve()));
			runtime.cleanup();
		}
	});

	it("recovers stale sockets repeatedly and concurrently with unrelated isolated channels", async () => {
		const targets = [createIsolatedRuntime("ch-par-a"), createIsolatedRuntime("ch-par-b")];
		const unrelated = [createIsolatedRuntime("ch-par-u1"), createIsolatedRuntime("ch-par-u2")];
		// Track every spawned interactive child immediately: if startup or an
		// assertion fails inside Promise.all/startHold, finally must still kill
		// it or the node:test worker stays alive on leaked stdio handles.
		const spawnedChildren = new Set<ChildProcessWithoutNullStreams>();
		const holdScript = `
			const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
			const status = startLearningChannel();
			process.stdout.write(JSON.stringify({ status }) + "\\n");
			await new Promise((resolve) => process.stdin.once("data", resolve));
			await stopLearningChannel();
			process.stdout.write(JSON.stringify({ stopped: true }) + "\\n");
		`;
		const startHold = async (runtime: ReturnType<typeof createIsolatedRuntime>) => {
			const interactive = spawnInteractive(runtime.env, holdScript);
			spawnedChildren.add(interactive.child);
			const started = await interactive.nextLine();
			assert.equal(started.status.status, "listening");
			return { interactive, socketPath: String(started.status.path) };
		};
		const stopHold = async (hold: { interactive: Awaited<ReturnType<typeof spawnInteractive>>; socketPath: string }) => {
			hold.interactive.child.stdin.end("stop\n");
			assert.equal((await hold.interactive.nextLine()).stopped, true);
			await waitForExit(hold.interactive.child);
			assert.equal(fs.existsSync(hold.socketPath), false);
		};
		const makeStale = (runtime: ReturnType<typeof createIsolatedRuntime>, socketPath: string) => {
			const stale = spawnSync(
				process.execPath,
				[
					"--import",
					"tsx",
					"--input-type=module",
					"-e",
					`
						import net from "node:net";
						const server = net.createServer();
						server.listen(process.env.TEST_SOCKET_PATH, () => process.kill(process.pid, "SIGKILL"));
					`,
				],
				{
					cwd: path.resolve(import.meta.dirname, ".."),
					env: { ...runtime.env, TEST_SOCKET_PATH: socketPath },
					encoding: "utf8",
					timeout: CHILD_TIMEOUT_MS,
				},
			);
			assert.equal(stale.signal, "SIGKILL", stale.stderr);
			assert.equal(fs.lstatSync(socketPath, { bigint: true }).isSocket(), true);
		};
		let unrelatedHolds: Array<Awaited<ReturnType<typeof startHold>>> = [];
		try {
			const startedUnrelated = await Promise.all(unrelated.map(startHold));
			unrelatedHolds = startedUnrelated;
			const unrelatedInodes = startedUnrelated.map((hold) => fs.lstatSync(hold.socketPath, { bigint: true }).ino);

			// Repeat recovery in one runtime while both unrelated listeners stay live.
			const firstPath = runtimeSocketPath(targets[0]!);
			makeStale(targets[0]!, firstPath);
			const firstRecovery = await startHold(targets[0]!);
			assert.equal(firstRecovery.socketPath, firstPath);
			await stopHold(firstRecovery);

			// Concurrent recovery in two runtimes with the same unrelated listeners.
			const secondPath = runtimeSocketPath(targets[1]!);
			const concurrentPaths = [firstPath, secondPath];
			for (let i = 0; i < targets.length; i++) {
				makeStale(targets[i]!, concurrentPaths[i]!);
			}
			const concurrentHolds = await Promise.all(targets.map(startHold));
			assert.deepEqual(
				concurrentHolds.map((hold) => hold.socketPath),
				concurrentPaths,
			);
			await Promise.all(concurrentHolds.map(stopHold));

			for (let i = 0; i < startedUnrelated.length; i++) {
				const hold = startedUnrelated[i]!;
				const current = fs.lstatSync(hold.socketPath, { bigint: true });
				assert.equal(current.isSocket(), true);
				assert.equal(current.ino, unrelatedInodes[i], "unrelated listener socket is untouched");
			}
		} finally {
			for (const hold of unrelatedHolds) {
				if (hold.interactive.child.exitCode === null) {
					hold.interactive.child.stdin.end("stop\n");
					await new Promise<void>((resolve) => {
						const timer = setTimeout(() => {
							hold.interactive.child.kill("SIGKILL");
							resolve();
						}, 5_000);
						hold.interactive.child.once("exit", () => {
							clearTimeout(timer);
							resolve();
						});
					});
				}
			}
			for (const child of spawnedChildren) {
				if (child.exitCode === null) await stopChild(child);
			}
			for (const runtime of [...targets, ...unrelated]) runtime.cleanup();
		}
	});

	it("recovers a killed channel's stale public/private hardlinks by exact identity", async () => {
		const runtime = createIsolatedRuntime("ch-crash");
		let child: ChildProcessWithoutNullStreams | undefined;
		try {
			const script = `
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				process.stdout.write(JSON.stringify({ status }) + "\\n");
				await new Promise((resolve) => process.stdin.once("data", resolve));
				await stopLearningChannel();
			`;
			const interactive = spawnInteractive(runtime.env, script);
			child = interactive.child;
			const started = await interactive.nextLine();
			assert.equal(started.status.status, "listening");
			const socketPath = String(started.status.path);
			const base = runtime.env.XDG_RUNTIME_DIR!;
			const tempNames = () => fs.readdirSync(base).filter((name) => /^\.lh[0-9a-f]{10}$/.test(name));
			assert.equal(tempNames().length, 1, "one private temp link is retained while active");
			const tempPath = path.join(base, tempNames()[0]!);
			const before = fs.lstatSync(socketPath, { bigint: true });
			assert.equal(before.nlink, 2n);
			assert.equal(fs.lstatSync(tempPath, { bigint: true }).ino, before.ino);

			child.kill("SIGKILL");
			await waitForExit(child);
			child = undefined;
			assert.equal(fs.lstatSync(socketPath, { bigint: true }).ino, before.ino);
			assert.equal(fs.lstatSync(tempPath, { bigint: true }).ino, before.ino);

			const lines = runChild(runtime.env, `
				import fs from "node:fs";
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				await stopLearningChannel();
				const tempLeftovers = fs.readdirSync(process.env.XDG_RUNTIME_DIR).filter((name) => /^\.lh[0-9a-f]{10}$/.test(name));
				const publicExists = fs.existsSync(${JSON.stringify(socketPath)});
				console.log(JSON.stringify({ status, tempLeftovers, publicExists }));
			`);
			assert.equal(lines[0]!.status.status, "listening");
			assert.deepEqual(lines[0]!.tempLeftovers, []);
			assert.equal(lines[0]!.publicExists, false);
		} finally {
			if (child) await stopChild(child);
			runtime.cleanup();
		}
	});

	it("refuses a hardlinked live listener without touching either path", async () => {
		const runtime = createIsolatedRuntime("ch-hl");
		let sentinel: net.Server | undefined;
		try {
			const socketPath = runtimeSocketPath(runtime);
			const sourcePath = path.join(path.dirname(socketPath), "source.sock");
			let connections = 0;
			sentinel = net.createServer((socket) => {
				connections++;
				socket.end("HARDLINK\n");
			});
			await listenUnix(sentinel, sourcePath);
			fs.linkSync(sourcePath, socketPath);
			const before = fs.lstatSync(socketPath, { bigint: true });
			assert.equal(fs.lstatSync(sourcePath, { bigint: true }).ino, before.ino);

			const lines = runChild(runtime.env, `
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				await stopLearningChannel();
				console.log(JSON.stringify({ status }));
			`);
			assert.equal(lines[0]!.status.status, "disabled");
			assert.match(String(lines[0]!.status.reason), /active|ambiguous|multiple|verify|relative/i);
			const after = fs.lstatSync(socketPath, { bigint: true });
			assert.equal(after.isSocket(), true);
			assert.equal(after.ino, before.ino, "hardlinked socket inode is untouched");
			assert.equal(fs.lstatSync(sourcePath, { bigint: true }).ino, before.ino);
			assert.equal(connections, 0, "hardlinked listener is never probed or connected");
			assert.equal(await requestUnix(socketPath), "HARDLINK\n");
			assert.equal(connections, 1);
		} finally {
			if (sentinel?.listening) await new Promise<void>((resolve) => sentinel!.close(() => resolve()));
			runtime.cleanup();
		}
	});

	it("refuses a renamed live listener without touching the socket", async () => {
		const runtime = createIsolatedRuntime("ch-rn");
		let sentinel: net.Server | undefined;
		try {
			const socketPath = runtimeSocketPath(runtime);
			const sourcePath = path.join(runtime.env.XDG_RUNTIME_DIR!, "alias-source.sock");
			let connections = 0;
			sentinel = net.createServer((socket) => {
				connections++;
				socket.end("RENAMED\n");
			});
			await listenUnix(sentinel, sourcePath);
			fs.renameSync(sourcePath, socketPath);
			const before = fs.lstatSync(socketPath, { bigint: true });

			const lines = runChild(runtime.env, `
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				await stopLearningChannel();
				console.log(JSON.stringify({ status }));
			`);
			assert.equal(lines[0]!.status.status, "disabled");
			assert.match(String(lines[0]!.status.reason), /active|ambiguous|multiple|verify|relative/i);
			const after = fs.lstatSync(socketPath, { bigint: true });
			assert.equal(after.isSocket(), true);
			assert.equal(after.ino, before.ino, "renamed live socket inode is untouched");
			assert.equal(connections, 0, "renamed listener is never probed or connected");
			assert.equal(await requestUnix(socketPath), "RENAMED\n");
			assert.equal(connections, 1);
		} finally {
			if (sentinel?.listening) await new Promise<void>((resolve) => sentinel!.close(() => resolve()));
			runtime.cleanup();
		}
	});

	it("refuses a renamed live listener outside the runtime directory without touching it", async () => {
		const runtime = createIsolatedRuntime("ch-rn-out");
		let sentinel: net.Server | undefined;
		let outside: string | undefined;
		try {
			const socketPath = runtimeSocketPath(runtime);
			outside = fs.mkdtempSync(path.join(path.dirname(runtime.root), "lh-alias-outside-"));
			fs.chmodSync(outside, 0o700);
			const sourcePath = path.join(outside, "source.sock");
			let connections = 0;
			sentinel = net.createServer((socket) => {
				connections++;
				socket.end("RENAMED-OUTSIDE\n");
			});
			await listenUnix(sentinel, sourcePath);
			fs.renameSync(sourcePath, socketPath);
			const before = fs.lstatSync(socketPath, { bigint: true });

			const lines = runChild(runtime.env, `
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				await stopLearningChannel();
				console.log(JSON.stringify({ status }));
			`);
			assert.equal(lines[0]!.status.status, "disabled");
			assert.match(String(lines[0]!.status.reason), /active|ambiguous|multiple|verify|relative/i);
			const after = fs.lstatSync(socketPath, { bigint: true });
			assert.equal(after.isSocket(), true);
			assert.equal(after.ino, before.ino, "outside-renamed socket inode is untouched");
			assert.equal(connections, 0, "outside-renamed listener is never probed or connected");
			assert.equal(await requestUnix(socketPath), "RENAMED-OUTSIDE\n");
			assert.equal(connections, 1);
		} finally {
			if (sentinel?.listening) await new Promise<void>((resolve) => sentinel!.close(() => resolve()));
			if (outside) fs.rmSync(outside, { recursive: true, force: true });
			runtime.cleanup();
		}
	});

	it("refuses a relative-path live listener without touching the socket", async () => {
		const runtime = createIsolatedRuntime("ch-rel");
		let sentinel: net.Server | undefined;
		const previousCwd = process.cwd();
		try {
			const socketPath = runtimeSocketPath(runtime);
			const directory = path.dirname(socketPath);
			let connections = 0;
			sentinel = net.createServer((socket) => {
				connections++;
				socket.end("RELATIVE\n");
			});
			process.chdir(directory);
			await listenUnix(sentinel, "learning.sock");
			const before = fs.lstatSync(socketPath, { bigint: true });

			const lines = runChild(runtime.env, `
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				await stopLearningChannel();
				console.log(JSON.stringify({ status }));
			`);
			assert.equal(lines[0]!.status.status, "disabled");
			assert.match(String(lines[0]!.status.reason), /active|ambiguous|multiple|verify|relative/i);
			const after = fs.lstatSync(socketPath, { bigint: true });
			assert.equal(after.isSocket(), true);
			assert.equal(after.ino, before.ino, "relative-bound socket inode is untouched");
			assert.equal(connections, 0, "relative-bound listener is never probed or connected");
			assert.equal(await requestUnix(socketPath), "RELATIVE\n");
			assert.equal(connections, 1);
		} finally {
			process.chdir(previousCwd);
			if (sentinel?.listening) await new Promise<void>((resolve) => sentinel!.close(() => resolve()));
			runtime.cleanup();
		}
	});

	it("refuses an overlong Unix socket path instead of truncating it", () => {
		const runtime = createIsolatedRuntime("ch-long");
		try {
			const longBase = path.join(runtime.env.XDG_RUNTIME_DIR!, "l".repeat(80));
			fs.mkdirSync(longBase, { mode: 0o700 });
			fs.chmodSync(longBase, 0o700);
			const lines = runChild({ ...runtime.env, XDG_RUNTIME_DIR: longBase }, `
				const { learningChannelPath, startLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				console.log(JSON.stringify({ path: learningChannelPath(), status }));
			`);
			assert.equal(lines[0]!.path, null);
			assert.equal(lines[0]!.status.status, "disabled");
			assert.match(String(lines[0]!.status.reason), /too long/i);
		} finally {
			runtime.cleanup();
		}
	});

	it("fails safe when a second process tries to own an active channel", async () => {
		const runtime = createIsolatedRuntime("ch-c");
		let child: ChildProcessWithoutNullStreams | undefined;
		try {
			const script = `
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				process.stdout.write(JSON.stringify({ status }) + "\\n");
				await new Promise((resolve) => process.stdin.once("data", resolve));
				await stopLearningChannel();
				process.stdout.write(JSON.stringify({ stopped: true }) + "\\n");
			`;
			const first = spawnInteractive(runtime.env, script);
			child = first.child;
			const started = await first.nextLine();
			assert.equal(started.status.status, "listening");
			const socketPath = String(started.status.path);
			const before = fs.lstatSync(socketPath, { bigint: true });

			const second = runChild(runtime.env, `
				const { startLearningChannel, stopLearningChannel } = await import("./src/server/learning-channel.ts");
				const status = startLearningChannel();
				await stopLearningChannel();
				console.log(JSON.stringify({ status }));
			`);
			assert.equal(second[0]!.status.status, "disabled");
			assert.match(String(second[0]!.status.reason), /owned|active|existing/i);
			const after = fs.lstatSync(socketPath, { bigint: true });
			assert.equal(after.isSocket(), true);
			assert.equal(after.ino, before.ino, "active owner's socket survives contender");

			child.stdin.end("stop\n");
			assert.equal((await first.nextLine()).stopped, true);
			await waitForExit(child!);
			child = undefined;
			assert.equal(fs.existsSync(socketPath), false);
		} finally {
			if (child) await stopChild(child);
			runtime.cleanup();
		}
	});
});
