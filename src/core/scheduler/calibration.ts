/**
 * C8.2 — trusted-duration calibration (pure, no collection or persistence).
 *
 * Only records marked trusted with both estimated and actual minutes count as
 * samples. Too few samples keep the estimate unknown rather than inventing a
 * bias. Missing records are reported separately.
 */

export interface DurationCalibrationSample {
  courseId: string;
  activityType: string;
  estimatedMinutes: number | null;
  actualMinutes: number | null;
  trusted: boolean;
}

export interface DurationCalibrationGroup {
  courseId: string;
  activityType: string;
  sampleCount: number;
  missingCount: number;
  status: "insufficient_data" | "calibrated";
  meanEstimatedMinutes: number | null;
  meanActualMinutes: number | null;
  biasMinutes: number | null;
}

export interface DurationCalibrationResult {
  status: "insufficient_data" | "calibrated";
  minSamples: number;
  sampleCount: number;
  missingCount: number;
  groups: DurationCalibrationGroup[];
}

const DEFAULT_MIN_SAMPLES = 5;

function usableNumber(value: number | null): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function calibrateActivityDurations(
  samples: ReadonlyArray<DurationCalibrationSample>,
  options: { minSamples?: number; missingCount?: number } = {},
): DurationCalibrationResult {
  const minSamples =
    typeof options.minSamples === "number" && Number.isInteger(options.minSamples) && options.minSamples > 0
      ? options.minSamples
      : DEFAULT_MIN_SAMPLES;
  const groups = new Map<
    string,
    {
      courseId: string;
      activityType: string;
      estimates: number[];
      actuals: number[];
      missing: number;
    }
  >();
  let missingCount = Math.max(0, Math.round(options.missingCount ?? 0));
  let sampleCount = 0;
  for (const sample of samples) {
    const courseId = typeof sample.courseId === "string" && sample.courseId.trim() ? sample.courseId.trim() : "unknown";
    const activityType =
      typeof sample.activityType === "string" && sample.activityType.trim()
        ? sample.activityType.trim()
        : "unknown";
    const key = `${courseId}\u0000${activityType}`;
    const group =
      groups.get(key) ??
      {
        courseId,
        activityType,
        estimates: [],
        actuals: [],
        missing: 0,
      };
    if (
      sample.trusted === true &&
      usableNumber(sample.estimatedMinutes) &&
      usableNumber(sample.actualMinutes)
    ) {
      group.estimates.push(sample.estimatedMinutes);
      group.actuals.push(sample.actualMinutes);
      sampleCount += 1;
    } else {
      group.missing += 1;
      missingCount += 1;
    }
    groups.set(key, group);
  }
  const rendered: DurationCalibrationGroup[] = [...groups.values()]
    .sort((a, b) =>
      a.courseId !== b.courseId
        ? a.courseId < b.courseId
          ? -1
          : 1
        : a.activityType < b.activityType
          ? -1
          : a.activityType > b.activityType
            ? 1
            : 0,
    )
    .map((group) => {
      const count = group.estimates.length;
      if (count < minSamples) {
        return {
          courseId: group.courseId,
          activityType: group.activityType,
          sampleCount: count,
          missingCount: group.missing,
          status: "insufficient_data",
          meanEstimatedMinutes: null,
          meanActualMinutes: null,
          biasMinutes: null,
        };
      }
      const meanEstimated = group.estimates.reduce((sum, value) => sum + value, 0) / count;
      const meanActual = group.actuals.reduce((sum, value) => sum + value, 0) / count;
      return {
        courseId: group.courseId,
        activityType: group.activityType,
        sampleCount: count,
        missingCount: group.missing,
        status: "calibrated",
        meanEstimatedMinutes: +meanEstimated.toFixed(2),
        meanActualMinutes: +meanActual.toFixed(2),
        biasMinutes: +(meanActual - meanEstimated).toFixed(2),
      };
    });
  const calibrated =
    rendered.length > 0 && rendered.every((group) => group.status === "calibrated");
  return {
    status: calibrated ? "calibrated" : "insufficient_data",
    minSamples,
    sampleCount,
    missingCount,
    groups: rendered,
  };
}
