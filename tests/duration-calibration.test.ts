import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  calibrateActivityDurations,
  type DurationCalibrationSample,
} from "../src/core/index.ts";

function sample(
  overrides: Partial<DurationCalibrationSample> = {},
): DurationCalibrationSample {
  return {
    courseId: "course_a",
    activityType: "new_encode",
    estimatedMinutes: 30,
    actualMinutes: 40,
    trusted: true,
    ...overrides,
  };
}

describe("C8.2 duration calibration", () => {
  it("keeps estimates unknown when samples are insufficient or untrusted", () => {
    const result = calibrateActivityDurations(
      [
        sample(),
        sample({ trusted: false }),
        sample({ actualMinutes: null }),
        sample({ actualMinutes: -1 }),
        sample({ estimatedMinutes: null }),
      ],
      { minSamples: 5, missingCount: 2 },
    );
    assert.equal(result.status, "insufficient_data");
    assert.equal(result.sampleCount, 1);
    assert.equal(result.missingCount, 6);
    assert.equal(result.groups.length, 1);
    assert.equal(result.groups[0]!.status, "insufficient_data");
    assert.equal(result.groups[0]!.sampleCount, 1);
    assert.equal(result.groups[0]!.missingCount, 4);
    assert.equal(result.groups[0]!.biasMinutes, null);
  });

  it("computes deterministic per-course and activity-type bias with enough samples", () => {
    const samples = [
      ...Array.from({ length: 5 }, (_, i) =>
        sample({ estimatedMinutes: 30, actualMinutes: 40 + i }),
      ),
      ...Array.from({ length: 5 }, (_, i) =>
        sample({
          courseId: "course_b",
          activityType: "review_recall",
          estimatedMinutes: 10,
          actualMinutes: 7 + i * 0.5,
        }),
      ),
    ];
    const result = calibrateActivityDurations(samples, { minSamples: 5 });
    assert.equal(result.status, "calibrated");
    assert.equal(result.sampleCount, 10);
    assert.equal(result.missingCount, 0);
    const first = result.groups.find((group) => group.courseId === "course_a")!;
    assert.equal(first.status, "calibrated");
    assert.equal(first.sampleCount, 5);
    assert.equal(first.meanEstimatedMinutes, 30);
    assert.equal(first.meanActualMinutes, 42);
    assert.equal(first.biasMinutes, 12);
    const second = result.groups.find((group) => group.courseId === "course_b")!;
    assert.equal(second.biasMinutes, -2);
    assert.deepEqual(
      calibrateActivityDurations([...samples].reverse(), { minSamples: 5 }),
      result,
    );
  });

  it("reports an empty trusted set as insufficient without inventing a bias", () => {
    const result = calibrateActivityDurations([], { missingCount: 3 });
    assert.equal(result.status, "insufficient_data");
    assert.equal(result.sampleCount, 0);
    assert.equal(result.missingCount, 3);
    assert.deepEqual(result.groups, []);
  });
});
