import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-material-pdf-"));
process.env.LH_DATA_DIR = path.join(TMP, "data");
process.env.LH_AUTH_FILE = path.join(TMP, "auth.json");

const { stores } = await import("../src/server/stores.ts");
const { readMaterial, readMaterialOriginal, MaterialError } = await import("../src/server/course-materials.ts");
const originalRoute = await import("../app/api/materials/[courseId]/original/route.ts");

after(async () => {
  await stores.derivedIndex.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

function seed(dirA: string, dirB: string): void {
  stores.curriculumStore.writeState({
    terms: [{ termId: "t1", name: "T", startDate: "2030-01-01", endDate: "2030-06-01", active: true }],
    courses: [
      { courseId: "course_a", termId: "t1", title: "Course A", memoryPoolId: "formal_derivation", lifecycle: "active", prerequisiteCourseIds: [], assessmentProfile: { formats: [] }, targetRetentionBand: [0.8, 0.9], materialDirectory: dirA },
      { courseId: "course_b", termId: "t1", title: "Course B", memoryPoolId: "formal_derivation", lifecycle: "active", prerequisiteCourseIds: [], assessmentProfile: { formats: [] }, targetRetentionBand: [0.8, 0.9], materialDirectory: dirB },
    ],
    chapters: [],
    milestones: [],
    constraints: [],
  });
}

function post(courseId: string, body: unknown): Promise<Response> {
  return originalRoute.POST(
    new Request(`http://test/api/materials/${courseId}/original`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ courseId }) },
  );
}

describe("S5 controlled PDF original route", () => {
  it("returns selected PDF bytes/version, rejects stale revisions and unsafe ids, and scopes same-name files per course", async () => {
    const dirA = path.join(TMP, "a");
    const dirB = path.join(TMP, "b");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const bytesA = tinyPdf([{ runs: [{ text: "A_PAGE_ONE_SENTINEL", x: 50, y: 700 }] }, { runs: [{ text: "A_PAGE_TWO_SENTINEL", x: 50, y: 700 }] }]);
    const bytesB = tinyPdf([{ runs: [{ text: "B_PAGE_ONE_SENTINEL", x: 50, y: 700 }] }]);
    fs.writeFileSync(path.join(dirA, "same.pdf"), bytesA);
    fs.writeFileSync(path.join(dirB, "same.pdf"), bytesB);
    seed(dirA, dirB);

    const readA = await readMaterial("course_a", "local_file", "local_file:same.pdf");
    assert.equal(readA.pages?.length, 2);
    assert.match(readA.text, /A_PAGE_ONE_SENTINEL/);
    assert.match(readA.text, /A_PAGE_TWO_SENTINEL/);

    const ok = await post("course_a", {
      kind: "local_file",
      sourceId: "local_file:same.pdf",
      revision: readA.revision,
      bindingKey: readA.bindingKey,
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "application/pdf");
    assert.equal(ok.headers.get("x-material-revision"), readA.revision);
    assert.equal(ok.headers.get("etag"), `"${readA.revision}"`);
    const returned = new Uint8Array(await ok.arrayBuffer());
    assert.deepEqual(Buffer.from(returned), Buffer.from(bytesA));

    // Same relative filename in another course resolves to that course's own bytes.
    const readB = await readMaterial("course_b", "local_file", "local_file:same.pdf");
    assert.notEqual(readB.revision, readA.revision);
    const responseB = await post("course_b", { kind: "local_file", sourceId: "local_file:same.pdf" });
    assert.equal(responseB.status, 200);
    assert.equal(responseB.headers.get("x-material-revision"), readB.revision);
    assert.notDeepEqual(Buffer.from(new Uint8Array(await responseB.arrayBuffer())), Buffer.from(bytesA));

    // Revision conflict.
    const stale = await post("course_a", {
      kind: "local_file",
      sourceId: "local_file:same.pdf",
      revision: "0".repeat(64),
    });
    assert.equal(stale.status, 409);
    assert.equal(((await stale.json()) as { code: string }).code, "material_changed");

    // Path traversal / unknown kind / insight never read arbitrary paths.
    const unsafe = await post("course_a", { kind: "local_file", sourceId: "local_file:..%2Fsecret.pdf" });
    assert.equal(unsafe.status, 400);
    const insight = await post("course_a", { kind: "insight", sourceId: "insight:lecture" });
    assert.equal(insight.status, 415);

    // Source changed after selection => original also rejects the old revision.
    fs.writeFileSync(path.join(dirA, "same.pdf"), bytesB);
    await assert.rejects(
      () => readMaterialOriginal("course_a", "local_file", "local_file:same.pdf", { revision: readA.revision }),
      (err: unknown) => err instanceof MaterialError && err.status === 409 && err.code === "material_changed",
    );
  });

  it("returns damaged PDF bytes for explicit viewer error handling and rejects non-PDF originals", async () => {
    const dir = path.join(TMP, "c");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "broken.pdf"), "%PDF-1.4\nnot-really-a-pdf");
    fs.writeFileSync(path.join(dir, "notes.txt"), "plain text");
    stores.curriculumStore.writeState({
      ...stores.curriculumStore.readState(),
      courses: stores.curriculumStore.readState().courses.map((c) =>
        c.courseId === "course_a" ? { ...c, materialDirectory: dir } : c,
      ),
    });
    const damaged = await post("course_a", { kind: "local_file", sourceId: "local_file:broken.pdf" });
    assert.equal(damaged.status, 200);
    assert.equal(damaged.headers.get("content-type"), "application/pdf");
    const nonPdf = await post("course_a", { kind: "local_file", sourceId: "local_file:notes.txt" });
    assert.equal(nonPdf.status, 415);
  });
});
