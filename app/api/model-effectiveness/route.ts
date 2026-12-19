import { readModelEffectiveness } from "@/src/server";

export const dynamic = "force-dynamic";

/** GET /api/model-effectiveness — local aggregate model-effectiveness report.
 *  Read-only; returns aggregates only (never transcript content). */
export async function GET() {
	try {
		return Response.json(readModelEffectiveness());
	} catch {
		return Response.json(
			{ error: "Failed to read local model-effectiveness data" },
			{ status: 500 },
		);
	}
}
