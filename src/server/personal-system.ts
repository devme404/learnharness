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
  isIsolatedRuntime,
  personalSystemPort,
  personalSystemPortConfigured,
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
  return `http://127.0.0.1:${personalSystemPort()}`;
}

function sourceBlockedReason(): string | null {
  if (!isIsolatedRuntime() || personalSystemPortConfigured()) return null;
  return "Personal System is disabled in the isolated runtime (set PERSONAL_SYSTEM_PORT for a synthetic endpoint)";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function requestPs(path: string): Promise<Response | { error: string }> {
  const blocked = sourceBlockedReason();
  if (blocked) return { error: blocked };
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

export interface SourceAssignment {
  assignmentId: string;
  courseId: string;
  title: string;
  dueAt: string | null;
  submitted: boolean | null;
  submissionState: string | null;
  submittedAt: string | null;
  availability: "available" | "not_open" | "locked";
  actionState: string;
  version: string;
  observedAt: string | null;
  missing: boolean;
  late: boolean;
  redoRequested: boolean;
}

export interface SourceAssignmentsPage {
  status: SourceStatus;
  courseId?: string;
  courseName?: string;
  observedAt?: string | null;
  attemptedAt?: string | null;
  complete?: boolean;
  error?: string | null;
  nextOffset?: number | null;
  total?: number;
  items: SourceAssignment[];
  reason?: string;
}

/**
 * Minimal assignment source for milestone association (B3.1).
 * Projects only identity/status/version/observation facts from the existing
 * Personal System academic observation; bodies and attachments stay behind the
 * explicit source reader and are never fetched by association discovery.
 */
export async function readCourseAssignmentsSource(
  courseId: string,
  offset = 0,
  limit = 50,
): Promise<SourceAssignmentsPage> {
  const params = new URLSearchParams({
    offset: String(Math.max(0, Math.round(offset))),
    limit: String(Math.min(100, Math.max(1, Math.round(limit)))),
  });
  const result = await readJson(
    `/api/courses/${encodeURIComponent(courseId)}/learning-work?${params.toString()}`,
  );
  if (!result.ok) {
    return { status: "unavailable", items: [], reason: result.reason };
  }
  const payload = result.data;
  if (!isRecord(payload)) {
    return { status: "unavailable", items: [], reason: "Personal System returned invalid JSON" };
  }
  const rawItems = Array.isArray(payload.items) ? payload.items : null;
  if (!rawItems) {
    return { status: "unavailable", items: [], reason: "Personal System returned an invalid assignment list" };
  }
  const seen = new Set<string>();
  const items: SourceAssignment[] = [];
  for (const raw of rawItems) {
    if (!isRecord(raw)) {
      return { status: "unavailable", items: [], reason: "Personal System returned an invalid assignment" };
    }
    const assignmentId = text(raw.assignmentId);
    const title = text(raw.title);
    const version = text(raw.version);
    const actionState = text(raw.actionState);
    const availability = raw.availability;
    if (
      !assignmentId ||
      !title ||
      !version ||
      !actionState ||
      (availability !== "available" && availability !== "not_open" && availability !== "locked") ||
      seen.has(assignmentId)
    ) {
      return { status: "unavailable", items: [], reason: "Personal System returned an invalid assignment" };
    }
    seen.add(assignmentId);
    const dueAt = text(raw.dueAt) ?? null;
    const submittedAt = text(raw.submittedAt) ?? null;
    const observedAt = text(raw.observedAt) ?? null;
    const submissionState = text(raw.submissionState) ?? null;
    if (raw.submitted !== null && typeof raw.submitted !== "boolean") {
      return { status: "unavailable", items: [], reason: "Personal System returned an invalid assignment" };
    }
    items.push({
      assignmentId,
      courseId: text(raw.courseId) ?? courseId,
      title,
      dueAt,
      submitted: typeof raw.submitted === "boolean" ? raw.submitted : null,
      submissionState,
      submittedAt,
      availability,
      actionState,
      version,
      observedAt,
      missing: raw.missing === true,
      late: raw.late === true,
      redoRequested: raw.redoRequested === true,
    });
  }
  return {
    status: "ready",
    courseId: text(payload.courseId) ?? courseId,
    ...(text(payload.courseName) ? { courseName: text(payload.courseName)! } : {}),
    observedAt: text(payload.observedAt) ?? null,
    attemptedAt: text(payload.attemptedAt) ?? null,
    complete: payload.complete === true,
    error: text(payload.error) ?? null,
    nextOffset: typeof payload.nextOffset === "number" ? payload.nextOffset : null,
    total: typeof payload.total === "number" ? payload.total : items.length,
    items,
  };
}

export interface SourcePlannerDay {
  date: string;
  slots: Array<{ start: string; end: string; courseId?: string }>;
  hardMaxMinutes?: number;
  budgetMinutes?: number;
}

export interface SourcePlannerInput {
  status: SourceStatus;
  followConfirmed: boolean;
  reason?: string;
  timezone?: string;
  date?: string;
  calendarStatus?: string;
  days: SourcePlannerDay[];
}

/**
 * Read Personal System's current follow authorization and confirmed study
 * slots (B4.2). An unavailable service is never treated as cached permission:
 * callers fall back to Dtudy's standalone scheduling.
 */
export async function readPsPlannerInput(
  nowMs: number = Date.now(),
): Promise<SourcePlannerInput> {
  const now = new Date(nowMs).toISOString();
  const result = await readJson(
    `/api/learning/planner-input?now=${encodeURIComponent(now)}`,
  );
  if (!result.ok) {
    return { status: "unavailable", followConfirmed: false, days: [], reason: result.reason };
  }
  const payload = result.data;
  if (!isRecord(payload) || typeof payload.followConfirmed !== "boolean") {
    return {
      status: "unavailable",
      followConfirmed: false,
      days: [],
      reason: "Personal System returned an invalid planner input",
    };
  }
  const rawDays = payload.days === undefined ? [] : payload.days;
  if (!Array.isArray(rawDays)) {
    return {
      status: "unavailable",
      followConfirmed: false,
      days: [],
      reason: "Personal System returned invalid planner days",
    };
  }
  const days: SourcePlannerDay[] = [];
  for (const raw of rawDays) {
    if (!isRecord(raw) || typeof raw.date !== "string") {
      return {
        status: "unavailable",
        followConfirmed: false,
        days: [],
        reason: "Personal System returned an invalid planner day",
      };
    }
    const rawSlots = Array.isArray(raw.slots) ? raw.slots : null;
    if (!rawSlots) {
      return {
        status: "unavailable",
        followConfirmed: false,
        days: [],
        reason: "Personal System returned invalid planner slots",
      };
    }
    const slots: SourcePlannerDay["slots"] = [];
    for (const slot of rawSlots) {
      if (
        !isRecord(slot) ||
        typeof slot.start !== "string" ||
        typeof slot.end !== "string"
      ) {
        return {
          status: "unavailable",
          followConfirmed: false,
          days: [],
          reason: "Personal System returned an invalid planner slot",
        };
      }
      if (slot.courseId !== undefined) {
        if (typeof slot.courseId !== "string" || !slot.courseId.trim()) {
          // Keep the confirmed follow input and preserve the invalid
          // designation as an empty marker so the scheduler reserves its
          // interval instead of downgrading it to general or disabling follow.
          slots.push({ start: slot.start, end: slot.end, courseId: "" });
          continue;
        }
        slots.push({
          start: slot.start,
          end: slot.end,
          courseId: slot.courseId.trim(),
        });
      } else {
        slots.push({ start: slot.start, end: slot.end });
      }
    }
    const day: SourcePlannerDay = { date: raw.date, slots };
    if (typeof raw.hardMaxMinutes === "number" && Number.isFinite(raw.hardMaxMinutes)) {
      day.hardMaxMinutes = raw.hardMaxMinutes;
    }
    if (typeof raw.budgetMinutes === "number" && Number.isFinite(raw.budgetMinutes)) {
      day.budgetMinutes = raw.budgetMinutes;
    }
    days.push(day);
  }
  return {
    status: "ready",
    followConfirmed: payload.followConfirmed,
    ...(text(payload.reason) ? { reason: text(payload.reason)! } : {}),
    ...(text(payload.timezone) ? { timezone: text(payload.timezone)! } : {}),
    ...(text(payload.date) ? { date: text(payload.date)! } : {}),
    ...(text(payload.calendarStatus) ? { calendarStatus: text(payload.calendarStatus)! } : {}),
    days,
  };
}
