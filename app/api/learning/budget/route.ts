import {
	LearningBudgetError,
	getLearningBudgetState,
	updateLearningBudget,
	type LearningBudgetState,
	type LearningBudgetUpdate,
} from "@/src/server";

export const dynamic = "force-dynamic";

function responseFor(state: LearningBudgetState) {
	return {
		ok: true,
		// Legacy today-only fields (deep links and earlier clients).
		date: state.todayBudgetMinutes === null ? null : state.date,
		budgetMinutes: state.todayBudgetMinutes,
		// Independent editable controls.
		learningDate: state.date,
		todayBudgetMinutes: state.todayBudgetMinutes,
		termDefaultMinutes: state.termDefaultMinutes,
		termId: state.termId,
		termName: state.termName,
		fallbackBudgetMinutes: state.fallbackBudgetMinutes,
	};
}

/** GET /api/learning/budget — current term default and today's override. */
export async function GET() {
	return Response.json(responseFor(getLearningBudgetState()));
}

/**
 * POST /api/learning/budget — independently sets or clears today's override
 * (`todayBudgetMinutes`, or legacy `budgetMinutes`) and/or the persistent term
 * default (`termDefaultMinutes`). `null` clears that scope; 0 is a real budget.
 */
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
	const record = body as Record<string, unknown>;
	const update: LearningBudgetUpdate = {};
	if ("todayBudgetMinutes" in record && "budgetMinutes" in record) {
		return Response.json({ error: "Provide only one today budget" }, { status: 400 });
	}
	if ("todayBudgetMinutes" in record || "budgetMinutes" in record) {
		// The desktop deep link uses budgetMinutes.
		update.todayBudgetMinutes = ("todayBudgetMinutes" in record
			? record.todayBudgetMinutes : record.budgetMinutes) as number | null;
	}
	if ("termDefaultMinutes" in record) {
		update.termDefaultMinutes = record.termDefaultMinutes as number | null;
	}
	try {
		const state = await updateLearningBudget(update);
		return Response.json(responseFor(state));
	} catch (err) {
		if (err instanceof LearningBudgetError) {
			return Response.json(
				{ error: err.message, code: err.code },
				{ status: err.status },
			);
		}
		return Response.json(
			{
				error:
					err instanceof Error ? err.message : "Failed to save learning budget",
			},
			{ status: 500 },
		);
	}
}
