"use strict";

/**
 * Deep-link parsing for the `dtudy:` scheme (B1).
 *
 * Only the documented shapes are accepted. Anything else — another scheme,
 * credentials, a port, a fragment, unknown paths, extra or repeated query
 * parameters, a second decode layer, or an id that is not a single path
 * segment — is rejected with a reason instead of being guessed at. The parser
 * never touches the filesystem or spawns anything: it only turns a URI into a
 * navigation request the app itself understands.
 *
 *   dtudy://today
 *   dtudy://today?budgetMinutes=180
 *   dtudy://continue
 *   dtudy://course/MATH1207
 *   dtudy://course/MATH1207/resume
 *   dtudy://course/MATH1207/chapter/CH_ID
 *   dtudy://activity/<opaque-activity-ref>
 */

const SCHEME = "dtudy:";
const HOSTS = new Set(["today", "continue", "course", "activity"]);
const ACTIVITY_REF = /^[A-Za-z0-9_-]{4,512}$/;
const MAX_BUDGET_MINUTES = 1440;

/** Decodes one path segment exactly once; null when it cannot be decoded. */
function decodeSegment(raw) {
	if (!raw) return null;
	let decoded;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		return null;
	}
	// A decoded segment stays ONE segment: a separator means the caller tried to
	// smuggle another path level through encoding.
	if (!decoded || decoded.includes("/") || decoded.includes("\\")) return null;
	if (decoded.trim() !== decoded) return null;
	return decoded;
}

function parseBudget(value, seen) {
	if (seen) return { error: "Repeated budgetMinutes" };
	if (!/^\d{1,4}$/.test(value)) return { error: "budgetMinutes must be an integer" };
	const minutes = Number(value);
	if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_BUDGET_MINUTES) {
		return { error: `budgetMinutes must be between 0 and ${MAX_BUDGET_MINUTES}` };
	}
	return { minutes };
}

function parseTodayQuery(query) {
	if (!query) return { ok: true, budgetMinutes: undefined };
	const params = new URLSearchParams(query);
	let budgetMinutes;
	let seen = false;
	for (const [key, value] of params) {
		if (key !== "budgetMinutes") return { ok: false, reason: `Unknown parameter: ${key}` };
		const parsed = parseBudget(value, seen);
		if (parsed.error) return { ok: false, reason: parsed.error };
		seen = true;
		budgetMinutes = parsed.minutes;
	}
	return { ok: true, budgetMinutes };
}

function parseDeepLink(raw) {
	if (typeof raw !== "string") return { ok: false, reason: "Deep link must be a string" };
	const value = raw.trim();
	if (!value.toLowerCase().startsWith(SCHEME)) return { ok: false, reason: "Not a dtudy: link" };
	if (value.length > 2048) return { ok: false, reason: "Deep link is too long" };

	// Parse without relying on the WHATWG host rules for unknown schemes: split
	// the authority ourselves so `dtudy://today` behaves the same everywhere.
	const rest = value.slice(SCHEME.length);
	const withoutSlashes = rest.startsWith("//") ? rest.slice(2) : rest;
	if (!withoutSlashes) return { ok: false, reason: "Deep link has no target" };

	const hashIndex = withoutSlashes.indexOf("#");
	if (hashIndex !== -1) return { ok: false, reason: "Deep link must not carry a fragment" };
	const queryIndex = withoutSlashes.indexOf("?");
	const pathPart = queryIndex === -1 ? withoutSlashes : withoutSlashes.slice(0, queryIndex);
	const query = queryIndex === -1 ? "" : withoutSlashes.slice(queryIndex + 1);
	if (pathPart.includes("@")) return { ok: false, reason: "Deep link must not carry credentials" };

	const rawSegments = pathPart.split("/");
	const host = rawSegments.shift() ?? "";
	if (!HOSTS.has(host)) return { ok: false, reason: `Unknown target: ${host || "(empty)"}` };

	if (host === "today") {
		if (rawSegments.length > 0) return { ok: false, reason: "today takes no path" };
		const parsed = parseTodayQuery(query);
		if (!parsed.ok) return { ok: false, reason: parsed.reason };
		return {
			ok: true,
			link: {
				kind: "today",
				...(parsed.budgetMinutes !== undefined
					? { budgetMinutes: parsed.budgetMinutes }
					: {}),
			},
		};
	}

	if (host === "continue") {
		if (rawSegments.length > 0) return { ok: false, reason: "continue takes no path" };
		if (query) return { ok: false, reason: "continue takes no parameters" };
		return { ok: true, link: { kind: "continue" } };
	}

	if (host === "activity") {
		if (rawSegments.length !== 1) return { ok: false, reason: "activity takes one reference" };
		if (query) return { ok: false, reason: "activity takes no parameters" };
		const activityRef = decodeSegment(rawSegments.shift());
		if (!activityRef || !ACTIVITY_REF.test(activityRef)) {
			return { ok: false, reason: "activity needs one opaque reference" };
		}
		return { ok: true, link: { kind: "activity", activityRef } };
	}

	const courseId = decodeSegment(rawSegments.shift());
	if (!courseId) return { ok: false, reason: "course needs a course id" };
	if (query) return { ok: false, reason: "course takes no parameters" };

	if (rawSegments.length === 0) {
		return { ok: true, link: { kind: "course", courseId } };
	}
	const action = rawSegments.shift();
	if (action === "resume") {
		if (rawSegments.length > 0) return { ok: false, reason: "resume takes no path" };
		return { ok: true, link: { kind: "course-resume", courseId } };
	}
	if (action !== "chapter") {
		return { ok: false, reason: `Unknown course action: ${action || "(empty)"}` };
	}
	const chapterId = decodeSegment(rawSegments.shift());
	if (!chapterId) return { ok: false, reason: "chapter needs a chapter id" };
	if (rawSegments.length > 0) return { ok: false, reason: "chapter takes one id" };
	return { ok: true, link: { kind: "course-chapter", courseId, chapterId } };
}

/** The first dtudy: link in an argv list (cold start or a second instance). */
function deepLinkFromArgv(argv) {
	if (!Array.isArray(argv)) return null;
	for (const argument of argv) {
		if (typeof argument !== "string") continue;
		if (!argument.toLowerCase().startsWith(SCHEME)) continue;
		return argument;
	}
	return null;
}

module.exports = { parseDeepLink, deepLinkFromArgv, SCHEME, MAX_BUDGET_MINUTES };
