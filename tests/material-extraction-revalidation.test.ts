/**
 * S6 — source revalidation at commit time for material-backed chapter
 * extraction. Uses a pausable fake extractor so the source/binding/chapter can
 * change between the initial verification and the write lock.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-material-revalidate-"));
process.env.LH_DATA_DIR = path.join(TMP, "data");
process.env.LH_AUTH_FILE = path.join(TMP, "auth.json");
// Explicit synthetic Personal System endpoint; fetch is mocked in these tests.
process.env.PERSONAL_SYSTEM_PORT ??= "9";

const { stores } = await import("../src/server/stores.ts");
const { readMaterial, resolveMaterialSelection } = await import("../src/server/course-materials.ts");
const { runMaintenanceTask, MaintenanceError } = await import("../src/server/maintenance-scheduler.ts");
const { buildDeterministicChapterExtractor } = await import("../src/server/maintenance-scheduler.ts");
type ChapterExtractFn = import("../src/agent/consolidation/chapter-materialize.ts").ChapterExtractFn;
type MatResult = import("../src/agent/consolidation/chapter-materialize.ts").ChapterMaterializeResult;

after(async () => {
  await stores.derivedIndex.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

function seedCourse(dir: string): void {
  stores.curriculumStore.writeState({
    terms: [{ termId: "term_m", name: "M", startDate: "2030-01-01", endDate: "2030-06-01", active: true }],
    courses: [
      {
        courseId: "course_m",
        termId: "term_m",
        title: "Materials",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
        materialDirectory: dir,
      },
    ],
    chapters: [
      { chapterId: "ch_m", courseId: "course_m", order: 1, title: "Chapter M", materializationStatus: "skeleton", nodeIds: [] },
    ],
    milestones: [],
    constraints: [],
  });
}

function proposal(courseId: string) {
  return {
    nodes: [
      {
        localId: "p1",
        canonicalKey: "expectation_linearity",
        name: "Expectation Linearity",
        statement: "Expectation is linear for integrable random variables.",
        courseIds: [courseId],
        nodeRole: "concept" as const,
        bearer: { kind: "abstract_formal" as const, entity: "expectation" },
        regime: ["integrable"],
        corePolarity: "positive",
        kliType: "principle" as const,
        repTerms: [],
        surfaceTerms: [{ term: "期望线性", lang: "zh" }],
      } as never,
    ],
    chains: [],
  };
}

async function snapshotState() {
  const graph = stores.graphStore;
  const events = stores.epistemicStore.readEvents();
  const chapter = stores.curriculumStore.readCourses().chapters.find((c) => c.chapterId === "ch_m");
  return {
    nodes: graph.readNodes().length,
    chains: graph.readChains().length,
    crossEdges: graph.readCrossEdges().length,
    tombstones: graph.readTombstones().length,
    events: events.length,
    chapter,
  };
}

function makePausedExtractor(): {
  extractFn: ChapterExtractFn;
  entered: Promise<void>;
  release: () => void;
  calls: () => number;
} {
  let calls = 0;
  let resolveEntered!: () => void;
  const entered = new Promise<void>((resolve) => (resolveEntered = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const extractFn: ChapterExtractFn = async () => {
    calls++;
    resolveEntered();
    await gate;
    return proposal("course_m");
  };
  return { extractFn, entered, release, calls: () => calls };
}

async function selectionFor(dir: string, fileText: string) {
  fs.writeFileSync(path.join(dir, "notes.md"), fileText);
  seedCourse(dir);
  const read = await readMaterial("course_m", "local_file", `local_file:${encodeURIComponent("notes.md")}`);
  const text = "Expectation is linear.";
  const start = read.text.indexOf(text);
  const ref = {
    kind: "local_file" as const,
    sourceId: `local_file:${encodeURIComponent("notes.md")}`,
    revision: read.revision,
    start,
    end: start + text.length,
    text,
  };
  const snapshot = await resolveMaterialSelection("course_m", ref);
  return { ref, snapshot };
}

describe("material extraction revalidation", () => {
  it("rejects an original-file change during extraction with zero writes and one model call", async () => {
    const dir = path.join(TMP, "dir1");
    fs.mkdirSync(dir, { recursive: true });
    const { ref } = await selectionFor(dir, "prefix Sometimes. Expectation is linear. suffix ending.");
    const before = await snapshotState();
    const paused = makePausedExtractor();
    const task = runMaintenanceTask({
      kind: "chapter_materialize",
      chapterId: "ch_m",
      sourceText: "",
      material: { courseId: "course_m", ...ref },
      extractFn: paused.extractFn,
    });
    await paused.entered;
    // Replace the original file with new bytes (even the same length).
    fs.writeFileSync(path.join(dir, "notes.md"), "prefix Changed!! Expectation is linear. suffix ending.");
    paused.release();
    const result = (await task) as MatResult;
    assert.equal(result.materialized, false);
    assert.equal(result.stale, true);
    assert.equal(result.staleCode, "material_changed");
    assert.equal(paused.calls(), 1);
    assert.deepEqual(await snapshotState(), before);
  });

  it("rejects a same-path directory swap and an edited chapter outline", async () => {
    const dir1 = path.join(TMP, "dirA");
    const dir2 = path.join(TMP, "dirB");
    fs.mkdirSync(dir1, { recursive: true });
    fs.mkdirSync(dir2, { recursive: true });
    const content = "prefix Sometimes. Expectation is linear. suffix ending.";
    const { ref } = await selectionFor(dir1, content);
    // Same bytes in a different directory => new binding identity.
    fs.writeFileSync(path.join(dir2, "notes.md"), content);
    const paused = makePausedExtractor();
    const before = await snapshotState();
    const task = runMaintenanceTask({
      kind: "chapter_materialize",
      chapterId: "ch_m",
      sourceText: "",
      material: { courseId: "course_m", ...ref },
      extractFn: paused.extractFn,
    });
    await paused.entered;
    seedCourse(dir2);
    paused.release();
    const swapped = (await task) as MatResult;
    assert.equal(swapped.materialized, false);
    assert.equal(swapped.staleCode, "material_changed");
    assert.deepEqual(await snapshotState(), before);

    // Chapter title edit while the model is blocked => chapter_changed.
    const p2 = makePausedExtractor();
    const before2 = await snapshotState();
    const task2 = runMaintenanceTask({
      kind: "chapter_materialize",
      chapterId: "ch_m",
      sourceText: "",
      material: { courseId: "course_m", ...ref },
      extractFn: p2.extractFn,
    });
    await p2.entered;
    const state = stores.curriculumStore.readState();
    stores.curriculumStore.writeState({
      ...state,
      chapters: state.chapters.map((ch) => (ch.chapterId === "ch_m" ? { ...ch, title: "Renamed" } : ch)),
    });
    p2.release();
    const renamed = (await task2) as MatResult;
    assert.equal(renamed.materialized, false);
    assert.equal(renamed.staleCode, "chapter_changed");
    assert.equal((await snapshotState()).nodes, before2.nodes);
  });

  it("accepts an unchanged source, preserves concurrent chapter reorder, and rejects manual+material input", async () => {
    const dir = path.join(TMP, "dirOk");
    fs.mkdirSync(dir, { recursive: true });
    const { ref } = await selectionFor(dir, "prefix Sometimes. Expectation is linear. suffix ending.");
    const paused = makePausedExtractor();
    const task = runMaintenanceTask({
      kind: "chapter_materialize",
      chapterId: "ch_m",
      sourceText: "",
      material: { courseId: "course_m", ...ref },
      extractFn: paused.extractFn,
    });
    await paused.entered;
    const state = stores.curriculumStore.readState();
    stores.curriculumStore.writeState({
      ...state,
      chapters: state.chapters.map((ch) => (ch.chapterId === "ch_m" ? { ...ch, order: 7 } : ch)),
    });
    paused.release();
    const result = (await task) as MatResult;
    assert.equal(result.materialized, true);
    assert.ok(result.addedNodeIds.length > 0);
    const nodes = stores.graphStore.readScopedNodes().filter((n) => result.addedNodeIds.includes(n.id));
    assert.ok(nodes.every((n) => n.provenance.some((pt) => pt.chatId === "material:local_file")));
    const chapter = stores.curriculumStore.readCourses().chapters.find((c) => c.chapterId === "ch_m")!;
    assert.equal(chapter.order, 7, "concurrent reorder survived the commit");
    assert.equal(chapter.materializationStatus, "materialized");

    await assert.rejects(
      () =>
        runMaintenanceTask({
          kind: "chapter_materialize",
          chapterId: "ch_m",
          sourceText: "manual text",
          deterministic: true,
          material: { courseId: "course_m", ...ref },
        }),
      (err: unknown) => err instanceof MaintenanceError && err.code === "material_with_source_text",
    );
  });

  it("keeps ordinary manual extraction working without remote material checks", async () => {
    seedCourse(path.join(TMP, "unused"));
    const result = (await runMaintenanceTask({
      kind: "chapter_materialize",
      chapterId: "ch_m",
      sourceText: "Core idea alpha\nCore idea beta",
      deterministic: true,
    })) as MatResult;
    assert.equal(result.materialized, true);
    assert.ok(result.addedNodeIds.length > 0);
    assert.ok(
      stores.graphStore
        .readScopedNodes()
        .filter((n) => result.addedNodeIds.includes(n.id))
        .every((n) => !n.provenance.some((pt) => pt.chatId.startsWith("material:"))),
    );
  });
});

describe("MinerU source identity revalidation", () => {
  it("tracks both the original file digest and Markdown digest, and reports PS outage as unavailable", async () => {
    const originalFetch = globalThis.fetch;
    const courseId = "course_mineru";
    stores.curriculumStore.writeState({
      ...stores.curriculumStore.readState(),
      courses: [
        ...stores.curriculumStore.readState().courses,
        {
          courseId,
          termId: "term_m",
          title: "MinerU Course",
          memoryPoolId: "formal_derivation",
          lifecycle: "active",
          prerequisiteCourseIds: [],
          assessmentProfile: { formats: [] },
          targetRetentionBand: [0.8, 0.9],
          canvasCourseId: "93085",
        },
      ],
      chapters: [
        ...stores.curriculumStore.readState().chapters,
        {
          chapterId: "ch_mineru",
          courseId,
          order: 2,
          title: "MinerU Chapter",
          materializationStatus: "skeleton",
          nodeIds: [],
        },
      ],
    });
    const pdfBytes = Buffer.from("%PDF-1.4\nfake");
    const sourceSha = "1".repeat(64);
    const markdown = "MinerU body: expectation is linear.";
    const markdownSha = "2".repeat(64);
    let markdownBody = markdown;
    let markdownDigest = markdownSha;
    let sourceDigest = sourceSha;
    let down = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (down) throw new Error("connect ECONNREFUSED");
      if (url.includes("/api/courses/93085/local-files")) {
        return Response.json({
          items: { "notes.pdf": { path: "notes.pdf", name: "notes.pdf", verified: true } },
          mineru: {},
        });
      }
      if (url.includes("/api/courses/93085/mineru/")) {
        return Response.json({
          markdown: markdownBody,
          markdownSha256: markdownDigest,
          sourceSha256: sourceDigest,
          parsedAt: "2026-12-01T00:00:00.000Z",
          pageCount: 1,
          tier: "full",
        });
      }
      if (url.includes("/api/courses/93085/local-file/")) {
        return new Response(pdfBytes, { headers: { "Content-Type": "application/pdf" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    try {
      const read = await readMaterial(
        courseId,
        "mineru",
        `mineru:${encodeURIComponent("notes.pdf")}`,
      );
      assert.equal(read.sourceSha256, sourceSha);
      assert.equal(read.markdownSha256, markdownSha);
      assert.equal(read.bindingKey, `ps:${courseId}:93085`);
      const text = "MinerU body";
      const start = read.text.indexOf(text);
      const snapshot = await resolveMaterialSelection(courseId, {
        kind: "mineru",
        sourceId: `mineru:${encodeURIComponent("notes.pdf")}`,
        revision: read.revision,
        start,
        end: start + text.length,
        text,
      });
      const { buildMaterialExtractionSource, revalidateMaterialExtractionSource } =
        await import("../src/server/course-materials.ts");
      const ref = buildMaterialExtractionSource(courseId, "ch_mineru", snapshot);
      assert.equal((await revalidateMaterialExtractionSource(ref)).status, "ok");

      // Markdown changes while the source digest stays the same => changed.
      markdownBody = "MinerU body: changed.";
      markdownDigest = "3".repeat(64);
      const mdChanged = await revalidateMaterialExtractionSource(ref);
      assert.equal(mdChanged.status, "changed");
      if (mdChanged.status === "changed") assert.equal(mdChanged.code, "material_changed");

      // Restore Markdown, change only the original file digest => changed.
      markdownBody = markdown;
      markdownDigest = markdownSha;
      sourceDigest = "4".repeat(64);
      const sourceChanged = await revalidateMaterialExtractionSource(ref);
      assert.equal(sourceChanged.status, "changed");

      // Disconnected Personal System is unavailable, not a silent old submit.
      down = true;
      const unavailable = await revalidateMaterialExtractionSource(ref);
      assert.equal(unavailable.status, "unavailable");
      if (unavailable.status === "unavailable") assert.equal(unavailable.code, "material_unavailable");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
