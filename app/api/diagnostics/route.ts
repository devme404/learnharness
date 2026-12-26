import {
	DiagnosticServiceError,
	getDiagnosticBatchContextForChat,
	getDiagnosticOverview,
	runDiagnosticAction,
} from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
	try {
		const params = new URL(req.url).searchParams;
		const chatId = params.get("chatId")?.trim();
		if (chatId) {
			return Response.json({ batch: getDiagnosticBatchContextForChat(chatId) });
		}
		const courseId = params.get("courseId")?.trim() || undefined;
		return Response.json(getDiagnosticOverview({ courseId }));
	} catch (err) {
		if (err instanceof DiagnosticServiceError) {
			return Response.json(
				{ error: err.message, code: err.code },
				{ status: err.status },
			);
		}
		return Response.json(
			{
				error:
					err instanceof Error
						? err.message
						: "Failed to read the whole-course diagnostic",
			},
			{ status: 500 },
		);
	}
}

export async function POST(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return Response.json({ error: "Invalid request body" }, { status: 400 });
	}
	const record = body as {
		action?: unknown;
		courseId?: unknown;
		chapterId?: unknown;
		budgetMinutes?: unknown;
	};
	try {
		const result = await runDiagnosticAction({
			action: record.action,
			courseId: record.courseId,
			chapterId: record.chapterId,
			budgetMinutes: record.budgetMinutes,
		});
		return Response.json(result);
	} catch (err) {
		if (err instanceof DiagnosticServiceError) {
			return Response.json(
				{ error: err.message, code: err.code },
				{ status: err.status },
			);
		}
		return Response.json(
			{
				error:
					err instanceof Error ? err.message : "Diagnostic action failed",
			},
			{ status: 500 },
		);
	}
}
