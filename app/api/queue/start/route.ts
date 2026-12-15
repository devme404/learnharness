import { startQueueActivity } from "@/src/server";

export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!isRecord(body) || typeof body.activityRef !== "string") {
    return Response.json({ error: "activityRef is required" }, { status: 400 });
  }
  const result = await startQueueActivity(body.activityRef);
  const status =
    result.status === "invalid"
      ? 400
      : result.status === "stale_day" ||
          result.status === "archived" ||
          result.status === "expired"
        ? 409
        : result.status === "unavailable"
          ? 503
          : 200;
  return Response.json(result, { status });
}
