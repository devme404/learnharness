import {
	getRecentReadingSummaries,
	hasReadingSummaryForChat,
	QueueServiceError,
	submitSectionReadingSummary,
} from "@/src/server";

export const dynamic = "force-dynamic";

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function invalid(message: string, code = "invalid_request"): Response {
	return Response.json({ error: message, code }, { status: 400 });
}

function optionalNonEmptyString(
	body: Record<string, unknown>,
	key: string,
): string | undefined {
	const value = body[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new QueueServiceError(
			`${key} must be a non-empty string`,
			400,
			`invalid_${key}`,
		);
	}
	return value.trim();
}

function optionalStringArray(
	body: Record<string, unknown>,
	key: string,
): string[] | undefined {
	const value = body[key];
	if (value === undefined) return undefined;
	if (
		!Array.isArray(value) ||
		value.some((item) => typeof item !== "string" || item.trim().length === 0)
	) {
		throw new QueueServiceError(
			`${key} must be an array of non-empty strings`,
			400,
			`invalid_${key}`,
		);
	}
	return value.map((item) => item.trim());
}

export async function GET(req: Request) {
	const url = new URL(req.url);
	const chatId = url.searchParams.get("chatId")?.trim();
	if (chatId) {
		return Response.json({ submitted: hasReadingSummaryForChat(chatId) });
	}
	const rawLimit = Number(url.searchParams.get("limit"));
	const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 20;
	return Response.json({ summaries: getRecentReadingSummaries(limit) });
}

export async function POST(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return invalid("Invalid JSON body");
	}
	if (!isRecord(body)) {
		return invalid("Body must be a JSON object");
	}

	try {
		if (body.summaryText !== undefined && typeof body.summaryText !== "string") {
			return invalid("summaryText must be a string", "invalid_summary_text");
		}
		const summaryText = typeof body.summaryText === "string" ? body.summaryText : "";
		const nodeId = optionalNonEmptyString(body, "nodeId");
		const nodeIds = optionalStringArray(body, "nodeIds");
		const chapterId = optionalNonEmptyString(body, "chapterId");
		const courseId = optionalNonEmptyString(body, "courseId");
		const keyPoints = optionalStringArray(body, "keyPoints");
		const chatId = optionalNonEmptyString(body, "chatId");
		if (
			body.confidence !== undefined &&
			(typeof body.confidence !== "number" || !Number.isFinite(body.confidence))
		) {
			return invalid("confidence must be a finite number", "invalid_confidence");
		}
		const confidence = typeof body.confidence === "number" ? body.confidence : undefined;
		if (
			body.skipLlmEvaluation !== undefined &&
			typeof body.skipLlmEvaluation !== "boolean"
		) {
			return invalid("skipLlmEvaluation must be a boolean", "invalid_skip_llm_evaluation");
		}
		const skipLlmEvaluation =
			typeof body.skipLlmEvaluation === "boolean" ? body.skipLlmEvaluation : undefined;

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
