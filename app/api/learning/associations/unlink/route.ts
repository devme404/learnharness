import { LearningAssociationError, unlinkAssignmentAssociation } from "@/src/server";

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
  if (!isRecord(body) || typeof body.courseId !== "string" || typeof body.assignmentId !== "string") {
    return Response.json({ error: "courseId and assignmentId are required" }, { status: 400 });
  }
  try {
    const result = await unlinkAssignmentAssociation(body.courseId, body.assignmentId);
    return Response.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof LearningAssociationError) {
      return Response.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return Response.json({ error: "Failed to unlink assignment" }, { status: 500 });
  }
}
