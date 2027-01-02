import { getOutlineVersions, OutlineImprovementError, previewOutlineRestore, restoreOutlineVersion } from "@/src/server";

export const dynamic = "force-dynamic";

function errorResponse(error: unknown): Response {
	if (error instanceof OutlineImprovementError) return Response.json({ error: error.message }, { status: error.status });
	return Response.json({ error: "Could not read or restore the course outline version." }, { status: 500 });
}

export async function GET(req: Request) {
	const courseId = new URL(req.url).searchParams.get("courseId")?.trim();
	if (!courseId) return Response.json({ error: "courseId is required" }, { status: 400 });
	try { return Response.json(getOutlineVersions(courseId)); }
	catch (error) { return errorResponse(error); }
}

export async function POST(req: Request) {
	let body: unknown;
	try { body = await req.json(); }
	catch { return Response.json({ error: "Invalid JSON body" }, { status: 400 }); }
	if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "Invalid restore request" }, { status: 400 });
	const { courseId, versionId, action, previewToken } = body as Record<string, unknown>;
	if (typeof courseId !== "string" || !courseId.trim() || typeof versionId !== "string" || !versionId.trim()) return Response.json({ error: "A course and version are required" }, { status: 400 });
	try {
		if (action === "preview") return Response.json(await previewOutlineRestore(courseId, versionId));
		if (action === "restore" && typeof previewToken === "string" && previewToken) return Response.json(await restoreOutlineVersion(courseId, versionId, previewToken));
		return Response.json({ error: "A restore preview is required" }, { status: 400 });
	} catch (error) { return errorResponse(error); }
}
