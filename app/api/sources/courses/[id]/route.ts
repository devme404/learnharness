import { readCourseSource } from "@/src/server";

export const dynamic = "force-dynamic";

/** GET /api/sources/courses/<id> — one course source for a binding check. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const result = await readCourseSource(id);
	return Response.json(result, { status: result.status === "ready" ? 200 : 404 });
}
