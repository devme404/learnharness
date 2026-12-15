/**
 * R3 local Unix Domain Socket listener (Linux only).
 *
 * The existing app process owns this socket; there is no separate daemon,
 * TCP port, port probing or wake-up path. A private runtime directory and a
 * 0600 socket enforce same-user access at the filesystem boundary. Requests
 * are fixed operations with bounded size, strict validation and a timeout;
 * responses are bounded and write nothing.
 */

import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  handleLearningChannelRequest,
  LEARNING_CHANNEL_PROTOCOL,
  LearningChannelError,
} from "./learning-channel-service.ts";

export const LEARNING_CHANNEL_MAX_REQUEST_BYTES = 256 * 1024;
export const LEARNING_CHANNEL_MAX_RESPONSE_BYTES = 1024 * 1024;
export const LEARNING_CHANNEL_TIMEOUT_MS = 1500;

export interface ChannelStatus {
  status: "listening" | "disabled";
  path?: string;
  reason?: string;
}

interface ChannelGlobalState {
  __lhLearningChannel?: {
    server?: net.Server;
    path?: string;
    status: ChannelStatus;
  };
}

function state(): NonNullable<ChannelGlobalState["__lhLearningChannel"]> {
  const globals = globalThis as typeof globalThis & ChannelGlobalState;
  return (globals.__lhLearningChannel ??= { status: { status: "disabled" } });
}

function privateRuntimeDirectory(): { base: string; directory: string } | "disabled" {
  if (process.platform !== "linux") return "disabled";
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid === null) return "disabled";
  const configured = process.env.XDG_RUNTIME_DIR?.trim();
  const base = configured
    ? path.resolve(configured)
    : fs.existsSync(`/run/user/${uid}`)
      ? `/run/user/${uid}`
      : "";
  if (!base) return "disabled";
  try {
    const stat = fs.statSync(base);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
      return "disabled";
    }
    const directory = path.join(base, "dtudy");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dirStat = fs.statSync(directory);
    if (!dirStat.isDirectory() || dirStat.uid !== uid) return "disabled";
    if ((dirStat.mode & 0o777) !== 0o700) fs.chmodSync(directory, 0o700);
    return { base, directory };
  } catch {
    return "disabled";
  }
}

export function learningChannelPath(): string | null {
  const runtime = privateRuntimeDirectory();
  if (runtime === "disabled") return null;
  return path.join(runtime.directory, "learning.sock");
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
  const socketPath = path.join(runtime.directory, "learning.sock");
  try {
    if (fs.existsSync(socketPath)) {
      const existing = fs.lstatSync(socketPath);
      const uid = typeof process.getuid === "function" ? process.getuid() : -1;
      if (!existing.isSocket() || existing.uid !== uid) {
        current.status = {
          status: "disabled",
          path: socketPath,
          reason: "Existing channel path is not a private socket owned by this user",
        };
        return current.status;
      }
      fs.unlinkSync(socketPath);
    }
    const server = net.createServer((socket) => {
      void handleConnection(socket, options.now);
    });
    server.on("error", () => {
      current.status = {
        status: "disabled",
        path: socketPath,
        reason: "Learning channel listener failed",
      };
    });
    server.listen(socketPath, () => {
      try {
        fs.chmodSync(socketPath, 0o600);
      } catch {
        /* permissions are verified on client connect */
      }
      server.unref();
    });
    try {
      fs.chmodSync(socketPath, 0o600);
    } catch {
      /* the listen callback retries once binding is visible */
    }
    server.unref();
    current.server = server;
    current.path = socketPath;
    current.status = { status: "listening", path: socketPath };
    return current.status;
  } catch {
    current.status = {
      status: "disabled",
      path: socketPath,
      reason: "Learning channel could not start",
    };
    return current.status;
  }
}

export async function stopLearningChannel(): Promise<void> {
  const current = state();
  const server = current.server;
  current.server = undefined;
  if (server) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
  if (current.path) {
    try {
      fs.unlinkSync(current.path);
    } catch {
      /* already removed */
    }
  }
  current.path = undefined;
  current.status = {
    status: "disabled",
    reason: "Learning channel stopped",
  };
}

/** Exposed for diagnostics/tests: the owner-only runtime directory name. */
export function learningChannelUserLabel(): string {
  return os.userInfo().username;
}
