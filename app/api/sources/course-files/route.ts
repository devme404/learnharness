import { readCourseFiles } from "@/src/server";

export const dynamic = "force-dynamic";

/** GET /api/sources/course-files?q= — file metadata only; nothing is copied. */
export async function GET(req: Request) {
	const query = new URL(req.url).searchParams.get("q") ?? "";
	const result = await readCourseFiles(query);
	return Response.json(result);
}
