/**
 * Read-only access to Personal System's course sources (B2).
 *
 * Dtudy never imports a Canvas token, copies a directory or proxies an
 * arbitrary URL. It calls four fixed GET endpoints on the owner's loopback
 * Personal System service and projects only what a course page needs. When the
 * service is down the caller shows "source unavailable"; saved bindings and
 * manual study keep working.
 */

import {
	PS_SOURCE_PORT,
	PS_SOURCE_TIMEOUT_MS,
} from "../../config.ts";

export type SourceStatus = "ready" | "unavailable";

export interface SourceCourse {
	id: string;
	name: string;
	code?: string;
	term?: string;
	directory?: string;
}

export interface SourceCourseFile {
	id: string;
	name: string;
	courseId: string;
	localPath?: string;
	verified?: boolean;
	kind?: string;
}

export interface SourceInsight {
	stem: string;
	courseId: string;
	chapter?: string;
	lectureDate?: string;
	lectureType?: string;
	freshness?: string;
}

export interface SourceResult<T> {
	status: SourceStatus;
	items: T[];
	reason?: string;
}

function baseUrl(): string {
	return `http://127.0.0.1:${PS_SOURCE_PORT}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function readJson(path: string): Promise<{ ok: true; data: unknown } | { ok: false; reason: string }> {
	try {
		const res = await fetch(`${baseUrl()}${path}`, {
			method: "GET",
			headers: { Accept: "application/json" },
			cache: "no-store",
			signal: AbortSignal.timeout(PS_SOURCE_TIMEOUT_MS),
		});
		if (!res.ok) return { ok: false, reason: `Personal System answered ${res.status}` };
		return { ok: true, data: (await res.json()) as unknown };
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		return { ok: false, reason: `Personal System is unreachable: ${reason}` };
	}
}

function projectCourse(raw: unknown): SourceCourse | null {
	if (!isRecord(raw)) return null;
	const course = isRecord(raw.course) ? raw.course : raw;
	const id = text(course.id) ?? text(course.course_id) ?? text(raw.course_id);
	const name = text(course.name) ?? text(raw.name);
	if (!id || !name) return null;
	const term = isRecord(course.term) ? text(course.term.name) : undefined;
	return {
		id,
		name,
		...(text(course.course_code) ? { code: text(course.course_code)! } : {}),
		...(term ? { term } : {}),
		...(text(raw.directory) ? { directory: text(raw.directory)! } : {}),
	};
}

/** PS course catalogue, filtered locally. Read-only and bounded. */
export async function readCourseSourceCatalog(
	query: string = "",
): Promise<SourceResult<SourceCourse>> {
	const result = await readJson("/api/courses");
	if (!result.ok) return { status: "unavailable", items: [], reason: result.reason };
	const payload = result.data;
	const rawItems = isRecord(payload) && Array.isArray(payload.items) ? payload.items : [];
	const needle = query.trim().toLowerCase();
	const items = rawItems
		.map(projectCourse)
		.filter((course): course is SourceCourse => course !== null)
		.filter(
			(course) =>
				!needle ||
				course.name.toLowerCase().includes(needle) ||
				course.id.toLowerCase().includes(needle) ||
				(course.code ?? "").toLowerCase().includes(needle),
		)
		.slice(0, 50);
	return { status: "ready", items };
}

/** One exact course source (the binding confirmation reads it). */
export async function readCourseSource(
	courseId: string,
): Promise<{ status: SourceStatus; course?: SourceCourse; reason?: string }> {
	const result = await readJson(`/api/courses/${encodeURIComponent(courseId)}`);
	if (!result.ok) return { status: "unavailable", reason: result.reason };
	const course = projectCourse(result.data);
	if (!course) return { status: "unavailable", reason: "Personal System returned no course" };
	return { status: "ready", course };
}

/** Lecture insights for one course (already-extracted, read-only). */
export async function readCourseInsights(
	courseId: string,
): Promise<SourceResult<SourceInsight>> {
	const result = await readJson(`/api/courses/${encodeURIComponent(courseId)}/insights`);
	if (!result.ok) return { status: "unavailable", items: [], reason: result.reason };
	const payload = result.data;
	const rawItems = Array.isArray(payload)
		? payload
		: isRecord(payload) && Array.isArray(payload.items)
			? payload.items
			: isRecord(payload) && Array.isArray(payload.insights)
				? payload.insights
				: [];
	const items = rawItems
		.map((raw): SourceInsight | null => {
			if (!isRecord(raw)) return null;
			const stem = text(raw.stem) ?? text(raw.id);
			if (!stem) return null;
			return {
				stem,
				courseId: text(raw.course_id) ?? text(raw.courseId) ?? courseId,
				...(text(raw.chapter) ? { chapter: text(raw.chapter)! } : {}),
				...(text(raw.lecture_date) ? { lectureDate: text(raw.lecture_date)! } : {}),
				...(text(raw.lecture_type) ? { lectureType: text(raw.lecture_type)! } : {}),
				...(text(raw.freshness) ? { freshness: text(raw.freshness)! } : {}),
			};
		})
		.filter((item): item is SourceInsight => item !== null)
		.slice(0, 100);
	return { status: "ready", items };
}

/** Course files (metadata only; no content is copied or parsed). */
export async function readCourseFiles(
	query: string = "",
): Promise<SourceResult<SourceCourseFile>> {
	const params = new URLSearchParams();
	if (query.trim()) params.set("q", query.trim());
	params.set("limit", "60");
	const result = await readJson(`/api/course-files?${params.toString()}`);
	if (!result.ok) return { status: "unavailable", items: [], reason: result.reason };
	const payload = result.data;
	const rawItems = isRecord(payload) && Array.isArray(payload.items) ? payload.items : [];
	const items = rawItems
		.map((raw): SourceCourseFile | null => {
			if (!isRecord(raw)) return null;
			const id = text(raw.id) ?? text(raw.file_id);
			const name = text(raw.display_name) ?? text(raw.name) ?? text(raw.local_path);
			if (!id || !name) return null;
			return {
				id,
				name,
				courseId: text(raw.course_id) ?? "",
				...(text(raw.local_path) ? { localPath: text(raw.local_path)! } : {}),
				...(typeof raw.verified === "boolean" ? { verified: raw.verified } : {}),
				...(text(raw.kind) ? { kind: text(raw.kind)! } : {}),
			};
		})
		.filter((item): item is SourceCourseFile => item !== null)
		.slice(0, 200);
	return { status: "ready", items };
}
