import { confirmExternalChapter, QueueServiceError } from "@/src/server";

export const dynamic = "force-dynamic";

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export async function POST(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (!isRecord(body) || typeof body.chapterId !== "string" || !body.chapterId.trim()) {
		return Response.json({ error: "chapterId is required" }, { status: 400 });
	}

	const action =
		body.action === "confirm" ||
		body.action === "follow" ||
		body.action === "skip" ||
		body.action === "defer"
			? body.action
			: undefined;
	if (body.action !== undefined && action === undefined) {
		return Response.json(
			{ error: "action must be one of 'confirm', 'follow', 'skip', or 'defer'" },
			{ status: 400 },
		);
	}

	const exceptionNote = typeof body.exceptionNote === "string" ? body.exceptionNote : undefined;

	try {
		const result = await confirmExternalChapter({
			chapterId: body.chapterId.trim(),
			action,
			exceptionNote,
		});
		return Response.json(result);
	} catch (err) {
		if (err instanceof QueueServiceError) {
			return Response.json({ error: err.message, code: err.code }, { status: err.status });
		}
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to confirm external chapter" },
			{ status: 500 },
		);
	}
}
