import { courseBaseline } from "@/src/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/curriculum/baseline?courseId=<id> — the outline digest a revision
 * preview must echo back. The server recomputes it inside the write lock, so a
 * preview built against older data is refused instead of merged.
 */
export async function GET(req: Request) {
	const courseId = new URL(req.url).searchParams.get("courseId")?.trim() ?? "";
	if (!courseId) {
		return Response.json({ error: "courseId is required" }, { status: 400 });
	}
	const overview = courseBaseline(courseId);
	return Response.json({ courseId, baseline: overview });
}
