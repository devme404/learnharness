import { readCourseSourceCatalog } from "@/src/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/sources/courses?q= — Personal System's course catalogue, read-only.
 * `status: "unavailable"` means the source is down; it is never an empty list
 * pretending there are no courses.
 */
export async function GET(req: Request) {
	const query = new URL(req.url).searchParams.get("q") ?? "";
	const result = await readCourseSourceCatalog(query);
	return Response.json(result, { status: 200 });
}
