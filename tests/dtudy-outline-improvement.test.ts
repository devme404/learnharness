import assert from "node:assert/strict";
import { after, it } from "node:test";
import { buildRevisionDraft, newUserMessage, outlineToMarkdown, parseOutlineRevision, type NaturalChapter, type ScopedGraphNode } from "../src/core/index.ts";
import { stores } from "../src/server/stores.ts";
import { courseBaseline } from "../src/server/curriculum-service.ts";
import { buildOutlineImprovementContext, OutlineImprovementError } from "../src/server/dtudy-outline-improvement.ts";
import { POST } from "../app/api/curriculum/improve-outline/context/route.ts";
import { generateOutlineCandidate, type OutlineAiDeps } from "../src/server/dtudy-outline-ai.ts";

after(async () => stores.derivedIndex.close());

const courseId = "outlineCourse";
const chapters: NaturalChapter[] = [
	{ chapterId: "chapter_1", courseId, order: 1, title: "基础", groupTitle: "First module", materializationStatus: "materialized", nodeIds: ["weak_concept"], keyPoints: ["Topic one"], completedAt: "2030-01-01T00:00:00Z" },
	{ chapterId: "chapter_2", courseId, order: 2, title: "Same name", materializationStatus: "skeleton", nodeIds: [], keyPoints: ["Topic two"] },
	{ chapterId: "chapter_3", courseId, order: 3, title: "Same name", materializationStatus: "skeleton", nodeIds: [], keyPoints: ["Topic three"] },
];

it("validates explicit chapter identities, preserves duplicate titles and uses the shared revision diff", () => {
	const exported = outlineToMarkdown(chapters, true);
	assert.match(exported, /### 基础 <!-- dtudy:keep:chapter_1 -->/);
	const roundtrip = parseOutlineRevision(exported, chapters, "replace");
	assert.ok(roundtrip.ok);
	assert.deepEqual(roundtrip.entries.map((entry) => entry.retainChapterId), ["chapter_1", "chapter_2", "chapter_3"]);
	const candidate = ["```markdown", "### Renamed chapter <!-- dtudy:keep:chapter_3 -->", "- New point", "## Module renamed", "### 基础 <!-- dtudy:keep:chapter_1 -->", "- Topic one", "### Brand new", "- New", "```"].join("\n");
	const parsed = parseOutlineRevision(candidate, chapters, "replace");
	assert.ok(parsed.ok);
	const draft = buildRevisionDraft(chapters, parsed.entries, "replace");
	assert.deepEqual(draft.retainedChapterIds, ["chapter_3", "chapter_1"]);
	assert.deepEqual(draft.removed.map((chapter) => chapter.chapterId), ["chapter_2"]);
	assert.equal(draft.renamed, 1);
	assert.equal(draft.created, 1);
	assert.equal(draft.entries[1]?.groupTitle, "Module renamed");
	assert.equal(parseOutlineRevision("### A <!-- dtudy:keep:foreign -->", chapters, "replace").ok, false);
	assert.equal(parseOutlineRevision("### A <!-- dtudy:keep:chapter_1 -->\n### B <!-- dtudy:keep:chapter_1 -->", chapters, "replace").ok, false);
	assert.equal(parseOutlineRevision("### A <!-- dtudy:keep:chapter_1 -->", chapters, "append").ok, false);
	assert.equal(parseOutlineRevision("## Empty module\n## Actual module\n### A <!-- dtudy:keep:chapter_1 -->", chapters, "replace").ok, false);
	assert.equal(parseOutlineRevision("### A <!-- dtudy:keep:chapter_1 --> <!-- dtudy:keep:chapter_2 -->", chapters, "replace").ok, false);
	const plain = parseOutlineRevision("# A\n# 基础", chapters, "replace");
	assert.ok(plain.ok);
	assert.equal(buildRevisionDraft(chapters, plain.entries, "replace").entries[1]?.retainChapterId, "chapter_1");
});

it("builds a scoped default context and reads only explicitly chosen excerpts", async () => {
	const course = { courseId, title: "Learning course", goal: "Understand the fundamentals", memoryPoolId: "formal_derivation" as const, lifecycle: "active" as const, prerequisiteCourseIds: [], assessmentProfile: { formats: [] }, targetRetentionBand: [0.8, 0.9] as [number, number], materialDirectory: "/synthetic/private-path" };
	stores.curriculumStore.writeState({ terms: [], courses: [course, { ...course, courseId: "other", title: "OTHER COURSE" }], chapters, milestones: [], constraints: [] });
	const node: ScopedGraphNode = { id: "weak_concept", canonicalKey: "weak_concept", name: "Concept to review", statement: "Synthetic", courseIds: [courseId], nodeRole: "concept", bearer: { kind: "abstract_formal", entity: "test" }, regime: ["standard"], corePolarity: "positive", kliType: "principle", repTags: [], surfaceTerms: [], aliases: [], provenance: [], createdAt: "2030-01-01T00:00:00Z" };
	stores.graphStore.appendScopedNode(node);
	const own = stores.chatStore.createChat("Own private history", "teach", { courseId });
	stores.chatStore.saveMessages(own.id, [newUserMessage("PRIVATE LEARNER EXCERPT")]);
	const other = stores.chatStore.createChat("Foreign private history", "teach", { courseId: "other" });
	stores.chatStore.saveMessages(other.id, [newUserMessage("FOREIGN HISTORY")]);
	const base = { courseId, baseline: courseBaseline(courseId), intent: "Reorganize modules" };
	let materialReads = 0;
	let sessionReads = 0;
	const deps = {
		readMaterial: async (requestedCourse: string, kind: "local_file", sourceId: string) => {
			materialReads += 1;
			assert.equal(requestedCourse, courseId);
			assert.equal(sourceId, "material_1");
			return { kind, sourceId, title: "Chosen source", sourceLabel: "Synthetic", text: `MATERIAL EXCERPT ${"x".repeat(8100)}`, revision: "rev", bindingKey: "binding", sourceSha256: "hash" };
		},
		readChat: (id: string) => { sessionReads += 1; return stores.chatStore.getChat(id); },
	};
	const defaultContext = await buildOutlineImprovementContext(base, deps as Parameters<typeof buildOutlineImprovementContext>[1]);
	assert.equal(materialReads, 0);
	assert.equal(sessionReads, 0);
	assert.match(defaultContext.text, /Understand the fundamentals/);
	assert.match(defaultContext.text, /Reorganize modules/);
	assert.match(defaultContext.text, /## First module/);
	assert.match(defaultContext.text, /1\/3 chapters marked done/);
	assert.match(defaultContext.text, /weak\/uncovered concepts: Concept to review/);
	assert.doesNotMatch(defaultContext.text, /PRIVATE LEARNER EXCERPT|FOREIGN HISTORY|Own private history|OTHER COURSE|private-path|MATERIAL EXCERPT/);
	const selected = await buildOutlineImprovementContext({ ...base, materials: [{ kind: "local_file", sourceId: "material_1" }], sessionIds: [own.id] }, deps as Parameters<typeof buildOutlineImprovementContext>[1]);
	assert.equal(materialReads, 1);
	assert.equal(sessionReads, 1);
	assert.match(selected.text, /PRIVATE LEARNER EXCERPT/);
	assert.match(selected.text, /MATERIAL EXCERPT/);
	assert.match(selected.text, /Remaining text omitted/);
	assert.doesNotMatch(selected.text, /FOREIGN HISTORY/);
	await assert.rejects(buildOutlineImprovementContext({ ...base, sessionIds: [other.id] }), /no longer belongs to this course/);
	await assert.rejects(buildOutlineImprovementContext({ ...base, baseline: "stale" }), (error) => error instanceof OutlineImprovementError && error.status === 409);
	const response = await POST(new Request("http://localhost/api/curriculum/improve-outline/context", { method: "POST", body: JSON.stringify(base) }));
	assert.equal(response.status, 200);
	assert.equal((await response.json()).text, defaultContext.text);
});

it("generates and refines only the previewed context with an injected model, without writing curriculum", async () => {
	const input = { courseId, baseline: courseBaseline(courseId), intent: "Improve this outline" };
	const preview = await buildOutlineImprovementContext(input);
	const first = "### Changed chapter <!-- dtudy:keep:chapter_1 -->\n- New point";
	const second = "### Refined chapter <!-- dtudy:keep:chapter_1 -->\n- Refined point";
	const calls: string[] = [];
	const run: NonNullable<OutlineAiDeps["run"]> = async (_tools, options) => {
		calls.push(options.prompt ?? "");
		return { text: calls.length === 1 ? first : second, newMessages: [] };
	};
	const before = stores.curriculumStore.readCourses();
	await assert.rejects(generateOutlineCandidate({ ...input, previewText: preview.text }), (error) => error instanceof OutlineImprovementError && error.status === 503);
	await assert.rejects(generateOutlineCandidate({ ...input, previewText: "different" }, undefined, { run }), /context changed/);
	assert.equal(calls.length, 0);
	const generated = await generateOutlineCandidate({ ...input, previewText: preview.text }, undefined, { run });
	assert.deepEqual(generated, { baseline: input.baseline, candidate: first });
	assert.equal(calls[0], preview.text);
	const refined = await generateOutlineCandidate({ ...input, previewText: preview.text, candidate: generated.candidate }, undefined, { run });
	assert.equal(refined.candidate, second);
	assert.ok(calls[1]?.endsWith(first));
	assert.deepEqual(stores.curriculumStore.readCourses(), before);
	await assert.rejects(generateOutlineCandidate({ ...input, previewText: preview.text }, undefined, { run: async () => ({ text: "Unstructured explanation", newMessages: [] }) }), /invalid outline/);
	await assert.rejects(generateOutlineCandidate({ ...input, previewText: preview.text }, undefined, { run: async () => ({ text: "### Wrong <!-- dtudy:keep:unknown -->", newMessages: [] }) }), /Unknown chapter identity/);
	const cancelled = new AbortController();
	cancelled.abort();
	await assert.rejects(generateOutlineCandidate({ ...input, previewText: preview.text }, cancelled.signal, { run }), { name: "AbortError" });
	assert.equal(calls.length, 2);
});
