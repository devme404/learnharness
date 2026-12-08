import { GraphWorkspace } from "@/components/workspace/graph-workspace";
import { resolveSettings, slotsConfigured } from "@/src/core";
import { readSettingsRecord } from "@/src/server";

export const dynamic = "force-dynamic";

export default function GraphPage() {
	const record = readSettingsRecord();
	const rendering = resolveSettings(record ?? null).graph.rendering;
	const configured = slotsConfigured(record?.models);
	return <GraphWorkspace initialRendering={rendering} initialConfigured={configured} />;
}
