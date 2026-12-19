/**
 * Learner-only daily queue extension (today-scoped, expires at local midnight).
 *
 * The explicit queue extension is kept in its own small file so a queue read,
 * forecast or curriculum refresh can never create it. Only an explicit learner
 * POST writes this record; today's added minutes raise the daily authorization
 * cap, while freeze/blackout constraints, confirmed slots and time-authorization
 * ceilings remain untouched.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { learningDateIso } from "./learning-date.ts";

export const QUEUE_EXTENSION_PREFERENCES = [
  "auto",
  "new",
  "repair",
  "exam",
  "mixed",
] as const;

export type QueueExtensionPreference =
  (typeof QUEUE_EXTENSION_PREFERENCES)[number];

export const MIN_EXTENSION_MINUTES = 1;
export const MAX_EXTENSION_MINUTES = 1440;

const EXTENSION_FILE = path.join(
  /* turbopackIgnore: true */ PATHS.data,
  "queue-extension.json",
);

export interface DailyQueueExtension {
  date: string;
  addedMinutes: number;
  preference: QueueExtensionPreference;
  courseId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isQueueExtensionPreference(
  value: unknown,
): value is QueueExtensionPreference {
  return (
    typeof value === "string" &&
    (QUEUE_EXTENSION_PREFERENCES as readonly string[]).includes(value)
  );
}

function parseExtension(value: unknown): DailyQueueExtension | undefined {
  if (!isRecord(value)) return undefined;
  const date = value.date;
  const addedMinutes = value.addedMinutes;
  const preference = value.preference;
  const courseId = value.courseId;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return undefined;
  }
  if (
    typeof addedMinutes !== "number" ||
    !Number.isInteger(addedMinutes) ||
    addedMinutes < 0 ||
    addedMinutes > MAX_EXTENSION_MINUTES
  ) {
    return undefined;
  }
  if (!isQueueExtensionPreference(preference)) return undefined;
  if (
    courseId !== undefined &&
    (typeof courseId !== "string" || courseId.trim().length === 0)
  ) {
    return undefined;
  }
  return {
    date,
    addedMinutes,
    preference,
    ...(typeof courseId === "string" ? { courseId: courseId.trim() } : {}),
  };
}

/** Today's stored extension, or undefined when none exists or it expired. */
export function readDailyExtension(
  nowMs: number = Date.now(),
): DailyQueueExtension | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(/* turbopackIgnore: true */ EXTENSION_FILE, "utf-8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("[queue-extension] queue-extension.json is not valid JSON; ignoring it");
    return undefined;
  }
  const record = parseExtension(parsed);
  if (!record) return undefined;
  if (record.date !== learningDateIso(nowMs)) return undefined;
  return record;
}

export function writeDailyExtension(
  record: DailyQueueExtension,
  nowMs: number = Date.now(),
): DailyQueueExtension {
  const normalized = parseExtension(record);
  if (!normalized) {
    throw new RangeError("Invalid daily queue extension record");
  }
  if (normalized.date !== learningDateIso(nowMs)) {
    throw new RangeError("Daily queue extension must be scoped to today's local date");
  }
  fs.mkdirSync(path.dirname(EXTENSION_FILE), { recursive: true });
  writeFileAtomicSync(
    EXTENSION_FILE,
    `${JSON.stringify(normalized, null, "\t")}\n`,
  );
  return normalized;
}

export function clearDailyExtension(): void {
  fs.rmSync(EXTENSION_FILE, { force: true });
}
