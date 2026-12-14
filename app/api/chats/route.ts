import {
  chainsForSelection,
  formatChainLine,
  resolveTombstoneChain,
} from "@/src/core";
import { getGraph } from "@/src/server";
import { MaterialError, resolveMaterialSelection } from "@/src/server";
import { newGraphContextMessage, type GraphContextPick } from "@/src/core";
import {
  compactionInFlight,
  createChat,
  isTurnRunning,
  listChats,
  readSettingsRecord,
  stores,
  titleFromPrompt,
} from "@/src/server";
import { courseDisplayTitle } from "@/src/core";
import type { ChatKind, ChatListItem, LearningContext } from "@/src/core";

/** The session picker's list: record-derived summaries (phase, pending
 *  question) + live liveness — a running turn marks the session busy
 *  (contracts.ts ChatListItem; the store can't see liveness, the route is
 *  the merge point). Owner, minimal-color round: background jobs NO LONGER
 *  count — the sidebar's Background agents section is their channel now
 *  (a running spinner per row would double-signal them), so busy means
 *  exactly "a teach turn is in flight". */
export async function GET() {
  const chats: ChatListItem[] = listChats().map((c) => ({
    ...c,
    busy: isTurnRunning(c.id),
    compacting: compactionInFlight(c.id),
  }));
  return Response.json({ chats });
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as {
    title?: unknown;
    kind?: unknown;
    graphContext?: unknown;
    learningContext?: unknown;
  };
  const title = typeof body.title === "string" ? body.title : "";
  // Non-teach sessions (practice, code_defense, free_explore) mark the
  // record — routed to their dedicated agents from turn 1, no extraction.
  const ALLOWED_NON_TEACH_KINDS: ReadonlySet<ChatKind> = new Set([
    "practice",
    "code_defense",
    "free_explore",
  ]);
  const kind =
    typeof body.kind === "string" &&
    ALLOWED_NON_TEACH_KINDS.has(body.kind as ChatKind)
      ? (body.kind as ChatKind)
      : undefined;
  // The session's learning identity, validated BEFORE anything is created so an
  // invalid course or chapter never produces an empty chat.
  const curriculum = stores.curriculumStore.readState();
  let learningContext: LearningContext | undefined;
  const rawContext = body.learningContext;
  if (rawContext !== undefined && rawContext !== null) {
    if (typeof rawContext !== "object" || Array.isArray(rawContext)) {
      return Response.json(
        { error: "learningContext must be an object" },
        { status: 400 },
      );
    }
    const context = rawContext as {
      courseId?: unknown;
      chapterId?: unknown;
      material?: unknown;
    };
    const courseId =
      typeof context.courseId === "string" ? context.courseId.trim() : "";
    if (!courseId) {
      return Response.json(
        { error: "learningContext.courseId must be a non-empty string" },
        { status: 400 },
      );
    }
    const course = curriculum.courses.find((c) => c.courseId === courseId);
    if (!course) {
      return Response.json(
        { error: `Course not found: ${courseId}`, code: "course_not_found" },
        { status: 400 },
      );
    }
    let chapterId: string | undefined;
    if (context.chapterId !== undefined) {
      const requestedChapterId =
        typeof context.chapterId === "string" ? context.chapterId.trim() : "";
      if (!requestedChapterId) {
        return Response.json(
          {
            error:
              "learningContext.chapterId must be a non-empty string when present",
          },
          { status: 400 },
        );
      }
      const chapter = curriculum.chapters.find(
        (c) => c.chapterId === requestedChapterId,
      );
      if (!chapter || chapter.courseId !== course.courseId) {
        return Response.json(
          {
            error: `Chapter not found in ${course.courseId}: ${requestedChapterId}`,
            code: "chapter_not_found",
          },
          { status: 400 },
        );
      }
      chapterId = chapter.chapterId;
    }
    learningContext = {
      courseId: course.courseId,
      ...(chapterId ? { chapterId } : {}),
    };
    if (context.material !== undefined && context.material !== null) {
      if (
        typeof context.material !== "object" ||
        Array.isArray(context.material)
      ) {
        return Response.json(
          { error: "learningContext.material must be an object" },
          { status: 400 },
        );
      }
      const raw = context.material as Record<string, unknown>;
      const kind = raw.kind;
      const sourceId = raw.sourceId;
      const revision = raw.revision;
      const start = raw.start;
      const end = raw.end;
      const text = raw.text;
      if (
        typeof kind !== "string" ||
        !["course_file", "mineru", "insight", "local_file"].includes(kind) ||
        typeof sourceId !== "string" ||
        typeof revision !== "string" ||
        typeof start !== "number" ||
        typeof end !== "number" ||
        typeof text !== "string"
      ) {
        return Response.json(
          { error: "learningContext.material is invalid" },
          { status: 400 },
        );
      }
      try {
        learningContext.material = await resolveMaterialSelection(
          course.courseId,
          {
            kind: kind as "course_file" | "mineru" | "insight" | "local_file",
            sourceId,
            revision,
            start,
            end,
            text,
          },
        );
      } catch (err) {
        if (err instanceof MaterialError) {
          return Response.json(
            { error: err.message, code: err.code },
            { status: err.status },
          );
        }
        return Response.json(
          { error: "Could not verify the selected material" },
          { status: 500 },
        );
      }
    }
  }

  const chat = createChat(
    titleFromPrompt(title || "Untitled session"),
    kind,
    learningContext,
  );
  // PER-SESSION MODELS (owner, 2026-09-28): a session owns its model +
  // thinking level from birth — stamped verbatim from the STRONG slot,
  // the new-session default. From here the strong slot never reaches
  // this session again: in-session picks write the session's own record
  // (PUT /api/chats/:id/settings). No strong slot configured (fresh BYOK
  // boot) → no stamp; the turn gate's 503 models_not_configured envelope
  // refuses honestly until the setup flow fills the slot.
  const strong = readSettingsRecord()?.models?.strong;
  if (strong?.model) {
    stores.chatStore.saveSettings(chat.id, {
      model: { provider: strong.model.provider, id: strong.model.id },
      thinkingLevel: strong.thinkingLevel,
    });
  }
  // The session's map context (owner, 2026-10-04): the picked
  // propositions ride the CREATION — message[0] is a graph-context
  // marker (a separate custom message BEFORE the learner's first user
  // message), carrying the picks plus the reasoning chains among them.
  // The picks carry their own name/statement (what the learner saw at
  // pick time); the chains derive from the CURRENT graph snapshot.
  // SERVER-SIDE HYDRATION (owner, 2026-12-13): the client may send only a
  // title (statement === name). The canonical first-line graph view —
  // the SAME view the teacher and the queue read — supplies the real
  // statement, so graph-context never persists a title repeat.
  const canonicalGraph = getGraph(stores.graphStore);
  const canonicalById = new Map(canonicalGraph.nodes.map((n) => [n.id, n]));
  const tombstones = stores.graphStore.readTombstones();
  const rawPicks = (body.graphContext as { propositions?: unknown } | undefined)
    ?.propositions;
  const picks: GraphContextPick[] = Array.isArray(rawPicks)
    ? rawPicks
        .filter(
          (p): p is GraphContextPick =>
            typeof p === "object" &&
            p !== null &&
            typeof (p as GraphContextPick).id === "string" &&
            typeof (p as GraphContextPick).name === "string" &&
            typeof (p as GraphContextPick).statement === "string",
        )
        .slice(0, 64)
        .map((pick) => {
          const canonical = canonicalById.get(
            resolveTombstoneChain(pick.id, tombstones),
          );
          if (!canonical) return pick;
          const statement = pick.statement.trim();
          if (statement.length === 0 || statement === pick.name.trim()) {
            return {
              id: canonical.id,
              name: canonical.name,
              statement: canonical.statement,
            };
          }
          return { ...pick, id: canonical.id };
        })
    : [];
  // COURSES → STUDY (data-loop repair): a chapter-started session names its
  // chapter instead of pre-picked propositions. The server resolves the
  // chapter's graph-bound nodes into the SAME graph-context marker, so the
  // prober, teacher, recall summary and Finish settlement all see the real
  // target nodes. Unknown/empty chapters simply create a plain session.
  let learningSummary: Parameters<typeof newGraphContextMessage>[2];
  if (learningContext) {
    const course = curriculum.courses.find(
      (c) => c.courseId === learningContext.courseId,
    );
    const chapter = learningContext.chapterId
      ? curriculum.chapters.find(
          (c) => c.chapterId === learningContext.chapterId,
        )
      : undefined;
    learningSummary = {
      courseTitle: course ? courseDisplayTitle(course) : undefined,
      ...(course?.goal ? { courseGoal: course.goal } : {}),
      ...(chapter ? { chapterTitle: chapter.title } : {}),
      ...(chapter?.keyPoints?.length
        ? { chapterKeyPoints: chapter.keyPoints }
        : {}),
      ...(learningContext.material
        ? { material: learningContext.material }
        : {}),
    };
    if (chapter && picks.length === 0) {
      // Explicit nodes win; otherwise the chapter's own nodes seed the marker
      // with the existing canonical/tombstone de-duplication and 64 cap.
      const seen = new Set<string>();
      for (const rawId of chapter.nodeIds) {
        const nodeId = resolveTombstoneChain(rawId, tombstones);
        if (seen.has(nodeId)) continue;
        seen.add(nodeId);
        const node = canonicalById.get(nodeId);
        if (!node) continue;
        picks.push({ id: node.id, name: node.name, statement: node.statement });
        if (picks.length >= 64) break;
      }
    }
  }
  if (picks.length > 0 || learningSummary) {
    const pickedNodes = picks
      .map((pick) =>
        canonicalById.get(resolveTombstoneChain(pick.id, tombstones)),
      )
      .filter((node) => node !== undefined);
    const chainLines = chainsForSelection(
      pickedNodes,
      stores.graphStore.readChains(),
    ).map((c) => formatChainLine(c, Object.fromEntries(canonicalById)));
    stores.chatStore.saveMessages(chat.id, [
      newGraphContextMessage(picks, chainLines, learningSummary),
    ]);
  }
  return Response.json({ id: chat.id, title: chat.title });
}
