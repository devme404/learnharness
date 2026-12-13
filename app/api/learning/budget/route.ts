import {
	MAX_BUDGET_MINUTES,
	MIN_BUDGET_MINUTES,
	clearExplicitBudget,
	readExplicitBudgetRecord,
	writeExplicitBudget,
} from "@/src/server";

export const dynamic = "force-dynamic";

/** GET /api/learning/budget — today's explicit budget, if one was set. */
export async function GET() {
	const record = readExplicitBudgetRecord();
	return Response.json({
		date: record?.date ?? null,
		budgetMinutes: record?.budgetMinutes ?? null,
	});
}

/**
 * POST /api/learning/budget — sets (or clears) today's explicit budget.
 * This is a learner action, never something a queue read does on its own.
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
	const minutes = (body as { budgetMinutes?: unknown }).budgetMinutes;
	if (minutes === null) {
		clearExplicitBudget();
		return Response.json({ date: null, budgetMinutes: null });
	}
	if (
		typeof minutes !== "number" ||
		!Number.isInteger(minutes) ||
		minutes < MIN_BUDGET_MINUTES ||
		minutes > MAX_BUDGET_MINUTES
	) {
		return Response.json(
			{
				error: `budgetMinutes must be an integer between ${MIN_BUDGET_MINUTES} and ${MAX_BUDGET_MINUTES}`,
			},
			{ status: 400 },
		);
	}
	const record = writeExplicitBudget(minutes);
	return Response.json(record);
}
