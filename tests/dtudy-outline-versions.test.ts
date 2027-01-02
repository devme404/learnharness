import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";
import { compareCourseOutlines, deriveChapterProgress, type CourseScope, type NaturalChapter, type ScopedGraphNode } from "../src/core/index.ts";
import { createCurriculumStore } from "../src/store/curriculum.ts";
import { stores, withLedgerWriteLock } from "../src/server/stores.ts";
import { getOutlineVersions, previewOutlineRestore, restoreOutlineVersion } from "../src/server/dtudy-outline-versions.ts";
import { materializeNaturalChapter } from "../src/agent/consolidation/chapter-materialize.ts";
import { GET, POST } from "../app/api/curriculum/outline-versions/route.ts";

after(async () => stores.derivedIndex.close());

const courseId = "version_course";
const course: CourseScope = { courseId, title: "Original course", goal: "Original goal", lifecycle: "active", memoryPoolId: "formal_derivation", prerequisiteCourseIds: [], assessmentProfile: { formats: [] }, targetRetentionBand: [0.8, 0.9] };

function chapter(id: string, order: number, title: string, extra: Partial<NaturalChapter> = {}): NaturalChapter {
	return { chapterId: id, courseId, order, title, materializationStatus: "skeleton", nodeIds: [], ...extra };
}

function node(id: string): ScopedGraphNode {
	return { id, canonicalKey: id, name: id, statement: `Statement ${id}`, courseIds: [courseId], nodeRole: "concept", bearer: { kind: "abstract_formal", entity: "test" }, regime: ["finite"], corePolarity: "positive", kliType: "principle", repTags: [], surfaceTerms: [], aliases: [], provenance: [], createdAt: "2030-01-01T00:00:00Z" };
}

it("migrates legacy history only on outline edits and refuses corrupted or newer history before writing", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dtudy-outline-version-store-"));
	try {
		const paths = { courses: path.join(dir, "courses.json"), terms: path.join(dir, "terms.json"), constraints: path.join(dir, "constraints.json") };
		const legacy = { courses: [course], chapters: [chapter("old", 1, "Old")], milestones: [] };
		fs.writeFileSync(paths.courses, JSON.stringify(legacy));
		const store = createCurriculumStore(paths);
		assert.equal(store.readCourses().outlineHistory, undefined);
		store.writeCourses({ ...legacy, chapters: [{ ...legacy.chapters[0]!, completedAt: "2030-01-02T00:00:00Z" }] });
		assert.equal(store.readCourses().outlineHistory, undefined);
		const progressed = store.readCourses();
		store.writeCourses({ ...progressed, chapters: [{ ...progressed.chapters[0]!, title: "Renamed" }] });
		const versions = store.readCourses().outlineHistory?.versions;
		assert.deepEqual(versions?.map((version) => [version.kind, version.chapters[0]?.title]), [["initial", "Old"], ["revision", "Renamed"]]);
		assert.equal(store.readCourses().chapters[0]?.completedAt, "2030-01-02T00:00:00Z");
		const validFile = fs.readFileSync(paths.courses, "utf8");
		const live = store.readCourses();
		assert.throws(() => store.writeCourses({ ...live, chapters: [...live.chapters, chapter("duplicate_order", 1, "Invalid")] }), /Invalid outline version chapter/);
		assert.equal(fs.readFileSync(paths.courses, "utf8"), validFile);
		const corrupted = JSON.stringify({ ...legacy, outlineHistory: { formatVersion: 99, versions: [], retiredChapters: [] } });
		fs.writeFileSync(paths.courses, corrupted);
		assert.throws(() => store.writeCourses(legacy), /invalid or unsupported/);
		assert.equal(fs.readFileSync(paths.courses, "utf8"), corrupted);
	} finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it("compares versions and restores structure without rewinding learning, reviving retired IDs and preserving later linked chapters", async () => {
	const a = chapter("a", 1, "Original A", { groupTitle: "Module A", keyPoints: ["Original point"], materializationStatus: "materialized", nodeIds: ["node_a"] });
	const b = chapter("b", 2, "Original B", { materializationStatus: "materialized", nodeIds: ["node_b", "retired_missing_node"], keyPoints: ["Historical point"] });
	stores.curriculumStore.writeState({ terms: [], courses: [course], chapters: [a, b], milestones: [], constraints: [] });
	for (const id of ["node_a", "node_b", "node_later"]) stores.graphStore.appendScopedNode(node(id));
	const initial = getOutlineVersions(courseId).versions[0]!;
	assert.equal(initial.kind, "initial");
	let snapshot = stores.curriculumStore.readCourses();
	stores.curriculumStore.writeCourses({ ...snapshot, chapters: snapshot.chapters.map((entry) => entry.chapterId === "a" ? { ...entry, title: "Edited A", keyPoints: ["Original point", "New point"] } : entry) });
	snapshot = stores.curriculumStore.readCourses();
	assert.deepEqual(snapshot.chapters.find((entry) => entry.chapterId === "a")?.outlineUnmappedKeyPoints, ["New point"]);
	const changed = getOutlineVersions(courseId);
	const differences = compareCourseOutlines(initial, changed.current);
	assert.deepEqual(differences.changed[0]?.addedKeyPoints, ["New point"]);
	assert.equal(changed.versions.length, 2);
	const completion = "2030-03-01T00:00:00Z";
	stores.curriculumStore.writeCourses({ ...snapshot, chapters: snapshot.chapters.map((entry) => ({ ...entry, completedAt: completion, completionSource: "manual" })) });
	assert.equal(getOutlineVersions(courseId).versions.length, 2, "learning-only writes do not create outline versions");
	snapshot = stores.curriculumStore.readCourses();
	stores.curriculumStore.writeCourses({
		...snapshot,
		courses: [{ ...snapshot.courses[0]!, goal: "Changed goal" }],
		chapters: [snapshot.chapters.find((entry) => entry.chapterId === "a")!,
			chapter("later_learned", 2, "Later learned", { nodeIds: ["node_later"], materializationStatus: "materialized", completedAt: completion }),
			chapter("later_session", 3, "Later session"),
			chapter("later_linked", 4, "Later linked"),
			chapter("later_race", 5, "Later race"),
			chapter("later_remove", 6, "Unused later chapter"),
		],
		milestones: [{ milestoneId: "m", courseId, title: "Due", kind: "exam", dueDate: "2030-04-01", chapterIds: ["later_linked"] }],
	});
	const chat = stores.chatStore.createChat("Later session", "teach", { courseId, chapterId: "later_session" });
	stores.epistemicStore.appendEvents([{ eventId: "version_test_evidence", timestamp: completion, courseId, sourceKind: "teach_check", nodeId: "node_a", status: "demonstrated", tierEvaluated: 2, directAttempt: true, hintRung: 0 }]);
	const beforeEvidence = stores.epistemicStore.readEvents();
	const beforeGraph = stores.graphStore.readNodes();
	const first = await previewOutlineRestore(courseId, initial.versionId);
	assert.deepEqual(first.protectedChapters.map((entry) => entry.chapterId), ["later_learned", "later_session", "later_linked"]);
	assert.deepEqual(first.revivedChapterIds, ["b"]);
	assert.deepEqual(first.pendingContent.find((entry) => entry.chapterId === "b")?.keyPoints, ["Historical point"]);
	assert.deepEqual(first.difference.removed.map((entry) => entry.chapterId), ["later_race", "later_remove"]);
	stores.chatStore.createChat("Started after preview", "teach", { courseId, chapterId: "later_race" });
	await assert.rejects(restoreOutlineVersion(courseId, initial.versionId, first.previewToken), /learning state changed/);
	assert.ok(stores.curriculumStore.readCourses().chapters.some((entry) => entry.chapterId === "later_remove"));
	const preview = await previewOutlineRestore(courseId, initial.versionId);
	assert.ok(preview.protectedChapters.some((entry) => entry.chapterId === "later_race"));
	assert.deepEqual(preview.difference.removed.map((entry) => entry.chapterId), ["later_remove"]);
	const versionCount = getOutlineVersions(courseId).versions.length;
	const restoreResponse = await POST(new Request("http://localhost/api/curriculum/outline-versions", { method: "POST", body: JSON.stringify({ action: "restore", courseId, versionId: initial.versionId, previewToken: preview.previewToken }) }));
	assert.equal(restoreResponse.status, 200);
	const restored = stores.curriculumStore.readCourses();
	assert.equal(restored.courses.find((entry) => entry.courseId === courseId)?.goal, "Original goal");
	assert.deepEqual(restored.chapters.filter((entry) => entry.courseId === courseId).map((entry) => entry.chapterId), ["a", "b", "later_learned", "later_session", "later_linked", "later_race"]);
	assert.equal(restored.chapters.find((entry) => entry.chapterId === "a")?.completedAt, completion);
	assert.deepEqual(restored.chapters.find((entry) => entry.chapterId === "a")?.nodeIds, ["node_a"]);
	assert.deepEqual(restored.chapters.find((entry) => entry.chapterId === "b")?.nodeIds, ["node_b"]);
	assert.deepEqual(restored.chapters.find((entry) => entry.chapterId === "b")?.outlineUnmappedKeyPoints, ["Historical point"]);
	assert.equal(restored.chapters.find((entry) => entry.chapterId === "b")?.completedAt, completion);
	assert.equal(restored.chapters.find((entry) => entry.chapterId === "a")?.outlineUnmappedKeyPoints, undefined);
	assert.deepEqual(stores.epistemicStore.readEvents(), beforeEvidence);
	assert.deepEqual(stores.graphStore.readNodes(), beforeGraph);
	assert.ok(stores.chatStore.getChat(chat.id));
	const result = getOutlineVersions(courseId);
	assert.equal(result.versions.length, versionCount + 1);
	assert.equal(result.versions[0]?.kind, "restore");
	assert.equal(result.versions[0]?.restoredFromVersionId, initial.versionId);
	const historyResponse = await GET(new Request(`http://localhost/api/curriculum/outline-versions?courseId=${courseId}`));
	assert.equal(historyResponse.status, 200);
	assert.equal((await historyResponse.json()).versions[0].versionId, result.versions[0]?.versionId);
});

it("flags new outline points until explicitly included in extraction and does not transfer old lecture coverage", async () => {
	let snapshot = stores.curriculumStore.readCourses();
	const target = snapshot.chapters.find((entry) => entry.chapterId === "a")!;
	stores.curriculumStore.writeCourses({ ...snapshot, chapters: snapshot.chapters.map((entry) => entry.chapterId === "a" ? { ...entry, externallyCoveredAt: "2030-02-01T00:00:00Z", keyPoints: [...(target.keyPoints ?? []), "Unmapped concept", "Another new point"] } : entry) });
	snapshot = stores.curriculumStore.readCourses();
	const pending = snapshot.chapters.find((entry) => entry.chapterId === "a")!;
	assert.deepEqual(pending.outlineUnmappedKeyPoints, ["Unmapped concept", "Another new point"]);
	assert.ok(deriveChapterProgress({ chapter: pending }).reasons.includes("outline_content_changed"));
	const versionCount = getOutlineVersions(courseId).versions.length;
	const result = await materializeNaturalChapter({
		hypergraphStore: stores.graphStore, curriculumStore: stores.curriculumStore, derivedIndex: stores.derivedIndex, epistemicStore: stores.epistemicStore, writeLock: withLedgerWriteLock,
		extractFn: () => ({ nodes: [{ canonicalKey: "new_outline_concept", name: "Unmapped concept", statement: "New concept requiring evidence", bearer: { kind: "abstract_formal", entity: "test" }, regime: ["finite"], corePolarity: "positive" }] }),
	}, pending, "- Unmapped concept");
	assert.equal(result.materialized, true);
	const refreshed = stores.curriculumStore.readCourses().chapters.find((entry) => entry.chapterId === "a")!;
	assert.deepEqual(refreshed.outlineUnmappedKeyPoints, ["Another new point"]);
	assert.ok(refreshed.nodeIds.includes("node_a"));
	assert.ok(refreshed.completedAt);
	assert.equal(getOutlineVersions(courseId).versions.length, versionCount, "concept extraction does not add an outline version");
	assert.ok(!stores.epistemicStore.readEvents().some((event) => event.sourceKind === "external_sync" && result.addedNodeIds.includes(event.nodeId)));
});
