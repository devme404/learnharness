import React, { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";

const noopConnect = (): NotifySource => ({ onEvent() {}, onOpen() {}, close() {} });

/** Thin standalone renders share the same interaction and server-event context as AppShell. */
export function renderWithInteractionLayers(node: ReactNode) {
	return renderToStaticMarkup(
		<ServerEventsProvider connect={noopConnect}>
			<InteractionLayersProvider>{node}</InteractionLayersProvider>
		</ServerEventsProvider>,
	);
}
