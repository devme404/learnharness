import { startChapterSprint } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	const result = await startChapterSprint(body);
	return Response.json(result.body, { status: result.status });
}
