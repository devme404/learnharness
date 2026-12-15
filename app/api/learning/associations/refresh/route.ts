import { refreshAssignmentAssociations } from "@/src/server";

export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function POST(req: Request) {
  const raw = await req.json().catch(() => ({}));
  const courseId =
    isRecord(raw) && typeof raw.courseId === "string" ? raw.courseId : undefined;
  const result = await refreshAssignmentAssociations({ courseId });
  return Response.json(result);
}
