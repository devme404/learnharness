import { generateOutlineCandidate, OutlineImprovementError } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
	let body: unknown;
	try { body = await req.json(); }
	catch { return Response.json({ error: "Invalid JSON body" }, { status: 400 }); }
	try {
		return Response.json(await generateOutlineCandidate(body, req.signal));
	} catch (error) {
		if (error instanceof OutlineImprovementError) return Response.json({ error: error.message }, { status: error.status });
		return Response.json({ error: "Could not improve the outline with the configured model. Your candidate is still available." }, { status: 502 });
	}
}
