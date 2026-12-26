/**
 * The learner's explicit daily energy pacing setting (today-scoped, expires at
 * local midnight).
 *
 * It lives in its own small file so a queue read, a preview or a course
 * refresh can never overwrite it, and it is never written by any read path.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { learningDateIso } from "./learning-date.ts";

export const DAILY_ENERGY_LEVELS = ["low", "normal", "high"] as const;

export type DailyEnergyChoice = (typeof DAILY_ENERGY_LEVELS)[number];

export interface DailyEnergyRecord {
  date: string;
  energyLevel: DailyEnergyChoice;
}

const ENERGY_FILE = path.join(
  /* turbopackIgnore: true */ PATHS.data,
  "learning-energy.json",
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isDailyEnergyChoice(value: unknown): value is DailyEnergyChoice {
  return (
    typeof value === "string" &&
    (DAILY_ENERGY_LEVELS as readonly string[]).includes(value)
  );
}

/** The stored energy pacing for today, or undefined when unset or expired. */
export function readDailyEnergy(
  nowMs: number = Date.now(),
): DailyEnergyChoice | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(/* turbopackIgnore: true */ ENERGY_FILE, "utf-8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error(
      "[energy] learning-energy.json is not valid JSON; ignoring it",
    );
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const date = parsed.date;
  const energyLevel = parsed.energyLevel;
  if (typeof date !== "string" || !isDailyEnergyChoice(energyLevel)) {
    return undefined;
  }
  if (date !== learningDateIso(nowMs)) return undefined;
  return energyLevel;
}

/** The stored record including its date (undefined when unset or expired). */
export function readDailyEnergyRecord(
  nowMs: number = Date.now(),
): DailyEnergyRecord | undefined {
  const energyLevel = readDailyEnergy(nowMs);
  if (energyLevel === undefined) return undefined;
  return { date: learningDateIso(nowMs), energyLevel };
}

/**
 * Sets today's explicit energy pacing. This is a deliberate learner action,
 * never a side effect of reading the queue.
 */
export function writeDailyEnergy(
  energyLevel: DailyEnergyChoice,
  nowMs: number = Date.now(),
): DailyEnergyRecord {
  if (!isDailyEnergyChoice(energyLevel)) {
    throw new RangeError(
      `energyLevel must be one of ${DAILY_ENERGY_LEVELS.join(", ")}`,
    );
  }
  const record: DailyEnergyRecord = {
    date: learningDateIso(nowMs),
    energyLevel,
  };
  fs.mkdirSync(path.dirname(ENERGY_FILE), { recursive: true });
  writeFileAtomicSync(ENERGY_FILE, `${JSON.stringify(record, null, "\t")}\n`);
  return record;
}

export function clearDailyEnergy(): void {
  fs.rmSync(ENERGY_FILE, { force: true });
}
