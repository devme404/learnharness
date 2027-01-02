/**
 * R3 local Unix Domain Socket listener (Linux only).
 *
 * The existing app process owns this socket; there is no separate daemon,
 * TCP port, port probing or wake-up path. A private runtime directory and a
 * 0600 socket enforce same-user access at the filesystem boundary. Requests
 * are fixed operations with bounded size, strict validation and a timeout;
 * responses are bounded and write nothing.
 */

import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { isBuildInert, isIsolatedRuntime } from "../../config.ts";
import {
  handleLearningChannelRequest,
  LEARNING_CHANNEL_PROTOCOL,
  LearningChannelError,
} from "./learning-channel-service.ts";

export const LEARNING_CHANNEL_MAX_REQUEST_BYTES = 256 * 1024;
export const LEARNING_CHANNEL_MAX_RESPONSE_BYTES = 1024 * 1024;
export const LEARNING_CHANNEL_TIMEOUT_MS = 1500;
const MAX_UNIX_SOCKET_PATH_BYTES = 108;

export interface ChannelStatus {
  status: "listening" | "disabled";
  path?: string;
  reason?: string;
}

interface SocketIdentity {
  dev: bigint;
  ino: bigint;
}

interface ChannelState {
  server?: net.Server;
  lock?: net.Server;
  path?: string;
  tempPath?: string;
  identity?: SocketIdentity;
  status: ChannelStatus;
}

interface ChannelGlobalState {
  __lhLearningChannel?: ChannelState;
}

function state(): ChannelState {
  const globals = globalThis as typeof globalThis & ChannelGlobalState;
  return (globals.__lhLearningChannel ??= { status: { status: "disabled" } });
}

function currentUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function identityOf(stat: fs.BigIntStats): SocketIdentity {
  return { dev: stat.dev, ino: stat.ino };
}

function sameIdentity(stat: fs.BigIntStats, identity: SocketIdentity): boolean {
  return stat.dev === identity.dev && stat.ino === identity.ino;
}

function lstatMaybe(file: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

interface BoundUnixSocket {
  path: string;
}

const LISTENING_SOCKET_FLAG = 0x10000;

/** Kernel-bound listening Unix socket entries from /proc/net/unix. Client and
 *  other non-listening entries cannot own a listening socket, so they are
 *  ignored. Null means the platform view is unavailable, so ownership cannot
 *  be proven safely. */
function boundUnixSockets(): BoundUnixSocket[] | null {
  try {
    const raw = fs.readFileSync("/proc/net/unix", "utf8");
    const sockets: BoundUnixSocket[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      const match = /^\s*[0-9a-fA-F]+:\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+\S+(?:\s+(.*))?$/.exec(line);
      if (!match) continue;
      const flags = Number.parseInt(match[3]!, 16);
      if (!Number.isFinite(flags) || (flags & LISTENING_SOCKET_FLAG) === 0) continue;
      const socketPath = match[6];
      if (!socketPath || socketPath.startsWith("@")) continue;
      sockets.push({ path: socketPath });
    }
    return sockets;
  } catch {
    return null;
  }
}

interface AncestorMetadata {
  dev: bigint;
  uid: bigint;
  mode: bigint;
}

/** Metadata of the nearest existing ancestor: a missing bound path on another
 *  filesystem, or in a directory we cannot write, cannot be a rename/hard-link
 *  alias of the target inode. */
function nearestExistingAncestor(target: string): AncestorMetadata | null {
  let current = path.resolve(target);
  for (;;) {
    try {
      const stat = fs.lstatSync(current, { bigint: true });
      return { dev: stat.dev, uid: stat.uid, mode: stat.mode };
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

const PRIVATE_TEMP_LINK = /^\.lh[0-9a-f]{10}$/;

/** Direct private runtime-base entries matching our temporary bind-link
 *  naming and exact socket identity. Bounded to this owner-only directory;
 *  never inspects unrelated paths or process fd tables. */
function privateTempLinks(
  base: string,
  identity: SocketIdentity,
  uid: number,
  exclude: string,
): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(base);
  } catch {
    return [];
  }
  const links: string[] = [];
  for (const name of names) {
    if (!PRIVATE_TEMP_LINK.test(name)) continue;
    const candidate = path.join(base, name);
    if (candidate === exclude) continue;
    try {
      const stat = fs.lstatSync(candidate, { bigint: true });
      if (stat.isSocket() && stat.uid === BigInt(uid) && sameIdentity(stat, identity)) {
        links.push(candidate);
      }
    } catch {
      /* vanished or unreadable entry is not a proven sibling link */
    }
  }
  return links;
}

function isWithinRoots(candidate: string, roots: readonly string[]): boolean {
  const resolved = path.resolve(candidate);
  return roots.some((root) => resolved === root || resolved.startsWith(root + path.sep));
}

function socketProtectedRoots(socketPath: string): string[] {
  const roots = [path.dirname(path.dirname(socketPath))];
  const isolatedRoot = process.env.LH_ISOLATED_RUNTIME_ROOT?.trim();
  if (isolatedRoot && path.isAbsolute(isolatedRoot)) roots.push(path.resolve(isolatedRoot));
  return roots;
}

interface SocketAliasAmbiguity {
  entry: BoundUnixSocket;
  reason: string;
}

interface SocketAliasCheck {
  refusal: string | null;
  ambiguous: SocketAliasAmbiguity[];
}

/** Refuse when any live/ambiguous kernel binding could share or alias the
 *  target socket file. Uses only /proc/net/unix metadata, target-relative
 *  filesystem metadata and bounded private-directory entries; never probes,
 *  connects to or signals another socket, and never scans process fd tables.
 *  Ambiguous candidates are returned for a fresh kernel-state recheck. */
function socketAliasRefusal(
  socketPath: string,
  target: SocketIdentity,
  targetDev: bigint,
  uid: number,
  bound: BoundUnixSocket[],
  protectedRoots: readonly string[],
): SocketAliasCheck {
  const ambiguous: SocketAliasAmbiguity[] = [];
  for (const entry of bound) {
    if (entry.path === socketPath) {
      return { refusal: "Learning channel socket is already active", ambiguous: [] };
    }
    if (!path.isAbsolute(entry.path)) {
      // Resolving a relative bind needs the holder's cwd. Without inspecting
      // unrelated process state, any relative kernel binding stays ambiguous.
      ambiguous.push({
        entry,
        reason: "Learning channel socket path is ambiguous with a relative Unix socket binding",
      });
      continue;
    }
    let stat: fs.BigIntStats;
    try {
      stat = fs.statSync(entry.path, { bigint: true });
    } catch {
      if (isWithinRoots(entry.path, protectedRoots)) {
        ambiguous.push({
          entry,
          reason: "Learning channel socket path is ambiguous with another live Unix socket",
        });
        continue;
      }
      const ancestor = nearestExistingAncestor(entry.path);
      if (!ancestor) {
        ambiguous.push({ entry, reason: "Cannot verify the existing learning channel socket safely" });
        continue;
      }
      if (ancestor.dev !== targetDev) continue;
      // If we cannot create entries in the nearest existing directory, this
      // user could not have bound an inode that is now our target socket.
      if (ancestor.uid !== BigInt(uid) && (ancestor.mode & 0o022n) === 0n) continue;
      ambiguous.push({ entry, reason: "Cannot verify the existing learning channel socket safely" });
      continue;
    }
    if (stat.isSocket() && sameIdentity(stat, target)) {
      return {
        refusal: "Learning channel socket is already active through another path",
        ambiguous: [],
      };
    }
  }
  return { refusal: null, ambiguous };
}

/** Recheck only ambiguous scanned entries against a fresh kernel view. A
 *  listener that closed between the scan and its filesystem metadata check is
 *  gone and cannot alias the target; entries still present in the fresh view
 *  remain fail-closed. */
function unresolvedAliasRefusal(ambiguous: readonly SocketAliasAmbiguity[]): string | null {
  if (ambiguous.length === 0) return null;
  const current = boundUnixSockets();
  if (current === null) return "Kernel Unix socket table is unavailable";
  const currentListeningPaths = new Set(current.map((entry) => entry.path));
  for (const { entry, reason } of ambiguous) {
    if (currentListeningPaths.has(entry.path)) return reason;
  }
  return null;
}

function lockAddress(socketPath: string, uid: number): string {
  const digest = createHash("sha256").update(socketPath).digest("hex").slice(0, 32);
  return `\0lh-learning-channel-lock-${uid}-${digest}`;
}

/** Kernel-scoped (Linux abstract namespace) exclusive ownership for one
 *  socket path. It disappears automatically on process death and never
 *  leaves a stale filesystem lock. */
function acquireLock(socketPath: string, uid: number): net.Server | null {
  const lock = net.createServer((socket) => socket.destroy());
  lock.on("error", () => {});
  lock.listen(lockAddress(socketPath, uid));
  if (!lock.listening) return null;
  lock.unref();
  return lock;
}

function releaseLock(lock?: net.Server): Promise<void> {
  if (!lock) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      if (!lock.listening) {
        resolve();
        return;
      }
      lock.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

/** libuv unlinks its bound temp path when the listener closes. Remove only our
 *  exact temp link first; if a replacement is present at that private path,
 *  abandon the unref'd listener rather than letting close unlink it. */
function closeOwnedServer(
  server: net.Server,
  tempPath: string | undefined,
  identity: SocketIdentity | undefined,
  uid: number | null,
): Promise<void> {
  if (tempPath && uid !== null) {
    let current: fs.BigIntStats | null;
    try {
      current = lstatMaybe(tempPath);
    } catch {
      current = null;
    }
    if (current) {
      if (!identity || !current.isSocket() || current.uid !== BigInt(uid) || !sameIdentity(current, identity)) {
        server.unref();
        return Promise.resolve();
      }
      if (!unlinkOwnedSocket(tempPath, identity, uid)) {
        server.unref();
        return Promise.resolve();
      }
    }
  }
  return closeServer(server);
}

function unlinkOwnedSocket(socketPath: string, identity: SocketIdentity, uid: number): boolean {
  try {
    const current = lstatMaybe(socketPath);
    if (!current || !current.isSocket() || current.uid !== BigInt(uid) || !sameIdentity(current, identity)) {
      return false;
    }
    fs.unlinkSync(socketPath);
    return true;
  } catch {
    /* replacement, permission or race: never remove an unproven path */
    return false;
  }
}

function disabledStatus(reason: string, socketPath?: string): ChannelStatus {
  return {
    status: "disabled",
    ...(socketPath ? { path: socketPath } : {}),
    reason,
  };
}

/** Verify a pre-existing path is a stale socket we may replace. Returns null
 *  when the path is absent or was safely removed, or a refusal reason. */
function clearStaleSocket(socketPath: string, uid: number, runtimeBase: string): string | null {
  const existing = lstatMaybe(socketPath);
  if (!existing) return null;
  if (!existing.isSocket() || existing.uid !== BigInt(uid)) {
    return "Existing channel path is not a private socket owned by this user";
  }
  const identity = identityOf(existing);
  let privateLinks: string[] = [];
  if (existing.nlink > 1n) {
    if (existing.nlink !== 2n) {
      return "Existing learning channel socket has multiple links";
    }
    privateLinks = privateTempLinks(runtimeBase, identity, uid, socketPath);
    if (privateLinks.length !== 1) {
      return "Existing learning channel socket has multiple links";
    }
  }
  const bound = boundUnixSockets();
  if (bound === null) {
    return "Kernel Unix socket table is unavailable";
  }
  const aliasCheck = socketAliasRefusal(
    socketPath,
    identity,
    existing.dev,
    uid,
    bound,
    socketProtectedRoots(socketPath),
  );
  if (aliasCheck.refusal) return aliasCheck.refusal;
  const aliasRefusal = unresolvedAliasRefusal(aliasCheck.ambiguous);
  if (aliasRefusal) return aliasRefusal;
  const beforeUnlink = lstatMaybe(socketPath);
  if (!beforeUnlink) return null;
  if (!beforeUnlink.isSocket() || beforeUnlink.uid !== BigInt(uid) || !sameIdentity(beforeUnlink, identity)) {
    return "Existing channel path changed during ownership verification";
  }
  try {
    fs.unlinkSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return "Could not remove the stale learning channel socket safely";
    }
  }
  // A crashed owner can leave its exact private temp link behind. Remove only
  // that proven stale sibling by identity; a replacement is preserved.
  for (const link of privateLinks) {
    unlinkOwnedSocket(link, identity, uid);
  }
  return null;
}

function privateRuntimeDirectory(): { base: string; directory: string } | "disabled" {
  if (process.platform !== "linux") return "disabled";
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid === null) return "disabled";
  const configured = process.env.XDG_RUNTIME_DIR?.trim();
  if (isIsolatedRuntime() && !configured) return "disabled";
  const base = configured
    ? path.resolve(/* turbopackIgnore: true */ configured)
    : fs.existsSync(/* turbopackIgnore: true */ `/run/user/${uid}`)
      ? `/run/user/${uid}`
      : "";
  if (!base) return "disabled";
  try {
    const stat = fs.lstatSync(base);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
      return "disabled";
    }
    const directory = path.join(/* turbopackIgnore: true */ base, "dtudy");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dirStat = fs.lstatSync(directory);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || dirStat.uid !== uid) return "disabled";
    if ((dirStat.mode & 0o777) !== 0o700) {
      const recheck = fs.lstatSync(directory);
      if (!recheck.isDirectory() || recheck.isSymbolicLink() || recheck.uid !== uid) return "disabled";
      fs.chmodSync(directory, 0o700);
    }
    return { base, directory };
  } catch {
    return "disabled";
  }
}

export function learningChannelPath(): string | null {
  if (isBuildInert()) return null;
  const runtime = privateRuntimeDirectory();
  if (runtime === "disabled") return null;
  const socketPath = path.join(/* turbopackIgnore: true */ runtime.directory, "learning.sock");
  return Buffer.byteLength(socketPath) <= MAX_UNIX_SOCKET_PATH_BYTES ? socketPath : null;
}

function sendJson(socket: net.Socket, value: unknown, close = true): void {
  let encoded: string;
  try {
    encoded = `${JSON.stringify(value)}\n`;
  } catch {
    encoded = `${JSON.stringify({
      ok: false,
      protocol: LEARNING_CHANNEL_PROTOCOL,
      error: { code: "internal_error", message: "Response could not be encoded" },
    })}\n`;
  }
  if (Buffer.byteLength(encoded) > LEARNING_CHANNEL_MAX_RESPONSE_BYTES) {
    encoded = `${JSON.stringify({
      ok: false,
      protocol: LEARNING_CHANNEL_PROTOCOL,
      error: { code: "response_too_large", message: "Response exceeds the size limit" },
    })}\n`;
  }
  if (close) socket.end(encoded);
  else socket.write(encoded);
}

async function handleConnection(
  socket: net.Socket,
  now?: () => number,
): Promise<void> {
  let buffer = "";
  let handled = false;
  const timer = setTimeout(() => {
    if (handled) return;
    handled = true;
    sendJson(socket, {
      ok: false,
      protocol: LEARNING_CHANNEL_PROTOCOL,
      error: { code: "timeout", message: "Request timed out" },
    });
    socket.destroy();
  }, LEARNING_CHANNEL_TIMEOUT_MS);
  timer.unref?.();
  socket.on("error", () => {
    clearTimeout(timer);
  });
  socket.on("close", () => {
    clearTimeout(timer);
  });
  socket.on("data", (chunk) => {
    if (handled) return;
    buffer += chunk.toString("utf8");
    if (Buffer.byteLength(buffer) > LEARNING_CHANNEL_MAX_REQUEST_BYTES) {
      handled = true;
      clearTimeout(timer);
      sendJson(socket, {
        ok: false,
        protocol: LEARNING_CHANNEL_PROTOCOL,
        error: { code: "request_too_large", message: "Request exceeds the size limit" },
      });
      return;
    }
    const newline = buffer.indexOf("\n");
    if (newline === -1) return;
    handled = true;
    clearTimeout(timer);
    const line = buffer.slice(0, newline).trim();
    void processLine(socket, line, now);
  });
}

async function processLine(
  socket: net.Socket,
  line: string,
  now?: () => number,
): Promise<void> {
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    sendJson(socket, {
      ok: false,
      protocol: LEARNING_CHANNEL_PROTOCOL,
      error: { code: "invalid_json", message: "Request is not valid JSON" },
    });
    return;
  }
  if (typeof request !== "object" || request === null || Array.isArray(request)) {
    sendJson(socket, {
      ok: false,
      protocol: LEARNING_CHANNEL_PROTOCOL,
      error: { code: "invalid_request", message: "Request must be an object" },
    });
    return;
  }
  const record = request as Record<string, unknown>;
  const id =
    typeof record.id === "string" || typeof record.id === "number"
      ? record.id
      : undefined;
  const base = {
    protocol: LEARNING_CHANNEL_PROTOCOL,
    ...(id !== undefined ? { id } : {}),
  };
  if (record.v !== LEARNING_CHANNEL_PROTOCOL) {
    sendJson(socket, {
      ...base,
      ok: false,
      error: {
        code: "unsupported_protocol",
        message: `Protocol version ${String(record.v)} is not supported`,
      },
    });
    return;
  }
  if (typeof record.op !== "string" || !record.op.trim()) {
    sendJson(socket, {
      ...base,
      ok: false,
      error: { code: "invalid_request", message: "op is required" },
    });
    return;
  }
  try {
    const result = handleLearningChannelRequest(
      record.op,
      record.params,
      now ? { now } : {},
    );
    sendJson(socket, { ...base, ok: true, op: record.op, result });
  } catch (err) {
    if (err instanceof LearningChannelError) {
      sendJson(socket, {
        ...base,
        ok: false,
        op: record.op,
        error: { code: err.code, message: err.message },
      });
      return;
    }
    sendJson(socket, {
      ...base,
      ok: false,
      op: record.op,
      error: { code: "internal_error", message: "Request failed" },
    });
  }
}

export function learningChannelStatus(): ChannelStatus {
  return state().status;
}

export function startLearningChannel(options: { now?: () => number } = {}): ChannelStatus {
  if (isBuildInert()) {
    return { status: "disabled", reason: "Learning channel is disabled during production builds" };
  }
  const current = state();
  if (current.status.status === "listening" && current.server) return current.status;
  if (process.platform !== "linux") {
    current.status = {
      status: "disabled",
      reason: "Realtime collaboration is only enabled on Linux",
    };
    return current.status;
  }
  const runtime = privateRuntimeDirectory();
  if (runtime === "disabled") {
    current.status = {
      status: "disabled",
      reason: "No private user runtime directory is available",
    };
    return current.status;
  }
  const uid = currentUid();
  if (uid === null) {
    current.status = {
      status: "disabled",
      reason: "No private user runtime directory is available",
    };
    return current.status;
  }
  const socketPath = path.join(/* turbopackIgnore: true */ runtime.directory, "learning.sock");
  if (Buffer.byteLength(socketPath) > MAX_UNIX_SOCKET_PATH_BYTES) {
    current.status = disabledStatus("Learning channel socket path is too long", socketPath);
    return current.status;
  }
  const lock = acquireLock(socketPath, uid);
  if (!lock) {
    current.status = disabledStatus(
      "Learning channel is already owned by another process",
      socketPath,
    );
    return current.status;
  }

  const refusal = clearStaleSocket(socketPath, uid, runtime.base);
  if (refusal) {
    void releaseLock(lock);
    current.status = disabledStatus(refusal, socketPath);
    return current.status;
  }

  // Bind to an unguessable private temporary name in the owner-only runtime
  // root, then publish the socket by an atomic non-overwriting hard link. The
  // temp link is retained while active so /proc/net/unix always points at an
  // existing owner-only socket inode; libuv keeps that temp name as its bound
  // path, and closeOwnedServer removes only our exact temp link before close.
  const tempPath = path.join(
    runtime.base,
    `.lh${randomBytes(5).toString("hex")}`,
  );
  if (Buffer.byteLength(tempPath) > MAX_UNIX_SOCKET_PATH_BYTES) {
    void releaseLock(lock);
    current.status = disabledStatus("Learning channel socket path is too long", socketPath);
    return current.status;
  }
  const server = net.createServer((socket) => {
    void handleConnection(socket, options.now);
  });
  server.on("error", () => {
    const latest = state();
    if (latest.server !== server) return;
    const latestIdentity = latest.identity;
    const latestTempPath = latest.tempPath;
    if (latestIdentity) unlinkOwnedSocket(socketPath, latestIdentity, uid);
    const activeLock = latest.lock;
    latest.server = undefined;
    latest.lock = undefined;
    latest.path = undefined;
    latest.tempPath = undefined;
    latest.identity = undefined;
    void closeOwnedServer(server, latestTempPath, latestIdentity, uid);
    void releaseLock(activeLock);
    latest.status = {
      status: "disabled",
      path: socketPath,
      reason: "Learning channel listener failed",
    };
  });
  let identity: SocketIdentity | undefined;
  let published = false;
  try {
    server.listen(tempPath);
    if (!server.listening) {
      void releaseLock(lock);
      current.status = disabledStatus("Learning channel could not start", socketPath);
      return current.status;
    }
    const tempStat = fs.lstatSync(tempPath, { bigint: true });
    if (!tempStat.isSocket() || tempStat.uid !== BigInt(uid)) {
      void closeOwnedServer(server, tempPath, undefined, uid);
      void releaseLock(lock);
      current.status = disabledStatus("Learning channel could not start", socketPath);
      return current.status;
    }
    identity = identityOf(tempStat);
    fs.chmodSync(tempPath, 0o600);
    try {
      fs.linkSync(tempPath, socketPath);
      published = true;
    } catch (error) {
      void closeOwnedServer(server, tempPath, identity, uid);
      void releaseLock(lock);
      const code = (error as NodeJS.ErrnoException).code;
      current.status = disabledStatus(
        code === "EEXIST"
          ? "Existing channel path appeared during startup"
          : "Learning channel could not start",
        socketPath,
      );
      return current.status;
    }
    server.unref();
    lock.unref();
    current.server = server;
    current.lock = lock;
    current.path = socketPath;
    current.tempPath = tempPath;
    current.identity = identity;
    current.status = { status: "listening", path: socketPath };
    return current.status;
  } catch {
    if (identity) unlinkOwnedSocket(tempPath, identity, uid);
    if (published && identity) unlinkOwnedSocket(socketPath, identity, uid);
    void closeOwnedServer(server, tempPath, identity, uid);
    void releaseLock(lock);
    current.status = disabledStatus("Learning channel could not start", socketPath);
    return current.status;
  }
}

export async function stopLearningChannel(): Promise<void> {
  const current = state();
  const server = current.server;
  const lock = current.lock;
  const socketPath = current.path;
  const tempPath = current.tempPath;
  const identity = current.identity;
  const uid = currentUid();
  current.server = undefined;
  current.lock = undefined;
  current.path = undefined;
  current.tempPath = undefined;
  current.identity = undefined;
  if (server) await closeOwnedServer(server, tempPath, identity, uid);
  if (socketPath && identity && uid !== null) {
    unlinkOwnedSocket(socketPath, identity, uid);
  }
  await releaseLock(lock);
  current.status = {
    status: "disabled",
    reason: "Learning channel stopped",
  };
}

/** Exposed for diagnostics/tests: the owner-only runtime directory name. */
export function learningChannelUserLabel(): string {
  return os.userInfo().username;
}
