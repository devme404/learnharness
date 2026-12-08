import type {
	CourseScope,
	Milestone,
	NaturalChapter,
	ScheduleConstraint,
	SchedulePatch,
	Term,
} from "@/src/core";
import { getCurriculumOverview, QueueServiceError, saveCurriculumData } from "@/src/server";

export const dynamic = "force-dynamic";

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export async function GET() {
	return Response.json(getCurriculumOverview());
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

	const input: {
		terms?: Term[];
		courses?: CourseScope[];
		chapters?: NaturalChapter[];
		milestones?: Milestone[];
		constraints?: ScheduleConstraint[];
		patches?: SchedulePatch[];
		deferredNodeIdsByCourse?: Record<string, string[]>;
	} = {};

	if (body.terms !== undefined) {
		if (!Array.isArray(body.terms)) {
			return Response.json({ error: "terms must be an array" }, { status: 400 });
		}
		input.terms = body.terms as Term[];
	}
	if (body.courses !== undefined) {
		if (!Array.isArray(body.courses)) {
			return Response.json({ error: "courses must be an array" }, { status: 400 });
		}
		input.courses = body.courses as CourseScope[];
	}
	if (body.chapters !== undefined) {
		if (!Array.isArray(body.chapters)) {
			return Response.json({ error: "chapters must be an array" }, { status: 400 });
		}
		input.chapters = body.chapters as NaturalChapter[];
	}
	if (body.milestones !== undefined) {
		if (!Array.isArray(body.milestones)) {
			return Response.json({ error: "milestones must be an array" }, { status: 400 });
		}
		input.milestones = body.milestones as Milestone[];
	}
	if (body.constraints !== undefined) {
		if (!Array.isArray(body.constraints)) {
			return Response.json({ error: "constraints must be an array" }, { status: 400 });
		}
		input.constraints = body.constraints as ScheduleConstraint[];
	}
	if (body.patches !== undefined) {
		if (!Array.isArray(body.patches)) {
			return Response.json({ error: "patches must be an array" }, { status: 400 });
		}
		input.patches = body.patches as SchedulePatch[];
	}
	if (body.deferredNodeIdsByCourse !== undefined) {
		if (!isRecord(body.deferredNodeIdsByCourse)) {
			return Response.json(
				{ error: "deferredNodeIdsByCourse must be an object" },
				{ status: 400 },
			);
		}
		input.deferredNodeIdsByCourse = body.deferredNodeIdsByCourse as Record<string, string[]>;
	}

	try {
		const curriculum = await saveCurriculumData(input);
		return Response.json({ ok: true, curriculum });
	} catch (err) {
		if (err instanceof QueueServiceError) {
			return Response.json({ error: err.message, code: err.code }, { status: err.status });
		}
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to save curriculum" },
			{ status: 500 },
		);
	}
}
