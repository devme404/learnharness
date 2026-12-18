// GET  /api/chats/[id]/recover-skipped-answer — read-only preview.
// POST /api/chats/[id]/recover-skipped-answer — explicit confirmed recovery.
//
// Reads the canonical saved chat server-side, locates a dismissed native
// practice problem followed by plain learner text, and (only on the explicit
// POST naming exact source ids) creates a new linked practice session that
// carries the original problem, answer and target ids. The source record is
// never modified. Grading is triggered by the client through POST /api/chat
// using the normal practice turn mechanism.
import { confirmSkippedAnswerRecovery, previewSkippedAnswerRecovery } from "@/src/server";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
	const { id } = await ctx.params;
	const result = await previewSkippedAnswerRecovery(id);
	if (!result.ok) return Response.json({ error: result.error, code: result.code }, { status: result.status });
	return Response.json({
		candidate: result.candidate,
		...(result.reason ? { reason: result.reason } : {}),
	});
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
	const { id } = await ctx.params;
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (!isRecord(body)) return Response.json({ error: "Request body must be an object" }, { status: 400 });
	const input = isRecord(body.input) ? body.input : body;
	const problemCallId = typeof input.problemCallId === "string" ? input.problemCallId : "";
	const answerMessageId = typeof input.answerMessageId === "string" ? input.answerMessageId : "";
	if (!problemCallId || !answerMessageId) {
		return Response.json(
			{ error: "problemCallId and answerMessageId are required", code: "invalid_selection" },
			{ status: 400 },
		);
	}
	// Deliberately ignore any extra client fields (answer text, targets,
	// problem statement): the linked session is built only from canonical
	// saved source records.
	const result = await confirmSkippedAnswerRecovery(id, { problemCallId, answerMessageId });
	if (!result.ok) {
		return Response.json(
			{ error: result.error, code: result.code, ...(result.chatId ? { chatId: result.chatId } : {}) },
			{ status: result.status },
		);
	}
	return Response.json({
		ok: true,
		chatId: result.chatId,
		problemCallId: result.problemCallId,
		answerMessageId: result.answerMessageId,
	});
}
