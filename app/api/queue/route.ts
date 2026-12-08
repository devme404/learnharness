import type { EnergyLevel } from "@/src/core";
import { getTodayQueue, QueueServiceError } from "@/src/server";

export const dynamic = "force-dynamic";

function parseEnergyLevel(raw: string | null): EnergyLevel | undefined {
	if (!raw) return undefined;
	if (raw === "low" || raw === "normal" || raw === "high") return raw;
	const num = Number(raw);
	return Number.isFinite(num) ? num : undefined;
}

function parseFiniteNumber(raw: string | null): number | undefined {
	if (!raw) return undefined;
	const num = Number(raw);
	return Number.isFinite(num) ? num : undefined;
}

export async function GET(req: Request) {
	try {
		const url = new URL(req.url);
		const budgetMinutes = parseFiniteNumber(url.searchParams.get("budgetMinutes"));
		const nowMs = parseFiniteNumber(url.searchParams.get("nowMs"));
		const horizonDays = parseFiniteNumber(url.searchParams.get("horizonDays"));
		const energyLevel = parseEnergyLevel(url.searchParams.get("energyLevel"));

		const payload = await getTodayQueue({
			budgetMinutes,
			energyLevel,
			nowMs,
			horizonDays,
		});
		return Response.json(payload);
	} catch (err) {
		if (err instanceof QueueServiceError) {
			return Response.json({ error: err.message, code: err.code }, { status: err.status });
		}
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to compute queue" },
			{ status: 500 },
		);
	}
}
