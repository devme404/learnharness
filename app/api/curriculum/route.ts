import { getCurriculumOverview, runCurriculumAction } from "@/src/server";
import { CurriculumActionError, parseCurriculumAction } from "@/src/core";

export const dynamic = "force-dynamic";

function errorResponse(err: unknown, fallback: string): Response {
	if (err instanceof CurriculumActionError) {
		return Response.json({ error: err.message, code: err.code }, { status: err.status });
	}
	return Response.json(
		{ error: err instanceof Error ? err.message : fallback },
		{ status: 500 },
	);
}

export async function GET() {
	return Response.json(getCurriculumOverview());
}

/**
 * POST /api/curriculum — one named action per request.
 *
 * The browser never posts the whole curriculum back, so a stale tab cannot
 * overwrite another writer's changes. Each action is re-read, reduced, validated
 * and written inside the ledger write lock.
 */
export async function POST(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}

	try {
		const action = parseCurriculumAction(body);
		const result = await runCurriculumAction(action);
		return Response.json({ ok: true, curriculum: result.curriculum, value: result.value });
	} catch (err) {
		return errorResponse(err, "Failed to save curriculum");
	}
}
