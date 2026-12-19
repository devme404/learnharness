import { extendTodayQueue, QueueServiceError } from "@/src/server";

export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** POST /api/queue/extend — explicit learner-only daily queue extension. */
export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!isRecord(body)) {
    return Response.json({ error: "Body must be a JSON object" }, { status: 400 });
  }
  try {
    const result = await extendTodayQueue(body as never);
    return Response.json(result);
  } catch (err) {
    if (err instanceof QueueServiceError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    return Response.json(
      {
        error:
          err instanceof Error ? err.message : "Failed to extend today's queue",
      },
      { status: 500 },
    );
  }
}
