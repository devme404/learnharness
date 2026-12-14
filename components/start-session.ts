import type { MaterialSelectionRef } from "@/src/core";
import {
  clearOpeningPrompt,
  OPENING_PROMPT_FAILURE,
  stashOpeningPrompt,
} from "./opening-prompt";

interface SessionCreation {
  title: string;
  kind?: "practice";
  graphContext?: {
    propositions: readonly { id: string; name: string; statement: string }[];
  };
  /** The course (and optionally the chapter) this session belongs to. The
   *  server validates it before creating the chat and saves it on the record,
   *  so the course can find the session again. */
  learningContext?: {
    courseId: string;
    chapterId?: string;
    /** The server re-reads and verifies this exact passage before creating. */
    material?: MaterialSelectionRef;
  };
}

/** Per source-composer instance. Retain a successful creation if storage
 * fails, so an unchanged retry does not create another empty session.
 * Changed text/context/settings is a different start, not a stale title.
 */
export class SessionStarter {
  private created?: { identity: string; id: string };

  async start(
    body: SessionCreation,
    fetchLike: typeof fetch,
    settingsIdentity?: string,
  ): Promise<string> {
    const identity = JSON.stringify([body, settingsIdentity]);
    if (this.created?.identity !== identity) {
      if (this.created) clearOpeningPrompt(this.created.id);
      this.created = undefined;
      const res = await fetchLike("/api/chats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(OPENING_PROMPT_FAILURE);
      const result = (await res.json()) as { id?: unknown };
      if (typeof result.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(result.id))
        throw new Error(OPENING_PROMPT_FAILURE);
      this.created = { identity, id: result.id };
    }
    if (!stashOpeningPrompt(this.created.id, body.title))
      throw new Error(OPENING_PROMPT_FAILURE);
    return `/chat/${this.created.id}`;
  }
}
