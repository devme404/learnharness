import type { LocalProjectSnapshot } from "@/src/core";
import { localProjectService, stores } from "@/src/server";

export const dynamic = "force-dynamic";

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export async function GET(req: Request) {
	try {
		const url = new URL(req.url);
		const date = url.searchParams.get("date") ?? undefined;
		const projectId = url.searchParams.get("projectId") ?? undefined;

		await localProjectService.flushInbox();
		const summary = await localProjectService.getDailyDefenseSummary({
			date,
			flush: false,
		});
		const snapshots: LocalProjectSnapshot[] = stores.localProjectStore
			.readSnapshots(projectId)
			.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));

		return Response.json({ summary, snapshots });
	} catch (err) {
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to load local project snapshots" },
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
	if (!isRecord(body)) {
		return Response.json({ error: "Body must be a JSON object" }, { status: 400 });
	}
	if (body.snapshotId !== undefined && typeof body.snapshotId !== "string") {
		return Response.json({ error: "snapshotId must be a string" }, { status: 400 });
	}
	if (body.projectId !== undefined && typeof body.projectId !== "string") {
		return Response.json({ error: "projectId must be a string" }, { status: 400 });
	}
	if (body.symbolName !== undefined && typeof body.symbolName !== "string") {
		return Response.json({ error: "symbolName must be a string" }, { status: 400 });
	}

	const rawSnapshotId = typeof body.snapshotId === "string" ? body.snapshotId.trim() : "";
	const rawProjectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
	if (!rawSnapshotId && !rawProjectId) {
		return Response.json({ error: "snapshotId or projectId is required" }, { status: 400 });
	}

	let snapshotId = rawSnapshotId;
	if (!snapshotId) {
		await localProjectService.flushInbox();
		const projectSnapshots = stores.localProjectStore
			.readSnapshots(rawProjectId)
			.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
		const latest = projectSnapshots[0];
		if (!latest) {
			return Response.json(
				{ error: `No LocalProjectSnapshot found for project: ${rawProjectId}` },
				{ status: 404 },
			);
		}
		snapshotId = latest.snapshotId;
	}

	try {
		const started = await localProjectService.startCodeDefenseSession({
			snapshotId,
			...(typeof body.symbolName === "string" && body.symbolName.trim().length > 0
				? { symbolName: body.symbolName.trim() }
				: {}),
		});
		return Response.json({
			id: started.chat.id,
			chatId: started.chat.id,
			title: started.chat.title,
			sessionKind: started.sessionKind,
			snapshotId: started.snapshot.snapshotId,
			questionMode: started.questionMode,
			selectedSymbols: started.selectedHotspots.map((h) => h.symbolName),
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : "Failed to start code defense session";
		const status = message.includes("not found") ? 404 : 500;
		return Response.json({ error: message }, { status });
	}
}
