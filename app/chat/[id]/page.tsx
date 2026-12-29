import { notFound } from "next/navigation";
import { ChatFromSeed } from "@/components/chat";
import { buildPracticeReasoningCandidates } from "@/components/flashcards/candidate-source";
import { serializeSessionSeed } from "@/components/session-seed";
import type { CodeDefenseContext } from "@/components/workspace/code-defense-diff-pane";
import { hasNoBoundRecord, isPluginRecordBoundPractice, slotsConfigured } from "@/src/core";
import {
	classifyChatSessionKind,
	compactionInFlight,
	firstComposerModel,
	getChat,
	isTurnRunning,
	localProjectService,
	projectChatClientMessages,
	projectNativePoseMessages,
	readDispatchJobStatuses,
	readSettingsRecord,
	resolveActiveChatScope,
	sessionKindHost,
	sessionKindUnavailableReason,
	sessionShape,
	stores,
	turnFailure,
} from "@/src/server";

export const dynamic = "force-dynamic";

export default async function ChatPage({
	params,
	searchParams,
}: {
	params: Promise<{ id: string }>;
	searchParams: Promise<{ prompt?: string }>;
}) {
	const [{ id }, { prompt }] = await Promise.all([params, searchParams]);
	const initial = getChat(id);
	if (!initial) notFound();
	const needsHost = initial.kind !== undefined && initial.kind !== "teach" && initial.kind !== "practice";
	const host = needsHost ? await sessionKindHost() : null;
	const chat = needsHost ? getChat(id) : initial;
	if (!chat) notFound();
	// The persistent setup CTA's seed (BYOK, owner 2026-09-22): slotsConfigured
	// over the settings record, server-read — the same gate home/new read. The
	// server's 503 stays the truth; this only decides whether the pill rides.
	const record = readSettingsRecord();
	// Plugin session kinds (stage B, P5): unavailable → the view opens read-only.
	const sessionKind = classifyChatSessionKind(chat, host);
	const scope = await resolveActiveChatScope(chat);

	// Never offer raw graph regimes as key-condition cards. Practice sessions
	// may surface grounded missed-reasoning seeds derived from saved feedback;
	// recommendations remain collapsed and completed-session-only in the host.
	const candidateSeeds =
		chat.kind === "practice"
			? buildPracticeReasoningCandidates(chat.messages, { sessionId: chat.id })
			: [];

	let codeDefenseContext: CodeDefenseContext | undefined;
	if (chat.kind === "code_defense") {
		try {
			const binding = localProjectService.getSessionBinding(chat.id);
			if (binding) {
				const snapshots = stores.localProjectStore.readSnapshots(binding.projectId);
				const snapshot =
					snapshots.find((s) => s.snapshotId === binding.snapshotId) ??
					snapshots[snapshots.length - 1];
				const projects = stores.localProjectStore.readRegistry();
				const projectName =
					projects.find((p) => p.projectId === binding.projectId)?.name ?? binding.projectId;
				if (snapshot) {
					codeDefenseContext = {
						projectName,
						branch: snapshot.branch,
						commitSha: snapshot.commitSha,
						questionMode: binding.questionMode,
						selectedSymbols: binding.symbolNames,
						diffSlices: snapshot.diffSlices.map((slice) => ({
							filePath: slice.filePath,
							diffText: slice.diffText,
							addedLines: slice.addedLines,
							removedLines: slice.removedLines,
						})),
						command: snapshot.command,
						stderrExcerpt: snapshot.stderrExcerpt,
					};
				}
			}
		} catch {
			// Best-effort hydration; chat remains usable even if local project state is unavailable.
		}
	}
	const inFlight = isTurnRunning(chat.id);
	const seedJson = serializeSessionSeed({
		// Same projection and JSON representation as GET /api/chats/[id].
		messages: projectChatClientMessages(chat, inFlight).messages,
		jobs: readDispatchJobStatuses(chat.id),
		modelDisplay: firstComposerModel(record?.models, chat.settings),
	});
	return (
		<ChatFromSeed
			key={chat.id}
			chatId={chat.id}
			title={chat.title}
			kind={chat.kind ?? "teach"}
			{...(sessionKind.status === "unavailable" ? { initialKindUnavailable: sessionKindUnavailableReason(sessionKind) } : {})}
			initialShape={sessionShape(sessionKind)}
			initialKindAppearance={sessionKind.status === "plugin" ? { label: sessionKind.definition.label, icon: sessionKind.definition.icon } : undefined}
			pluginRecordBoundPractice={isPluginRecordBoundPractice(chat)}
			hasRecord={chat.kind !== "practice" && !hasNoBoundRecord(chat)}
			seedJson={seedJson}
			initialError={turnFailure(chat.id)}
			initialConfigured={slotsConfigured(record?.models)}
			initialPrompt={prompt}
			// Session lifecycle (2026-12-12): the completion stamp + the session's
			// own settings ride the first paint (pace select, completed chrome).
			initialCompletedAt={chat.completedAt ?? null}
			initialSettings={chat.settings}
			// A teacher turn that outlived its client: the remounted view must
			// attach (busy shimmer + poll), never resurrect the stale record.
			initiallyInFlight={inFlight}
			initiallyCompacting={compactionInFlight(chat.id)}
			codeDefenseContext={codeDefenseContext}
			learningContext={chat.learningContext}
			activityRef={chat.activityRef}
			keyConditions={candidateSeeds.length > 0 ? candidateSeeds : undefined}
			scopeLabel={scope.label}
			scopeRestricted={scope.status === "restricted"}
			scopeRestrictedReason={scope.restrictedReason}
		/>
	);
}
