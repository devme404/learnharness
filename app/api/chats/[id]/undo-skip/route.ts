/**
 * THE UNDO-SKIP ROUTE: retract an accidental "Skip problem" on a standard
 * practice problem before the learner's next input. Silent like the dismissal
 * itself — no turn and no wake. Append-only: the original problem-dismissed
 * marker stays in the record and a clear retraction marker follows it.
 *
 * Guards mirror the dismissal route's honesty: 404 unknown chat, 400 for a
 * stale target (already undone, after the next input, a plugin problem, or a
 * problem already settled by a clean conclude), 409 while a turn owns the
 * record (the client waits for settle and retries against current truth).
 */
import {
	ChatInputError,
	emit,
	parseUndoProblemDismissalInput,
	undoProblemDismissalAppends,
} from "@/src/core";
import {
	getChat,
	isTurnRunning,
	reconcilePluginQuestionCompatibility,
	stores,
} from "@/src/server";

export async function POST(
	req: Request,
	ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
	const { id } = await ctx.params;
	await reconcilePluginQuestionCompatibility(stores.chatStore, id);
	let chat = getChat(id);
	if (!chat) return Response.json({ error: "Unknown chat" }, { status: 404 });

	let input;
	try {
		const body = (await req.json().catch(() => null)) as { input?: unknown } | null;
		input = parseUndoProblemDismissalInput(body?.input ?? null);
	} catch (err) {
		if (err instanceof ChatInputError)
			return Response.json({ error: err.message }, { status: 400 });
		throw err;
	}

	// Re-read after the body await: never validate against a stale snapshot.
	chat = getChat(id);
	if (!chat) return Response.json({ error: "Unknown chat" }, { status: 404 });

	if (isTurnRunning(id)) {
		return Response.json(
			{
				error: "Wait for the current response to finish before undoing the skipped problem.",
				code: "turn_in_flight",
			},
			{ status: 409 },
		);
	}

	let appends;
	try {
		appends = undoProblemDismissalAppends(chat, input);
	} catch (err) {
		if (err instanceof ChatInputError)
			return Response.json({ error: err.message }, { status: 400 });
		throw err;
	}

	stores.chatStore.saveMessages(id, [...chat.messages, ...appends]);
	emit("record-changed", { chatId: id });
	return Response.json({ ok: true });
}
