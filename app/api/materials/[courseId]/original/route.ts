import { MaterialError, readMaterialOriginal } from "@/src/server";
import type { MaterialKind } from "@/src/core";

export const dynamic = "force-dynamic";

const KINDS = new Set<MaterialKind>([
  "course_file",
  "mineru",
  "insight",
  "local_file",
]);

/** POST /api/materials/[courseId]/original — controlled PDF bytes for one
 *  selected source. No client path, URL or arbitrary root is accepted. */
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
  const raw = body as Record<string, unknown>;
  const kind = raw.kind;
  const sourceId = raw.sourceId;
  const revision = raw.revision;
  const bindingKey = raw.bindingKey;
  if (typeof kind !== "string" || !KINDS.has(kind as MaterialKind)) {
    return Response.json({ error: "Unknown material kind" }, { status: 400 });
  }
  if (typeof sourceId !== "string" || !sourceId) {
    return Response.json({ error: "sourceId is required" }, { status: 400 });
  }
  if (revision !== undefined && typeof revision !== "string") {
    return Response.json({ error: "revision must be a string" }, { status: 400 });
  }
  if (bindingKey !== undefined && typeof bindingKey !== "string") {
    return Response.json({ error: "bindingKey must be a string" }, { status: 400 });
  }
  try {
    const original = await readMaterialOriginal(
      courseId,
      kind as MaterialKind,
      sourceId,
      {
        ...(typeof revision === "string" ? { revision } : {}),
        ...(typeof bindingKey === "string" ? { bindingKey } : {}),
      },
    );
    return new Response(Buffer.from(original.bytes), {
      status: 200,
      headers: {
        "Content-Type": original.mimeType,
        "Content-Length": String(original.bytes.byteLength),
        "Cache-Control": "no-store",
        ETag: `"${original.revision}"`,
        "X-Material-Revision": original.revision,
        "X-Material-Source-Sha256": original.sourceSha256,
        "X-Material-Binding-Key": encodeURIComponent(original.bindingKey),
        ...(original.markdownSha256
          ? { "X-Material-Markdown-Sha256": original.markdownSha256 }
          : {}),
      },
    });
  } catch (err) {
    if (err instanceof MaterialError) {
      return Response.json(
        { error: err.message, code: err.code },
        { status: err.status },
      );
    }
    return Response.json(
      { error: "Could not read the material original" },
      { status: 500 },
    );
  }
}
