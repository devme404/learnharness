import {
	getLocalProjectsOverview,
	LocalProjectAdminError,
	registerLocalProject,
} from "@/src/server";

export const dynamic = "force-dynamic";

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export async function GET() {
	try {
		const overview = await getLocalProjectsOverview();
		return Response.json(overview);
	} catch (err) {
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to load local projects overview" },
			{ status: 500 },
		);
	}
}

export async function POST(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (!isRecord(body)) {
		return Response.json({ error: "Body must be a JSON object" }, { status: 400 });
	}
	if (typeof body.repoPath !== "string" || !body.repoPath.trim()) {
		return Response.json({ error: "repoPath must be a non-empty string" }, { status: 400 });
	}
	if (body.name !== undefined && typeof body.name !== "string") {
		return Response.json({ error: "name must be a string" }, { status: 400 });
	}
	if (body.courseId !== undefined && typeof body.courseId !== "string") {
		return Response.json({ error: "courseId must be a string" }, { status: 400 });
	}

	try {
		const result = await registerLocalProject({
			repoPath: body.repoPath,
			name: body.name,
			courseId: body.courseId,
		});
		return Response.json(result);
	} catch (err) {
		if (err instanceof LocalProjectAdminError) {
			return Response.json({ error: err.message, code: err.code }, { status: err.status });
		}
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to register local project" },
			{ status: 500 },
		);
	}
}
