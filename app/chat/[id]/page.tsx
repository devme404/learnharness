import { notFound } from "next/navigation";
import { Chat } from "@/components/chat";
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

	// Only explicitly bound targets may suggest conditions. Do not expose the
	// entire graph in a course-level, restricted or material-only session.
	const targets = new Set(scope.status === "active" ? scope.targetNodes.map(node => node.id) : []);
	const keyConditions = targets.size ? stores.graphStore.readScopedNodes()
		.filter(node => targets.has(node.id))
		.flatMap(node => {
			const conditions = node.regime.filter(term => term.trim() && !/^(standard|general|unknown|default)$/i.test(term));
			if (!conditions.length) return [];
			return [{ nodeId: node.id, label: node.name, condition: conditions.map(term => term.replaceAll("_", " ")).join(", ") }];
		}) : [];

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
			keyConditions={keyConditions}
			scopeLabel={scope.label}
			scopeRestricted={scope.status === "restricted"}
			scopeRestrictedReason={scope.restrictedReason}
		/>
	);
}
