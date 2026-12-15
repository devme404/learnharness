import {
  LearningAssociationError,
  recommendAssignmentScope,
  type RecommendScopeInput,
} from "@/src/server";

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
  if (!isRecord(body) || typeof body.courseId !== "string") {
    return Response.json({ error: "courseId is required" }, { status: 400 });
  }
  try {
    const result = await recommendAssignmentScope(body as unknown as RecommendScopeInput);
    return Response.json(result);
  } catch (err) {
    if (err instanceof LearningAssociationError) {
      return Response.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return Response.json({ error: "Failed to recommend scope" }, { status: 500 });
  }
}
