/**
 * SSR pins for the undo-skip notice: a skipped standard practice problem
 * hides the active dock and offers Undo (including after reload); the undo
 * retraction makes the problem visible/active again; a later input closes it.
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
import {
	newProblemDismissalUndoneMarker,
	newProblemDismissedMarker,
	newUserMessage,
	type LhMessage,
} from "../src/core/native-messages.ts";

function pose(): LhMessage[] {
	return [
		{
			id: "pose",
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call-p",
					name: "problem",
					arguments: {
						statement: "Show that the sum is even.",
						mode: "recall",
						modelSolution: "Pair the terms.",
					},
				},
			],
			api: "faux",
			provider: "fixture",
			model: "fixture",
			stopReason: "toolUse",
			timestamp: 1,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
		{
			id: "ack",
			role: "toolResult",
			toolCallId: "call-p",
			toolName: "problem",
			content: [{ type: "text", text: "Problem posed." }],
			details: null,
			isError: false,
			timestamp: 2,
		},
	];
}

function renderChat(messages: LhMessage[]) {
	const router = {
		bfcacheId: "fixture",
		back() {},
		forward() {},
		refresh() {},
		hmrRefresh() {},
		push() {},
		replace() {},
		async prefetch() {},
	};
	return renderToString(
		<AppRouterContext.Provider value={router}>
			<PathnameContext.Provider value="/chat/chat_undo_render">
				<ServerEventsProvider>
					<PluginsProvider>
						<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
							<SidebarProvider>
								<ActivityProvider>
									<InteractionLayersProvider>
										<SettingsDialogProvider>
											<Chat
												chatId="chat_undo_render"
												title="Practice undo"
												kind="practice"
												initialMessages={messages}
												initialConfigured={false}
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

describe("undo-skip UI visibility", () => {
	it("after skip (including reload): dock hidden, undo notice + Undo button visible", () => {
		const html = renderChat([...pose(), newProblemDismissedMarker("call-p")]);
		assert.ok(html.includes('data-testid="problem-skip-undo"'), "undo notice renders");
		assert.match(html, /Problem skipped\./);
		assert.ok(html.includes('data-testid="problem-skip-undo-btn"'), "Undo button renders");
		assert.match(html, />Undo</);
		assert.equal(html.includes('data-testid="practice-dock"'), false, "active problem dock is hidden after skip");
	});

	it("after undo retraction: the problem dock is visible again and the notice is gone", () => {
		const html = renderChat([
			...pose(),
			newProblemDismissedMarker("call-p"),
			newProblemDismissalUndoneMarker("call-p"),
		]);
		assert.ok(html.includes('data-testid="practice-dock"'), "restored problem is active/visible");
		assert.equal(html.includes('data-testid="problem-skip-undo"'), false, "undo notice closes after retraction");
	});

	it("after the next input: skip without undo shows no undo notice", () => {
		const html = renderChat([
			...pose(),
			newProblemDismissedMarker("call-p"),
			newUserMessage("something else"),
		]);
		assert.equal(html.includes('data-testid="problem-skip-undo"'), false);
		assert.equal(html.includes('data-testid="practice-dock"'), false);
	});
});
