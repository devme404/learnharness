import type { ChapterSprintRequest } from "@/src/core";
import { OPENING_PROMPT_FAILURE, readOpeningPromptEntry, stashOpeningPrompt } from "./opening-prompt";

/** Both chapter surfaces navigate through the server-owned sprint identity. */
export async function launchChapterSprint(request: ChapterSprintRequest, fetchLike = fetch): Promise<string> {
	const response = await fetchLike("/api/queue/sprint", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(request),
	});
	const result = await response.json() as { id?: unknown; openingPrompt?: unknown; error?: unknown };
	if (!response.ok || typeof result.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(result.id)) {
		throw new Error(typeof result.error === "string" ? result.error : OPENING_PROMPT_FAILURE);
	}
	if (typeof result.openingPrompt === "string" && !readOpeningPromptEntry(result.id) && !stashOpeningPrompt(result.id, result.openingPrompt)) {
		throw new Error(OPENING_PROMPT_FAILURE);
	}
	return `/chat/${result.id}`;
}
