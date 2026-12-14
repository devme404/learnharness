import {
  lastLearningSummaryError,
  readLearningSummary,
  refreshLearningSummary,
} from "@/src/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/learning/summary — the read-only summary Dtudy publishes for
 * Personal System. `status` is current, stale (an earlier day), missing or
 * invalid; the browser builds its own whitelisted links.
 */
function payload() {
  const result = readLearningSummary();
  const error = result.error ?? lastLearningSummaryError();
  return Response.json({
    status: result.status,
    summary: result.summary,
    ...(error ? { error } : {}),
  });
}

export async function GET() {
  return payload();
}

/** POST — the learner/resume path asks for the same coalesced export. */
export async function POST() {
  await refreshLearningSummary();
  return payload();
}
