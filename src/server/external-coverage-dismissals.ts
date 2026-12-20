/**
 * Learner-only daily dismissals for the Lecture coverage prompt.
 *
 * "Not covered" suppresses only a chapter's pending coverage prompt for the
 * current Asia/Shanghai learning day. It is kept in its own small local file
 * so a queue read, refresh, restart or course refresh never mutates curriculum
 * state, materialization, completion, the ledger or the knowledge graph. The
 * chapter's prompt returns on the next learning day.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { learningDateIso } from "./learning-date.ts";

const DISMISSALS_FILE = path.join(
  /* turbopackIgnore: true */ PATHS.data,
  "external-coverage-dismissals.json",
);

export interface DailyExternalCoverageDismissals {
  date: string;
  chapterIds: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDismissals(
  value: unknown,
): DailyExternalCoverageDismissals | undefined {
  if (!isRecord(value)) return undefined;
  const date = value.date;
  const chapterIds = value.chapterIds;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return undefined;
  }
  if (!Array.isArray(chapterIds)) return undefined;
  const normalized: string[] = [];
  for (const chapterId of chapterIds) {
    if (typeof chapterId !== "string" || chapterId.trim().length === 0) {
      return undefined;
    }
    const trimmed = chapterId.trim();
    if (!normalized.includes(trimmed)) normalized.push(trimmed);
  }
  return { date, chapterIds: normalized };
}

/** Today's stored dismissals, or undefined when none exists or they expired. */
export function readDailyExternalCoverageDismissals(
  nowMs: number = Date.now(),
): DailyExternalCoverageDismissals | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(/* turbopackIgnore: true */ DISMISSALS_FILE, "utf-8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error(
      "[external-coverage-dismissals] external-coverage-dismissals.json is not valid JSON; ignoring it",
    );
    return undefined;
  }
  const record = parseDismissals(parsed);
  if (!record) return undefined;
  if (record.date !== learningDateIso(nowMs)) return undefined;
  return record;
}

/** Chapter ids whose coverage prompt is hidden for today's learning day. */
export function readDismissedExternalCoverageChapterIds(
  nowMs: number = Date.now(),
): ReadonlySet<string> {
  return new Set(
    readDailyExternalCoverageDismissals(nowMs)?.chapterIds ?? [],
  );
}

/**
 * Adds one chapter to today's dismissals while preserving every earlier
 * dismissal from the same day. Callers serialize this read-modify-write with
 * the ledger write lock.
 */
export function dismissExternalCoverageChapter(
  chapterId: string,
  nowMs: number = Date.now(),
): DailyExternalCoverageDismissals {
  const trimmed = chapterId.trim();
  if (!trimmed) {
    throw new RangeError("chapterId is required");
  }
  const existing = readDailyExternalCoverageDismissals(nowMs);
  const chapterIds = existing?.chapterIds.includes(trimmed)
    ? existing.chapterIds
    : [...(existing?.chapterIds ?? []), trimmed];
  const record: DailyExternalCoverageDismissals = {
    date: learningDateIso(nowMs),
    chapterIds,
  };
  fs.mkdirSync(path.dirname(DISMISSALS_FILE), { recursive: true });
  writeFileAtomicSync(
    DISMISSALS_FILE,
    `${JSON.stringify(record, null, "\t")}\n`,
  );
  return record;
}

/** Removes one chapter from today's dismissals while preserving the rest. */
export function restoreExternalCoverageChapter(
  chapterId: string,
  nowMs: number = Date.now(),
): boolean {
  const trimmed = chapterId.trim();
  if (!trimmed) return false;
  const existing = readDailyExternalCoverageDismissals(nowMs);
  if (!existing || !existing.chapterIds.includes(trimmed)) return false;
  const chapterIds = existing.chapterIds.filter((id) => id !== trimmed);
  if (chapterIds.length === 0) {
    fs.rmSync(DISMISSALS_FILE, { force: true });
    return true;
  }
  const record: DailyExternalCoverageDismissals = {
    date: existing.date,
    chapterIds,
  };
  fs.mkdirSync(path.dirname(DISMISSALS_FILE), { recursive: true });
  writeFileAtomicSync(
    DISMISSALS_FILE,
    `${JSON.stringify(record, null, "\t")}\n`,
  );
  return true;
}

export function clearDailyExternalCoverageDismissals(): void {
  fs.rmSync(DISMISSALS_FILE, { force: true });
}
