import {
  chainsForSelection,
  formatChainLine,
  isPluginSessionKindId,
  newGraphContextMessage,
  prepareSessionCreation,
  resolveChatCreationSettings,
  resolveTombstoneChain,
} from "../core/index.ts";
import type { ChatKind, MaterialSelectionRef } from "../core/index.ts";
export interface ChatCreationResult {
  status: number;
  body: Record<string, unknown>;
}

import { getGraph } from "../core/graph.ts";
import { MaterialError, resolveMaterialSelection } from "./course-materials.ts";
import { createChat, titleFromPrompt } from "./chats.ts";
import { createBoundPluginSession } from "./session-kinds.ts";
import { stores } from "./stores.ts";
import { readSettings as readSettingsRecord } from "../store/settings.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function createChatFromBody(
  rawBody: unknown,
  options: { activityRef?: string } = {},
): Promise<ChatCreationResult> {
  const body = (isRecord(rawBody) ? rawBody : {}) as {
    title?: unknown;
    kind?: unknown;
    graphContext?: unknown;
    learningContext?: unknown;
  };
  const title = typeof body.title === "string" ? body.title : "";
  // Non-teach sessions (practice, code_defense, free_explore) mark the
  // record — routed to their dedicated agents from turn 1, no extraction.
  const ALLOWED_NON_TEACH_KINDS: ReadonlySet<string> = new Set([
    "practice",
    "code_defense",
    "free_explore",
  ]);
  const isPluginKind = typeof body.kind === "string" && isPluginSessionKindId(body.kind);
  const sessionUnavailable = (): ChatCreationResult => ({
    status: 400,
    body: { error: "Unknown or unavailable session kind", code: "session-kind-unavailable" },
  });
  if (
    body.kind !== undefined &&
    body.kind !== "teach" &&
    (typeof body.kind !== "string" || (!ALLOWED_NON_TEACH_KINDS.has(body.kind) && !isPluginKind))
  ) {
    return sessionUnavailable();
  }
  const kind =
    typeof body.kind === "string" &&
    (ALLOWED_NON_TEACH_KINDS.has(body.kind) || isPluginKind)
      ? (body.kind as ChatKind)
      : undefined;

  const curriculum = stores.curriculumStore.readCourses();
  const rawContext = body.learningContext;
  if (
    rawContext !== undefined &&
    rawContext !== null &&
    (!isRecord(rawContext))
  ) {
    return { status: 400, body: { error: "learningContext must be an object" } };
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
    return {
      status: 400,
      body: {
        error: "A material selection cannot be combined with explicit graph picks",
        code: "material_with_nodes",
      },
    };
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
        return {
          status: 400,
          body: { error: "learningContext.courseId must be a non-empty string" },
        };
      }
      const course = curriculum.courses.find((c) => c.courseId === courseId);
      if (!course) {
        return {
          status: 400,
          body: { error: `Course not found: ${courseId}`, code: "course_not_found" },
        };
      }
      if (chapterId !== undefined) {
        const chapter = curriculum.chapters.find(
          (ch) => ch.chapterId === chapterId && ch.courseId === courseId,
        );
        if (!chapter) {
          return {
            status: 400,
            body: {
              error: `Chapter not found in ${courseId}: ${chapterId}`,
              code: "chapter_not_found",
            },
          };
        }
      }
      if (!isRecord(context.material)) {
        return {
          status: 400,
          body: { error: "learningContext.material must be an object" },
        };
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
        return {
          status: 400,
          body: { error: "learningContext.material is invalid" },
        };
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
          return {
            status: err.status,
            body: { error: err.message, code: err.code },
          };
        }
        return {
          status: 500,
          body: { error: "Could not verify the selected material" },
        };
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
    return {
      status: prepared.status,
      body: { error: prepared.error, code: prepared.code },
    };
  }

  const chatTitle = titleFromPrompt(title || "Untitled session");
  let chat;
  if (isPluginKind && kind) {
    chat = await createBoundPluginSession(kind as `${string}:${string}`, (pluginKind, binding) =>
      stores.chatStore.createChat(chatTitle, pluginKind, prepared.learningContext, options.activityRef, binding),
    );
    if (!chat) return sessionUnavailable();
  } else {
    chat = createChat(
      chatTitle,
      kind,
      prepared.learningContext,
      options.activityRef,
    );
  }
  // PER-SESSION MODELS (owner, 2026-09-28; teacher/examiner split):
  // a session owns its model + thinking level from birth — teaching
  // chats stamp the optional teacher pin (fallback Strong) and native
  // practice stamps examiner (fallback Strong); sidecar kinds keep Strong.
  // From here the settings record never reaches this session again:
  // in-session picks write the session's own record (PUT
  // /api/chats/:id/settings). Nothing configured (fresh BYOK boot) → no
  // stamp; the turn gate's 503 models_not_configured envelope refuses
  // honestly until setup fills a model.
  const birthSettings = resolveChatCreationSettings(
    kind,
    readSettingsRecord(),
  );
  if (birthSettings) {
    stores.chatStore.saveSettings(chat.id, birthSettings);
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
  return { status: 200, body: { id: chat.id, title: chat.title } };
}
