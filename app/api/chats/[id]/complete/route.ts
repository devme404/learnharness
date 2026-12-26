// POST /api/chats/[id]/complete — finish a session.
// DELETE /api/chats/[id]/complete — reopen a finished session.
//
// The lifecycle seam (session-lifecycle.ts): completion settles dangling
// questions/problems, records the optional recall summary, stamps
// `completedAt`, reconciles evidence-backed chapter auto-completion, and hands
// the teaching tail to extraction. Reopening just clears the stamp — the
// transcript and ledger are untouched.
import {
	completeChatSession,
	flushLearningSummary,
	reopenChatSession,
} from "@/src/server";

interface CompleteBody {
	summaryText?: string;
	confidence?: number;
	skipExtraction?: boolean;
}

function parseBody(raw: unknown): { ok: true; body: CompleteBody } | { ok: false; error: string } {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: "The request body must be an object." };
	}
	const body = raw as Record<string, unknown>;
	if (body.summaryText !== undefined && typeof body.summaryText !== "string") {
		return { ok: false, error: "summaryText must be a string." };
	}
	if (
		body.confidence !== undefined &&
		(typeof body.confidence !== "number" || !Number.isFinite(body.confidence) || body.confidence < 0 || body.confidence > 1)
	) {
		return { ok: false, error: "confidence must be a number between 0 and 1." };
	}
	if (body.skipExtraction !== undefined && typeof body.skipExtraction !== "boolean") {
		return { ok: false, error: "skipExtraction must be a boolean." };
	}
	return {
		ok: true,
		body: {
			...(typeof body.summaryText === "string" ? { summaryText: body.summaryText } : {}),
			...(typeof body.confidence === "number" ? { confidence: body.confidence } : {}),
			...(typeof body.skipExtraction === "boolean" ? { skipExtraction: body.skipExtraction } : {}),
		},
	};
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const raw = await req.json().catch(() => ({}));
	const parsed = parseBody(raw ?? {});
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });

	const result = await completeChatSession(id, parsed.body);
	if (!result.ok) return Response.json({ error: result.error, code: result.code }, { status: result.status });
	// The summary must already include this completion before Finish returns;
	// the owner may switch back to Personal System immediately.
	await flushLearningSummary();
	return Response.json({
		completedAt: result.completedAt,
		settledNodeIds: result.settledNodeIds,
		extractionStarted: result.extractionStarted,
		summaryRecordedEvents: result.summaryRecordedEvents,
		...(result.summaryEvaluation ? { summaryEvaluation: result.summaryEvaluation } : {}),
		...(result.chapterProgress ? { chapterProgress: result.chapterProgress } : {}),
		...(result.autoCompletedChapter
			? { autoCompletedChapter: result.autoCompletedChapter }
			: {}),
		...(result.diagnosticBatch !== undefined
			? { diagnosticBatch: result.diagnosticBatch }
			: {}),
	});
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const result = reopenChatSession(id);
	if (!result.ok) return Response.json({ error: result.error, code: result.code }, { status: result.status });
	return Response.json({ ok: true });
}
