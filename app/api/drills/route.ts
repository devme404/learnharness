import {
	gradeAndRecordDrillAttempt,
	listCompiledDrills,
	MaintenanceError,
} from "@/src/server";

export const dynamic = "force-dynamic";

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export async function GET(req: Request) {
	const url = new URL(req.url);
	const courseId = url.searchParams.get("courseId")?.trim() || undefined;
	const nodeId = url.searchParams.get("nodeId")?.trim() || undefined;
	const rawLimit = url.searchParams.get("limit");
	const parsedLimit = rawLimit ? Number(rawLimit) : undefined;
	const limit =
		parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
			? parsedLimit
			: 20;

	return Response.json(listCompiledDrills({ courseId, nodeId, limit }));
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

	if (typeof body.drillId !== "string" || !body.drillId.trim()) {
		return Response.json({ error: "drillId must be a non-empty string" }, { status: 400 });
	}
	if (typeof body.answer !== "string") {
		return Response.json({ error: "answer must be a string" }, { status: 400 });
	}
	if (typeof body.latencyMs !== "number" || !Number.isFinite(body.latencyMs) || body.latencyMs < 0) {
		return Response.json(
			{ error: "latencyMs must be a non-negative finite number" },
			{ status: 400 },
		);
	}
	if (
		body.confidence !== undefined &&
		(typeof body.confidence !== "number" ||
			!Number.isFinite(body.confidence) ||
			body.confidence < 0 ||
			body.confidence > 1)
	) {
		return Response.json(
			{ error: "confidence must be a finite number between 0 and 1" },
			{ status: 400 },
		);
	}

	try {
		const result = await gradeAndRecordDrillAttempt({
			drillId: body.drillId,
			answer: body.answer,
			latencyMs: body.latencyMs,
			...(typeof body.confidence === "number" ? { confidence: body.confidence } : {}),
		});
		return Response.json(result);
	} catch (err) {
		if (err instanceof MaintenanceError) {
			return Response.json({ error: err.message, code: err.code }, { status: err.status });
		}
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to grade drill attempt" },
			{ status: 500 },
		);
	}
}
