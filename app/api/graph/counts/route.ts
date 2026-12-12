import { graphCounts } from "@/src/server";

/**
 * GET /api/graph/counts — the sidebar's two integers (propositions and
 * birth-session clusters). A cheap companion to GET /api/graph: same truth,
 * none of the view derivation or telemetry, for chrome that only needs size.
 */

export const dynamic = "force-dynamic";

export async function GET() {
	return Response.json(graphCounts());
}
