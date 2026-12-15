import {
  discoverAssignmentAssociations,
  LearningAssociationError,
} from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const courseId = url.searchParams.get("courseId") ?? "";
  const offset = Number(url.searchParams.get("offset") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? "50");
  try {
    const result = await discoverAssignmentAssociations(
      courseId,
      Number.isFinite(offset) ? offset : 0,
      Number.isFinite(limit) ? limit : 50,
    );
    return Response.json(result);
  } catch (err) {
    if (err instanceof LearningAssociationError) {
      return Response.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return Response.json({ error: "Failed to discover assignments" }, { status: 500 });
  }
}
