// POST /api/chats/[id]/skip-probe — the probing fast lane.
//
// The learner decides the probe has told them enough: the server writes the
// standard seam (a schema-valid synthetic probe_done pair), settles any
// dangling probe question silently, and queues the same handoff wake a real
// probe_done fires — the teacher plans and begins teaching in the next turn.
import { skipProbeToTeaching } from "@/src/server";

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const result = skipProbeToTeaching(id);
	if (!result.ok) return Response.json({ error: result.error, code: result.code }, { status: result.status });
	return Response.json({ ok: true, alreadyTeaching: result.alreadyTeaching });
}
