import { resolveQueueActivity } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const ref = url.searchParams.get("ref") ?? "";
  const resolution = await resolveQueueActivity(ref);
  return Response.json(resolution);
}
