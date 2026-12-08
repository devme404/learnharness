import { randomBytes } from "node:crypto";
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

/**
 * Deterministically extracts ordered chapter titles from syllabus text.
 * Prefers explicit structural markers (Markdown headings, Chapter/Week/Unit/第N章,
 * numbered lines) when present; otherwise falls back to non-empty lines.
 */
function parseSyllabusChapterTitles(syllabusText: string): string[] {
	const lines = syllabusText
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0);

	const structuralMatches: string[] = [];
	const headingRe = /^#{1,3}\s+(.+?)\s*#*$/;
	const sectionRe = /^(?:chapter|week|unit)\s+\d+\s*(?:[:.\-—–]\s*(.+))?$/i;
	const cjkSectionRe = /^(第[一二三四五六七八九十百零\d]+[章讲节周单元])(?:\s*[:：.\-—–]\s*(.+))?$/;
	const numberedRe = /^\d+[.)、]\s+(.+)$/;

	for (const line of lines) {
		let matchedTitle: string | null = null;
		const hMatch = line.match(headingRe);
		if (hMatch?.[1]) {
			matchedTitle = hMatch[1].trim();
		} else if (sectionRe.test(line)) {
			matchedTitle = line;
		} else if (cjkSectionRe.test(line)) {
			matchedTitle = line;
		} else {
			const nMatch = line.match(numberedRe);
			if (nMatch?.[1]) {
				matchedTitle = nMatch[1].trim();
			}
		}
		if (matchedTitle) {
			structuralMatches.push(matchedTitle);
		}
	}

	const rawTitles = structuralMatches.length > 0 ? structuralMatches : lines;
	const deduped: string[] = [];
	const seen = new Set<string>();
	for (const title of rawTitles) {
		const normalized = title.replace(/\s+/g, " ").trim();
		if (!normalized) continue;
		const key = normalized.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		deduped.push(normalized);
	}
	return deduped;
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

	const parsedTitles = parseSyllabusChapterTitles(syllabusText);
	if (parsedTitles.length === 0) {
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

	const term: Term = existingTerm ?? {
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
		parsedTitles.length,
		effectiveStartDate,
		effectiveEndDate,
	);

	const chapters: NaturalChapter[] = parsedTitles.map((title, idx) => ({
		chapterId: `ch_${courseId}_${idx + 1}_${randomBytes(3).toString("hex")}`,
		courseId,
		order: idx + 1,
		title,
		targetDate: targetDates[idx]!,
		materializationStatus: "skeleton",
		nodeIds: [],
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

	const nextTerms = existingTerm ? overview.terms : [...overview.terms, term];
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
