/**
 * GET /api/activity — the dock's one poll: every running background
 * process, every view (chat, home, everywhere). Composition only — the
 * feed lives in server/observability.ts; costs are projected server-side
 * through Pi's catalog and public calculator. See that module's header for why /api/jobs stays
 * chat-scoped and untouched.
 *
 * Default is the full feed. Built-in UI polls opt into the lightweight
 * `view=summary` projection (query or `x-lh-activity-view` header), which
 * omits job inputs/results and per-call usage arrays while keeping live
 * status, titles, costs, context limits and last-step accounting.
 */
import { activityFeed } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(req?: Request) {
	const url = req ? new URL(req.url) : undefined;
	const raw = req
		? (req.headers.get("x-lh-activity-view") ?? url?.searchParams.get("view"))
		: undefined;
	return Response.json(activityFeed({ projection: raw === "summary" ? "summary" : "full" }));
}
