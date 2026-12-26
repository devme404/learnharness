import { isTurnRunning, listJobs, projectJobSummary } from "@/src/server";

export const dynamic = "force-dynamic";

/**
 * Job status endpoint (contracts.ts "THE ASYNC PROTOCOL" §4): the chat
 * view's jobs fetch lands here — once on mount, per jobs-changed
 * announcement (the store emits post-write, debounced client-side), and
 * on channel resync (push-architecture S4, 2026-10-02 — the old interval
 * poll is retired). It drives the dispatch cards, the sub-agents panel,
 * and the re-sync when a job settles. `turnInFlight` rides along for the
 * settle logic's idle check.
 *
 * Default response is the full job records. Built-in UI polls opt into a
 * lightweight `view=summary` (query or `x-lh-jobs-view` header) that omits
 * inputs, results and per-call usage accounting; `view=turn` skips the job
 * list entirely for liveness-only polls. Recovery side effects stay on the
 * full/summary paths.
 */
type JobsView = "full" | "summary" | "turn";

function requestedView(req: Request): JobsView {
	const url = new URL(req.url);
	const raw = req.headers.get("x-lh-jobs-view") ?? url.searchParams.get("view");
	return raw === "summary" || raw === "turn" ? raw : "full";
}

export async function GET(req: Request) {
	const url = new URL(req.url);
	const chatId = url.searchParams.get("chatId");
	if (!chatId) {
		return Response.json({ error: "chatId query parameter is required" }, { status: 400 });
	}
	if (!/^[A-Za-z0-9_-]+$/.test(chatId)) {
		return Response.json({ error: "Invalid chatId" }, { status: 400 });
	}
	const view = requestedView(req);
	if (view === "turn") {
		return Response.json({ jobs: [], turnInFlight: isTurnRunning(chatId) });
	}
	const jobs = listJobs(chatId);
	return Response.json({
		jobs: view === "summary" ? jobs.map(projectJobSummary) : jobs,
		turnInFlight: isTurnRunning(chatId),
	});
}
