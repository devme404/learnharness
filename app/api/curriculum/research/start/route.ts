import { ResearchError, startResearchActivity } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	try {
		return Response.json(await startResearchActivity(body));
	} catch (error) {
		return error instanceof ResearchError
			? Response.json({ error: error.message }, { status: error.status })
			: Response.json({ error: "Could not start research." }, { status: 500 });
	}
}
