/**
 * Course materials for the Courses workspace (F1).
 *
 * The browser sends only a Dtudy courseId, one opaque material id and a
 * revision. This module resolves the course's current Canvas binding and
 * materialDirectory, reads from the fixed Personal System loopback adapter or
 * the explicitly selected local folder, and verifies the selected range
 * against a fresh read. No absolute path, URL or arbitrary root is accepted
 * from the caller.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
  MaterialCourse,
  MaterialItem,
  MaterialExtractionSource,
  MaterialKind,
  MaterialList,
  MaterialSelectionRef,
  MaterialSelectionSnapshot,
} from "../core/contracts/materials.ts";
import type {
  CourseScope,
  NaturalChapter,
} from "../core/contracts/curriculum.ts";
import { stores } from "./stores.ts";
import { fileAccessPolicy } from "./file-access.ts";
import {
  readCourseFileBytes,
  readCourseInsights,
  readCourseLocalFiles,
  readCourseMineru,
  type SourceInsight,
  type SourceLocalFile,
} from "./personal-system.ts";
import {
  extractPdfPages,
  SyllabusPdfError,
  type PdfPageText,
} from "./syllabus-pdf.ts";

export class MaterialError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = "material_error") {
    super(message);
    this.name = "MaterialError";
    this.status = status;
    this.code = code;
  }
}

export interface ReadMaterial {
  kind: MaterialKind;
  sourceId: string;
  title: string;
  sourceLabel: string;
  revision: string;
  /** Stable binding identity: course + Canvas binding or configured local directory. */
  bindingKey: string;
  /** Digest of the raw source bytes (or source text for lecture insights). */
  sourceSha256: string;
  /** Raw MinerU Markdown digest when kind === "mineru". */
  markdownSha256?: string;
  text: string;
  mimeType?: string;
  pages?: PdfPageText[];
  totalPages?: number;
  page?: number;
  pageCount?: number | null;
  truncated?: boolean;
}

const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const MAX_LOCAL_FILES = 2000;
const MAX_SELECTION_CODEPOINTS = 12000;

function sha256(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function encodeId(kind: MaterialKind, value: string): string {
  return `${kind}:${encodeURIComponent(value)}`;
}

function decodeId(kind: MaterialKind, sourceId: string): string {
  const prefix = `${kind}:`;
  if (!sourceId.startsWith(prefix)) {
    throw new MaterialError("Unknown material id", 400, "invalid_material");
  }
  try {
    return decodeURIComponent(sourceId.slice(prefix.length));
  } catch {
    throw new MaterialError("Unknown material id", 400, "invalid_material");
  }
}

function normaliseText(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function courseScope(courseId: string): CourseScope | undefined {
  return stores.curriculumStore
    .readCourses()
    .courses.find((course) => course.courseId === courseId);
}

function bindingKeyFor(
  course: MaterialCourse,
  kind: MaterialKind,
  localDirectory?: string,
): string {
  if (kind === "local_file") {
    return `local:${course.id}:${localDirectory ?? course.materialDirectory ?? ""}`;
  }
  return `ps:${course.id}:${course.canvasCourseId ?? ""}`;
}

export function materialCourse(courseId: string): MaterialCourse {
  const courses = stores.curriculumStore.readCourses();
  const course = courses.courses.find((item) => item.courseId === courseId);
  if (!course)
    throw new MaterialError(
      `Course not found: ${courseId}`,
      404,
      "course_not_found",
    );
  const chapters: NaturalChapter[] = courses.chapters.filter(
    (item) => item.courseId === courseId,
  );
  return {
    id: course.courseId,
    title: course.title ?? course.courseId,
    ...(course.canvasCourseId ? { canvasCourseId: course.canvasCourseId } : {}),
    ...(course.materialDirectory
      ? { materialDirectory: course.materialDirectory }
      : {}),
    chapters: chapters.map((chapter) => ({
      id: chapter.chapterId,
      title: chapter.title,
    })),
  };
}

function materialTitle(course: MaterialCourse, file: SourceLocalFile): string {
  return file.name || file.path;
}

function psItems(
  course: MaterialCourse,
  files: SourceLocalFile[],
): { items: MaterialItem[]; mineru: MaterialItem[] } {
  const items: MaterialItem[] = [];
  const mineru: MaterialItem[] = [];
  for (const file of files) {
    const base: MaterialItem = {
      id: encodeId("course_file", file.path),
      kind: "course_file",
      title: file.name,
      relativePath: file.path,
      verified: file.verified,
      ...(file.folder ? { subtitle: file.folder } : {}),
      ...(file.sizeBytes !== undefined ? { sizeBytes: file.sizeBytes } : {}),
      ...(file.modifiedAt ? { modifiedAt: file.modifiedAt } : {}),
    };
    items.push(base);
    if (file.mineru) {
      mineru.push({
        id: encodeId("mineru", file.path),
        kind: "mineru",
        title: file.name,
        relativePath: file.path,
        verified: file.verified,
        ...(file.folder ? { subtitle: file.folder } : {}),
        parsedAt: file.mineru.parsedAt,
        pageCount: file.mineru.pageCount,
      });
    }
  }
  return { items, mineru };
}

function insightItems(
  course: MaterialCourse,
  insights: SourceInsight[],
): MaterialItem[] {
  return insights.map((insight) => ({
    id: encodeId("insight", insight.stem),
    kind: "insight",
    title: insight.chapter ?? insight.stem,
    subtitle:
      [insight.lectureDate, insight.lectureType].filter(Boolean).join(" · ") ||
      undefined,
    ...(insight.chapter ? { chapter: insight.chapter } : {}),
    ...(insight.lectureDate ? { lectureDate: insight.lectureDate } : {}),
    ...(insight.freshness ? { freshness: insight.freshness } : {}),
  }));
}

function expandDirectory(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return path.resolve(value);
}

function isInside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

async function allowedDirectory(
  input: string,
): Promise<
  | { directory: string; status: "ready" }
  | { status: "forbidden" | "unavailable"; reason: string }
> {
  let policy;
  try {
    policy = fileAccessPolicy();
  } catch (err) {
    return {
      status: "unavailable",
      reason: err instanceof Error ? err.message : "File access is unavailable",
    };
  }
  let directory: string;
  try {
    directory = await fs.realpath(expandDirectory(input));
    const stat = await fs.stat(directory);
    if (!stat.isDirectory())
      return {
        status: "unavailable",
        reason: "Material directory is not a folder",
      };
  } catch {
    return {
      status: "unavailable",
      reason: "Material directory is unavailable",
    };
  }
  if (policy.restricted) {
    const roots: string[] = [];
    for (const folder of policy.folders) {
      try {
        roots.push(await fs.realpath(folder));
      } catch {
        // A missing configured root cannot grant access.
      }
    }
    if (!roots.some((root) => isInside(directory, root))) {
      return {
        status: "forbidden",
        reason: "Material directory is outside the allowed folders",
      };
    }
  }
  return { directory, status: "ready" };
}

async function listLocalFiles(
  directory: string,
  offset: number,
  limit: number,
): Promise<{
  items: MaterialItem[];
  nextOffset: number | null;
  truncated: boolean;
}> {
  const files: Array<{
    relative: string;
    name: string;
    size: number;
    modified: string;
  }> = [];
  let truncated = false;
  const walk = async (current: string): Promise<void> => {
    if (files.length >= MAX_LOCAL_FILES) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      truncated = true;
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_LOCAL_FILES) {
        truncated = true;
        return;
      }
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (
          ["node_modules", "__pycache__", "build", "dist"].includes(entry.name)
        )
          continue;
        await walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const stat = await fs.stat(absolute);
        files.push({
          relative: path
            .relative(directory, absolute)
            .split(path.sep)
            .join("/"),
          name: entry.name,
          size: stat.size,
          modified: stat.mtime.toISOString(),
        });
      } catch {
        continue;
      }
    }
  };
  await walk(directory);
  files.sort(
    (a, b) =>
      b.modified.localeCompare(a.modified) ||
      a.relative.localeCompare(b.relative),
  );
  const page = files.slice(offset, offset + limit);
  return {
    items: page.map((file) => ({
      id: encodeId("local_file", file.relative),
      kind: "local_file",
      title: file.name,
      relativePath: file.relative,
      verified: false,
      sizeBytes: file.size,
      modifiedAt: file.modified,
    })),
    nextOffset:
      offset + page.length < files.length ? offset + page.length : null,
    truncated,
  };
}

async function resolveLocalPath(
  course: MaterialCourse,
  relative: string,
): Promise<{ absolute: string; directory: string }> {
  if (!course.materialDirectory) {
    throw new MaterialError(
      "This course has no local material directory",
      404,
      "local_unconfigured",
    );
  }
  if (!relative || relative.startsWith("/") || relative.includes("\0")) {
    throw new MaterialError("Unknown local material", 400, "invalid_material");
  }
  const parts = relative.split("/");
  if (
    parts.some(
      (part) => !part || part === "." || part === ".." || part.startsWith("."),
    )
  ) {
    throw new MaterialError("Unknown local material", 400, "invalid_material");
  }
  const allowed = await allowedDirectory(course.materialDirectory);
  if (allowed.status !== "ready") {
    throw new MaterialError(
      allowed.reason,
      allowed.status === "forbidden" ? 403 : 404,
      "local_unavailable",
    );
  }
  const candidate = path.join(/*turbopackIgnore: true*/ allowed.directory, ...parts);
  const real = await fs.realpath(candidate).catch(() => null);
  if (!real || !isInside(real, allowed.directory)) {
    throw new MaterialError("Unknown local material", 400, "invalid_material");
  }
  const stat = await fs.stat(real).catch(() => null);
  if (!stat?.isFile())
    throw new MaterialError("Unknown local material", 404, "invalid_material");
  return { absolute: real, directory: allowed.directory };
}

async function ensureCourseFile(
  course: MaterialCourse,
  relative: string,
): Promise<SourceLocalFile> {
  if (!course.canvasCourseId) {
    throw new MaterialError("This course has no Canvas source", 404, "unbound");
  }
  const listing = await readCourseLocalFiles(course.canvasCourseId);
  if (listing.status !== "ready") {
    throw new MaterialError(
      listing.reason ?? "Personal System is unavailable",
      503,
      "source_unavailable",
    );
  }
  const file = listing.items.find((item) => item.path === relative);
  if (!file)
    throw new MaterialError("Unknown course file", 404, "invalid_material");
  return file;
}

function presentationFor(name: string): "text" | "pdf" | "unsupported" {
  const suffix = path.extname(name).toLowerCase();
  if (suffix === ".pdf") return "pdf";
  if (
    [
      ".txt",
      ".md",
      ".markdown",
      ".csv",
      ".json",
      ".yaml",
      ".yml",
      ".html",
      ".htm",
      ".tex",
      ".rst",
    ].includes(suffix)
  ) {
    return "text";
  }
  return "unsupported";
}

function decodeText(bytes: Uint8Array): string {
  if (bytes.subarray(0, 8192).includes(0)) {
    throw new MaterialError(
      "This file has no text preview",
      415,
      "unsupported_preview",
    );
  }
  if (bytes.byteLength > MAX_TEXT_BYTES) {
    throw new MaterialError(
      "This file is too large to read here",
      413,
      "material_too_large",
    );
  }
  return normaliseText(
    new TextDecoder("utf-8", { fatal: false }).decode(bytes),
  );
}

function insightText(insight: SourceInsight): string {
  const points = insight.knowledgePoints ?? [];
  const lines = [
    insight.chapter
      ? `Chapter: ${insight.chapter}`
      : `Lecture: ${insight.stem}`,
    insight.lectureDate ? `Date: ${insight.lectureDate}` : "",
    ...(points.length
      ? ["Knowledge points:", ...points.map((point) => `- ${point}`)]
      : []),
  ].filter(Boolean);
  return normaliseText(lines.join("\n"));
}

async function readInsight(
  course: MaterialCourse,
  stem: string,
): Promise<SourceInsight> {
  if (!course.canvasCourseId) {
    throw new MaterialError("This course has no Canvas source", 404, "unbound");
  }
  let offset = 0;
  for (let page = 0; page < 20; page++) {
    const result = await readCourseInsights(course.canvasCourseId, offset);
    if (result.status !== "ready") {
      throw new MaterialError(
        result.reason ?? "Personal System is unavailable",
        503,
        "source_unavailable",
      );
    }
    const found = result.items.find((item) => item.stem === stem);
    if (found) return found;
    if (result.nextOffset === null) break;
    offset = result.nextOffset;
  }
  throw new MaterialError("Unknown lecture insight", 404, "invalid_material");
}

export async function listCourseMaterials(
  courseId: string,
  options: { localOffset?: number; insightOffset?: number } = {},
): Promise<MaterialList> {
  const course = materialCourse(courseId);
  const localOffset = Math.max(0, Math.trunc(options.localOffset ?? 0));
  const insightOffset = Math.max(0, Math.trunc(options.insightOffset ?? 0));
  const ps =
    course.canvasCourseId === undefined
      ? ({
          status: "unbound",
          items: [],
          mineru: [],
          truncated: false,
        } as const)
      : await readCourseLocalFiles(course.canvasCourseId);
  const projected =
    ps.status === "ready"
      ? psItems(course, ps.items)
      : { items: [] as MaterialItem[], mineru: [] as MaterialItem[] };
  const insights =
    course.canvasCourseId === undefined
      ? ({
          status: "unbound",
          items: [],
          nextOffset: null,
          errors: [],
        } as const)
      : await readCourseInsights(course.canvasCourseId, insightOffset);
  let local: MaterialList["local"];
  if (!course.materialDirectory) {
    local = {
      status: "unconfigured",
      items: [],
      nextOffset: null,
      truncated: false,
    };
  } else {
    const allowed = await allowedDirectory(course.materialDirectory);
    if (allowed.status !== "ready") {
      local = {
        status: allowed.status,
        reason: allowed.reason,
        items: [],
        nextOffset: null,
        truncated: false,
      };
    } else {
      const page = await listLocalFiles(allowed.directory, localOffset, 20);
      local = { status: "ready", ...page };
    }
  }
  return {
    course,
    personalSystem: {
      status: ps.status,
      ...("reason" in ps && ps.reason ? { reason: ps.reason } : {}),
      items: projected.items,
      mineru: projected.mineru,
      truncated: ps.status === "ready" ? ps.truncated : false,
    },
    insights: {
      status: insights.status,
      ...("reason" in insights && insights.reason
        ? { reason: insights.reason }
        : {}),
      items:
        insights.status === "ready" ? insightItems(course, insights.items) : [],
      nextOffset: insights.status === "ready" ? insights.nextOffset : null,
      errors: insights.status === "ready" ? insights.errors : [],
    },
    local,
  };
}

export async function readMaterial(
  courseId: string,
  kind: MaterialKind,
  sourceId: string,
): Promise<ReadMaterial> {
  const course = materialCourse(courseId);
  const relative = decodeId(kind, sourceId);
  if (kind === "course_file" || kind === "mineru") {
    const file = await ensureCourseFile(course, relative);
    if (!course.canvasCourseId) {
      throw new MaterialError(
        "This course has no Canvas source",
        404,
        "unbound",
      );
    }
    if (kind === "mineru") {
      const cached = await readCourseMineru(course.canvasCourseId, relative);
      if (cached.status !== "ready" || cached.markdown === undefined) {
        throw new MaterialError(
          cached.reason ?? "No cached MinerU result for this file",
          cached.status === "conflict"
            ? 409
            : cached.status === "missing"
              ? 404
              : 503,
          cached.status === "conflict"
            ? "material_changed"
            : "material_unavailable",
        );
      }
      const text = normaliseText(cached.markdown);
      const sourceSha256 = cached.sourceSha256 ?? "";
      return {
        kind,
        sourceId,
        title: file.name,
        sourceLabel: `MinerU · ${file.path}`,
        revision: sha256(text),
        bindingKey: bindingKeyFor(course, kind),
        sourceSha256,
        ...(cached.markdownSha256 ? { markdownSha256: cached.markdownSha256 } : {}),
        text,
        mimeType: "text/markdown",
        pageCount: cached.pageCount ?? null,
      } as ReadMaterial & { pageCount?: number | null };
    }
    const bytes = await readCourseFileBytes(course.canvasCourseId, relative);
    if (bytes.status !== "ready" || !bytes.bytes) {
      throw new MaterialError(
        bytes.reason ?? "Course file is unavailable",
        bytes.status === "missing" ? 404 : 503,
        "material_unavailable",
      );
    }
    return readBytes(
      kind,
      sourceId,
      file.name,
      `Canvas 原件 · ${file.path}`,
      bytes.bytes,
      bindingKeyFor(course, kind),
      bytes.contentType,
    );
  }
  if (kind === "local_file") {
    const resolved = await resolveLocalPath(course, relative);
    const absolute = resolved.absolute;
    const stat = await fs.stat(absolute);
    if (stat.size > MAX_TEXT_BYTES && presentationFor(absolute) !== "pdf") {
      throw new MaterialError(
        "This file is too large to read here",
        413,
        "material_too_large",
      );
    }
    const bytes = new Uint8Array(await fs.readFile(absolute));
    return readBytes(
      kind,
      sourceId,
      path.basename(absolute),
      `本地目录 · ${relative}`,
      bytes,
      bindingKeyFor(course, kind, resolved.directory),
    );
  }
  if (kind === "insight") {
    const insight = await readInsight(course, relative);
    const text = insightText(insight);
    return {
      kind,
      sourceId,
      title: insight.chapter ?? insight.stem,
      sourceLabel: `课堂摘要 · ${insight.stem}`,
      revision: sha256(text),
      bindingKey: bindingKeyFor(course, kind),
      sourceSha256: sha256(text),
      text,
      mimeType: "text/plain",
    };
  }
  throw new MaterialError("Unknown material kind", 400, "invalid_material");
}

async function readBytes(
  kind: MaterialKind,
  sourceId: string,
  title: string,
  sourceLabel: string,
  bytes: Uint8Array,
  bindingKey: string,
  mimeType?: string,
): Promise<ReadMaterial> {
  const presentation = presentationFor(title);
  if (presentation === "pdf") {
    let result;
    try {
      result = await extractPdfPages(bytes);
    } catch (err) {
      if (err instanceof SyllabusPdfError) {
        throw new MaterialError(
          "This PDF cannot be previewed",
          415,
          "unsupported_preview",
        );
      }
      throw err;
    }
    const text = normaliseText(result.text);
    return {
      kind,
      sourceId,
      title,
      sourceLabel,
      revision: sha256(bytes),
      bindingKey,
      sourceSha256: sha256(bytes),
      text,
      mimeType: "application/pdf",
      pages: result.pages,
      totalPages: result.totalPages,
    };
  }
  if (presentation === "text") {
    const text = decodeText(bytes);
    return {
      kind,
      sourceId,
      title,
      sourceLabel,
      revision: sha256(bytes),
      bindingKey,
      sourceSha256: sha256(bytes),
      text,
      mimeType: mimeType ?? "text/plain",
    };
  }
  throw new MaterialError(
    "This file type has no preview",
    415,
    "unsupported_preview",
  );
}

export async function resolveMaterialSelection(
  courseId: string,
  ref: MaterialSelectionRef,
): Promise<MaterialSelectionSnapshot> {
  const material = await readMaterial(courseId, ref.kind, ref.sourceId);
  if (ref.revision !== material.revision) {
    throw new MaterialError(
      "The source changed after the passage was selected",
      409,
      "material_changed",
    );
  }
  const start = Number.isInteger(ref.start) ? ref.start : -1;
  const end = Number.isInteger(ref.end) ? ref.end : -1;
  if (start < 0 || end <= start || end > material.text.length) {
    throw new MaterialError(
      "The selected range is invalid",
      400,
      "invalid_selection",
    );
  }
  const text = material.text.slice(start, end);
  if (!text.trim())
    throw new MaterialError(
      "Select a non-empty passage",
      400,
      "empty_selection",
    );
  if ([...text].length > MAX_SELECTION_CODEPOINTS) {
    throw new MaterialError(
      "Select at most 12000 characters",
      413,
      "selection_too_large",
    );
  }
  const page = material.pages?.find(
    (item) => start >= item.start && end <= item.end,
  )?.page;
  return {
    kind: material.kind,
    sourceId: material.sourceId,
    revision: material.revision,
    bindingKey: material.bindingKey,
    sourceSha256: material.sourceSha256,
    ...(material.markdownSha256 ? { markdownSha256: material.markdownSha256 } : {}),
    start,
    end,
    page,
    text,
    title: material.title,
    sourceLabel: material.sourceLabel,
  };
}

export function materialChapter(
  courseId: string,
  chapterId: string | undefined,
): string | undefined {
  if (!chapterId) return undefined;
  const chapters = stores.curriculumStore.readCourses().chapters;
  const chapter = chapters.find((item) => item.chapterId === chapterId);
  if (!chapter || chapter.courseId !== courseId) {
    throw new MaterialError(
      `Chapter not found in ${courseId}: ${chapterId}`,
      400,
      "chapter_not_found",
    );
  }
  return chapter.chapterId;
}

export interface ReadMaterialOriginal {
  bytes: Uint8Array;
  mimeType: "application/pdf";
  revision: string;
  sourceSha256: string;
  bindingKey: string;
  markdownSha256?: string;
  title: string;
}

const MAX_ORIGINAL_BYTES = 50 * 1024 * 1024;

/** Controlled PDF original bytes for one selected material. Reuses the same
 *  course binding, source id decoding, MinerU cache validation and version
 *  rules as readMaterial; clients never send a path or URL. */
export async function readMaterialOriginal(
  courseId: string,
  kind: MaterialKind,
  sourceId: string,
  expected?: { revision?: string; bindingKey?: string },
): Promise<ReadMaterialOriginal> {
  const course = materialCourse(courseId);
  if (kind === "insight") {
    throw new MaterialError(
      "Lecture insights have no PDF original",
      415,
      "unsupported_preview",
    );
  }
  const relative = decodeId(kind, sourceId);
  if (kind === "mineru") {
    // Re-read through the cache verifier so both the original bytes digest and
    // the Markdown digest are verified before serving the original.
    const material = await readMaterial(courseId, kind, sourceId);
    if (expected?.revision && expected.revision !== material.revision) {
      throw new MaterialError(
        "The source changed after the passage was selected",
        409,
        "material_changed",
      );
    }
    if (expected?.bindingKey && expected.bindingKey !== material.bindingKey) {
      throw new MaterialError(
        "The source binding changed after the passage was selected",
        409,
        "material_changed",
      );
    }
    const file = await ensureCourseFile(course, relative);
    if (presentationFor(file.name) !== "pdf") {
      throw new MaterialError(
        "Only PDF material has an original view",
        415,
        "unsupported_preview",
      );
    }
    if (!course.canvasCourseId) {
      throw new MaterialError(
        "This course has no Canvas source",
        404,
        "unbound",
      );
    }
    const bytesResult = await readCourseFileBytes(course.canvasCourseId, relative);
    if (bytesResult.status !== "ready" || !bytesResult.bytes) {
      throw new MaterialError(
        bytesResult.reason ?? "Course file is unavailable",
        bytesResult.status === "missing" ? 404 : 503,
        "material_unavailable",
      );
    }
    if (bytesResult.bytes.byteLength > MAX_ORIGINAL_BYTES) {
      throw new MaterialError(
        "This PDF is too large to preview",
        413,
        "material_too_large",
      );
    }
    const sourceSha256 = sha256(bytesResult.bytes);
    if (material.sourceSha256 && material.sourceSha256 !== sourceSha256) {
      throw new MaterialError(
        "The original file changed after the cached parse",
        409,
        "material_changed",
      );
    }
    return {
      bytes: bytesResult.bytes,
      mimeType: "application/pdf",
      revision: material.revision,
      sourceSha256,
      bindingKey: material.bindingKey,
      ...(material.markdownSha256 ? { markdownSha256: material.markdownSha256 } : {}),
      title: material.title,
    };
  }
  if (kind === "course_file") {
    if (!course.canvasCourseId) {
      throw new MaterialError(
        "This course has no Canvas source",
        404,
        "unbound",
      );
    }
    const file = await ensureCourseFile(course, relative);
    if (presentationFor(file.name) !== "pdf") {
      throw new MaterialError(
        "Only PDF material has an original view",
        415,
        "unsupported_preview",
      );
    }
    const bytesResult = await readCourseFileBytes(course.canvasCourseId, relative);
    if (bytesResult.status !== "ready" || !bytesResult.bytes) {
      throw new MaterialError(
        bytesResult.reason ?? "Course file is unavailable",
        bytesResult.status === "missing" ? 404 : 503,
        "material_unavailable",
      );
    }
    if (bytesResult.bytes.byteLength > MAX_ORIGINAL_BYTES) {
      throw new MaterialError(
        "This PDF is too large to preview",
        413,
        "material_too_large",
      );
    }
    const revision = sha256(bytesResult.bytes);
    const bindingKey = bindingKeyFor(course, kind);
    if (expected?.revision && expected.revision !== revision) {
      throw new MaterialError(
        "The source changed after the passage was selected",
        409,
        "material_changed",
      );
    }
    if (expected?.bindingKey && expected.bindingKey !== bindingKey) {
      throw new MaterialError(
        "The source binding changed after the passage was selected",
        409,
        "material_changed",
      );
    }
    return {
      bytes: bytesResult.bytes,
      mimeType: "application/pdf",
      revision,
      sourceSha256: revision,
      bindingKey,
      title: file.name,
    };
  }
  // local_file
  const resolved = await resolveLocalPath(course, relative);
  if (presentationFor(resolved.absolute) !== "pdf") {
    throw new MaterialError(
      "Only PDF material has an original view",
      415,
      "unsupported_preview",
    );
  }
  const stat = await fs.stat(resolved.absolute);
  if (stat.size > MAX_ORIGINAL_BYTES) {
    throw new MaterialError(
      "This PDF is too large to preview",
      413,
      "material_too_large",
    );
  }
  const bytes = new Uint8Array(await fs.readFile(resolved.absolute));
  const revision = sha256(bytes);
  const bindingKey = bindingKeyFor(course, kind, resolved.directory);
  if (expected?.revision && expected.revision !== revision) {
    throw new MaterialError(
      "The source changed after the passage was selected",
      409,
      "material_changed",
    );
  }
  if (expected?.bindingKey && expected.bindingKey !== bindingKey) {
    throw new MaterialError(
      "The source binding changed after the passage was selected",
      409,
      "material_changed",
    );
  }
  return {
    bytes,
    mimeType: "application/pdf",
    revision,
    sourceSha256: revision,
    bindingKey,
    title: path.basename(resolved.absolute),
  };
}

export function buildMaterialExtractionSource(
  courseId: string,
  chapterId: string,
  snapshot: MaterialSelectionSnapshot,
): MaterialExtractionSource {
  if (!snapshot.bindingKey || !snapshot.sourceSha256) {
    throw new MaterialError(
      "The selected material has no immutable source identity",
      409,
      "material_changed",
    );
  }
  return {
    version: 1,
    courseId,
    chapterId,
    kind: snapshot.kind,
    sourceId: snapshot.sourceId,
    bindingKey: snapshot.bindingKey,
    sourceSha256: snapshot.sourceSha256,
    revision: snapshot.revision,
    ...(snapshot.markdownSha256
      ? { markdownSha256: snapshot.markdownSha256 }
      : {}),
    start: snapshot.start,
    end: snapshot.end,
    ...(snapshot.page !== undefined ? { page: snapshot.page } : {}),
    selectionSha256: sha256(snapshot.text),
  };
}

export type MaterialRevalidation =
  | {
      status: "ok";
      source: MaterialExtractionSource;
      snapshot: MaterialSelectionSnapshot;
      text: string;
    }
  | {
      status: "changed" | "unavailable";
      code: "material_changed" | "material_unavailable";
      reason: string;
    };

/** Re-read one material source through the same controlled resolver used by
 *  preview/selection and compare every immutable identity/version/selection
 *  field. Called both before and INSIDE the chapter-materialize write lock. */
export async function revalidateMaterialExtractionSource(
  ref: MaterialExtractionSource,
): Promise<MaterialRevalidation> {
  const unavailability = (err: unknown): MaterialRevalidation => {
    if (err instanceof MaterialError) {
      if (err.status === 503 || err.code === "source_unavailable") {
        return {
          status: "unavailable",
          code: "material_unavailable",
          reason: "来源暂时不可用，无法重验所选资料。",
        };
      }
      return {
        status: "changed",
        code: "material_changed",
        reason:
          err.code === "material_changed"
            ? "资料在提取期间发生变化，请重新选择。"
            : err.message,
      };
    }
    return {
      status: "unavailable",
      code: "material_unavailable",
      reason: "无法重验所选资料，请重试。",
    };
  };
  try {
    const courses = stores.curriculumStore.readCourses();
    const course = courses.courses.find((item) => item.courseId === ref.courseId);
    if (!course) {
      return {
        status: "changed",
        code: "material_changed",
        reason: "课程已被删除，请重新选择资料。",
      };
    }
    const chapter = courses.chapters.find(
      (item) => item.chapterId === ref.chapterId,
    );
    if (!chapter || chapter.courseId !== ref.courseId) {
      return {
        status: "changed",
        code: "material_changed",
        reason: "目标章节已变更或删除，请重新选择。",
      };
    }
    const material = await readMaterial(ref.courseId, ref.kind, ref.sourceId);
    if (
      material.bindingKey !== ref.bindingKey ||
      material.sourceSha256 !== ref.sourceSha256 ||
      material.revision !== ref.revision ||
      (ref.markdownSha256 !== undefined &&
        material.markdownSha256 !== ref.markdownSha256) ||
      material.kind !== ref.kind ||
      material.sourceId !== ref.sourceId
    ) {
      return {
        status: "changed",
        code: "material_changed",
        reason: "资料来源、绑定或版本已变化，请重新选择。",
      };
    }
    if (
      !Number.isInteger(ref.start) ||
      !Number.isInteger(ref.end) ||
      ref.start < 0 ||
      ref.end <= ref.start ||
      ref.end > material.text.length
    ) {
      return {
        status: "changed",
        code: "material_changed",
        reason: "选段范围已失效，请重新选择。",
      };
    }
    const text = material.text.slice(ref.start, ref.end);
    if (sha256(text) !== ref.selectionSha256) {
      return {
        status: "changed",
        code: "material_changed",
        reason: "选段内容已变化，请重新选择。",
      };
    }
    const currentPage = material.pages?.find(
      (item) => ref.start >= item.start && ref.end <= item.end,
    )?.page;
    if (ref.page !== undefined && currentPage !== ref.page) {
      return {
        status: "changed",
        code: "material_changed",
        reason: "选段页码已变化，请重新选择。",
      };
    }
    return {
      status: "ok",
      source: ref,
      text,
      snapshot: {
        kind: material.kind,
        sourceId: material.sourceId,
        revision: material.revision,
        bindingKey: material.bindingKey,
        sourceSha256: material.sourceSha256,
        ...(material.markdownSha256
          ? { markdownSha256: material.markdownSha256 }
          : {}),
        start: ref.start,
        end: ref.end,
        ...(currentPage !== undefined ? { page: currentPage } : {}),
        text,
        title: material.title,
        sourceLabel: material.sourceLabel,
      },
    };
  } catch (err) {
    return unavailability(err);
  }
}
