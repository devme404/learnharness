/**
 * Material → teaching / extraction contracts (F1).
 *
 * The route re-reads the source and verifies the revision; the client never
 * supplies a path. Uses only the isolated curriculum store and a temp folder.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-material-session-"));
process.env.LH_DATA_DIR = path.join(TMP, "data");
process.env.LH_AUTH_FILE = path.join(TMP, "auth.json");

const { stores } = await import("../src/server/stores.ts");
const chatRoute = await import("../app/api/chats/route.ts");
const maintenanceRoute = await import("../app/api/maintenance/route.ts");
const { readMaterial } = await import("../src/server/course-materials.ts");

after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

function seed(materialDirectory: string) {
  stores.curriculumStore.writeState({
    terms: [
      {
        termId: "term_m",
        name: "M",
        startDate: "2030-01-01",
        endDate: "2030-06-01",
        active: true,
      },
    ],
    courses: [
      {
        courseId: "course_m",
        termId: "term_m",
        title: "Materials Course",
        memoryPoolId: "formal_derivation",
        lifecycle: "active",
        prerequisiteCourseIds: [],
        assessmentProfile: { formats: [] },
        targetRetentionBand: [0.8, 0.9],
        currentChapterId: "ch_m",
        materialDirectory,
      },
    ],
    chapters: [
      {
        chapterId: "ch_m",
        courseId: "course_m",
        order: 1,
        title: "Expectation",
        materializationStatus: "skeleton",
        nodeIds: [],
      },
      {
        chapterId: "ch_other",
        courseId: "course_m",
        order: 2,
        title: "Variance",
        materializationStatus: "skeleton",
        nodeIds: [],
      },
    ],
    milestones: [],
    constraints: [],
  });
}

async function localRef(text: string, start: number, end: number) {
  const directory = path.join(TMP, "materials");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "notes.md"), text);
  seed(directory);
  const read = await readMaterial(
    "course_m",
    "local_file",
    `local_file:${encodeURIComponent("notes.md")}`,
  );
  return {
    kind: "local_file" as const,
    sourceId: `local_file:${encodeURIComponent("notes.md")}`,
    revision: read.revision,
    start,
    end,
    text: read.text.slice(start, end),
  };
}

function post(
  route: { POST: (request: Request) => Promise<Response> },
  body: unknown,
): Promise<Response> {
  return route.POST(
    new Request("http://localhost/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

describe("material selection in a teaching session", () => {
  it("persists only the verified passage and renders it as reference material", async () => {
    const text = "Before sentinel. The expectation is linear. After sentinel.";
    const material = await localRef(
      text,
      text.indexOf("The expectation"),
      text.indexOf(" linear.") + " linear.".length,
    );
    const response = await post(chatRoute, {
      title: "Study selected material",
      learningContext: {
        courseId: "course_m",
        chapterId: "ch_m",
        material,
      },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { id: string };
    const chat = stores.chatStore.getChat(body.id);
    assert.ok(chat);
    assert.equal(
      chat.learningContext?.material?.text,
      "The expectation is linear.",
    );
    const marker = chat.messages.find(
      (message) => (message as { customType?: string }).customType === "graph-context",
    ) as { content?: unknown } | undefined;
    assert.ok(marker && typeof marker.content === "string");
    assert.match(marker.content, /Selected reference passage/);
    assert.match(marker.content, /The expectation is linear\./);
    assert.doesNotMatch(marker.content, /Before sentinel/);
    assert.doesNotMatch(marker.content, /After sentinel/);
  });

  it("rejects a stale revision and a chapter from another course", async () => {
    const material = await localRef("Alpha passage", 0, 5);
    const stale = await post(chatRoute, {
      title: "Stale",
      learningContext: {
        courseId: "course_m",
        chapterId: "ch_m",
        material: { ...material, revision: "0".repeat(64) },
      },
    });
    assert.equal(stale.status, 409);

    stores.curriculumStore.writeState({
      ...stores.curriculumStore.readState(),
      chapters: stores.curriculumStore
        .readState()
        .chapters.map((chapter) =>
          chapter.chapterId === "ch_other"
            ? { ...chapter, courseId: "course_other" }
            : chapter,
        ),
    });
    const wrongChapter = await post(chatRoute, {
      title: "Wrong chapter",
      learningContext: {
        courseId: "course_m",
        chapterId: "ch_other",
        material,
      },
    });
    assert.equal(wrongChapter.status, 400);
  });
});

describe("material selection for chapter extraction", () => {
  it("uses the server-verified passage and writes provenance without a fake chat", async () => {
    const text = "Expectation is linear. Variance is not.";
    const material = await localRef(text, 0, "Expectation is linear.".length);
    const response = await post(maintenanceRoute, {
      action: "run",
      kind: "chapter_materialize",
      chapterId: "ch_m",
      sourceText: "this text must be ignored",
      deterministic: true,
      material: { courseId: "course_m", ...material },
    });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as {
      result?: {
        materialized?: boolean;
        addedNodeIds?: string[];
        stale?: boolean;
      };
    };
    assert.equal(body.result?.materialized, true);
    const graph = stores.graphStore.readScopedNodes();
    const created = graph.filter((node) =>
      (body.result?.addedNodeIds ?? []).includes(node.id),
    );
    assert.ok(created.length > 0);
    assert.ok(
      created.every((node) =>
        node.provenance.some((point) => point.chatId === "material:local_file"),
      ),
      "provenance names the material namespace, not a fabricated chat id",
    );
  });
});
