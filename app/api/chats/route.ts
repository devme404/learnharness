import {
  chainsForSelection,
  formatChainLine,
  newGraphContextMessage,
  prepareSessionCreation,
  resolveTombstoneChain,
} from "@/src/core";
import { getGraph } from "@/src/server";
import { MaterialError, resolveMaterialSelection } from "@/src/server";
import {
  compactionInFlight,
  createChat,
  isTurnRunning,
  listChats,
  readSettingsRecord,
  stores,
  titleFromPrompt,
} from "@/src/server";
import type { ChatKind, ChatListItem, MaterialSelectionRef } from "@/src/core";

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

  const curriculum = stores.curriculumStore.readCourses();
  const rawContext = body.learningContext;
  if (
    rawContext !== undefined &&
    rawContext !== null &&
    (!isRecord(rawContext))
  ) {
    return Response.json(
      { error: "learningContext must be an object" },
      { status: 400 },
    );
  }
  const context = isRecord(rawContext) ? rawContext : undefined;
  const rawPropositions =
    isRecord(body.graphContext) && body.graphContext.propositions !== undefined
      ? body.graphContext.propositions
      : undefined;

  // Material + explicit graph picks are mutually exclusive: never silently
  // merge two created scopes.
  if (
    context?.material !== undefined &&
    context.material !== null &&
    Array.isArray(rawPropositions) &&
    rawPropositions.length > 0
  ) {
    return Response.json(
      {
        error: "A material selection cannot be combined with explicit graph picks",
        code: "material_with_nodes",
      },
      { status: 400 },
    );
  }

  let learningContext: Parameters<typeof prepareSessionCreation>[0]["learningContext"];
  if (context) {
    const courseId =
      typeof context.courseId === "string" ? context.courseId.trim() : "";
    const chapterId =
      context.chapterId === undefined
        ? undefined
        : typeof context.chapterId === "string"
          ? context.chapterId.trim()
          : "";
    if (context.material !== undefined && context.material !== null) {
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
      if (chapterId !== undefined) {
        const chapter = curriculum.chapters.find(
          (ch) => ch.chapterId === chapterId && ch.courseId === courseId,
        );
        if (!chapter) {
          return Response.json(
            {
              error: `Chapter not found in ${courseId}: ${chapterId}`,
              code: "chapter_not_found",
            },
            { status: 400 },
          );
        }
      }
      if (!isRecord(context.material)) {
        return Response.json(
          { error: "learningContext.material must be an object" },
          { status: 400 },
        );
      }
      const raw = context.material;
      const materialKind = raw.kind;
      const sourceId = raw.sourceId;
      const revision = raw.revision;
      const start = raw.start;
      const end = raw.end;
      const text = raw.text;
      const page = raw.page;
      if (
        typeof materialKind !== "string" ||
        !["course_file", "mineru", "insight", "local_file"].includes(
          materialKind,
        ) ||
        typeof sourceId !== "string" ||
        typeof revision !== "string" ||
        typeof start !== "number" ||
        typeof end !== "number" ||
        typeof text !== "string" ||
        (page !== undefined && typeof page !== "number")
      ) {
        return Response.json(
          { error: "learningContext.material is invalid" },
          { status: 400 },
        );
      }
      try {
        const snapshot = await resolveMaterialSelection(courseId, {
          kind: materialKind as MaterialSelectionRef["kind"],
          sourceId,
          revision,
          start,
          end,
          text,
          ...(typeof page === "number" ? { page } : {}),
        });
        learningContext = {
          ...context,
          ...(chapterId !== undefined ? { chapterId } : {}),
          material: snapshot,
        };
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
    } else {
      learningContext = context as NonNullable<typeof learningContext>;
    }
  }

  const graph = getGraph(stores.graphStore);
  const prepared = prepareSessionCreation({
    title,
    kind,
    ...(learningContext
      ? { learningContext: learningContext as never }
      : {}),
    graphContext: isRecord(body.graphContext)
      ? {
          propositions: body.graphContext.propositions,
          chains: body.graphContext.chains,
        }
      : undefined,
    graph: { nodes: graph.nodes, chains: graph.chains },
    curriculum,
    tombstones: stores.graphStore.readTombstones(),
  });
  if (!prepared.ok) {
    return Response.json(
      { error: prepared.error, code: prepared.code },
      { status: prepared.status },
    );
  }

  const chat = createChat(
    titleFromPrompt(title || "Untitled session"),
    kind,
    prepared.learningContext,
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
  // The session's map context: canonical nodes only (client names and
  // statements are never trusted), chains derived server-side among the
  // confirmed set. Material/chapter/course context may carry zero picks.
  const canonicalById = new Map(graph.nodes.map((n) => [n.id, n]));
  const tombstones = stores.graphStore.readTombstones();
  const pickedNodes = prepared.picks
    .map((pick) => canonicalById.get(resolveTombstoneChain(pick.id, tombstones)))
    .filter((node): node is NonNullable<typeof node> => node !== undefined);
  const chainLines =
    pickedNodes.length > 0
      ? chainsForSelection(pickedNodes, graph.chains).map((c) =>
          formatChainLine(c, Object.fromEntries(canonicalById)),
        )
      : [];
  if (
    prepared.picks.length > 0 ||
    prepared.learningSummary ||
    prepared.learningContext
  ) {
    stores.chatStore.saveMessages(chat.id, [
      newGraphContextMessage(prepared.picks, chainLines, prepared.learningSummary),
    ]);
  }
  return Response.json({ id: chat.id, title: chat.title });
}
