/**
 * Continuous chapter preparation status/trigger route.
 *
 * GET is a read-only projection of the current two-ready buffer, persisted
 * opt-out and failure backoff; automatic passes are triggered server-side by
 * the chapter-preparation event watcher. POST is reserved for explicit user
 * actions: "retry" bypasses backoff for manual retry; "set_enabled" persists
 * the automatic opt-out/opt-in preference. "run"/"prepare" remain available
 * for explicit callers and route tests.
 */
import {
  getChapterPreparationStatus,
  readChapterPreparationState,
  retryChapterPreparation,
  runChapterPreparation,
  setChapterPreparationEnabled,
} from "@/src/server";

export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function GET() {
  try {
    return Response.json(getChapterPreparationStatus());
  } catch (err) {
    return Response.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to read chapter preparation status",
      },
      { status: 500 },
    );
  }
}

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!isRecord(body)) {
    return Response.json(
      { error: "Body must be a JSON object" },
      { status: 400 },
    );
  }

  const rawAction = body.action;
  const action =
    rawAction === undefined
      ? typeof body.enabled === "boolean"
        ? "set_enabled"
        : "run"
      : rawAction;

  try {
    if (action === "set_enabled" || action === "toggle") {
      const enabled =
        action === "toggle"
          ? !readChapterPreparationState().enabled
          : body.enabled;
      if (typeof enabled !== "boolean") {
        return Response.json(
          { error: "enabled must be a boolean" },
          { status: 400 },
        );
      }
      setChapterPreparationEnabled(enabled);
      const status = getChapterPreparationStatus();
      return Response.json({ ok: true, status });
    }

    if (action === "run" || action === "prepare") {
      if (body.force === true || body.retry === true) {
        const result = await retryChapterPreparation({
          ...(typeof body.chapterId === "string"
            ? { chapterId: body.chapterId }
            : {}),
        });
        return Response.json({ ok: true, ...result });
      }
      const result = await runChapterPreparation();
      return Response.json({ ok: true, ...result });
    }

    if (action === "retry") {
      const chapterId =
        typeof body.chapterId === "string" && body.chapterId.trim().length > 0
          ? body.chapterId.trim()
          : undefined;
      const result = await retryChapterPreparation(
        chapterId ? { chapterId } : {},
      );
      return Response.json({ ok: true, ...result });
    }

    return Response.json(
      { error: "action must be 'run', 'retry', 'set_enabled', or 'toggle'" },
      { status: 400 },
    );
  } catch (err) {
    return Response.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Chapter preparation operation failed",
      },
      { status: 500 },
    );
  }
}
