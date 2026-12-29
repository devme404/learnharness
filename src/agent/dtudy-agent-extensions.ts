import type { AgentEvent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { ANTIGRAVITY_PROVIDER } from "./antigravity/constants.ts";
import { providerEventNote } from "./provider-events.ts";
import { SEND_TO_USER_DELIVERY_RULE } from "./narration-guard.ts";
import { effectivePromptSegments, SAVED_SESSION_EVIDENCE_SEGMENT } from "./prompt-segments.ts";
import type { PromptSegmentInfo } from "../core/prompt-segments.ts";
import { applyToolGuidance, toolGuidanceEnabled } from "./tool-guidance.ts";
import {
	composeInstructionsWithRules,
	promptRulesEnabled,
	type PracticeGateContext,
	type PromptRuleManifest,
} from "./prompt-rules.ts";
import { measureRequestFootprint, type RequestFootprintContext } from "../core/request-footprint.ts";
import { estimateContextTokens } from "../core/compaction.ts";
import {
	createRequestObserver,
	type BeginObservation,
	type ObservationToken,
} from "./usage-observation.ts";
import {
	buildContextPrefix,
	contextPrefixEnabled,
	contextPrefixManifest,
	type ContextPrefixManifest,
	type ContextPrefixPart,
	type ContextPrefixResult,
} from "./context-prefix.ts";
import {
	assessToolOutputPressure,
	buildToolSchemaManifest,
	groupToolsStable,
	recycleToolOutputs,
	toolOutputRecyclingEnabled,
	toolSchemaGroupingEnabled,
	type ToolContextManifest,
	type ToolOutputRecycleManifest,
} from "./tool-context.ts";
import { isChapterProbeGoal, isStudyBlockGoal, isValidBudgetMinutes } from "../core/learning-activity.ts";
import { activeProblemOf, type LhMessage } from "../core/native-messages.ts";
import type { PluginAgentKind } from "../core/plugins.ts";
import type { PiEngine } from "./models.ts";
import { usageWasAdmitted } from "./subscription-request-cycle.ts";
import { createCodeDefenseTools, createFreeExploreTools, type SidecarToolContext } from "./tools.ts";
import type { PracticeGate, PracticeToolContext } from "./tools/practice.ts";
import type { AgentBuildOptions, AgentKind } from "./teacher-agent.ts";

export type SidecarAgentKind = "code_defense" | "free_explore";
export type { RequestFootprintContext } from "../core/request-footprint.ts";
export type { SidecarToolContext } from "./tools.ts";

export interface DtudyAgentBuildOptions {
	/** Optional live turn-level context note appended to the base composed system prompt. */
	dynamicContextNote?: string;
	/** Stable per-turn anchor for the env-gated shadow usage observation (LH_USAGE_OBSERVATION=1). */
	observationAnchor?: string;
	/** Existing compaction gate's system-prompt estimate (chars/4). */
	legacySystemPromptTokens?: number;
	/** Existing compaction gate's optional reasoning-aware model. */
	legacyEstimateModel?: PiEngine["model"];
	/** Phase 6 tool-context manifest sink. */
	onToolContextManifest?: (manifest: ToolContextManifest) => void;
	/** Phase 5 rule-ledger composition manifest sink. */
	onPromptRuleManifest?: (manifest: PromptRuleManifest) => void;
	/** Phase 8 stable-prefix manifest sink. */
	onContextPrefixManifest?: (manifest: ContextPrefixManifest) => void;
}

export interface DtudyPracticeAgentOptions {
	budgetMinutes?: number;
	promptGates?: PracticeGateContext;
}

export const DTUDY_CONVERSATION_PRELUDE = [
	"query_learner_anchors",
	"query_misconception_history",
	"promote_session_candidates",
] as const;

export const DTUDY_CONVERSATION_POSTLUDE = ["run_lab_probe"] as const;

const SIDECAR_BASE_SEGMENT_PATHS = new Set([
	"system-prompt.md",
	"shared/10-voice.md",
	"shared/15-accuracy.md",
	"shared/16-mental-model.md",
	"shared/30-learner-files.md",
	"shared/40-formatting.md",
]);

const CODE_DEFENSE_ROLE_INSTRUCTIONS =
	"# Code Defense (<= 5 min Oral Verification)\n\n" +
	"You are running a focused, zero-disk-write Code Defense session over a learner's local project snapshot.\n" +
	"- Focus on ONE selected hotspot symbol at a time: ask 1 primary question + at most 1 follow-up.\n" +
	"- Use counterfactual mutation, concurrency/timing interleaving traces, uncovered boundary inputs, or design-constraint defense.\n" +
	"- Never accept green tests or vague hand-waving as proof of understanding; require concrete invariant/input evidence.\n" +
	"- Never modify user files or push new review cards into Today Queue mid-session. At session end, use `promote_session_candidates` to propose 1–3 candidate concepts for explicit learner confirmation.";

const FREE_EXPLORE_ROLE_INSTRUCTIONS =
	"# Free Explore (Sidecar Sandbox)\n\n" +
	"You are running a sidecar Free Explore session decoupled from the Today Queue.\n" +
	"- Explore the learner's question deeply while keeping the persistent Today Queue isolated.\n" +
	"- You may inspect consolidated cross-course anchors (`query_learner_anchors`) and misconception history (`query_misconception_history`) read-only when graph context is available.\n" +
	"- Never push new review tasks into Today Queue mid-conversation. At session end, use `promote_session_candidates` to propose 1–3 candidate propositions for explicit learner confirmation.";

export function dtudyModelRole(kind: AgentKind): "prober" | "teacher" {
	return kind === "prober" ? "prober" : "teacher";
}

export function dtudyPluginAgent(kind: AgentKind): PluginAgentKind {
	return kind === "prober" || kind === "teacher" || kind === "practice" || kind === "free" ? kind : "teacher";
}

function guidanceContext(kind: AgentKind, registeredTools: readonly string[] | undefined) {
	if (!registeredTools || !toolGuidanceEnabled()) return undefined;
	return {
		agent: kind === "prober" ? ("prober" as const) : kind === "practice" ? ("practice" as const) : ("teacher" as const),
		tools: new Set(registeredTools),
	};
}

function effectiveSegmentText(segment: PromptSegmentInfo, guidance: ReturnType<typeof guidanceContext>): string {
	if (segment.enabled) return segment.overrideText!;
	return guidance ? applyToolGuidance(segment.path, segment.sourceText, guidance) : segment.sourceText;
}

export function dtudyComposeInstructions(
	kind: AgentKind,
	switches?: Record<string, boolean>,
	hasSessionMemory = false,
	registeredTools?: readonly string[],
): string | undefined {
	const isSidecar = kind === "code_defense" || kind === "free_explore";
	const guidance = guidanceContext(kind, registeredTools);
	if (!isSidecar && !guidance) return undefined;
	const composeOptions = { readDisabledOverrides: false };
	if (isSidecar) {
		const baseSegments = effectivePromptSegments("teacher", switches ?? {}, composeOptions).filter((s) =>
			SIDECAR_BASE_SEGMENT_PATHS.has(s.path),
		);
		const roleText =
			kind === "code_defense" ? CODE_DEFENSE_ROLE_INSTRUCTIONS : FREE_EXPLORE_ROLE_INSTRUCTIONS;
		return [
			...baseSegments.map((s) => effectiveSegmentText(s, guidance).trim()).filter(Boolean),
			roleText,
		].join("\n\n---\n\n");
	}
	const segments = effectivePromptSegments(kind as "prober" | "teacher" | "practice", switches ?? {}, composeOptions);
	return segments
		.filter((segment) => hasSessionMemory || segment.path !== SAVED_SESSION_EVIDENCE_SEGMENT)
		.map((segment) => effectiveSegmentText(segment, guidance))
		.map((t) => t.trim())
		.filter(Boolean)
		.join("\n\n---\n\n");
}

export interface DtudyPromptState {
	composedPrompt: string;
	dynamicNote: string | undefined;
	builtinPrompt: string;
}

export function dtudyPreparePrompt(
	kind: AgentKind,
	opts: AgentBuildOptions,
	hasSessionMemory: boolean,
	builtinToolNames: readonly string[],
	practiceGates: PracticeGateContext | undefined,
	compose: (
		kind: AgentKind,
		switches?: Record<string, boolean>,
		hasSessionMemory?: boolean,
		registeredTools?: readonly string[],
	) => string,
	bareComposed: string,
	narrationGuard: boolean,
): DtudyPromptState {
	let composedPrompt: string;
	if (promptRulesEnabled()) {
		const roleText =
			kind === "code_defense"
				? CODE_DEFENSE_ROLE_INSTRUCTIONS
				: kind === "free_explore"
					? FREE_EXPLORE_ROLE_INSTRUCTIONS
					: undefined;
		const result = composeInstructionsWithRules({
			agent: kind === "prober" ? "prober" : kind === "practice" ? "practice" : "teacher",
			switches: opts.promptSwitches,
			hasSessionMemory,
			registeredTools: builtinToolNames,
			...(practiceGates ? { practice: practiceGates } : {}),
			...(roleText
				? {
						segments: effectivePromptSegments("teacher", opts.promptSwitches ?? {}, {
							readDisabledOverrides: false,
						}).filter((segment) => SIDECAR_BASE_SEGMENT_PATHS.has(segment.path)),
					}
				: {}),
		});
		composedPrompt = roleText
			? [result.text, roleText].filter(Boolean).join("\n\n---\n\n")
			: result.text;
		try { opts.onPromptRuleManifest?.(result.manifest); } catch { /* observation only */ }
		if (opts.chatId) {
			providerEventNote(opts.chatId, kind, `prompt-rule-manifest ${JSON.stringify(result.manifest)}`);
		}
	} else {
		composedPrompt = toolGuidanceEnabled()
			? compose(kind, opts.promptSwitches, hasSessionMemory, builtinToolNames)
			: opts.promptSwitches || hasSessionMemory
				? compose(kind, opts.promptSwitches, hasSessionMemory)
				: bareComposed;
	}
	const dynamicNote = opts.dynamicContextNote?.trim();
	const promptWithDynamicNote = dynamicNote
		? `${composedPrompt}\n\n---\n\n${dynamicNote}`
		: composedPrompt;
	const builtinPrompt = narrationGuard ? `${promptWithDynamicNote}\n\n---\n\n${SEND_TO_USER_DELIVERY_RULE}` : promptWithDynamicNote;
	return { composedPrompt, dynamicNote, builtinPrompt };
}

/** Derive Practice capability gates from the real ctx/record/messages.
 * Unknown stays undefined so the rule ledger conservatively preserves rules. */
function practicePromptGates(
	ctx: PracticeToolContext,
	messages?: readonly AgentMessage[],
): PracticeGateContext {
	type PracticeRecord = {
		messages?: LhMessage[];
		learningContext?: { goal?: unknown; budgetMinutes?: unknown };
	};
	let record: PracticeRecord | null = null;
	try {
		record = ctx.chatStore.getChat(ctx.chatId) as PracticeRecord | null;
	} catch {
		record = null;
	}
	const gates: PracticeGateContext = {};
	const ctxBudgetValid = isValidBudgetMinutes(ctx.budgetMinutes);
	const recordBudget = record?.learningContext?.budgetMinutes;
	const recordBudgetValid = isValidBudgetMinutes(recordBudget);
	if (ctxBudgetValid || recordBudgetValid) {
		gates.timedBudget = true;
	} else if (
		record &&
		ctx.budgetMinutes === undefined &&
		recordBudget === undefined
	) {
		gates.timedBudget = false;
	}
	const goal = record?.learningContext?.goal;
	if (typeof goal === "string") {
		gates.chapterProbe = isChapterProbeGoal(goal);
		gates.groupedBlock = isStudyBlockGoal(goal);
	}
	const effectiveMessages = messages && messages.length > 0 ? messages : record?.messages;
	if (effectiveMessages) {
		const lh = effectiveMessages as unknown as LhMessage[];
		const active = activeProblemOf(lh) !== null;
		const hadPose = effectiveMessages.some((message) => {
			const entry = message as unknown as { role?: unknown; content?: unknown };
			if (entry.role !== "assistant" || !Array.isArray(entry.content)) return false;
			return entry.content.some((block) => {
				if (!block || typeof block !== "object") return false;
				const item = block as { type?: unknown; name?: unknown };
				return item.type === "toolCall" && item.name === "problem";
			});
		});
		gates.phase = active || hadPose ? "execution" : "planning";
	}
	return gates;
}

/** Strip record/private identifiers before writing Phase 6 manifest to debug logs. */
function toolContextManifestForLog(manifest: ToolContextManifest): Record<string, unknown> {
	if (!manifest.output) return manifest as unknown as Record<string, unknown>;
	return {
		...manifest,
		output: {
			...manifest.output,
			entries: manifest.output.entries.map((entry) => ({
				toolName: entry.toolName,
				reason: entry.reason,
				originalChars: entry.originalChars,
				sourceIndex: entry.recoveryHandle.sourceIndex,
				verification: entry.verification,
			})),
		},
	};
}

interface DtudyPluginContributions {
	instructions: readonly string[];
	tools: readonly AgentTool<any>[];
}

export interface DtudyAgentExtension {
	systemPrompt: string;
	tools: AgentTool<any>[];
	transformContext?: (messages: AgentMessage[]) => Promise<AgentMessage[]>;
	prepareRequest(request: { model: { provider: string; id: string }; context: RequestFootprintContext }): void;
	onUsage(original: ((usage: Usage) => void) | undefined): ((usage: Usage) => void) | undefined;
	onPromptDispatched(
		original: ((messages: readonly AgentMessage[], guarded: boolean, foregroundPrefix?: readonly AgentMessage[]) => void) | undefined,
	): ((messages: readonly AgentMessage[], guarded: boolean, foregroundPrefix?: readonly AgentMessage[]) => void) | undefined;
	subscribe(agent: { subscribe(listener: (event: AgentEvent) => void | Promise<void>): unknown }): void;
}

export function dtudyAgentExtension(
	kind: AgentKind,
	opts: AgentBuildOptions,
	engine: PiEngine,
	baselineSystemPrompt: string,
	builtinTools: readonly AgentTool<any>[],
	contributions: DtudyPluginContributions | undefined,
	questionLedger: { tools: readonly AgentTool<any>[] } | undefined,
	problemTools: readonly AgentTool<any>[],
	promptState: DtudyPromptState,
	narrationGuard: boolean,
): DtudyAgentExtension {
	const pluginInstructions = contributions?.instructions ?? [];
	const { composedPrompt, dynamicNote } = promptState;
	let systemPrompt = baselineSystemPrompt;
	let contextPrefix: ContextPrefixResult | undefined;
	const reportContextPrefix = (stage: "assembly" | "usage", usage?: unknown) => {
		if (!contextPrefix) return;
		try {
			const manifest = contextPrefixManifest(contextPrefix, { stage, usage });
			opts.onContextPrefixManifest?.(manifest);
			if (opts.chatId) {
				providerEventNote(opts.chatId, kind, `context-prefix-${stage} ${JSON.stringify(manifest)}`);
			}
		} catch { /* observation only */ }
	};
	if (contextPrefixEnabled()) {
		try {
			const parts: ContextPrefixPart[] = [];
			if (composedPrompt) parts.push({ kind: "rules", text: composedPrompt });
			if (dynamicNote) parts.push({ kind: "evidence", text: dynamicNote });
			if (narrationGuard) parts.push({ kind: "runtime", text: SEND_TO_USER_DELIVERY_RULE });
			for (const instruction of pluginInstructions) {
				if (instruction) parts.push({ kind: "plugin", text: instruction });
			}
			const result = buildContextPrefix({ provider: engine.model.provider, parts });
			if (result.text === baselineSystemPrompt) {
				contextPrefix = result;
				systemPrompt = result.text;
				reportContextPrefix("assembly");
			}
		} catch { /* keep the original system prompt */ }
	}

	let observer: ReturnType<typeof createRequestObserver>;
	try { observer = createRequestObserver(opts.observationAnchor); }
	catch { observer = undefined; }
	const nativeAcp = engine.model.provider === ANTIGRAVITY_PROVIDER;
	let pendingNonAcpObservation: ObservationToken | null = null;
	let pendingAcpObservation: BeginObservation | null = null;

	const rawTools = contributions
		? [...builtinTools, ...contributions.tools, ...(questionLedger?.tools ?? []), ...problemTools]
		: [...builtinTools];
	const schemaGrouped = toolSchemaGroupingEnabled();
	const finalTools = schemaGrouped ? groupToolsStable(rawTools) : rawTools;
	const schemaManifest = schemaGrouped ? buildToolSchemaManifest(finalTools) : null;
	const reportToolContextManifest = (output: ToolOutputRecycleManifest | null) => {
		const manifest: ToolContextManifest = { version: 1, schema: schemaManifest, output };
		try { opts.onToolContextManifest?.(manifest); } catch { /* observation only */ }
		if (opts.chatId) {
			providerEventNote(
				opts.chatId,
				kind,
				`tool-context-manifest ${JSON.stringify(toolContextManifestForLog(manifest))}`,
			);
		}
	};
	if (schemaManifest) reportToolContextManifest(null);
	const contributionToolNames = new Set<string>([
		...(contributions?.tools ?? []).map((tool) => tool.name),
		...(questionLedger?.tools ?? []).map((tool) => tool.name),
		...problemTools.map((tool) => tool.name),
	]);
	const rawToolCounts = new Map<string, number>();
	for (const tool of rawTools) rawToolCounts.set(tool.name, (rawToolCounts.get(tool.name) ?? 0) + 1);
	const recyclableToolNames = opts.tools !== undefined
		? []
		: ["read", "ls", "find", "grep"].filter((name) =>
			rawToolCounts.get(name) === 1 &&
			!contributionToolNames.has(name) &&
			builtinTools.some((tool) => tool.name === name));
	const transformContext = toolOutputRecyclingEnabled()
		? async (messages: AgentMessage[]): Promise<AgentMessage[]> => {
			try {
				const estimate = estimateContextTokens(messages, engine.model);
				const pressure = assessToolOutputPressure(engine.model, estimate.tokens);
				const result = recycleToolOutputs(messages, {
					pressure,
					provider: engine.model.provider,
					allowedToolNames: recyclableToolNames,
				});
				reportToolContextManifest(result.manifest);
				return result.messages;
			} catch {
				try {
					reportToolContextManifest({
						version: 1,
						status: "fallback",
						reason: "internal_error",
						pressure: "unknown",
						inputMessages: messages.length,
						outputMessages: messages.length,
						recycledCount: 0,
						originalChars: 0,
						projectedChars: 0,
						entries: [],
					});
				} catch { /* observation only */ }
				return messages;
			}
		}
		: undefined;

	return {
		systemPrompt,
		tools: finalTools,
		...(transformContext ? { transformContext } : {}),
		prepareRequest(request) {
			if (!observer) return;
			try {
				const live = request.context.messages.filter((message) => (message as { role?: string }).role !== "system");
				const legacy = estimateContextTokens(live, opts.legacyEstimateModel);
				const obsRole = kind === "free" ? "teacher" : kind;
				const observation: BeginObservation = {
					role: obsRole,
					model: `${request.model.provider}:${request.model.id}`,
					provider: request.model.provider,
					footprint: measureRequestFootprint(request.context, { role: obsRole }),
					legacyEstimateTokens: legacy.lastUsageIndex !== null
						? legacy.tokens
						: legacy.tokens + (opts.legacySystemPromptTokens ?? 0),
				};
				if (nativeAcp) {
					pendingAcpObservation = observation;
				} else {
					if (pendingNonAcpObservation) {
						try { observer.finish({ status: "no_response", usageAvailable: false }, pendingNonAcpObservation); }
						catch { /* shadow only */ }
						pendingNonAcpObservation = null;
					}
					pendingNonAcpObservation = observer.begin(observation);
				}
			} catch {
				if (nativeAcp) pendingAcpObservation = null;
				else pendingNonAcpObservation = null;
			}
		},
		onUsage(original) {
			return observer && !nativeAcp
				? (usage: Usage) => {
					try { observer.finish({ status: "acp", usage, usageAvailable: true }); }
					catch { /* shadow only */ }
					original?.(usage);
				}
				: original;
		},
		onPromptDispatched(original) {
			return observer && nativeAcp
				? (messages, guarded, foregroundPrefix) => {
					const observation = pendingAcpObservation;
					pendingAcpObservation = null;
					if (observation) {
						try { observer.begin(observation); }
						catch { /* shadow only */ }
					}
					original?.(messages, guarded, foregroundPrefix);
				}
				: original;
		},
		subscribe(agent) {
			if ((observer || contextPrefix) && !nativeAcp) {
				agent.subscribe((event: AgentEvent) => {
					if (event.type !== "message_end" || event.message.role !== "assistant") return;
					const message = event.message as AssistantMessage;
					const admitted = message.stopReason !== "aborted" && usageWasAdmitted(message.usage) && (!opts.requestCycle || opts.requestCycle.acceptsUsage(message));
					const observationToken = pendingNonAcpObservation;
					pendingNonAcpObservation = null;
					if (observer && observationToken) {
						try {
							const measured = admitted && "usage" in message && (message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse");
							observer.finish({
								status: message.stopReason ?? "unknown",
								usage: (message as { usage?: unknown }).usage,
								usageAvailable: measured,
								message: { stopReason: message.stopReason, content: message.content },
							}, observationToken);
						} catch { /* shadow only */ }
					}
					if (contextPrefix) {
						const measured = admitted && "usage" in message && (message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse");
						reportContextPrefix("usage", measured ? (message as { usage?: unknown }).usage : undefined);
					}
				});
			}
			if (observer) {
				agent.subscribe((event: AgentEvent) => {
					if (event.type !== "agent_end") return;
					try {
						if (nativeAcp) {
							pendingAcpObservation = null;
							observer.finishPending("acp_aggregate_usage");
						} else {
							pendingNonAcpObservation = null;
							observer.finishPending();
						}
					} catch { /* shadow only */ }
				});
			}
		},
	};
}

export function dtudyPracticeAgentOptions(
	ctx: PracticeToolContext,
	opts: AgentBuildOptions,
	gate: PracticeGate,
): { gate: PracticeGate; graphNodes: PracticeToolContext["graphNodes"] } & DtudyPracticeAgentOptions {
	return {
		gate,
		graphNodes: ctx.graphNodes,
		budgetMinutes: ctx.budgetMinutes,
		...(promptRulesEnabled() ? { promptGates: practicePromptGates(ctx, opts.messages) } : {}),
	};
}

export function dtudySidecarAgent<A>(
	kind: SidecarAgentKind,
	ctx: SidecarToolContext,
	opts: AgentBuildOptions,
	base: (kind: AgentKind, opts: AgentBuildOptions, tools: AgentTool<any, any>[]) => A,
): A {
	const tools = opts.tools ?? (kind === "code_defense" ? createCodeDefenseTools(ctx, opts.toolToggles) : createFreeExploreTools(ctx, opts.toolToggles));
	return base(kind, opts, Object.values(tools));
}
