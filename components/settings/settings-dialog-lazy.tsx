"use client";
/**
 * Lazy-loaded settings section bodies. Keeps the SettingsDialog shell,
 * provider, and SSR tests synchronous while deferring the heavy section
 * modules until the dialog actually opens and renders a section.
 */

import type {
	AgentSettings,
	AppearanceSettings,
	CompactionSettings,
	DisclosureKind,
	GraphSettings,
	ModelsSettings,
	RecordsSettings,
	UserSettings,
} from "@/src/core";
import type { FrontendPlugin } from "@/components/plugin-manager";
import { SettingsSection } from "./controls.tsx";
import { UpdateSettings } from "./update-settings.tsx";
import { AgentSection } from "./agent-section.tsx";
import { KeysSection } from "./keys-section.tsx";
import { AppearanceSection, GraphSection, StartExpandedSwitches } from "./appearance-section.tsx";
import { KeyboardSection } from "./keyboard-section.tsx";
import { LocalEngineSection } from "./local-engine-section.tsx";
import { PluginsSection } from "./plugins-section.tsx";
import { PluginSettingsPage } from "./plugin-settings-page.tsx";

export interface SettingsSectionContentProps {
	selected: string;
	active: string;
	activePlugin: FrontendPlugin | undefined;
	activePluginId: string | null;
	record: UserSettings | null | undefined;
	fileAccessError: string | null;
	initialRow: string | null;
	onSelectPlugin: (pluginId: string) => void;
	onWrite: (
		section: "general" | "agent" | "models" | "appearance" | "graph" | "compaction" | "records",
		body: object,
		confirms?: (stored: UserSettings) => boolean,
	) => Promise<boolean>;
	onDeletePromptOverride: (
		path: string,
		remove: () => Promise<boolean>,
	) => Promise<"settings-busy" | "delete-failed" | "deleted">;
	onToggleDisclosure: (kind: DisclosureKind) => void;
}

export default function SettingsSectionContent({
	selected,
	active,
	activePlugin,
	activePluginId,
	record,
	fileAccessError,
	initialRow,
	onSelectPlugin,
	onWrite,
	onDeletePromptOverride,
	onToggleDisclosure,
}: SettingsSectionContentProps) {
	if (selected === "plugins" || selected === "core-plugins") {
		return (
			<PluginsSection
				origin={selected === "core-plugins" ? "core" : "community"}
				onOpenSettings={onSelectPlugin}
			/>
		);
	}
	if (selected === "engine") {
		return (
			<SettingsSection
				title="Local Engine"
				hint="Nightly consolidation schedule, local llama.cpp embeddings, and maintenance tasks"
				testid="section-engine"
			>
				<LocalEngineSection />
			</SettingsSection>
		);
	}
	if (activePlugin) {
		return (
			<PluginSettingsPage
				key={`${activePlugin.info.id}/${activePlugin.info.revision}`}
				plugin={activePlugin}
				records={record ? record.records ?? {} : undefined}
				onRecordsChange={(next: RecordsSettings) => onWrite("records", next)}
			/>
		);
	}
	if (activePluginId !== null) {
		return <p role="status" className="px-6 py-5 text-xs text-muted-foreground">Loading plugins…</p>;
	}
	if (record === undefined) {
		return (
			<p className="px-6 py-5 text-xs text-ink-tertiary">
				Loading settings…
			</p>
		);
	}
	if (record === null) {
		return (
			<p className="px-6 py-5 text-xs text-ink-tertiary">
				Settings could not be loaded — refresh to retry.
			</p>
		);
	}
	return (
		<div>
			{active === "general" && (
				<SettingsSection title="General" testid="section-general">
					<UpdateSettings
						autoUpdate={record.general?.autoUpdate ?? true}
						onAutoUpdateChange={(on) =>
							void onWrite("general", { ...record.general, autoUpdate: on })
						}
					/>
				</SettingsSection>
			)}
			{active === "keys" && (
				<SettingsSection title="Providers" testid="section-keys">
					<KeysSection initialRow={initialRow ?? undefined} />
				</SettingsSection>
			)}
			{active === "agent" && (
				<SettingsSection title="Agent" testid="section-agent">
					<AgentSection
						agent={record.agent}
						fileAccessError={fileAccessError}
						models={record.models}
						graph={record.graph}
						compaction={record.compaction}
						onModelsChange={(next: ModelsSettings) => void onWrite("models", next)}
						onSectionChange={(next: AgentSettings, confirms) =>
							onWrite("agent", next, confirms && ((stored) => confirms(stored.agent ?? {})))
						}
						onDeletePromptOverride={onDeletePromptOverride}
						onCompactionChange={(next: CompactionSettings) => onWrite("compaction", next)}
					/>
				</SettingsSection>
			)}
			{active === "appearance" && (
				<SettingsSection title="Appearance" testid="section-appearance">
					<AppearanceSection
						appearance={record.appearance}
						onSectionChange={(next: AppearanceSettings) => onWrite("appearance", next)}
					/>
					<StartExpandedSwitches onToggle={onToggleDisclosure} />
				</SettingsSection>
			)}
			{active === "graph" && (
				<SettingsSection title="Graph" testid="section-graph">
					<GraphSection
						graph={record.graph}
						onSectionChange={(next: GraphSettings) => onWrite("graph", next)}
					/>
				</SettingsSection>
			)}
			{active === "keyboard" && (
				<SettingsSection title="Keyboard" hint="Stored on this device" testid="section-keyboard">
					<KeyboardSection />
				</SettingsSection>
			)}
		</div>
	);
}
