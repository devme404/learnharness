import { createAppAgent } from "./app-agent.ts";
import { ANTIGRAVITY_PROVIDER } from "./antigravity/constants.ts";
import type { AcpFrontendOptions } from "./antigravity/acp-agent.ts";
import type { AgentEvent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { invalidInputResult, questionResult } from "./tool-execute.ts";
import { providerEventNote, providerEventObserver } from "./provider-events.ts";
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
import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type Model,
	type StreamFunction,
	type Usage,
} from "@earendil-works/pi-ai";
import { CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import { PATHS } from "../../config.ts";
import { APP_IDENTITY, piEngineFor, type PiEngine } from "./models.ts";
import { effectivePromptSegments, SAVED_SESSION_EVIDENCE_SEGMENT } from "./prompt-segments.ts";
import type { PromptSegmentInfo } from "../core/prompt-segments.ts";
import { applyToolGuidance, toolGuidanceEnabled } from "./tool-guidance.ts";
import {
	askUserQuestionTool,
	createCodeDefenseTools,
	createFreeExploreTools,
	createProberTools,
	createTeacherTools,
	type ProbeDoneContext,
	type ProberToolContext,
	type SidecarToolContext,
	type TeacherToolContext,
} from "./tools.ts";
import { practiceTools, createPracticeGate, type PracticeGate, type PracticeToolContext } from "./tools/practice.ts";
import { pluginProblemTools, isPluginProblemPoseAcknowledgment, type NativePluginProblemContribution } from "./plugin-problem-tools.ts";
import { healToolRecord, withArgumentHeal } from "./tools/heal.ts";
import { sendToUserApplies, sendToUserTool } from "./tools/send-to-user.ts";
import { createQuerySessionsTool } from "./tools/query-sessions.ts";
import { createGrepSessionsTool, GREP_SESSIONS_TOOL } from "./tools/grep-sessions.ts";
import type { SessionMemory } from "../core/session-evidence.ts";
import { makeNarrationGuard, narrationGuardApplies, SEND_TO_USER_DELIVERY_RULE } from "./narration-guard.ts";
import { createReadTool, readTool } from "./tools/read.ts";
import { quizInputObject, quizInputProblems } from "../core/question-core.ts";
import { QUERY_SESSIONS_TOOL, QUESTION_TOOLS, TOGGLEABLE_TOOLS, type EnabledTools } from "../core/pending.ts";
import type { PluginAgentKind, PluginToolContext } from "../core/plugins.ts";
import { activeProblemOf, toLlmMessages, nativeInputCause, PRACTICE_PROBLEM_TOOL, type LhMessage } from "../core/native-messages.ts";
import type { ChatGPTRequestCycle } from "./chatgpt-request-cycle.ts";
import { usageWasAdmitted } from "./subscription-request-cycle.ts";
import { PluginQuestionLedger, type NativePluginQuestionContribution } from "./plugin-question-tools.ts";
import { measureRequestFootprint, type RequestFootprintContext } from "../core/request-footprint.ts";
import { estimateContextTokens } from "../core/compaction.ts";
import { createRequestObserver, type BeginObservation, type ObservationToken } from "./usage-observation.ts";
import {
	buildContextPrefix,
	contextPrefixEnabled,
	contextPrefixManifest,
	type ContextPrefixManifest,
	type ContextPrefixPart,
	type ContextPrefixResult,
} from "./context-prefix.ts";
import {
	composeInstructionsWithRules,
	promptRulesEnabled,
	type PracticeGateContext,
	type PromptRuleManifest,
} from "./prompt-rules.ts";
import { isChapterProbeGoal, isStudyBlockGoal, isValidBudgetMinutes } from "../core/learning-activity.ts";

/**
 * The two teaching-side agents (the probe→teach split): the PROBER and the
 * TEACHER. Same transcript, different prompts and tool sets; the chat-handler
 * constructs ONE per request off the transcript's seam (probe_done = teacher)
 * — the STATELESS per-turn engine: the persisted record is the source of truth, the
 * agent is rebuilt from it every POST and discarded at turn end.
 *
 * Engines are injectable so tests can pass a scripted faux engine and drive
 * deterministic lessons (see tests/chat-flow.test.ts).
 *
 * System prompts are COMPOSED per agent: system-prompt.md (the shared base:
 * agent, voice, philosophy, accuracy) + every numeric-prefix fragment in
 * that agent's directory (src/agent/prompts/prober/ or
 * src/agent/prompts/teacher/), in sorted filename order, then the shared/
 * fragments as a trailing appendix (question tools, learner files,
 * formatting) — the 2026-09-27 reorder: the agent's job and method lead,
 * the mechanics trail. Joined with `---` separators.
 *
 * ONLY numeric-prefix files load — the loader enforces the convention, so
 * non-fragment documentation (README.md, …) can live in the directories
 * without ever leaking into the model's prompt.
 */

/** Which agent's prompt directory to compose. Practice (2026-10-04)
 *  composes ONLY its own directory — see prompt-segments.ts.
 *  Sidecar roles (`code_defense`, `free_explore`) reuse base + shared
 *  instructions with dedicated role appendices without altering prompt-segments.ts. */
export type AgentKind = "prober" | "teacher" | "practice" | "code_defense" | "free_explore";

/** Reserve conversation builtins even when role/mechanics/settings gates hide them.
 * New builtin names must join this catalog; actual turn tools are reserved too. */
export const CONVERSATION_TOOL_NAMES = Object.freeze([
	...QUESTION_TOOLS, ...TOGGLEABLE_TOOLS, QUERY_SESSIONS_TOOL, GREP_SESSIONS_TOOL, "probe_done", "read", "ls", "find", "grep",
	"plan_init", "list_sessions", "list_propositions",
	"query_learner_anchors", "query_misconception_history", "promote_session_candidates",
	"problem", "conclude", "run_lab_probe", sendToUserTool.name,
] as const);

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

// P2 (2026-09-19): segment discovery + override resolution live in ONE
// canonical place now — src/store/prompt-overrides.ts (listSourceSegments
// mirrors this loader's rules, shared/ included). The agent imports it for
// the static-file seam; the local fragment discovery helpers are retired.

/** Compose source/override segments in discovery order. Tool-gated doctrine
 * follows actual registration, including any override at that segment key.
 * Phase 2 source gating is opt-in via LH_CONTEXT_TOOL_GUIDANCE=1 and only
 * applies to source fragments (enabled overrides stay verbatim). */
export function composeInstructions(
	kind: AgentKind,
	switches?: Record<string, boolean>,
	hasSessionMemory = false,
	registeredTools?: readonly string[],
): string {
	const guidance = registeredTools && toolGuidanceEnabled()
		? {
				agent: kind === "prober" ? ("prober" as const) : kind === "practice" ? ("practice" as const) : ("teacher" as const),
				tools: new Set(registeredTools),
			}
		: undefined;
	const effectiveText = (segment: PromptSegmentInfo): string => {
		if (segment.enabled) return segment.overrideText!;
		return guidance ? applyToolGuidance(segment.path, segment.sourceText, guidance) : segment.sourceText;
	};
	const composeOptions = { readDisabledOverrides: false };
	if (kind === "code_defense" || kind === "free_explore") {
		const baseSegments = effectivePromptSegments("teacher", switches ?? {}, composeOptions).filter((s) =>
			SIDECAR_BASE_SEGMENT_PATHS.has(s.path),
		);
		const roleText =
			kind === "code_defense" ? CODE_DEFENSE_ROLE_INSTRUCTIONS : FREE_EXPLORE_ROLE_INSTRUCTIONS;
		return [
			...baseSegments.map((s) => effectiveText(s).trim()).filter(Boolean),
			roleText,
		].join("\n\n---\n\n");
	}
	const segments = effectivePromptSegments(kind, switches ?? {}, composeOptions);
	return segments
		.filter(segment => hasSessionMemory || segment.path !== SAVED_SESSION_EVIDENCE_SEGMENT)
		.map(effectiveText)
		.map((t) => t.trim())
		.filter(Boolean)
		.join("\n\n---\n\n");
}

// Cache bare source composition per kind lazily (keeping module import inert
// in builds). Live turns re-read override files; any agent with the session
// memory tools also composes the gated fragment.
const composedInstructions = new Map<AgentKind, string>();
function bareComposedInstructions(kind: AgentKind): string {
	const cached = composedInstructions.get(kind);
	if (cached !== undefined) return cached;
	const composed = composeInstructions(kind);
	composedInstructions.set(kind, composed);
	return composed;
}

// Money channel (wave 4): the chat-handler passes a per-turn collector;
// every model call's usage lands in the chat record's turns log
// (ChatStore.appendTurnUsage). The narrow param keeps the seam honest.
export type StepUsageCollector = (usage: Usage) => void;

/** Per-request construction options (the handler wires all of these). */
export interface AgentBuildOptions {
	/** Model + stream function — tests inject a scripted faux engine. */
	engine?: PiEngine;
	callPurpose?: { background: boolean };
	requestCycle?: ChatGPTRequestCycle;
	/** Native session cache authority remains with the server-owned record. */
	acpResume?: Pick<AcpFrontendOptions, "resume" | "invalidateResume" | "historyHandoff">;
	/** Tentative context is consumed only when the native prompt was sent. */
	onNativePromptDispatched?: (messages: readonly AgentMessage[]) => void;
	/** Offline ACP transport fixture, analogous to an injected Pi stream. */
	runAcp?: AcpFrontendOptions["runAcp"];
	/** The initial transcript, as pi messages (the record IS agent state). */
	messages?: AgentMessage[];
	/** Money channel: one call per model request. */
	onUsage?: StepUsageCollector;
	/** Append-only reference updates before each already-scheduled internal
	 * model call. Does not schedule an extra call or interrupt live output. */
	contextUpdates?: (messages: readonly AgentMessage[]) => AgentMessage[];
	/** Validate the actual selected context after prepared/queued messages
	 * join, before dispatch. Throws through the SDK's normal failed-response
	 * lifecycle, never through the conversion seam. */
	validateContext?: (messages: readonly AgentMessage[], context?: RequestFootprintContext) => void;
	/** Tests may pass a bare tool registry to drive deterministic flows.
	 *  An explicit registry is NEVER toggle-filtered — the caller owns it. */
	tools?: Record<string, AgentTool<any>>;
	/** Server-owned per-turn resolver. Additive only; explicit tools test overrides
	 * bypass contributions entirely. No conversation identity means no factory call. */
	pluginContributions?: (context: PluginToolContext, reservedToolNames: readonly string[]) => {
		instructions: readonly string[];
		tools: readonly AgentTool<any>[];
		questionTypes?: readonly NativePluginQuestionContribution[];
		problemTypes?: readonly NativePluginProblemContribution[];
	};
	/** Per-user tool settings from chat-handler. An explicit false hides
	 *  the affected builtin; the main-session memory tools share one switch. */
	toolToggles?: EnabledTools;
	/** Host read ports supplied together, only for main session turns. */
	sessionMemory?: SessionMemory;
	/** Per-segment system-prompt override SWITCHES (the settings record's
	 *  agent.prompts map, absent key = off — same keys the settings routes
	 *  and effectivePromptSegments use). Provided → the prompt composes
	 *  fresh per turn, honoring enabled overrides (switch on + file
	 *  exists); absent → the cached pure-source composition. */
	promptSwitches?: Record<string, boolean>;
	/** Optional live turn-level context note (e.g., DAG-CAT probe hint or
	 *  assessment allocator hint) appended to the base composed system prompt. */
	dynamicContextNote?: string;
	/** Native conversation identity: the existing persisted chat id, reused
	 * across reconstructed prober, teacher, and practice Agents.
	 * Debug: when set AND LH_PROVIDER_EVENTS=1, raw provider stream events
	 *  (pre-normalization) append to data/debug/provider-events/
	 *  <chatId>.jsonl via providerEventObserver — the GLM-truncation /
	 *  DeepSeek-id incident layer. Absent or env-off → no observer. */
	chatId?: string;
	/** Stable per-turn anchor for the env-gated shadow usage observation
	 *  (LH_USAGE_OBSERVATION=1). Never persisted or sent to the provider. */
	observationAnchor?: string;
	/** Existing compaction gate's system-prompt estimate (chars/4), recorded
	 *  beside the shadow footprint when observation is enabled. */
	legacySystemPromptTokens?: number;
	/** Existing compaction gate's optional reasoning-aware model. */
	legacyEstimateModel?: PiEngine["model"];
	/** Phase 6 tool-context manifest sink (schema groups + per-request output
	 * recycling decisions). Contains fixed enums/numbers and recovery handles,
	 * never learner content. Independent of the default-off env switches. */
	onToolContextManifest?: (manifest: ToolContextManifest) => void;
	/** Phase 5 rule-ledger composition manifest (only when LH_CONTEXT_RULES=1).
	 * Fixed enums/counts/ids only; never source prose or override text. */
	onPromptRuleManifest?: (manifest: PromptRuleManifest) => void;
	/** Phase 8 stable-prefix manifest (only when LH_CONTEXT_PREFIX=1).
	 * Fixed enums/counts/hash/usage only; never prompt text or identifiers. */
	onContextPrefixManifest?: (manifest: ContextPrefixManifest) => void;
}

/**
 * The turn's question-stop rule (Wave A
 * 2026-09-26, owner Option A): a question tool call (quiz /
 * ask_user_question) that RESOLVED — its synthetic "question posed" result
 * is not an error — ends the run: the learner's answer arrives as the next
 * POST. A call that FAILED authoring validation (error result) must NOT
 * stop the run — the model retries within the same turn, exactly the old
 * InvalidToolInputError semantics.
 *
 * Question results also carry terminate: true (tool-execute's
 * questionResult), so single-question batches stop natively at the pi
 * loop's own batch check; this finishTurn hook (0.87.1 rename of
 * shouldStopAfterTurn) is the
 * belt-and-suspenders HALF for the mixed batch (a question + other calls
 * in one message) that terminate-only semantics would let run on — the
 * learner cannot answer while a turn is in flight (per-chat 409), so a
 * cleanly-posed question MUST always end the turn. Practice's problem pose
 * has the same wait-for-the-learner contract, including mixed output/problem
 * batches; failed poses must still retry. Prober's `probe_done` has the same
 * clean-stop contract: once `probe_done` concludes cleanly (`!isError` and
 * `details.ok !== false`), the turn ends immediately so the queued handoff
 * steer wakes the teacher without a redundant closing turn. A batch with
 * only refused or errored `probe_done` calls can still retry; any matching
 * clean result has already concluded the probe. maxTurns is gone
 * (owner ruling 2026-09-25: no maximum-agent-turns net on the teaching
 * turn).
 */
function makeQuestionStopper(kind: AgentKind) {
	return (context: {
		message: { content: Array<{ type: string; id?: string; name?: string }> };
		toolResults: Array<{ toolCallId: string; isError?: boolean; details?: unknown }>;
	}): boolean => {
		const questionCalled = new Set<string>();
		const probeDoneCalled = new Set<string>();
		for (const c of context.message.content) {
			if (c.type !== "toolCall" || c.name === undefined || c.id === undefined) continue;
			if ((QUESTION_TOOLS as readonly string[]).includes(c.name) || (kind === "practice" && c.name === PRACTICE_PROBLEM_TOOL)) {
				questionCalled.add(c.id);
			} else if (kind === "prober" && c.name === "probe_done") {
				probeDoneCalled.add(c.id);
			}
		}
		if (questionCalled.size === 0 && probeDoneCalled.size === 0) return false;
		const resultsById = new Map(context.toolResults.map((result) => [result.toolCallId, result]));
		const allQuestionsClean = questionCalled.size > 0 && [...questionCalled].every((id) => {
			const result = resultsById.get(id);
			return result !== undefined && !result.isError;
		});
		const anyProbeDoneClean = [...probeDoneCalled].some((id) => {
			const result = resultsById.get(id);
			return result !== undefined && !result.isError && (result.details as { ok?: unknown } | null | undefined)?.ok !== false;
		});
		return allQuestionsClean || anyProbeDoneClean;
	};
}

function isEmptyLengthResponse(message: AssistantMessage): boolean {
	if (message.stopReason !== "length") return false;
	return !message.content.some(
		(block) =>
			block.type === "toolCall" ||
			(block.type === "text" && block.text.trim().length > 0),
	);
}

function emptyLengthErrorMessage(model: Model<Api>): string {
	// The engine's model metadata is not necessarily the limit used by the
	// provider for this call (custom endpoint pins can change mid-run).
	const customGuidance = model.provider === CUSTOM_PROVIDER.id
		? " Check the model's maximum output in Settings → Providers → Custom endpoint."
		: "";
	return `The model hit an output limit before this response produced a reply. Lower the thinking level if supported.${customGuidance} If Retry isn't available, send a new message to continue.`;
}

function normalizeEmptyLengthResponse(message: AssistantMessage, model: Model<Api>): AssistantMessage {
	if (!isEmptyLengthResponse(message)) return message;
	return {
		...message,
		stopReason: "error",
		errorMessage: emptyLengthErrorMessage(model),
	};
}

/**
 * Guard foreground turns against silent empty length-truncated responses
 * (issue #642): when a model spends its entire output budget on thinking
 * (or emits no visible text and no tool calls) and stops with `length`,
 * surface it as a retryable provider error instead of ending the turn
 * silently. Partial visible text and truncated tool calls pass through
 * untouched (pi-agent-core handles truncated tool calls via error results).
 */
function guardEmptyLengthStream(streamFn: StreamFunction): StreamFunction {
	return (model, context, options) => {
		const source = streamFn(model, context, options);
		const output = createAssistantMessageEventStream();
		void (async () => {
			let terminal = false;
			try {
				for await (const event of source) {
					if (event.type === "done") {
						terminal = true;
						const normalized = normalizeEmptyLengthResponse(event.message, model);
						output.push(
							normalized === event.message
								? event
								: { type: "error", reason: "error", error: normalized },
						);
					} else {
						if (event.type === "error") terminal = true;
						output.push(event);
					}
				}
				if (!terminal) {
					const final = await source.result();
					output.end(normalizeEmptyLengthResponse(final, model));
					return;
				}
			} catch (err) {
				if (!terminal) {
					const reason = options?.signal?.aborted ? "aborted" : "error";
					output.push({
						type: "error",
						reason,
						error: {
							role: "assistant",
							api: model.api,
							provider: model.provider,
							model: model.id,
							content: [],
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: reason,
							errorMessage: err instanceof Error ? err.message : String(err),
							timestamp: Date.now(),
						},
					});
				}
			} finally {
				output.end();
			}
		})();
		return output;
	};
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

function baseAgentOptions(kind: AgentKind, opts: AgentBuildOptions, tools: AgentTool<any, any>[], nodeExists?: (nodeId: string) => boolean,
	practice?: { gate: PracticeGate; graphNodes: PracticeToolContext["graphNodes"]; budgetMinutes?: number; promptGates?: PracticeGateContext }) {
	// Practice never reaches the role fallback (the handler ALWAYS injects
	// the session's conversation engine — practice rides the same
	// conversation-spec resolution as teaching); the cast keeps AgentKind
	// ("practice" is not a ModelRole) honest about that.
	const modelRole: "prober" | "teacher" = kind === "prober" ? "prober" : "teacher";
	const engine = opts.engine ?? piEngineFor(modelRole);
	const stopper = makeQuestionStopper(kind);
	const narrationGuard = narrationGuardApplies(kind, engine.model, opts.tools !== undefined);
	const narrationHooks = narrationGuard ? makeNarrationGuard() : undefined;
	// Bind native read and preserve the kind/model-aware Claude output gate
	// before resolving additive plugins. Explicit registries remain caller-owned.
	const memory = opts.tools === undefined && opts.chatId && opts.toolToggles?.[QUERY_SESSIONS_TOOL] !== false
		? opts.sessionMemory : undefined;
	const builtinTools = [
		...tools.map((tool) => tool.name === "read" && tool.execute === readTool.execute
			? { ...tool, execute: createReadTool(engine.model).execute as AgentTool<any>["execute"] }
			: tool),
		...(sendToUserApplies(kind, engine.model, opts.tools !== undefined)
			? [withArgumentHeal(sendToUserTool)]
			: []),
		...(memory ? [createQuerySessionsTool(memory.query), createGrepSessionsTool(memory.grep)] : []),
	];
	const builtinToolNames = builtinTools.map((tool) => tool.name);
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
			hasSessionMemory: !!memory,
			registeredTools: builtinToolNames,
			...(practice?.promptGates ? { practice: practice.promptGates } : {}),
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
			? composeInstructions(kind, opts.promptSwitches, !!memory, builtinToolNames)
			: opts.promptSwitches || memory
				? composeInstructions(kind, opts.promptSwitches, !!memory)
				: bareComposedInstructions(kind);
	}
	const dynamicNote = opts.dynamicContextNote?.trim();
	const promptWithDynamicNote = dynamicNote
		? `${composedPrompt}\n\n---\n\n${dynamicNote}`
		: composedPrompt;
	const builtinPrompt = narrationGuard ? `${promptWithDynamicNote}\n\n---\n\n${SEND_TO_USER_DELIVERY_RULE}` : promptWithDynamicNote;
	const pluginAgent: PluginAgentKind =
		kind === "prober" || kind === "teacher" || kind === "practice" ? kind : "teacher";
	const contributions = opts.tools === undefined && opts.chatId && opts.pluginContributions
		? opts.pluginContributions({ chatId: opts.chatId, agent: pluginAgent }, [...CONVERSATION_TOOL_NAMES, ...builtinTools.map(tool => tool.name)])
		: undefined;
	const questionLedger = contributions?.questionTypes?.length && opts.chatId
		? new PluginQuestionLedger(contributions.questionTypes, opts.chatId, nodeExists) : undefined;
	const problemTools = kind === "practice" && practice && opts.chatId
		? pluginProblemTools(contributions?.problemTypes ?? [], opts.chatId, practice.gate, practice.graphNodes, practice.budgetMinutes) : [];
	// Never replace the builtin prompt or tools, or mutate an already-running Agent.
	const pluginInstructions = contributions?.instructions ?? [];
	const baselineSystemPrompt = pluginInstructions.length
		? [builtinPrompt, ...pluginInstructions].join("\n\n---\n\n")
		: builtinPrompt;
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
			// Conservative: only adopt the layout when it is byte-identical to
			// the existing composed system prompt. Never rewrite prompt text.
			if (result.text === baselineSystemPrompt) {
				contextPrefix = result;
				systemPrompt = result.text;
				reportContextPrefix("assembly");
			}
		} catch { /* keep the original system prompt */ }
	}
	// Debug recorder (owner, 2026-10-04): raw provider events when
	// LH_PROVIDER_EVENTS=1 and the caller handed a chatId; undefined is
	// the normal no-observer path (tests, env-off).
	const providerEvents = opts.chatId ? providerEventObserver(opts.chatId, kind) : undefined;
	let observer: ReturnType<typeof createRequestObserver>;
	try { observer = createRequestObserver(opts.observationAnchor); }
	catch { observer = undefined; }
	const seenInputs = new Set((opts.messages ?? []).map((m) => (m as { id?: string }).id).filter(Boolean));
	const nativeAcp = engine.model.provider === ANTIGRAVITY_PROVIDER;
	let pendingNonAcpObservation: ObservationToken | null = null;
	let pendingAcpObservation: BeginObservation | null = null;
	// Phase 6 (default off): stable schema grouping changes ORDER only — every
	// tool object, description, constraint and example stays byte-identical.
	// Output recycling is a pure per-request view, never a state mutation.
	const rawTools = contributions
		? [...builtinTools, ...contributions.tools, ...(questionLedger?.tools ?? []), ...problemTools]
		: builtinTools;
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
	const agent = createAppAgent({
		identity: APP_IDENTITY,
		sessionId: opts.chatId,
		initialState: {
			systemPrompt,
			model: engine.model,
			thinkingLevel: engine.level,
			tools: finalTools,
			messages: opts.messages ?? [],
		},
		streamFn: guardEmptyLengthStream(engine.streamFn),
		...(transformContext ? { transformContext } : {}),
		...(providerEvents ? { onProviderStreamEvent: providerEvents } : {}),
		// Both policies share the SDK hook: preserve delivered-prose tracking
		// and exact plugin occurrence binding rather than overwriting either.
		...(questionLedger || narrationHooks ? {
			...narrationHooks,
			beforeToolCall: async (context: import("@earendil-works/pi-agent-core").BeforeToolCallContext) => {
				const guarded = await narrationHooks?.beforeToolCall?.(context);
				if (guarded?.block) return guarded;
				questionLedger?.validatedCall(context);
				return undefined;
			},
		} : {}),
		// 0.87.1: shouldStopAfterTurn → finishTurn. Same call point (after
		// tool results attach, before turn_end) and `{ action: "end" }` still
		// exits BEFORE the steering poll — the parked-marker stranding our
		// Wave C registerLiveAgent-before-runPiTurn design depends on.
		// undefined preserves normal scheduling (the old boolean false).
		finishTurn: (turn) => (turn.toolResults.some(result => questionLedger?.isAcknowledgment(result) || (kind === "practice" && isPluginProblemPoseAcknowledgment(result))) || stopper(turn) ? { action: "end" } : undefined),
		// Wave C (2026-09-26, owner correction same day): markers handed to a
		// live run drain from pi's STEERING queue — the lesson loop is one
		// continuous teach→quiz→teach run, so delivery must inject at turn
		// boundaries INSIDE the run, not wait for it to stop (follow-ups).
		// "all" joins every handed marker at one boundary, matching the idle
		// wake's carry-everything semantics (the default "one-at-a-time"
		// would spend one teacher turn per marker).
		steeringMode: "all",
		// Wave B (owner-approved 2026-09-26): the model-facing conversion is
		// THE app seam — markers flatten to their canonical user text
		// (HANDOFF_TEXT / steer text, all single-sourced),
		// UI-only markers (plan-block) drop, the app's id fields strip, and
		// an abort's dangling question call gets its INTERRUPTED result. It
		// must never throw (pi's convertToLlm contract).
		convertToLlm: toLlmMessages,
		...(opts.contextUpdates ? { prepareNextTurnWithContext: ({ context }: { context: { messages: AgentMessage[] } }) => {
			const messages = opts.contextUpdates!(context.messages);
			return messages.length ? { messages } : undefined;
		} } : {}),
		prepareRequest: (request) => {
			if (opts.callPurpose) {
				let learner = false, automatic = false;
				const messages = request.context.messages;
				for (const message of messages) {
					const id = (message as { id?: string }).id;
					const cause = nativeInputCause(message, messages.slice(0, messages.indexOf(message)));
					if (cause === "neutral") continue;
					if (id && seenInputs.has(id)) continue;
					if (id) seenInputs.add(id);
					if (cause === "learner" && id) learner = true;
					else automatic = true; // missing/unrecognized identity never grants foreground
				}
				if (automatic) opts.callPurpose.background = true;
				else if (learner) opts.callPurpose.background = false;
			}
			opts.requestCycle?.prepare(request);
			try { opts.validateContext?.(request.context.messages, request.context); }
			catch (error) {
				opts.requestCycle?.rejectLocalRequest();
				throw error;
			}
			if (observer) {
				try {
					const live = request.context.messages.filter((message) => (message as { role?: string }).role !== "system");
					const legacy = estimateContextTokens(live, opts.legacyEstimateModel);
					const observation: BeginObservation = {
						role: kind,
						model: `${request.model.provider}:${request.model.id}`,
						provider: request.model.provider,
						footprint: measureRequestFootprint(request.context, { role: kind }),
						legacyEstimateTokens: legacy.lastUsageIndex !== null
							? legacy.tokens
							: legacy.tokens + (opts.legacySystemPromptTokens ?? 0),
					};
					if (nativeAcp) {
						// ACP prepares steering turns before proving a prompt will be
						// dispatched; begin only from the actual dispatch callback.
						pendingAcpObservation = observation;
					} else {
						// Close any stale unpaired request explicitly instead of letting
						// a later response inherit its slot.
						if (pendingNonAcpObservation) {
							try { observer.finish({ status: "no_response", usageAvailable: false }, pendingNonAcpObservation); }
							catch { /* shadow only */ }
							pendingNonAcpObservation = null;
						}
						pendingNonAcpObservation = observer.begin(observation);
					}
				} catch {
					// Request estimation/observation failures must never interrupt
					// the real teaching request or its existing usage accounting.
					if (nativeAcp) pendingAcpObservation = null;
					else pendingNonAcpObservation = null;
				}
			}
		},
	}, {
		chatId: opts.chatId,
		// Native ACP reports aggregate usage through this callback. It is not a
		// per-window measurement, so the shadow observer never pairs it with a
		// pending request; the real onUsage path is passed through unchanged.
		onUsage: observer && !nativeAcp
			? (usage: Usage) => {
				try { observer.finish({ status: "acp", usage, usageAvailable: true }); }
				catch { /* shadow only */ }
				opts.onUsage?.(usage);
			}
			: opts.onUsage,
		runAcp: opts.runAcp,
		...opts.acpResume,
		// Main tutoring/practice turns must actually reply or call a LearnHarness
		// tool. Background and worker adapters have independent completion rules.
		requireVisibleReply: nativeAcp && !!opts.chatId,
		onPromptDispatched: observer && nativeAcp
			? (messages) => {
				const observation = pendingAcpObservation;
				pendingAcpObservation = null;
				if (observation) {
					try { observer.begin(observation); }
					catch { /* shadow only */ }
				}
				opts.onNativePromptDispatched?.(messages);
			}
			: opts.onNativePromptDispatched,
		...(questionLedger ? {
			annotatedQuestionToolNames: questionLedger.tools.map(tool => tool.name),
			attestAnnotatedQuestionAck: (assistant, call, result) => questionLedger.attestNativeAck(assistant, call, result),
		} : {}),
		normalizeAssistant: (message) => normalizeEmptyLengthResponse(message, engine.model),
	});
	questionLedger?.bind(agent);
	// ACP reports aggregate prompt usage after streamed tool-call snapshots
	// have settled; its dedicated callback, not each snapshot, owns billing.
	if ((opts.onUsage || observer || contextPrefix) && !nativeAcp) {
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
				} catch {
					// Shadow observation must never block onUsage below.
				}
			}
			if (contextPrefix) {
				const measured = admitted && "usage" in message && (message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse");
				reportContextPrefix("usage", measured ? (message as { usage?: unknown }).usage : undefined);
			}
			// A cancelled call is not a billed step (partial/estimated
			// usage on an aborted message is not money spent).
			if (opts.onUsage && admitted && "usage" in message) opts.onUsage(message.usage);
		});
	}
	if (observer) {
		agent.subscribe((event: AgentEvent) => {
			if (event.type !== "agent_end") return;
			try {
				if (nativeAcp) {
					// ACP prompt usage is aggregate and responses can be superseded
					// or arrive out of order. Never FIFO-pair it to a request window:
					// close each actually dispatched request as explicitly missing
					// and uncalibratable for window calibration.
					pendingAcpObservation = null;
					observer.finishPending("acp_aggregate_usage");
				} else {
					pendingNonAcpObservation = null;
					observer.finishPending();
				}
			} catch {
				// Shadow observation must never affect run settlement.
			}
		});
	}
	return agent;
}

/**
 * The PROBER (agent A): the quizzing tool (quiz, or explain under free
 * recall — no nodeId either way) + ask + probe_done, lean on
 * probing doctrine. Its whole job is bracketing the learner's edge and
 * concluding with the assessment (probe_done) — which also queues the
 * handoff wake (see tools/probe.ts) and is the transcript seam the
 * handler keys teacher construction on.
 */
export function createProberAgent(ctx: ProberToolContext, opts: AgentBuildOptions = {}) {
	return baseAgentOptions("prober", opts, Object.values(createProberTools(ctx, opts.toolToggles)));
}

/**
 * The TEACHER (agent B): enters at planning (the probe is already
 * concluded — its assessment is in the transcript), owns plan_init and the
 * full toolset (teach questions with validated nodeId, the map, research,
 * demos).
 */
export function createTeacherAgent(
	// Optional so tests can construct a bare mock-driven agent (no storage
	// wiring): without ctx the tools fall back to the validation-free
	// question set. The handler ALWAYS passes ctx (the composition root).
	ctx?: TeacherToolContext,
	opts: AgentBuildOptions = {},
) {
	const tools = opts.tools ?? (ctx ? createTeacherTools(ctx, opts.toolToggles) : bareQuestionTools());
	return baseAgentOptions("teacher", opts, Object.values(tools), ctx
		? nodeId => ctx.chatStore.getChat(ctx.chatId)?.tree?.nodes.some(node => node.id === nodeId) ?? false
		: undefined);
}

/** The bare teach question set (tests, bare agents): quiz with the shared
 *  authoring refinement (quizInputProblems, run in execute — returns an
 *  invalidInputResult isError result the model retries on, pi 1.0
 *  convention) but NO per-session nodeId check (no record to read),
 *  plus ask. */
export function bareQuestionTools(): Record<string, AgentTool<any>> {
	// A typed const (not an inline literal): the specific AgentTool typing
	// gives execute its precise Static input; heterogeneous records take
	// AgentTool<any>, whose loose Static would smudge it to unknown.
	const quiz: AgentTool<typeof quizInputObject> = {
		name: "quiz",
		label: "quiz",
		description: "Ask the learner a graded question.",
		parameters: quizInputObject,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = quizInputProblems(input);
			if (problems.length > 0) return invalidInputResult("quiz", problems);
			return questionResult();
		},
	};
	// healToolRecord (owner, 2026-10-09 — the whitehead generalization):
	// the bare quiz carried NO prepareArguments at all — not even the
	// options-unwrap; now it gets the full standard heal like every tool.
	return healToolRecord({
		quiz,
		ask_user_question: askUserQuestionTool,
	});
}

/**
 * The PRACTITIONER (practice sessions, owner design 2026-10-04): built
 * from turn 1 of a kind:"practice" session — no prober→teacher split,
 * no plan tools, no question tools. Its registry is problem + conclude
 * alongside file, image-display, research/PDF and gated graph-reader tools
 * (tools/practice.ts); the doctrine prompt (prompts/practice/) carries the
 * method. A successful problem pose ends
 * the run, natively for a problem-only batch and via the shared stop hook
 * for a mixed batch (including caller-injected legacy output tools).
 * Practice uses ordinary final prose, not the explicit output tool.
 */
export function createPracticeAgent(ctx: PracticeToolContext, opts: AgentBuildOptions = {}) {
	// Explicit test registries bypass all builtin construction and contributions.
	if (opts.tools !== undefined) return baseAgentOptions("practice", opts, Object.values(opts.tools));
	const gate = createPracticeGate(ctx);
	return baseAgentOptions("practice", opts, Object.values(practiceTools(ctx, gate)), undefined, {
		gate,
		graphNodes: ctx.graphNodes,
		budgetMinutes: ctx.budgetMinutes,
		...(promptRulesEnabled() ? { promptGates: practicePromptGates(ctx, opts.messages) } : {}),
	});
}

/**
 * Sidecar CODE DEFENSE agent (<= 5 min oral verification over local snapshots).
 * Bound to the `strong` model slot with read-only tools + `promote_session_candidates`.
 */
export function createCodeDefenseAgent(ctx: SidecarToolContext = {}, opts: AgentBuildOptions = {}) {
	const tools = opts.tools ?? createCodeDefenseTools(ctx, opts.toolToggles);
	return baseAgentOptions("code_defense", opts, Object.values(tools));
}

/**
 * Sidecar FREE EXPLORE agent (sandbox exploration isolated from Today Queue).
 * Bound to the `strong` model slot with read-only tools + `promote_session_candidates`.
 */
export function createFreeExploreAgent(ctx: SidecarToolContext = {}, opts: AgentBuildOptions = {}) {
	const tools = opts.tools ?? createFreeExploreTools(ctx, opts.toolToggles);
	return baseAgentOptions("free_explore", opts, Object.values(tools));
}

export type ProberAgent = ReturnType<typeof createProberAgent>;
export type TeacherAgent = ReturnType<typeof createTeacherAgent>;
export type PracticeAgent = ReturnType<typeof createPracticeAgent>;
export type CodeDefenseAgent = ReturnType<typeof createCodeDefenseAgent>;
export type FreeExploreAgent = ReturnType<typeof createFreeExploreAgent>;
export type TeachingAgent = ProberAgent | TeacherAgent | PracticeAgent | CodeDefenseAgent | FreeExploreAgent;

