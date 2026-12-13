/**
 * Personal System source adapter (B2).
 *
 * Dtudy reads four fixed GET endpoints on the loopback service and projects the
 * minimum a course page needs. These tests pin the projection, the query
 * filter and the "unavailable is not empty" rule.
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

const { readCourseFiles, readCourseInsights, readCourseSource, readCourseSourceCatalog } =
	await import("../src/server/personal-system.ts");

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

function mock(routes: Record<string, () => Response>) {
	const calls: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		calls.push(url);
		const path = url.replace(/^http:\/\/127\.0\.0\.1:\d+/, "");
		const route = routes[path.split("?")[0]!];
		return route ? route() : Response.json({ error: "not found" }, { status: 404 });
	}) as typeof fetch;
	return calls;
}

describe("course source adapter", () => {
	it("projects the catalogue and filters by name, code or exact id", async () => {
		const calls = mock({
			"/api/courses": () =>
				Response.json({
					items: [
						{
							course: {
								id: "93085",
								name: "Probability Theory",
								course_code: "MATH1207",
								term: { name: "Fall 2026" },
							},
							directory: "/home/owner/materials/math",
						},
						{ course: { id: "101", name: "Signals", course_code: "EE2303" } },
						{ course: { id: "102", name: "Signals Lab", course_code: "EST2303" } },
						{ course: { id: "103" } },
					],
				}),
		});

		const all = await readCourseSourceCatalog();
		assert.equal(all.status, "ready");
		assert.deepEqual(
			all.items.map((course) => course.id),
			["93085", "101", "102"],
		);
		assert.equal(all.items[0]!.code, "MATH1207");
		assert.equal(all.items[0]!.term, "Fall 2026");
		assert.equal(all.items[0]!.directory, "/home/owner/materials/math");

		const code = await readCourseSourceCatalog("ee2303");
		assert.deepEqual(
			code.items.map((course) => course.id),
			["101"],
			"EE2303 and EST2303 stay distinct",
		);
		const byId = await readCourseSourceCatalog("93085");
		assert.equal(byId.items.length, 1);
		assert.equal(calls.every((url) => url.startsWith("http://127.0.0.1:")), true);
	});

	it("reports an unreachable or failing service as unavailable, never empty", async () => {
		globalThis.fetch = (async () => {
			throw new Error("connect ECONNREFUSED");
		}) as typeof fetch;
		const offline = await readCourseSourceCatalog();
		assert.equal(offline.status, "unavailable");
		assert.deepEqual(offline.items, []);
		assert.match(offline.reason ?? "", /unreachable/);

		mock({ "/api/courses": () => Response.json({ error: "boom" }, { status: 503 }) });
		const failing = await readCourseSourceCatalog();
		assert.equal(failing.status, "unavailable");
		assert.match(failing.reason ?? "", /503/);

		mock({ "/api/courses": () => Response.json({ items: "not-a-list" }) });
		const malformed = await readCourseSourceCatalog();
		assert.equal(malformed.status, "ready");
		assert.deepEqual(malformed.items, []);
	});

	it("reads one exact course for the binding confirmation", async () => {
		mock({
			"/api/courses/93085": () =>
				Response.json({
					course: { id: "93085", name: "Probability Theory", course_code: "MATH1207" },
				}),
		});
		const found = await readCourseSource("93085");
		assert.equal(found.status, "ready");
		assert.equal(found.course?.code, "MATH1207");

		const missing = await readCourseSource("999");
		assert.equal(missing.status, "unavailable");
	});

	it("projects insights from either response shape", async () => {
		mock({
			"/api/courses/93085/insights": () =>
				Response.json({
					items: [
						{
							stem: "lecture-01",
							course_id: "93085",
							chapter: "Expectation",
							lecture_date: "2026-12-01",
							lecture_type: "lecture",
							freshness: "fresh",
						},
						{ chapter: "no stem" },
					],
				}),
		});
		const items = await readCourseInsights("93085");
		assert.equal(items.status, "ready");
		assert.deepEqual(items.items, [
			{
				stem: "lecture-01",
				courseId: "93085",
				chapter: "Expectation",
				lectureDate: "2026-12-01",
				lectureType: "lecture",
				freshness: "fresh",
			},
		]);
	});

	it("projects file metadata and keeps the declared bounds", async () => {
		const calls = mock({
			"/api/course-files": () =>
				Response.json({
					items: [
						{
							id: "7",
							display_name: "Lecture 1.pdf",
							course_id: "93085",
							local_path: "/home/owner/pdfs/lecture1.pdf",
							verified: true,
						},
						{ id: "8" },
					],
				}),
		});
		const files = await readCourseFiles("lecture");
		assert.equal(files.status, "ready");
		assert.deepEqual(files.items, [
			{
				id: "7",
				name: "Lecture 1.pdf",
				courseId: "93085",
				localPath: "/home/owner/pdfs/lecture1.pdf",
				verified: true,
			},
		]);
		assert.match(calls[0]!, /\/api\/course-files\?q=lecture&limit=60$/);
	});
});
