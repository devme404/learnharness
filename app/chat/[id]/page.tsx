import { notFound } from "next/navigation";
import { Chat } from "@/components/chat";
import { buildPracticeReasoningCandidates } from "@/components/flashcards/candidate-source";
import type { CodeDefenseContext } from "@/components/workspace/code-defense-diff-pane";
import { slotsConfigured } from "@/src/core";
import {
	compactionInFlight,
	getChat,
	isTurnRunning,
	localProjectService,
	readSettingsRecord,
	resolveActiveChatScope,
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
	const chat = getChat(id);
	if (!chat) notFound();
	// The persistent setup CTA's seed (BYOK, owner 2026-09-22): slotsConfigured
	// over the settings record, server-read — the same gate home/new read. The
	// server's 503 stays the truth; this only decides whether the pill rides.
	const record = readSettingsRecord();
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

	return (
		<Chat
			key={chat.id}
			chatId={chat.id}
			title={chat.title}
			kind={chat.kind ?? "teach"}
			// Wave D: the record IS native agent history — the client view is
			// derived app-side (core/view.ts projectView; GET serves the same
			// native messages).
			initialMessages={chat.messages}
			initialError={turnFailure(chat.id)}
			initialConfigured={slotsConfigured(record?.models)}
			initialPrompt={prompt}
			// Session lifecycle (2026-12-12): the completion stamp + the session's
			// own settings ride the first paint (pace select, completed chrome).
			initialCompletedAt={chat.completedAt ?? null}
			initialSettings={chat.settings}
			// A teacher turn that outlived its client: the remounted view must
			// attach (busy shimmer + poll), never resurrect the stale record.
			initiallyInFlight={isTurnRunning(chat.id)}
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
