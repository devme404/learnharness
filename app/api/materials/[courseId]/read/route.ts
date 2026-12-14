import { readMaterial, MaterialError } from "@/src/server";
import type { MaterialKind } from "@/src/core";

export const dynamic = "force-dynamic";

const KINDS = new Set<MaterialKind>([
  "course_file",
  "mineru",
  "insight",
  "local_file",
]);

/** POST /api/materials/<courseId>/read — read one selected source, metadata-only lists stay metadata-only. */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ courseId: string }> },
) {
  const { courseId } = await params;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return Response.json({ error: "Body must be an object" }, { status: 400 });
  }
  const kind = (body as { kind?: unknown }).kind;
  const sourceId = (body as { sourceId?: unknown }).sourceId;
  if (typeof kind !== "string" || !KINDS.has(kind as MaterialKind)) {
    return Response.json({ error: "Unknown material kind" }, { status: 400 });
  }
  if (typeof sourceId !== "string" || !sourceId) {
    return Response.json({ error: "sourceId is required" }, { status: 400 });
  }
  try {
    const result = await readMaterial(courseId, kind as MaterialKind, sourceId);
    return Response.json(result);
  } catch (err) {
    if (err instanceof MaterialError) {
      return Response.json(
        { error: err.message, code: err.code },
        { status: err.status },
      );
    }
    return Response.json(
      { error: "Could not read this material" },
      { status: 500 },
    );
  }
}
