import type { MaterialSelectionRef } from "@/src/core";
import {
	clearOpeningPrompt,
	OPENING_PROMPT_FAILURE,
	stashOpeningPrompt,
} from "./opening-prompt";
import { ClipboardImageDraft } from "./clipboard-images";

interface SessionCreation {
	title: string;
	/** practice, or a plugin session kind's full id (stage C). */
	kind?: "practice" | `${string}:${string}`;
	graphContext?: {
		propositions: readonly { id: string; name: string; statement: string }[];
	};
	/** The course (and optionally the chapter) this session belongs to. The
	 *  server validates it before creating the chat and saves it on the record,
	 *  so the course can find the session again. */
	learningContext?: {
		courseId: string;
		chapterId?: string;
		source?: "material" | "chapter" | "nodes" | "course";
		goal?: string;
		budgetMinutes?: number;
		targetNodeIds?: string[];
		/** The server re-reads and verifies this exact passage before creating. */
		material?: MaterialSelectionRef;
	};
}

/** Per source-composer instance. Retain a successful creation if storage
 *  fails; a retry after fixing storage reuses the same record.
 * Changed text/context/settings is a different start, not a stale title.
 */
export class SessionStarter {
	private created?: { identity: string; id: string };

	async start(
		body: SessionCreation,
		fetchLike: typeof fetch,
		settingsIdentity?: string,
		files: readonly File[] = [],
		signal?: AbortSignal,
	): Promise<string> {
		signal?.throwIfAborted();
		const identity = JSON.stringify([body, settingsIdentity]);
		if (this.created?.identity !== identity) {
			if (this.created) clearOpeningPrompt(this.created.id);
			this.created = undefined;
			const res = await fetchLike("/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
				signal,
			});
			if (!res.ok) throw new Error(OPENING_PROMPT_FAILURE);
			const result = (await res.json()) as { id?: unknown };
			// The server may finish creation after the caller has left. It no
			// longer owns a handoff, even if the late response was successful.
			signal?.throwIfAborted();
			if (typeof result.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(result.id))
				throw new Error(OPENING_PROMPT_FAILURE);
			this.created = { identity, id: result.id };
		}
		// The source keeps its own draft on creation/storage failure. The
		// destination owns this opening snapshot across the client navigation.
		const imageDraft = files.length ? new ClipboardImageDraft() : undefined;
		imageDraft?.add(files);
		if (!stashOpeningPrompt(this.created.id, body.title, false, imageDraft))
			throw new Error(OPENING_PROMPT_FAILURE);
		return `/chat/${this.created.id}`;
	}
}
