import type { SchedulePatch } from "@/src/core";
import {
	negotiateSchedule,
	QueueServiceError,
	ScheduleNegotiationError,
} from "@/src/server";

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
	if (!isRecord(body)) {
		return Response.json({ error: "Body must be a JSON object" }, { status: 400 });
	}
	if (body.action !== "preview" && body.action !== "apply") {
		return Response.json(
			{ error: "action must be 'preview' or 'apply'" },
			{ status: 400 },
		);
	}

	const userRequest = typeof body.userRequest === "string" ? body.userRequest : undefined;
	const patch = isRecord(body.patch) ? (body.patch as unknown as SchedulePatch) : undefined;
	const horizonDays =
		typeof body.horizonDays === "number" && Number.isFinite(body.horizonDays)
			? body.horizonDays
			: undefined;
	const dailyBudgetMinutes =
		typeof body.dailyBudgetMinutes === "number" && Number.isFinite(body.dailyBudgetMinutes)
			? body.dailyBudgetMinutes
			: undefined;
	const nowMs =
		typeof body.nowMs === "number" && Number.isFinite(body.nowMs) ? body.nowMs : undefined;

	try {
		const result = await negotiateSchedule({
			action: body.action,
			userRequest,
			patch,
			horizonDays,
			dailyBudgetMinutes,
			nowMs,
		});
		return Response.json(result);
	} catch (err) {
		if (err instanceof QueueServiceError) {
			return Response.json({ error: err.message, code: err.code }, { status: err.status });
		}
		if (err instanceof ScheduleNegotiationError) {
			return Response.json(
				{ error: err.message, code: "invalid_schedule_patch" },
				{ status: 400 },
			);
		}
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to negotiate schedule" },
			{ status: 500 },
		);
	}
}
