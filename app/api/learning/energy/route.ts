import {
	learningDateIso,
	QueueServiceError,
	readDailyEnergyRecord,
	setTodayEnergy,
} from "@/src/server";

export const dynamic = "force-dynamic";

/** GET /api/learning/energy — today's persisted energy pacing setting. */
export async function GET() {
	const record = readDailyEnergyRecord();
	return Response.json(
		{
			ok: true,
			learningDate: learningDateIso(),
			energyLevel: record?.energyLevel ?? "normal",
			todayEnergyLevel: record?.energyLevel ?? null,
		},
		{ headers: { "Cache-Control": "no-store" } },
	);
}

/** POST /api/learning/energy — sets today's energy pacing (expires at midnight). */
export async function POST(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return Response.json({ error: "Body must be a JSON object" }, { status: 400 });
	}
	try {
		const saved = await setTodayEnergy(body as never);
		return Response.json(
			{
				ok: true,
				date: saved.date,
				energyLevel: saved.energyLevel,
			},
			{ headers: { "Cache-Control": "no-store" } },
		);
	} catch (err) {
		if (err instanceof QueueServiceError) {
			return Response.json(
				{ error: err.message, code: err.code },
				{ status: err.status },
			);
		}
		return Response.json(
			{
				error:
					err instanceof Error ? err.message : "Failed to save daily energy",
			},
			{ status: 500 },
		);
	}
}
