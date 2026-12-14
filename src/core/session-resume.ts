/**
 * The one "Continue" selection rule (F4).
 *
 * A session is resumable only when it belongs to the same course and chapter,
 * is an unfinished teach session, and has not been completed. `kind` absent
 * reads as teach (old records predate the field). Newest activity wins; the
 * id is the stable tie-breaker. This function never creates or changes a
 * session.
 */

export interface ResumableCandidate {
  id: string;
  kind?: string;
  completedAt?: string;
  updatedAt: string;
  learningContext?: { courseId: string; chapterId?: string };
}

export function findResumableSession<T extends ResumableCandidate>(
  chats: readonly T[],
  courseId: string,
  chapterId: string | undefined,
): T | null {
  if (!courseId || !chapterId) return null;
  const candidates = chats
    .filter(
      (chat) =>
        !chat.completedAt &&
        (chat.kind ?? "teach") === "teach" &&
        chat.learningContext?.courseId === courseId &&
        chat.learningContext?.chapterId === chapterId,
    )
    .sort((a, b) =>
      b.updatedAt !== a.updatedAt
        ? b.updatedAt.localeCompare(a.updatedAt)
        : a.id < b.id
          ? -1
          : a.id > b.id
            ? 1
            : 0,
    );
  return candidates[0] ?? null;
}
