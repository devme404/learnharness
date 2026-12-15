/**
 * Read-only course material contracts (F1).
 *
 * Dtudy never stores an absolute source path in a selection. The server
 * resolves these ids against the current course binding, re-reads the source,
 * and verifies the revision before a session or extraction may use the text.
 */

export type MaterialKind = "course_file" | "mineru" | "insight" | "local_file";

export interface MaterialMineruMeta {
  parsedAt: string;
  pageCount: number | null;
  sourceSha256: string;
  markdownSha256: string;
  tier: string;
}

export interface MaterialItem {
  /** Opaque server id; the client sends it back, never a path or URL. */
  id: string;
  kind: MaterialKind;
  title: string;
  subtitle?: string;
  verified?: boolean;
  /** Relative path for a course file/local file, or the lecture stem. */
  relativePath?: string;
  sizeBytes?: number;
  modifiedAt?: string;
  parsedAt?: string;
  pageCount?: number | null;
  freshness?: string;
  chapter?: string;
  lectureDate?: string;
}

/** One selected range in the normalized UTF-16 text of a source. */
export interface MaterialSelectionRef {
  kind: MaterialKind;
  sourceId: string;
  revision: string;
  start: number;
  end: number;
  text: string;
  page?: number;
}

/** The immutable excerpt carried by a new session's learning context. */
export interface MaterialSelectionSnapshot extends MaterialSelectionRef {
  title: string;
  sourceLabel: string;
  /** Stable course binding identity at selection time. */
  bindingKey?: string;
  /** Digest of the raw source bytes (or source text for insights). */
  sourceSha256?: string;
  /** MinerU Markdown digest when kind === "mineru". */
  markdownSha256?: string;
}

/** Immutable extraction-source reference carried by a chapter_materialize
 * task. Revalidation re-reads the same controlled source and compares every
 * field before any graph/curriculum/epistemic write. */
export interface MaterialExtractionSource {
  version: 1;
  courseId: string;
  chapterId: string;
  kind: MaterialKind;
  sourceId: string;
  bindingKey: string;
  sourceSha256: string;
  /** Body revision the selected range was taken from. */
  revision: string;
  markdownSha256?: string;
  start: number;
  end: number;
  page?: number;
  selectionSha256: string;
}

export interface MaterialCourse {
  id: string;
  title: string;
  canvasCourseId?: string;
  materialDirectory?: string;
  currentChapterId?: string;
  chapters: Array<{ id: string; title: string }>;
}

export interface MaterialList {
  course: MaterialCourse;
  personalSystem: {
    status: "ready" | "unavailable" | "unbound";
    reason?: string;
    items: MaterialItem[];
    mineru: MaterialItem[];
    truncated: boolean;
  };
  insights: {
    status: "ready" | "unavailable" | "unbound";
    reason?: string;
    items: MaterialItem[];
    nextOffset: number | null;
    errors: string[];
  };
  local: {
    status: "ready" | "unavailable" | "unconfigured" | "forbidden";
    reason?: string;
    items: MaterialItem[];
    nextOffset: number | null;
    truncated: boolean;
  };
}
