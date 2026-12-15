/**
 * Read-only access to Personal System's course sources (B2).
 *
 * Dtudy never imports a Canvas token, copies a directory or proxies an
 * arbitrary URL. It calls four fixed GET endpoints on the owner's loopback
 * Personal System service and projects only what a course page needs. When the
 * service is down the caller shows "source unavailable"; saved bindings and
 * manual study keep working.
 */

import { PS_SOURCE_PORT, PS_SOURCE_TIMEOUT_MS } from "../../config.ts";

export type SourceStatus = "ready" | "unavailable";

export interface SourceCourse {
  id: string;
  name: string;
  code?: string;
  term?: string;
  directory?: string;
}

export interface SourceLocalFile {
  path: string;
  name: string;
  folder?: string;
  sizeBytes?: number;
  modifiedAt?: string;
  verified: boolean;
  matchedBy?: string;
  mineru?: {
    parsedAt: string;
    pageCount: number | null;
    sourceSha256: string;
    markdownSha256: string;
    tier: string;
  };
}

export interface SourceLocalFiles {
  status: SourceStatus;
  items: SourceLocalFile[];
  truncated: boolean;
  reason?: string;
}

export interface SourceInsight {
  stem: string;
  courseId: string;
  chapter?: string;
  lectureDate?: string;
  lectureType?: string;
  freshness?: string;
  knowledgePoints?: string[];
}

export interface SourceInsightsPage {
  status: SourceStatus;
  items: SourceInsight[];
  nextOffset: number | null;
  errors: string[];
  reason?: string;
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

async function requestPs(path: string): Promise<Response | { error: string }> {
  try {
    const res = await fetch(`${baseUrl()}${path}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(PS_SOURCE_TIMEOUT_MS),
    });
    return res;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { error: `Personal System is unreachable: ${reason}` };
  }
}

async function readJson(
  path: string,
): Promise<{ ok: true; data: unknown } | { ok: false; reason: string }> {
  const res = await requestPs(path);
  if ("error" in res) return { ok: false, reason: res.error };
  if (!res.ok)
    return { ok: false, reason: `Personal System answered ${res.status}` };
  try {
    return { ok: true, data: (await res.json()) as unknown };
  } catch {
    return { ok: false, reason: "Personal System returned invalid JSON" };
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
  if (!result.ok)
    return { status: "unavailable", items: [], reason: result.reason };
  const payload = result.data;
  const rawItems =
    isRecord(payload) && Array.isArray(payload.items) ? payload.items : [];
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
  if (!course)
    return {
      status: "unavailable",
      reason: "Personal System returned no course",
    };
  return { status: "ready", course };
}

/** Lecture insights for one course (already-extracted, read-only, paged). */
export async function readCourseInsights(
  courseId: string,
  offset = 0,
): Promise<SourceInsightsPage> {
  const params = new URLSearchParams({
    offset: String(Math.max(0, offset)),
    limit: "20",
  });
  const result = await readJson(
    `/api/courses/${encodeURIComponent(courseId)}/insights?${params.toString()}`,
  );
  if (!result.ok) {
    return {
      status: "unavailable",
      items: [],
      nextOffset: null,
      errors: [],
      reason: result.reason,
    };
  }
  const payload = result.data;
  const rawItems =
    isRecord(payload) && Array.isArray(payload.items) ? payload.items : [];
  const items = rawItems
    .map((raw): SourceInsight | null => {
      if (!isRecord(raw)) return null;
      const stem = text(raw.stem) ?? text(raw.id);
      if (!stem) return null;
      const points = new Set<string>();
      for (const source of [raw.knowledge_points, raw.knowledgePoints]) {
        if (Array.isArray(source)) {
          for (const point of source)
            if (typeof point === "string" && point.trim())
              points.add(point.trim());
        }
      }
      const chapters = Array.isArray(raw.covered_chapters)
        ? raw.covered_chapters
        : [];
      for (const chapter of chapters) {
        if (!isRecord(chapter) || !Array.isArray(chapter.knowledge_points))
          continue;
        for (const point of chapter.knowledge_points) {
          if (typeof point === "string" && point.trim())
            points.add(point.trim());
        }
      }
      return {
        stem,
        courseId: text(raw.course_id) ?? text(raw.courseId) ?? courseId,
        ...(text(raw.chapter) ? { chapter: text(raw.chapter)! } : {}),
        ...(text(raw.lecture_date)
          ? { lectureDate: text(raw.lecture_date)! }
          : {}),
        ...(text(raw.lecture_type)
          ? { lectureType: text(raw.lecture_type)! }
          : {}),
        ...(text(raw.freshness) ? { freshness: text(raw.freshness)! } : {}),
        ...(points.size > 0 ? { knowledgePoints: [...points] } : {}),
      };
    })
    .filter((item): item is SourceInsight => item !== null);
  const nextOffset =
    isRecord(payload) && typeof payload.next_offset === "number"
      ? payload.next_offset
      : null;
  const errors: string[] = [];
  if (isRecord(payload) && Array.isArray(payload.errors)) {
    for (const entry of payload.errors.slice(0, 20)) {
      if (!isRecord(entry)) continue;
      const file = text(entry.file) ?? "unknown";
      const error = text(entry.error) ?? "unreadable";
      errors.push(`${file}: ${error}`);
    }
  }
  return { status: "ready", items, nextOffset, errors };
}

/** One course's bound local files, projected from the per-course PS route. */
export async function readCourseLocalFiles(
  courseId: string,
): Promise<SourceLocalFiles> {
  const result = await readJson(
    `/api/courses/${encodeURIComponent(courseId)}/local-files`,
  );
  if (!result.ok) {
    return {
      status: "unavailable",
      items: [],
      truncated: false,
      reason: result.reason,
    };
  }
  const payload = result.data;
  if (!isRecord(payload)) {
    return {
      status: "unavailable",
      items: [],
      truncated: false,
      reason: "invalid response",
    };
  }
  const mineru = isRecord(payload.mineru) ? payload.mineru : {};
  const byPath = new Map<string, SourceLocalFile>();
  const add = (raw: unknown, verifiedOnly: boolean) => {
    if (!isRecord(raw)) return;
    const relative = text(raw.path);
    const name =
      text(raw.name) ?? (relative ? relative.split("/").at(-1) : undefined);
    if (!relative || !name) return;
    if (byPath.has(relative) && !verifiedOnly) return;
    const meta = isRecord(mineru[relative]) ? mineru[relative] : null;
    const pageCount =
      meta && typeof meta.pageCount === "number" ? meta.pageCount : null;
    byPath.set(relative, {
      path: relative,
      name,
      ...(text(raw.folder) ? { folder: text(raw.folder)! } : {}),
      ...(typeof raw.size_bytes === "number"
        ? { sizeBytes: raw.size_bytes }
        : {}),
      ...(text(raw.modified_at) ? { modifiedAt: text(raw.modified_at)! } : {}),
      verified: verifiedOnly && raw.verified === true,
      ...(text(raw.matched_by) ? { matchedBy: text(raw.matched_by)! } : {}),
      ...(meta &&
      text(meta.parsedAt) &&
      text(meta.sourceSha256) &&
      text(meta.markdownSha256) &&
      text(meta.tier)
        ? {
            mineru: {
              parsedAt: text(meta.parsedAt)!,
              pageCount,
              sourceSha256: text(meta.sourceSha256)!,
              markdownSha256: text(meta.markdownSha256)!,
              tier: text(meta.tier)!,
            },
          }
        : {}),
    });
  };
  if (isRecord(payload.items)) {
    for (const value of Object.values(payload.items)) add(value, true);
  }
  if (Array.isArray(payload.files)) {
    for (const value of payload.files) add(value, false);
  }
  return {
    status: "ready",
    items: [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)),
    truncated: payload.inventory_truncated === true,
  };
}

/** One cached full MinerU Markdown result, by course-relative path. */
export async function readCourseMineru(
  courseId: string,
  relativePath: string,
): Promise<{
  status: "ready" | "missing" | "conflict" | "unavailable";
  markdown?: string;
  pageCount?: number | null;
  parsedAt?: string;
  sourceSha256?: string;
  markdownSha256?: string;
  tier?: string;
  reason?: string;
}> {
  const encoded = relativePath.split("/").map(encodeURIComponent).join("/");
  const res = await requestPs(
    `/api/courses/${encodeURIComponent(courseId)}/mineru/${encoded}`,
  );
  if ("error" in res) return { status: "unavailable", reason: res.error };
  if (res.status === 404) return { status: "missing" };
  if (res.status === 409)
    return {
      status: "conflict",
      reason: "The source changed after it was parsed",
    };
  if (!res.ok)
    return {
      status: "unavailable",
      reason: `Personal System answered ${res.status}`,
    };
  try {
    const payload = (await res.json()) as unknown;
    if (!isRecord(payload) || typeof payload.markdown !== "string") {
      return { status: "conflict", reason: "Cached MinerU result is invalid" };
    }
    return {
      status: "ready",
      markdown: payload.markdown,
      pageCount:
        typeof payload.pageCount === "number" ? payload.pageCount : null,
      parsedAt: text(payload.parsedAt),
      sourceSha256: text(payload.sourceSha256),
      ...(text(payload.markdownSha256) ? { markdownSha256: text(payload.markdownSha256)! } : {}),
      ...(text(payload.tier) ? { tier: text(payload.tier)! } : {}),
    };
  } catch {
    return { status: "conflict", reason: "Cached MinerU result is invalid" };
  }
}

/** Raw bytes for one bound course file, with a hard local cap. */
export async function readCourseFileBytes(
  courseId: string,
  relativePath: string,
  maxBytes = 50 * 1024 * 1024,
): Promise<{
  status: "ready" | "missing" | "unavailable";
  bytes?: Uint8Array;
  contentType?: string;
  reason?: string;
}> {
  const encoded = relativePath.split("/").map(encodeURIComponent).join("/");
  const res = await requestPs(
    `/api/courses/${encodeURIComponent(courseId)}/local-file/${encoded}`,
  );
  if ("error" in res) return { status: "unavailable", reason: res.error };
  if (res.status === 404) return { status: "missing" };
  if (!res.ok)
    return {
      status: "unavailable",
      reason: `Personal System answered ${res.status}`,
    };
  const length = Number(res.headers.get("content-length") ?? "0");
  if (length > maxBytes)
    return { status: "unavailable", reason: "File exceeds the reading limit" };
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > maxBytes)
    return { status: "unavailable", reason: "File exceeds the reading limit" };
  return {
    status: "ready",
    bytes,
    contentType: res.headers.get("content-type") ?? undefined,
  };
}

export interface SourceStudyInterval {
  taskId: string;
  start: string;
  end: string;
  minutes: number;
}

export interface SourceStudyBudget {
  status: SourceStatus;
  date?: string;
  minutes?: number;
  intervals?: SourceStudyInterval[];
  taskIds?: string[];
  reason?: string;
}

/**
 * Personal System's suggested study minutes from open `study` task periods.
 * Missing/unavailable is never flattened to 0 minutes: an explicit 0 is a
 * valid answer from a ready service only.
 */
export async function readPsStudyBudget(
  date?: string,
): Promise<SourceStudyBudget> {
  const query = date ? `?date=${encodeURIComponent(date)}` : "";
  const result = await readJson(`/api/learning/study-budget${query}`);
  if (!result.ok) return { status: "unavailable", reason: result.reason };
  const payload = result.data;
  if (!isRecord(payload)) {
    return { status: "unavailable", reason: "Personal System returned invalid JSON" };
  }
  const day = text(payload.date);
  const minutes = payload.minutes;
  const rawIntervals = payload.intervals;
  const rawTasks = payload.taskIds;
  if (
    !day ||
    typeof minutes !== "number" ||
    !Number.isInteger(minutes) ||
    minutes < 0 ||
    !Array.isArray(rawIntervals) ||
    !Array.isArray(rawTasks)
  ) {
    return { status: "unavailable", reason: "Personal System returned an invalid budget" };
  }
  const intervals: SourceStudyInterval[] = [];
  for (const raw of rawIntervals) {
    if (!isRecord(raw)) {
      return { status: "unavailable", reason: "Personal System returned an invalid budget" };
    }
    const taskId = text(raw.taskId);
    const start = text(raw.start);
    const end = text(raw.end);
    const span = raw.minutes;
    if (
      !taskId ||
      !start ||
      !end ||
      typeof span !== "number" ||
      !Number.isInteger(span) ||
      span < 0
    ) {
      return { status: "unavailable", reason: "Personal System returned an invalid budget" };
    }
    intervals.push({ taskId, start, end, minutes: span });
  }
  const taskIds: string[] = [];
  for (const raw of rawTasks) {
    if (typeof raw !== "string" || !raw.trim()) {
      return { status: "unavailable", reason: "Personal System returned an invalid budget" };
    }
    taskIds.push(raw);
  }
  return { status: "ready", date: day, minutes, intervals, taskIds };
}
