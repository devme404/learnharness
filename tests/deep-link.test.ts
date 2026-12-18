/**
 * dtudy:// deep-link parsing (B1).
 *
 * The shell hands the renderer a parsed object; the parser is the security
 * boundary, so every accepted shape and every rejected variant is pinned here.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

interface ParsedLink {
	kind: string;
	courseId?: string;
	chapterId?: string;
	budgetMinutes?: number;
	activityRef?: string;
}

const { parseDeepLink, deepLinkFromArgv } = await import("../electron/deep-link.cjs");

function accepted(raw: string): ParsedLink {
	const result = parseDeepLink(raw);
	assert.equal(result.ok, true, `expected ${raw} to parse`);
	return result.link as ParsedLink;
}

function rejected(raw: unknown) {
	const result = parseDeepLink(raw);
	assert.equal(result.ok, false, `expected ${String(raw)} to be rejected`);
	return result.reason as string;
}

describe("parseDeepLink", () => {
	it("accepts the documented shapes", () => {
		assert.deepEqual(accepted("dtudy://today"), { kind: "today" });
		assert.deepEqual(accepted("dtudy://today?budgetMinutes=180"), {
			kind: "today",
			budgetMinutes: 180,
		});
		assert.deepEqual(accepted("dtudy://continue"), { kind: "continue" });
		assert.deepEqual(accepted("dtudy://course/MATH1207"), {
			kind: "course",
			courseId: "MATH1207",
		});
		assert.deepEqual(accepted("dtudy://course/MATH1207/resume"), {
			kind: "course-resume",
			courseId: "MATH1207",
		});
		assert.deepEqual(accepted("dtudy://course/MATH1207/chapter/CH_01"), {
			kind: "course-chapter",
			courseId: "MATH1207",
			chapterId: "CH_01",
		});
		assert.deepEqual(accepted("dtudy://activity/a1_abcDEF-123"), {
			kind: "activity",
			activityRef: "a1_abcDEF-123",
		});
	});

	it("keeps ids case-sensitive, single-segment and decoded exactly once", () => {
		assert.equal(accepted("dtudy://course/phy1262").courseId, "phy1262");
		assert.equal(accepted("dtudy://course/PHY1262").courseId, "PHY1262");
		assert.equal(accepted("dtudy://course/MATH%201207").courseId, "MATH 1207");
		// A second decode layer is not applied.
		assert.equal(accepted("dtudy://course/MATH%25201207").courseId, "MATH%201207");
		assert.match(rejected("dtudy://course/MATH%2F1207"), /course id/);
		assert.match(rejected("dtudy://course/MATH%5C1207"), /course id/);
		assert.match(rejected("dtudy://course/%E0%A4%A"), /course id/);
	});

	it("accepts budget 0 and 1440 and rejects anything outside the range", () => {
		assert.equal(
			accepted("dtudy://today?budgetMinutes=0").budgetMinutes,
			0,
		);
		assert.equal(
			accepted("dtudy://today?budgetMinutes=1440").budgetMinutes,
			1440,
		);
		assert.match(rejected("dtudy://today?budgetMinutes=1441"), /between 0 and 1440/);
		assert.match(rejected("dtudy://today?budgetMinutes=-5"), /integer/);
		assert.match(rejected("dtudy://today?budgetMinutes=1.5"), /integer/);
		assert.match(rejected("dtudy://today?budgetMinutes=abc"), /integer/);
		assert.match(rejected("dtudy://today?budgetMinutes="), /integer/);
		assert.match(rejected("dtudy://today?budgetMinutes=60&budgetMinutes=90"), /Repeated/);
	});

	it("rejects every other scheme, target, path and parameter", () => {
		assert.match(rejected("https://today"), /Not a dtudy/);
		assert.match(rejected("dtudy:"), /no target/);
		assert.match(rejected("dtudy://"), /no target/);
		assert.match(rejected("dtudy://settings"), /Unknown target/);
		assert.match(rejected("dtudy://today/extra"), /today takes no path/);
		assert.match(rejected("dtudy://today?budget=60"), /Unknown parameter/);
		assert.match(rejected("dtudy://continue/extra"), /continue takes no path/);
		assert.match(rejected("dtudy://continue/"), /continue takes no path/);
		assert.match(rejected("dtudy://continue?x=1"), /continue takes no parameters/);
		assert.match(rejected("dtudy://course"), /course id/);
		assert.match(rejected("dtudy://course/MATH1207/extra"), /Unknown course action/);
		assert.match(rejected("dtudy://course/MATH1207/resume/extra"), /resume takes no path/);
		assert.match(rejected("dtudy://course/MATH1207/chapter"), /chapter id/);
		assert.match(rejected("dtudy://course/MATH1207/chapter/A/B"), /one id/);
		assert.match(rejected("dtudy://course/MATH1207?budgetMinutes=60"), /no parameters/);
		assert.match(rejected("dtudy://today#frag"), /fragment/);
		assert.match(rejected("dtudy://user@today"), /credentials/);
		assert.match(rejected("dtudy://today?budgetMinutes=60#x"), /fragment/);
		assert.match(rejected("dtudy://activity"), /reference/);
		assert.match(rejected("dtudy://activity/a1_abcDEF-123/extra"), /one reference/);
		assert.match(rejected("dtudy://activity/a1_abcDEF-123?x=1"), /no parameters/);
		assert.match(rejected("dtudy://activity/a1_abc%2Fdef"), /reference/);
		assert.match(rejected("dtudy://activity/bad!char"), /reference/);
		assert.match(rejected(42), /string/);
	});

	it("finds the first deep link in an argv list", () => {
		assert.equal(deepLinkFromArgv(["/usr/bin/dtudy", "--no-sandbox"]), null);
		assert.equal(
			deepLinkFromArgv(["/usr/bin/dtudy", "dtudy://course/MATH1207"]),
			"dtudy://course/MATH1207",
		);
		assert.equal(deepLinkFromArgv(["dtudy://today", "dtudy://course/X"]), "dtudy://today");
		assert.equal(deepLinkFromArgv("dtudy://today"), null);
	});
});
