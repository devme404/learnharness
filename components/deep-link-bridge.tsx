"use client";

import { useEffect, useState } from "react";
import { findResumableSession } from "@/src/core";
import { useRouter } from "next/navigation";

/**
 * Desktop deep links (B1).
 *
 * The Electron shell parses `dtudy://` itself and hands the renderer a small
 * typed object; this bridge turns it into navigation and nothing else. A link
 * never starts a session, calls a model or writes progress on its own: opening
 * a course or a chapter is reading, and the learner still presses Study.
 */
export type DesktopDeepLink =
  | { kind: "today"; budgetMinutes?: number }
  | { kind: "course"; courseId: string }
  | { kind: "course-resume"; courseId: string }
  | { kind: "course-chapter"; courseId: string; chapterId: string };

interface DeepLinkBridge {
  onDeepLink?: (callback: (link: DesktopDeepLink) => void) => () => void;
}

function bridge(): DeepLinkBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as typeof window & { lh?: DeepLinkBridge }).lh;
}

async function resolveResumeCourse(courseId: string): Promise<string> {
  const target = `/courses?course=${encodeURIComponent(courseId)}`;
  try {
    const [curriculumRes, chatsRes] = await Promise.all([
      fetch("/api/curriculum", { cache: "no-store" }),
      fetch("/api/chats", { cache: "no-store" }),
    ]);
    if (!curriculumRes.ok || !chatsRes.ok) return target;
    const curriculum = (await curriculumRes.json()) as {
      courses?: Array<{ courseId: string; currentChapterId?: string }>;
    };
    const chats = (await chatsRes.json()) as {
      chats?: Array<{
        id: string;
        kind: string;
        completedAt?: string;
        updatedAt: string;
        learningContext?: { courseId: string; chapterId?: string };
      }>;
    };
    const course = curriculum.courses?.find(
      (candidate) => candidate.courseId === courseId,
    );
    const chapterId = course?.currentChapterId;
    if (!chapterId) return target;
    const resumable = findResumableSession(
      chats.chats ?? [],
      courseId,
      chapterId,
    );
    return resumable ? `/chat/${resumable.id}` : target;
  } catch {
    return target;
  }
}

export function DeepLinkBridge() {
  const router = useRouter();
  const [budgetError, setBudgetError] = useState<string | null>(null);

  useEffect(() => {
    const api = bridge();
    if (!api?.onDeepLink) return;
    const handle = (link: DesktopDeepLink) => {
      try {
        switch (link.kind) {
          case "today":
            if (typeof link.budgetMinutes === "number") {
              setBudgetError(null);
              void fetch("/api/learning/budget", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ budgetMinutes: link.budgetMinutes }),
              })
                .then(async (response) => {
                  if (!response.ok) {
                    const body = (await response.json().catch(() => ({}))) as {
                      error?: string;
                    };
                    throw new Error(
                      body.error ?? `Budget was not saved (${response.status})`,
                    );
                  }
                  router.push("/");
                  router.refresh();
                })
                .catch((err) => {
                  setBudgetError(
                    `今天的预算没有保存：${err instanceof Error ? err.message : String(err)}。原来的预算仍然有效。`,
                  );
                });
              return;
            }
            router.push("/");
            return;
          case "course":
            router.push(`/courses?course=${encodeURIComponent(link.courseId)}`);
            return;
          case "course-chapter":
            router.push(
              `/courses?course=${encodeURIComponent(link.courseId)}&chapter=${encodeURIComponent(link.chapterId)}`,
            );
            return;
          case "course-resume":
            void resolveResumeCourse(link.courseId).then((target) =>
              router.push(target),
            );
            return;
        }
      } catch {
        /* An unusable link leaves the learner where they were. */
      }
    };
    return api.onDeepLink(handle);
  }, [router]);

  return budgetError ? (
    <div
      role="alert"
      data-testid="deep-link-budget-error"
      className="fixed bottom-4 left-1/2 z-50 max-w-md -translate-x-1/2 rounded-card border border-danger-border bg-danger-subtle px-4 py-3 text-sm text-danger-fg shadow-[var(--shadow-popover)]"
    >
      {budgetError}
      <button
        type="button"
        className="ml-3 underline underline-offset-2"
        onClick={() => setBudgetError(null)}
      >
        关闭
      </button>
    </div>
  ) : null;
}
