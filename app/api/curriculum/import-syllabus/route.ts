import { CurriculumActionError, parseSyllabusOutline, type Milestone } from "@/src/core";
import {
	extractTextFromSyllabusBuffer,
	importCourseOutline,
	SyllabusPdfError,
} from "@/src/server";

export const dynamic = "force-dynamic";

const MAX_SYLLABUS_FILE_BYTES = 20 * 1024 * 1024;

interface RawMilestoneInput {
	title: string;
	dueDate: string;
	kind?: "exam" | "homework" | "project" | "checkpoint" | "quiz" | "assignment";
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function mapMilestoneKind(kind: RawMilestoneInput["kind"]): Milestone["kind"] {
	switch (kind) {
		case "homework":
		case "assignment":
			return "assignment";
		case "exam":
		case "quiz":
		case "project":
		case "checkpoint":
			return kind;
		default:
			return "checkpoint";
	}
}

function readFormString(formData: FormData, key: string): string | undefined {
	const value = formData.get(key);
	return typeof value === "string" ? value : undefined;
}

function errorResponse(err: unknown, fallback: string): Response {
	if (err instanceof CurriculumActionError) {
		return Response.json({ error: err.message, code: err.code }, { status: err.status });
	}
	if (err instanceof SyllabusPdfError) {
		return Response.json({ error: err.message, code: err.code }, { status: err.status });
	}
	return Response.json(
		{ error: err instanceof Error ? err.message : fallback },
		{ status: 500 },
	);
}

async function parseImportSyllabusBody(
	req: Request,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
	const contentType = req.headers.get("content-type")?.toLowerCase() ?? "";
	if (contentType.includes("multipart/form-data")) {
		let formData: FormData;
		try {
			formData = await req.formData();
		} catch {
			return {
				ok: false,
				response: Response.json({ error: "Invalid multipart/form-data body" }, { status: 400 }),
			};
		}

		const body: Record<string, unknown> = {};
		for (const field of [
			"courseTitle",
			"termTitle",
			"termId",
			"courseId",
			"goal",
			"startDate",
			"endDate",
		]) {
			const val = readFormString(formData, field);
			if (val !== undefined) body[field] = val;
		}

		const rawMilestones = readFormString(formData, "milestones");
		if (rawMilestones !== undefined && rawMilestones.trim().length > 0) {
			try {
				body.milestones = JSON.parse(rawMilestones);
			} catch {
				return {
					ok: false,
					response: Response.json({ error: "milestones must be valid JSON" }, { status: 400 }),
				};
			}
		}

		const fallbackText = readFormString(formData, "syllabusText") ?? "";
		const fileEntry = formData.get("file");
		if (fileEntry && typeof fileEntry !== "string") {
			if (fileEntry.size > MAX_SYLLABUS_FILE_BYTES) {
				return {
					ok: false,
					response: Response.json(
						{ error: "Uploaded syllabus file exceeds 20 MB limit", code: "file_too_large" },
						{ status: 400 },
					),
				};
			}
			const buffer = new Uint8Array(await fileEntry.arrayBuffer());
			const filename =
				typeof (fileEntry as File).name === "string" && (fileEntry as File).name.trim()
					? (fileEntry as File).name
					: "syllabus.txt";
			try {
				const extracted = await extractTextFromSyllabusBuffer(buffer, filename);
				body.syllabusText = extracted.trim() ? extracted : fallbackText;
			} catch (err) {
				if (err instanceof SyllabusPdfError) {
					return {
						ok: false,
						response: Response.json({ error: err.message, code: err.code }, { status: err.status }),
					};
				}
				return {
					ok: false,
					response: Response.json(
						{ error: err instanceof Error ? err.message : "Failed to extract syllabus file" },
						{ status: 400 },
					),
				};
			}
		} else {
			body.syllabusText = fallbackText;
		}

		return { ok: true, body };
	}

	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return {
			ok: false,
			response: Response.json({ error: "Invalid JSON body" }, { status: 400 }),
		};
	}
	if (!isRecord(body)) {
		return {
			ok: false,
			response: Response.json({ error: "Body must be a JSON object" }, { status: 400 }),
		};
	}
	return { ok: true, body };
}

function optionalText(body: Record<string, unknown>, key: string): string | undefined {
	const raw = body[key];
	if (raw === undefined) return undefined;
	if (typeof raw !== "string") {
		throw new CurriculumActionError(`${key} must be a string`);
	}
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * POST /api/curriculum/import-syllabus — deterministically parses a syllabus
 * (from `application/json` or `multipart/form-data` `.pdf`/`.md`/`.txt` upload)
 * into ordered chapters plus optional milestones, then creates one new course.
 *
 * Parsing happens outside the ledger lock; the merge against the latest
 * curriculum happens inside it. Importing an existing `courseId` is a 409 —
 * revising an outline is a separate, previewed operation.
 */
export async function POST(req: Request) {
	const parsed = await parseImportSyllabusBody(req);
	if (!parsed.ok) {
		return parsed.response;
	}
	const body = parsed.body;

	try {
		const courseTitle =
			typeof body.courseTitle === "string" ? body.courseTitle.trim() : "";
		if (!courseTitle) {
			throw new CurriculumActionError("courseTitle must be a non-empty string");
		}
		const syllabusText =
			typeof body.syllabusText === "string" ? body.syllabusText.trim() : "";
		if (!syllabusText) {
			throw new CurriculumActionError("syllabusText must be a non-empty string");
		}

		const courseId = optionalText(body, "courseId");
		const termId = optionalText(body, "termId");
		const termName = optionalText(body, "termTitle");
		const startDate = optionalText(body, "startDate");
		const endDate = optionalText(body, "endDate");

		const rawMilestones: RawMilestoneInput[] = [];
		if (body.milestones !== undefined) {
			if (!Array.isArray(body.milestones)) {
				throw new CurriculumActionError("milestones must be an array");
			}
			for (let i = 0; i < body.milestones.length; i++) {
				const item = body.milestones[i];
				if (!isRecord(item)) {
					throw new CurriculumActionError(`milestones[${i}] must be an object`);
				}
				if (typeof item.title !== "string" || !item.title.trim()) {
					throw new CurriculumActionError(
						`milestones[${i}].title must be a non-empty string`,
					);
				}
				if (typeof item.dueDate !== "string" || !item.dueDate.trim()) {
					throw new CurriculumActionError(
						`milestones[${i}].dueDate must be a non-empty string`,
					);
				}
				if (!Number.isFinite(Date.parse(item.dueDate.trim()))) {
					throw new CurriculumActionError(
						`milestones[${i}].dueDate must be a parseable date`,
					);
				}
				if (
					item.kind !== undefined &&
					item.kind !== "exam" &&
					item.kind !== "homework" &&
					item.kind !== "project" &&
					item.kind !== "checkpoint" &&
					item.kind !== "quiz" &&
					item.kind !== "assignment"
				) {
					throw new CurriculumActionError(`milestones[${i}].kind is invalid`);
				}
				rawMilestones.push({
					title: item.title.trim(),
					dueDate: item.dueDate.trim(),
					kind: item.kind as RawMilestoneInput["kind"],
				});
			}
		}

		const parsedOutline = parseSyllabusOutline(syllabusText);
		if (parsedOutline.chapters.length === 0) {
			throw new CurriculumActionError(
				"Unable to parse any chapters from syllabusText",
				400,
				"empty_outline",
			);
		}

		const result = await importCourseOutline({
			courseTitle,
			...(courseId ? { courseId } : {}),
			...(termId ? { termId } : {}),
			...(termId ? {} : termName ? { termName } : {}),
			...(startDate ? { startDate } : {}),
			...(endDate ? { endDate } : {}),
			chapters: parsedOutline.chapters,
			milestones: rawMilestones.map((milestone) => ({
				title: milestone.title,
				dueDate: milestone.dueDate,
				kind: mapMilestoneKind(milestone.kind),
			})),
		});

		return Response.json({
			ok: true,
			...(result.term ? { term: result.term } : {}),
			course: result.course,
			chapters: result.chapters,
			milestones: result.milestones,
		});
	} catch (err) {
		return errorResponse(err, "Failed to import syllabus");
	}
}
