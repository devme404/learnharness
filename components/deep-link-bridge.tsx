"use client";

import { useEffect, useState } from "react";
import { findResumableSession, findTodayContinueSession } from "@/src/core";
import { useRouter } from "next/navigation";
import { stashOpeningPrompt } from "./opening-prompt";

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
  | { kind: "continue" }
  | { kind: "course"; courseId: string }
  | { kind: "course-resume"; courseId: string }
  | { kind: "course-chapter"; courseId: string; chapterId: string }
  | { kind: "activity"; activityRef: string };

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

async function resolveContinueSession(): Promise<string | null> {
  try {
    const response = await fetch("/api/chats", { cache: "no-store" });
    if (!response.ok) return null;
    const data = (await response.json()) as {
      chats?: Array<{
        id: string;
        title?: string;
        completedAt?: string;
        updatedAt: string;
        pendingQuestion?: boolean;
        pendingProblem?: boolean;
        learningContext?: { courseId?: string; chapterId?: string };
      }>;
    };
    const candidate = findTodayContinueSession(data.chats ?? []);
    return candidate && typeof candidate.id === "string" && candidate.id
      ? candidate.id
      : null;
  } catch {
    return null;
  }
}

async function resolveActivityLink(
  activityRef: string,
  navigate: (href: string) => void,
  setNotice: (message: string | null) => void,
): Promise<void> {
  try {
    const response = await fetch("/api/queue/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ activityRef }),
    });
    const data = (await response.json().catch(() => ({}))) as {
      status?: string;
      chatId?: string;
      title?: string;
      openingPrompt?: string;
      message?: string;
    };
    if (
      (data.status === "started" || data.status === "resumed") &&
      typeof data.chatId === "string" &&
      /^[A-Za-z0-9_-]+$/.test(data.chatId)
    ) {
      stashOpeningPrompt(
        data.chatId,
        data.openingPrompt ?? data.title ?? "Learning session",
      );
      setNotice(null);
      navigate(`/chat/${data.chatId}`);
      return;
    }
    const message =
      typeof data.message === "string" && data.message.trim()
        ? data.message
        : "This learning activity cannot be started right now. Returned to today's active queue.";
    setNotice(message);
    if (data.status !== "unavailable") navigate("/");
  } catch {
    setNotice("This learning activity cannot be started right now. Returned to today's active queue.");
    navigate("/");
  }
}

export function DeepLinkBridge() {
  const router = useRouter();
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [activityNotice, setActivityNotice] = useState<string | null>(null);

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
                    `Today's budget was not saved: ${err instanceof Error ? err.message : String(err)}. Your previous budget remains active.`,
                  );
                });
              return;
            }
            router.push("/");
            return;
          case "continue":
            void resolveContinueSession().then((chatId) =>
              router.push(
                chatId ? `/chat/${encodeURIComponent(chatId)}` : "/",
              ),
            );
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
          case "activity":
            void resolveActivityLink(
              link.activityRef,
              (href) => router.push(href),
              setActivityNotice,
            );
            return;
        }
      } catch {
        /* An unusable link leaves the learner where they were. */
      }
    };
    return api.onDeepLink(handle);
  }, [router]);

  if (!budgetError && !activityNotice) return null;
  return (
    <div
      role="alert"
      data-testid={
        budgetError ? "deep-link-budget-error" : "deep-link-activity-notice"
      }
      className="fixed bottom-4 left-1/2 z-50 max-w-md -translate-x-1/2 rounded-card border border-danger-border bg-danger-subtle px-4 py-3 text-sm text-danger-fg shadow-[var(--shadow-popover)]"
    >
      {budgetError ?? activityNotice}
      <button
        type="button"
        className="ml-3 underline underline-offset-2"
        onClick={() => {
          setBudgetError(null);
          setActivityNotice(null);
        }}
      >
        Dismiss
      </button>
    </div>
  );
}
