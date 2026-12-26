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
    const rawBudget = url.searchParams.get("budgetMinutes");
    const budgetMinutes = parseFiniteNumber(rawBudget);
    const nowMs = parseFiniteNumber(url.searchParams.get("nowMs"));
    const horizonDays = parseFiniteNumber(url.searchParams.get("horizonDays"));
    const energyLevel = parseEnergyLevel(url.searchParams.get("energyLevel"));

    if (
      rawBudget !== null &&
      (budgetMinutes === undefined ||
        !Number.isInteger(budgetMinutes) ||
        budgetMinutes < 0 ||
        budgetMinutes > 1440)
    ) {
      return Response.json(
        { error: "budgetMinutes must be an integer between 0 and 1440" },
        { status: 400 },
      );
    }
    const payload = await getTodayQueue({
      budgetMinutes,
      energyLevel,
      nowMs,
      horizonDays,
    });
    return Response.json(payload, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    if (err instanceof QueueServiceError) {
      return Response.json(
        { error: err.message, code: err.code },
        { status: err.status },
      );
    }
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to compute queue" },
      { status: 500 },
    );
  }
}
