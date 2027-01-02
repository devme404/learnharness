import { getCourseResearch, ResearchError, runResearchAction } from "@/src/server";

export const dynamic = "force-dynamic";

function failure(error: unknown): Response {
	if (error instanceof ResearchError) return Response.json({ error: error.message }, { status: error.status });
	return Response.json({ error: "Could not read or save course research." }, { status: 500 });
}

export async function GET(req: Request) {
	const courseId = new URL(req.url).searchParams.get("courseId")?.trim();
	if (!courseId) return Response.json({ error: "courseId is required" }, { status: 400 });
	try {
		return Response.json(getCourseResearch(courseId));
	} catch (error) {
		return failure(error);
	}
}

export async function POST(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	try {
		return Response.json(await runResearchAction(body));
	} catch (error) {
		return failure(error);
	}
}
