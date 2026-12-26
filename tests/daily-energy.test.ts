/**
 * Today-only server-side persistence for Daily Energy pacing:
 * read/write/expire helpers, /api/learning/energy route validation & event
 * emission, and getTodayQueue() default/override/next-day resolution.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-daily-energy-"));
process.env.LH_DATA_DIR = path.join(TMP_ROOT, "data");
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
process.env.XDG_DATA_HOME = path.join(TMP_ROOT, "xdg");
process.env.XDG_RUNTIME_DIR = path.join(TMP_ROOT, "runtime");
fs.mkdirSync(process.env.LH_DATA_DIR, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });

const { subscribe } = await import("../src/core/events.ts");
const { energyLevelPreset } = await import("../src/core/index.ts");
const { learningDateIso } = await import("../src/core/learning-date.ts");
const {
  clearDailyEnergy,
  readDailyEnergy,
  readDailyEnergyRecord,
  writeDailyEnergy,
} = await import("../src/server/daily-energy.ts");
const { stores } = await import("../src/server/stores.ts");
const { getTodayQueue } = await import("../src/server/queue-service.ts");
const { stopLearningSummaryExport } = await import(
  "../src/server/learning-summary.ts"
);
const energyRoute = await import("../app/api/learning/energy/route.ts");

const ENERGY_FILE = path.join(TMP_ROOT, "data", "learning-energy.json");
const NOW_MS = Date.now();
const TODAY = learningDateIso(NOW_MS);
const YESTERDAY = learningDateIso(NOW_MS - 86_400_000);
const TOMORROW_MS = NOW_MS + 86_400_000;

function post(rawBody: string): Promise<Response> {
  return energyRoute.POST(
    new Request("http://localhost/api/learning/energy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: rawBody,
    }),
  );
}

beforeEach(() => {
  clearDailyEnergy();
});

after(async () => {
  clearDailyEnergy();
  stopLearningSummaryExport();
  await stores.derivedIndex.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("daily energy persistence", () => {
  it("maps numeric and string energy levels to presets", () => {
    assert.equal(energyLevelPreset("low"), "low");
    assert.equal(energyLevelPreset("normal"), "normal");
    assert.equal(energyLevelPreset("high"), "high");
    assert.equal(energyLevelPreset(0.25), "low");
    assert.equal(energyLevelPreset(0.7), "normal");
    assert.equal(energyLevelPreset(1.0), "high");
    assert.equal(energyLevelPreset(undefined), "normal");
  });

  it("returns undefined when missing, malformed, invalid, or expired", () => {
    assert.equal(readDailyEnergy(NOW_MS), undefined);
    assert.equal(readDailyEnergyRecord(NOW_MS), undefined);

    const origError = console.error;
    console.error = () => {};
    try {
      fs.writeFileSync(ENERGY_FILE, "{not json");
      assert.equal(readDailyEnergy(NOW_MS), undefined);
    } finally {
      console.error = origError;
    }

    fs.writeFileSync(
      ENERGY_FILE,
      JSON.stringify({ date: TODAY, energyLevel: "turbo" }),
    );
    assert.equal(readDailyEnergy(NOW_MS), undefined);

    fs.writeFileSync(
      ENERGY_FILE,
      JSON.stringify({ date: YESTERDAY, energyLevel: "low" }),
    );
    assert.equal(readDailyEnergy(NOW_MS), undefined);
  });

  it("round-trips today's choice and expires on the next learning day", () => {
    const saved = writeDailyEnergy("low", NOW_MS);
    assert.deepEqual(saved, { date: TODAY, energyLevel: "low" });
    assert.equal(readDailyEnergy(NOW_MS), "low");
    assert.deepEqual(readDailyEnergyRecord(NOW_MS), {
      date: TODAY,
      energyLevel: "low",
    });
    assert.equal(readDailyEnergy(TOMORROW_MS), undefined);
  });

  it("handles GET/POST /api/learning/energy, validation, and queue-changed event", async () => {
    const initial = await energyRoute.GET();
    assert.equal(initial.status, 200);
    assert.deepEqual(await initial.json(), {
      ok: true,
      learningDate: TODAY,
      energyLevel: "normal",
      todayEnergyLevel: null,
    });

    const events: string[] = [];
    const unsub = subscribe((ev) => events.push(ev.type));
    try {
      const badJson = await post("{invalid");
      assert.equal(badJson.status, 400);

      const nonObject = await post(JSON.stringify(["low"]));
      assert.equal(nonObject.status, 400);

      const badValue = await post(JSON.stringify({ energyLevel: "max" }));
      assert.equal(badValue.status, 400);

      const saveLow = await post(JSON.stringify({ energyLevel: "low" }));
      assert.equal(saveLow.status, 200);
      assert.deepEqual(await saveLow.json(), {
        ok: true,
        date: TODAY,
        energyLevel: "low",
      });
      assert.ok(events.includes("queue-changed"));

      const afterLow = await energyRoute.GET();
      assert.deepEqual(await afterLow.json(), {
        ok: true,
        learningDate: TODAY,
        energyLevel: "low",
        todayEnergyLevel: "low",
      });

      const saveHigh = await post(JSON.stringify({ energyLevel: "high" }));
      assert.equal(saveHigh.status, 200);
      const afterHigh = await energyRoute.GET();
      assert.deepEqual(await afterHigh.json(), {
        ok: true,
        learningDate: TODAY,
        energyLevel: "high",
        todayEnergyLevel: "high",
      });
    } finally {
      unsub();
    }
  });

  it("uses persisted energy in getTodayQueue without letting explicit queries overwrite it", async () => {
    writeDailyEnergy("low", NOW_MS);

    const persistedLow = await getTodayQueue({ nowMs: NOW_MS });
    assert.equal(persistedLow.energyLevel, 0.25);

    const overriddenHigh = await getTodayQueue({
      nowMs: NOW_MS,
      energyLevel: "high",
    });
    assert.equal(overriddenHigh.energyLevel, 1.0);
    assert.equal(readDailyEnergy(NOW_MS), "low");

    writeDailyEnergy("high", NOW_MS);
    const persistedHigh = await getTodayQueue({ nowMs: NOW_MS });
    assert.equal(persistedHigh.energyLevel, 1.0);

    const nextDay = await getTodayQueue({ nowMs: TOMORROW_MS });
    assert.equal(nextDay.energyLevel, 0.7);
  });
});
