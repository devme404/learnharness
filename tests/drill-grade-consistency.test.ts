import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSemanticDrillGrade } from "../src/agent/drill-compiler/grader.ts";

test("a contradictory or incomplete model judgment cannot produce mastery evidence", () => {
	const grade = {
		verdict: "correct", rationale: "The two forces have equal magnitude.",
		matchedConcepts: ["action and reaction"], missedConcepts: [],
		conditionsSatisfied: ["static"], conditionsMissed: [],
	};
	assert.deepEqual(parseSemanticDrillGrade(JSON.stringify(grade)), grade);
	for (const change of [
		{ verdict: "unknown", correct: true }, { graded: false }, { uncertain: true },
		{ correct: false }, { missedConcepts: undefined }, { rationale: " " },
		{ conditionsMissed: ["point charge"] },
		{ verdict: "incorrect", conditionsMissed: ["static"] },
	]) {
		assert.equal(parseSemanticDrillGrade({ ...grade, ...change }), null);
	}
});
