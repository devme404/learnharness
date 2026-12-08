import {
	getRecentReadingSummaries,
	QueueServiceError,
	submitSectionReadingSummary,
} from "@/src/server";

export const dynamic = "force-dynamic";

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export async function GET(req: Request) {
	const url = new URL(req.url);
	const rawLimit = Number(url.searchParams.get("limit"));
	const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 20;
	return Response.json({ summaries: getRecentReadingSummaries(limit) });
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

	const summaryText = typeof body.summaryText === "string" ? body.summaryText : "";
	const nodeId = typeof body.nodeId === "string" ? body.nodeId : undefined;
	const nodeIds = Array.isArray(body.nodeIds)
		? body.nodeIds.filter((x): x is string => typeof x === "string")
		: undefined;
	const chapterId = typeof body.chapterId === "string" ? body.chapterId : undefined;
	const courseId = typeof body.courseId === "string" ? body.courseId : undefined;
	const keyPoints = Array.isArray(body.keyPoints)
		? body.keyPoints.filter((x): x is string => typeof x === "string")
		: undefined;
	const confidence =
		typeof body.confidence === "number" && Number.isFinite(body.confidence)
			? body.confidence
			: undefined;
	const chatId = typeof body.chatId === "string" ? body.chatId : undefined;
	const skipLlmEvaluation =
		typeof body.skipLlmEvaluation === "boolean" ? body.skipLlmEvaluation : undefined;

	try {
		const result = await submitSectionReadingSummary({
			nodeId,
			nodeIds,
			chapterId,
			courseId,
			summaryText,
			keyPoints,
			confidence,
			chatId,
			skipLlmEvaluation,
		});
		return Response.json(result);
	} catch (err) {
		if (err instanceof QueueServiceError) {
			return Response.json({ error: err.message, code: err.code }, { status: err.status });
		}
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to submit reading summary" },
			{ status: 500 },
		);
	}
}
