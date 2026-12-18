import { getChapterProgressOverview } from "@/src/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/curriculum/progress?courseId=<id> — read-only chapter progress
 * projected from the epistemic ledger. Never writes completion or curriculum
 * state and never triggers extraction.
 */
export async function GET(req: Request) {
	const courseId = new URL(req.url).searchParams.get("courseId")?.trim() || undefined;
	try {
		return Response.json(getChapterProgressOverview({ courseId }));
	} catch (err) {
		return Response.json(
			{
				error:
					err instanceof Error ? err.message : "Failed to read chapter progress",
			},
			{ status: 500 },
		);
	}
}
