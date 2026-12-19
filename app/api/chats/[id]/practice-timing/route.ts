// GET /api/chats/[id]/practice-timing — read measured timer records.
// POST /api/chats/[id]/practice-timing — persist a cumulative active-time
// report (validated against the saved chat; idempotent per problem).
import { getChat, readPracticeTiming, recordPracticeTiming } from "@/src/server";

export async function GET(
	_req: Request,
	ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
	const { id } = await ctx.params;
	if (!getChat(id)) return Response.json({ error: "Unknown chat" }, { status: 404 });
	return Response.json({ timings: readPracticeTiming(id) });
}

export async function POST(
	req: Request,
	ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
	const { id } = await ctx.params;
	const raw = await req.json().catch(() => null);
	const body =
		raw && typeof raw === "object" && !Array.isArray(raw) && Object.hasOwn(raw, "input")
			? (raw as { input: unknown }).input
			: raw;
	const result = recordPracticeTiming(id, body);
	if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
	return Response.json({ ok: true, timing: result.timing, timings: result.timings });
}
