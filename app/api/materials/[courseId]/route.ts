import { listCourseMaterials, MaterialError } from "@/src/server";

export const dynamic = "force-dynamic";

function nonNegative(value: string | null): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0;
}

/** GET /api/materials/<courseId> — course files, MinerU metadata, lecture insights and local files. */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ courseId: string }> },
) {
  const { courseId } = await params;
  const url = new URL(req.url);
  try {
    const result = await listCourseMaterials(courseId, {
      localOffset: nonNegative(url.searchParams.get("localOffset")),
      insightOffset: nonNegative(url.searchParams.get("insightOffset")),
    });
    return Response.json(result);
  } catch (err) {
    if (err instanceof MaterialError) {
      return Response.json(
        { error: err.message, code: err.code },
        { status: err.status },
      );
    }
    return Response.json(
      { error: "Could not load course materials" },
      { status: 500 },
    );
  }
}
