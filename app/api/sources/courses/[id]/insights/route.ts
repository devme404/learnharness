import { readCourseInsights } from "@/src/server";

export const dynamic = "force-dynamic";

/** GET /api/sources/courses/<id>/insights — extracted lecture insights, read-only. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const result = await readCourseInsights(id);
	return Response.json(result);
}
