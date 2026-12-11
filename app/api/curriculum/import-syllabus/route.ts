import { randomBytes } from "node:crypto";
import { parseSyllabusOutline } from "@/src/core";
import type { CourseScope, Milestone, NaturalChapter, Term } from "@/src/core";
import {
	extractTextFromSyllabusBuffer,
	getCurriculumOverview,
	QueueServiceError,
	saveCurriculumData,
	SyllabusPdfError,
} from "@/src/server";

export const dynamic = "force-dynamic";

const MS_PER_DAY = 86_400_000;
const MAX_SYLLABUS_FILE_BYTES = 20 * 1024 * 1024;

interface RawMilestoneInput {
	title: string;
	dueDate: string;
	kind?: "exam" | "homework" | "project" | "checkpoint" | "quiz" | "assignment";
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function slugifyId(raw: string, fallbackPrefix: string): string {
	const slug = raw
		.normalize("NFKC")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return slug || `${fallbackPrefix}_${randomBytes(4).toString("hex")}`;
}

function formatIsoDate(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

function parseDateMs(raw: string | undefined): number | null {
	if (!raw || !raw.trim()) return null;
	const ms = Date.parse(raw.trim());
	return Number.isFinite(ms) ? ms : null;
}

function distributeTargetDates(
	count: number,
	startDate?: string,
	endDate?: string,
): string[] {
	if (count <= 0) return [];
	const nowMs = Date.now();
	const startMs = parseDateMs(startDate) ?? nowMs;
	const endMs = parseDateMs(endDate);

	if (endMs !== null && endMs >= startMs) {
		if (count === 1) {
			return [formatIsoDate(startMs)];
		}
		return Array.from({ length: count }, (_, idx) => {
			const ms = startMs + Math.round(((endMs - startMs) * idx) / (count - 1));
			return formatIsoDate(ms);
		});
	}

	return Array.from({ length: count }, (_, idx) => formatIsoDate(startMs + idx * 7 * MS_PER_DAY));
}

function mapMilestoneKind(
	kind: RawMilestoneInput["kind"],
): Milestone["kind"] {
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
		for (const field of ["courseTitle", "termTitle", "termId", "courseId", "startDate", "endDate"]) {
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

/**
 * POST /api/curriculum/import-syllabus — deterministically parses a syllabus
 * (from `application/json` or `multipart/form-data` `.pdf`/`.md`/`.txt` upload)
 * into `Term` + `CourseScope` + ordered `NaturalChapter[]` + `Milestone[]`
 * and persists them through `saveCurriculumData()`.
 */
export async function POST(req: Request) {
	const parsed = await parseImportSyllabusBody(req);
	if (!parsed.ok) {
		return parsed.response;
	}
	const body = parsed.body;

	const courseTitle = typeof body.courseTitle === "string" ? body.courseTitle.trim() : "";
	if (!courseTitle) {
		return Response.json({ error: "courseTitle must be a non-empty string" }, { status: 400 });
	}

	const syllabusText = typeof body.syllabusText === "string" ? body.syllabusText.trim() : "";
	if (!syllabusText) {
		return Response.json({ error: "syllabusText must be a non-empty string" }, { status: 400 });
	}

	if (body.termId !== undefined && typeof body.termId !== "string") {
		return Response.json({ error: "termId must be a string" }, { status: 400 });
	}
	if (body.termTitle !== undefined && typeof body.termTitle !== "string") {
		return Response.json({ error: "termTitle must be a string" }, { status: 400 });
	}
	if (body.courseId !== undefined && typeof body.courseId !== "string") {
		return Response.json({ error: "courseId must be a string" }, { status: 400 });
	}
	if (body.startDate !== undefined && typeof body.startDate !== "string") {
		return Response.json({ error: "startDate must be a string" }, { status: 400 });
	}
	if (body.endDate !== undefined && typeof body.endDate !== "string") {
		return Response.json({ error: "endDate must be a string" }, { status: 400 });
	}
	// Invalid dates used to fall through to "today" silently while the term kept
	// the caller's string. Reject them instead: the term window and the chapter
	// target dates are written from the same parsed values.
	if (typeof body.startDate === "string" && body.startDate.trim() && parseDateMs(body.startDate) === null) {
		return Response.json({ error: "startDate must be a parseable date" }, { status: 400 });
	}
	if (typeof body.endDate === "string" && body.endDate.trim() && parseDateMs(body.endDate) === null) {
		return Response.json({ error: "endDate must be a parseable date" }, { status: 400 });
	}

	const rawMilestones: RawMilestoneInput[] = [];
	if (body.milestones !== undefined) {
		if (!Array.isArray(body.milestones)) {
			return Response.json({ error: "milestones must be an array" }, { status: 400 });
		}
		for (let i = 0; i < body.milestones.length; i++) {
			const item = body.milestones[i];
			if (!isRecord(item)) {
				return Response.json({ error: `milestones[${i}] must be an object` }, { status: 400 });
			}
			if (typeof item.title !== "string" || !item.title.trim()) {
				return Response.json(
					{ error: `milestones[${i}].title must be a non-empty string` },
					{ status: 400 },
				);
			}
			if (typeof item.dueDate !== "string" || !item.dueDate.trim()) {
				return Response.json(
					{ error: `milestones[${i}].dueDate must be a non-empty string` },
					{ status: 400 },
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
				return Response.json(
					{ error: `milestones[${i}].kind is invalid` },
					{ status: 400 },
				);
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
		return Response.json(
			{ error: "Unable to parse any chapters from syllabusText" },
			{ status: 400 },
		);
	}

	const overview = getCurriculumOverview();
	const requestedTermId = typeof body.termId === "string" ? body.termId.trim() : "";
	const existingTerm = requestedTermId
		? overview.terms.find((t) => t.termId === requestedTermId)
		: undefined;

	const defaultStartDate = formatIsoDate(Date.now());
	const defaultEndDate = formatIsoDate(Date.now() + 90 * MS_PER_DAY);
	const effectiveStartDate =
		(typeof body.startDate === "string" && body.startDate.trim()) ||
		existingTerm?.startDate ||
		defaultStartDate;
	const effectiveEndDate =
		(typeof body.endDate === "string" && body.endDate.trim()) ||
		existingTerm?.endDate ||
		defaultEndDate;

	// A reused term takes the requested window: the chapter target dates below are
	// distributed over `effectiveStartDate`/`effectiveEndDate`, and the term record
	// must describe the same window or chapters fall outside it.
	const term: Term = existingTerm
		? { ...existingTerm, startDate: effectiveStartDate, endDate: effectiveEndDate }
		: {
				termId: requestedTermId || `term_${randomBytes(4).toString("hex")}`,
				name:
					(typeof body.termTitle === "string" && body.termTitle.trim()) ||
					"Imported Term",
				startDate: effectiveStartDate,
				endDate: effectiveEndDate,
				active: !overview.terms.some((t) => t.active),
			};

	const courseId =
		(typeof body.courseId === "string" && body.courseId.trim()) ||
		slugifyId(courseTitle, "course");

	const targetDates = distributeTargetDates(
		parsedOutline.chapters.length,
		effectiveStartDate,
		effectiveEndDate,
	);

	const chapters: NaturalChapter[] = parsedOutline.chapters.map((parsed, idx) => ({
		chapterId: `ch_${courseId}_${idx + 1}_${randomBytes(3).toString("hex")}`,
		courseId,
		order: idx + 1,
		title: parsed.title,
		targetDate: targetDates[idx]!,
		materializationStatus: "skeleton",
		nodeIds: [],
		...(parsed.groupTitle ? { groupTitle: parsed.groupTitle } : {}),
		...(parsed.keyPoints.length > 0 ? { keyPoints: [...parsed.keyPoints] } : {}),
	}));

	const milestones: Milestone[] = rawMilestones.map((m, idx) => ({
		milestoneId: `ms_${courseId}_${idx + 1}_${randomBytes(3).toString("hex")}`,
		courseId,
		title: m.title,
		kind: mapMilestoneKind(m.kind),
		dueDate: m.dueDate,
		chapterIds: [],
	}));

	const formats = milestones.length > 0 ? [...new Set(milestones.map((m) => m.kind))] : ["exam"];
	const course: CourseScope = {
		courseId,
		termId: term.termId,
		title: courseTitle,
		memoryPoolId: "formal_derivation",
		lifecycle: "active",
		prerequisiteCourseIds: [],
		assessmentProfile: { formats },
		targetRetentionBand: [0.8, 0.9],
	};

	const nextTerms = existingTerm
		? overview.terms.map((t) => (t.termId === term.termId ? term : t))
		: [...overview.terms, term];
	const nextCourses = [
		...overview.courses.filter((c) => c.courseId !== courseId),
		course,
	];
	const nextChapters = [
		...overview.chapters.filter((ch) => ch.courseId !== courseId),
		...chapters,
	];
	const nextMilestones = [
		...overview.milestones.filter((ms) => ms.courseId !== courseId),
		...milestones,
	];

	try {
		await saveCurriculumData({
			terms: nextTerms,
			courses: nextCourses,
			chapters: nextChapters,
			milestones: nextMilestones,
		});
		return Response.json({
			ok: true,
			term,
			course,
			chapters,
			milestones,
		});
	} catch (err) {
		if (err instanceof QueueServiceError) {
			return Response.json({ error: err.message, code: err.code }, { status: err.status });
		}
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to import syllabus" },
			{ status: 500 },
		);
	}
}
