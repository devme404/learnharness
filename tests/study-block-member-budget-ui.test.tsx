/**
 * Practice stopwatch budget for native queued mixed-review groups: the active
 * member's exact minute budget reaches the timer through Chat's activityRef.
 */
import React from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToString } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { Chat } from "../components/chat.tsx";
import { ActivityProvider } from "../components/activity-dock.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { PluginsProvider } from "../components/plugins.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { AppearanceProvider } from "../components/settings/appearance.tsx";
import { SettingsDialogProvider } from "../components/settings/settings-dialog.tsx";
import { SidebarProvider } from "../components/sidebar.tsx";
import { DEFAULT_THEME } from "../src/core/themes.ts";
import { groupStudyBlocks } from "../src/core/study-blocks.ts";
import { queueItemActivityRef } from "../src/core/learning-activity.ts";
import { PRACTICE_PROBLEM_TOOL, type LhMessage } from "../src/core/native-messages.ts";
import type { QueueItem } from "../src/core/scheduler/daily-queue.ts";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";

const STAMPS = {
	api: "faux",
	provider: "test",
	model: "test-model",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
} as const;

function queueItem(overrides: Partial<QueueItem> & Pick<QueueItem, "itemId" | "actionKind">): QueueItem {
	return {
		nodeId: overrides.nodeId ?? "n1",
		title: overrides.title ?? "Node",
		courseId: "course_group",
		chapterId: "ch_group",
		phase: "interleave_practice",
		estimatedMinutes: 6,
		expectedReadinessGain: 0.1,
		priorityScore: 0.02,
		retrievability: 0.8,
		milestoneIds: [],
		reasons: ["test"],
		...overrides,
	};
}

function mixedReviewRef(): string {
	const grouped = groupStudyBlocks([
		queueItem({ itemId: "q:review_recall:n1", nodeId: "n1", actionKind: "review_recall", estimatedMinutes: 6 }),
		queueItem({ itemId: "q:practice_interleave:n2", nodeId: "n2", actionKind: "practice_interleave", estimatedMinutes: 8 }),
	]);
	assert.equal(grouped.length, 1);
	return queueItemActivityRef("2030-03-05", grouped[0]!);
}

function pose(callId: string, target: string): LhMessage[] {
	return [
		{
			id: `m_${callId}`,
			role: "assistant",
			content: [{ type: "toolCall", id: callId, name: PRACTICE_PROBLEM_TOOL, arguments: {
				statement: "A focused problem?",
				mode: "recall",
				target: [target],
				modelSolution: "Short committed solution.",
			} }],
			timestamp: 1,
			stopReason: "toolUse",
			...STAMPS,
		} as LhMessage & AssistantMessage,
		{
			id: `r_${callId}`,
			role: "toolResult",
			toolCallId: callId,
			toolName: PRACTICE_PROBLEM_TOOL,
			content: [{ type: "text", text: "ok" }],
			details: null,
			isError: false,
			timestamp: 2,
		} as LhMessage & ToolResultMessage,
	];
}

function renderChat(messages: LhMessage[], activityRef?: string): string {
	const router = { bfcacheId: "fixture", back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push() {}, replace() {}, async prefetch() {} };
	return renderToString(
		<AppRouterContext.Provider value={router}>
			<PathnameContext.Provider value="/chat/chat_group_budget">
				<ServerEventsProvider>
					<PluginsProvider>
						<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
							<SidebarProvider>
								<ActivityProvider>
									<InteractionLayersProvider>
										<SettingsDialogProvider>
											<Chat
												chatId="chat_group_budget"
												title="Grouped mixed review"
												kind="practice"
												initialMessages={messages}
												initialConfigured={false}
												activityRef={activityRef}
												learningContext={{ courseId: "course_group", goal: "grouped", budgetMinutes: 8 }}
											/>
										</SettingsDialogProvider>
									</InteractionLayersProvider>
								</ActivityProvider>
							</SidebarProvider>
						</AppearanceProvider>
					</PluginsProvider>
				</ServerEventsProvider>
			</PathnameContext.Provider>
		</AppRouterContext.Provider>,
	);
}

describe("Chat practice stopwatch member budget", () => {
	it("renders the active first member's 6-minute budget for a mixed-review group", () => {
		const html = renderChat(pose("call_p1", "n1"), mixedReviewRef()).replace(/<!-- -->/g, "");
		assert.match(html, /data-testid="practice-timer"/);
		assert.match(html, /\/\s*06:00/);
		assert.doesNotMatch(html, /\/\s*08:00/);
	});

	it("advances to 8 minutes for the second active member and keeps the fallback without a ref", () => {
		const afterSkip = [...pose("call_p1", "n1"), {
			id: "dismiss_p1",
			role: "custom",
			customType: "problem-dismissed",
			content: "",
			display: true,
			details: { problemCallId: "call_p1" },
			timestamp: 3,
		} as LhMessage, ...pose("call_p2", "n2")];
		const grouped = renderChat(afterSkip, mixedReviewRef()).replace(/<!-- -->/g, "");
		assert.match(grouped, /\/\s*08:00/);
		assert.doesNotMatch(grouped, /\/\s*06:00/);

		const fallback = renderChat(pose("call_p1", "n1")).replace(/<!-- -->/g, "");
		assert.match(fallback, /\/\s*08:00/, "unknown/absent ref keeps the persisted group max");
	});
});
