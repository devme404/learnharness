import type { GradedQuizOutcome, LhMessage, QuestionAnswerData } from "@/src/core";
import {
  PRACTICE_CONCLUDE_TOOL,
  PRACTICE_PROBLEM_TOOL,
  readPluginProblemSnapshot,
  readPluginProblemSubmission,
} from "@/src/core";
import type {
  FlashcardCandidateSource,
  FlashcardKeyConditionInput,
} from "./types";

function hashText(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function shortName(question: string): string {
  return question.replace(/\s+/g, " ").trim().slice(0, 80);
}

function nonEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const GENERIC_QUESTION = /^(?:what|why|how|which|true or false|yes or no|answer|explain|define|choose)\s*[?.!]*$/i;
const PLACEHOLDER_QUESTION = /^(?:\(no question text\)|question unavailable|n\/a|none|todo|tbd|q(?:uestion)?\s*\d+[.)]?|[-?.!\s]+)$/i;
const GENERIC_REGIME_TEMPLATE = /^when does (?:this condition|.+?) apply\?$/i;
const RAW_REGIME_WORD = /^(?:standard|general|unknown|default|finite|static|dynamic)$/i;
const RAW_REGIME_TOKEN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
const OPTION_REFERENCE = /(?:which of the following|of the following|of these|among these|select all|choose (?:the )?(?:correct|best)|shown below|下列|以下)/i;
const CONTEXT_DEPENDENT_QUESTION = /(?:上述|上题|上一题|题干|如图|见图|图中|下图|上图|上式|该式|前文|如上|\b(?:above|previous|preceding|figure|diagram)\b|as shown|shown (?:above|earlier|previously))/i;

function isRawRegimeText(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (RAW_REGIME_WORD.test(trimmed) || RAW_REGIME_TOKEN.test(trimmed)) return true;
  const parts = trimmed.split(/[\s,，;；/|]+/).filter(Boolean);
  return parts.length > 1 && parts.every((part) => RAW_REGIME_WORD.test(part) || RAW_REGIME_TOKEN.test(part));
}

/** A recommendation question must stand on its own — no placeholders, bare
 * prompts, or empty filler. Actual source wording is preserved. */
export function isSelfContainedQuestion(value: string): boolean {
  const question = value.trim();
  if (!question || PLACEHOLDER_QUESTION.test(question) || GENERIC_QUESTION.test(question)) return false;
  const meaningful = question.replace(/[\s\p{P}\p{S}]/gu, "");
  return meaningful.length >= 4;
}

function selfContainedMissedQuestion(
  questionText: string,
  answer: QuestionAnswerData | undefined,
): string | null {
  let question = questionText.trim();
  if (!isSelfContainedQuestion(question)) return null;
  if (CONTEXT_DEPENDENT_QUESTION.test(question) || /原题/.test(question)) return null;
  if (isRawRegimeText(question)) return null;
  if (OPTION_REFERENCE.test(question)) {
    if (answer?.kind !== "quiz" || !answer.options?.length) return null;
    const options = [...answer.options]
      .sort((a, b) => a.index - b.index)
      .map((option) => option.label.trim())
      .filter(Boolean);
    if (options.length < 2) return null;
    question = `${question}\n\n选项：\n${options.map((label) => `- ${label}`).join("\n")}`;
  }
  return question;
}

function correctOptionLabels(answer: QuestionAnswerData | undefined): string[] {
  if (!answer || answer.kind !== "quiz") return [];
  const correct = new Set(answer.correctIndices ?? []);
  return [...(answer.options ?? [])]
    .filter((option) => correct.has(option.index))
    .sort((a, b) => a.index - b.index)
    .map((option) => option.label.trim())
    .filter(Boolean);
}

function savedExplanation(answer: QuestionAnswerData | undefined): string {
  if (!answer || answer.kind !== "quiz") return "";
  return typeof answer.explanation === "string" ? answer.explanation.trim() : "";
}

/** Build the answer preview for a missed graded quiz question from the saved
 * answer record: correct option labels lead; the saved explanation follows
 * when present. Never copies an incorrect submission into the answer key. */
export function missedQuestionAnswerPreview(
  answer: QuestionAnswerData | undefined,
): string {
  const labels = correctOptionLabels(answer);
  const explanation = savedExplanation(answer);
  const parts: string[] = [];
  if (labels.length > 0) parts.push(`**正确答案：** ${labels.join("；")}`);
  if (explanation) parts.push(`**解析：** ${explanation}`);
  return parts.join("\n\n");
}

/** Actual missed check → recommend only when the saved question is
 * self-contained and the record carries both the correct option(s) and the
 * saved explanation. */
export function buildMissedQuestionCandidate(
  outcome: GradedQuizOutcome,
  answer?: QuestionAnswerData,
  extras: { sessionId?: string; nodeId?: string; deckName?: string } = {},
): FlashcardCandidateSource | null {
  if (!answer || answer.kind !== "quiz" || answer.dismissed === true) return null;
  if (outcome.correct) return null;
  const question = selfContainedMissedQuestion(outcome.questionText, answer);
  if (!question) return null;
  const labels = correctOptionLabels(answer);
  const explanation = savedExplanation(answer);
  if (labels.length === 0 || explanation.replace(/\s+/g, "").length < 4) return null;
  if (isRawRegimeText(explanation) || labels.some((label) => isRawRegimeText(label))) return null;
  const key =
    outcome.key.trim() ||
    `question:${hashText(`${question}|${outcome.answeredAt ?? ""}`)}`;
  return {
    kind: "missed_question",
    origin: "missed_check",
    sourceKey: `missed_question:${extras.sessionId ? `${extras.sessionId}:` : ""}${key}`,
    question,
    answer: missedQuestionAnswerPreview(answer),
    name: shortName(question) || "错题复习",
    questionKey: outcome.key,
    ...(extras.sessionId ? { sessionId: extras.sessionId } : {}),
    ...(extras.nodeId ? { nodeId: extras.nodeId } : {}),
    ...(extras.deckName ? { deckName: extras.deckName } : {}),
    ...(outcome.confidence !== null && outcome.confidence !== undefined
      ? { confidence: outcome.confidence }
      : {}),
    ...(outcome.dontKnow ? { dontKnow: true } : {}),
  };
}

/** Real key conditions only: an explicit pedagogical question and a concrete
 * condition/answer are required. Generic English regime templates and raw
 * regime tags are never offered. */
export function buildKeyConditionCandidate(
  input: FlashcardKeyConditionInput,
): FlashcardCandidateSource | null {
  const question = nonEmpty(input.question);
  const answer = nonEmpty(input.answer ?? input.condition);
  if (!question || !answer) return null;
  if (GENERIC_REGIME_TEMPLATE.test(question)) return null;
  if (!isSelfContainedQuestion(question)) return null;
  if (CONTEXT_DEPENDENT_QUESTION.test(question) || /原题/.test(question)) return null;
  if (isRawRegimeText(answer) || isRawRegimeText(question)) return null;
  const label = nonEmpty(input.label ?? input.name);
  const sourceKey =
    nonEmpty(input.sourceKey ?? input.key) ||
    `key_condition:${hashText(`${question}|${answer}|${input.nodeId ?? ""}`)}`;
  return {
    kind: "key_condition",
    origin: "key_condition",
    sourceKey,
    question,
    answer,
    name: nonEmpty(input.name) || label || shortName(question) || "关键条件",
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    deckName: nonEmpty(input.deckName) || "关键条件",
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
  };
}

/** Convert a server/page seed into a source candidate. Practice-reasoning
 * seeds arrive as explicit missed-question payloads; ordinary key-condition
 * seeds need a real question. */
export function buildCandidateFromSeed(
  seed: FlashcardKeyConditionInput,
): FlashcardCandidateSource | null {
  if (seed.kind === "missed_question" || seed.origin === "missed_practice") {
    const question = nonEmpty(seed.question);
    const answer = nonEmpty(seed.answer);
    if (!question || !answer || !isSelfContainedQuestion(question)) return null;
    if (CONTEXT_DEPENDENT_QUESTION.test(question)) return null;
    if (isRawRegimeText(question) || isRawRegimeText(answer)) return null;
    const sourceKey =
      nonEmpty(seed.sourceKey ?? seed.key) ||
      `missed_question:${hashText(`${question}|${answer}|${seed.nodeId ?? ""}`)}`;
    return {
      kind: "missed_question",
      origin: seed.origin ?? "missed_check",
      sourceKey,
      question,
      answer,
      name: nonEmpty(seed.name) || nonEmpty(seed.label) || shortName(question) || "错题复习",
      ...(seed.nodeId ? { nodeId: seed.nodeId } : {}),
      ...(seed.deckName ? { deckName: seed.deckName } : {}),
      ...(seed.sessionId ? { sessionId: seed.sessionId } : {}),
    };
  }
  return buildKeyConditionCandidate(seed);
}

interface ActivePractice {
  callId: string;
  statement: string;
  modelSolution: string;
  targets: string[];
  pluginProblemId?: string;
  works: string[];
}

function cleanResultForCall(
  messages: readonly LhMessage[],
  assistantIndex: number,
  callId: string,
  toolName: string,
) {
  for (let index = assistantIndex + 1; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "assistant" || message.role === "user") break;
    if (
      message.role === "toolResult" &&
      message.toolCallId === callId &&
      message.toolName === toolName
    ) {
      return message.isError ? null : message;
    }
  }
  return null;
}

const MAX_REVIEW_QUESTION_CHARS = 140;
const MAX_REVIEW_ANSWER_CHARS = 240;
const HAN_CHARACTER = /\p{Script=Han}/u;
const MATH_OR_SYMBOL = /[=<>^_\\√∫∑π±×÷≈≤≥∞→⇒∈∀∃]/u;
const UNSTANDALONE_REFERENCE = /(?:which of the following|of the following|of these|among these|select all|choose (?:the )?(?:correct|best)|shown below|as shown|above|previous|figure|diagram|下列|以下|上述|上题|上一题|原题|如图|见图|图中|下图|上图|题干|选项)/i;
const CARD_BOILERPLATE = /(?:请回顾|回顾这|当时的思路|你当时的思路|原思路|关键一步是什么|遗漏或出错的关键一步|请给出正确的推理|参考解答|你的作答|学生作答|完整解答|标准答案)/;
const GENERIC_CONCEPTUAL_QUESTION = /^(?:(?:请)?(?:指出|说明|解释|分析|回答|写出|给出|回顾)?\s*(?:这(?:道|个)?题|该题|此题|本题)?\s*(?:的)?\s*(?:错误|问题|关键一步|思路|答案|做法|错在哪里|错在何处|做错了什么|为什么错)\s*(?:是什么|在哪里|呢)?[?？。.!！\s]*|(?:what(?:'s| is) (?:wrong|the error)|where did (?:it|you) go wrong|how do you solve (?:this|it)|what is the answer)\s*[?.!]*)$/i;
const GENERIC_CORRECTIVE_ANSWER = /^(?:答案|解答|参考答案|注意|复习|略|无|对|错|正确|错误)[：:\s。.!！]*$/;
const MULTI_PART_CARD = /(?:(?:^|\s)\(\s*[1-9]\s*\)|(?:^|\s)（\s*[1-9一二三四五六七八九]\s*）|[①②③④⑤⑥⑦⑧⑨⑩]|(?:^|\s)[1-9][.)、．]\s|(?:并|且|同时)(?:说明|求|计算|证明|判断|解释|给出|写出|列出|分析|比较)|\b(?:and|then)\s+(?:explain|find|compute|show|prove|state|describe)\b|(?:[;；]\s*)(?:求|计算|证明|说明|判断|解释|写出|给出|find|compute|show|prove|explain))/i;

function characterCount(value: string): number {
  return [...value].length;
}

function hasChineseAnswerBody(value: string): boolean {
  if (HAN_CHARACTER.test(value)) return true;
  if (!MATH_OR_SYMBOL.test(value)) return false;
  return !/[A-Za-z]{4,}/.test(value.replace(/\\[A-Za-z]+/g, ""));
}

function isMultiPartCardText(value: string): boolean {
  return MULTI_PART_CARD.test(value) || (value.match(/[?？]/g)?.length ?? 0) > 1;
}

function isStandaloneConceptualQuestion(value: string): boolean {
  const question = value.trim();
  if (!isSelfContainedQuestion(question)) return false;
  if (question.split(/\r?\n/).filter((line) => line.trim()).length > 2) return false;
  if (UNSTANDALONE_REFERENCE.test(question)) return false;
  if (CARD_BOILERPLATE.test(question)) return false;
  if (GENERIC_CONCEPTUAL_QUESTION.test(question)) return false;
  return !isMultiPartCardText(question);
}

function isAcceptableReviewAnswer(value: string): boolean {
  const answer = value.trim();
  if (!answer || characterCount(answer) > MAX_REVIEW_ANSWER_CHARS) return false;
  return !CARD_BOILERPLATE.test(answer) && !GENERIC_CORRECTIVE_ANSWER.test(answer);
}

function isCompactCorrectiveAnswer(value: string): boolean {
  if (!isAcceptableReviewAnswer(value)) return false;
  const answer = value.trim();
  const lines = answer.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 2) return false;
  const sentences = answer.split(/[。.!！?？]+/).map((sentence) => sentence.trim()).filter(Boolean);
  return sentences.length <= 3;
}

function compactForWorkCheck(value: string): string {
  return value.replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();
}

/** Reject cards that quote substantial stretches of the learner's own work. */
function containsVerbatimStudentWork(text: string, works: readonly string[]): boolean {
  const card = compactForWorkCheck(text);
  if (!card) return false;
  for (const work of works) {
    const normalized = compactForWorkCheck(work);
    if (normalized.length < 6) continue;
    const wholeThreshold = HAN_CHARACTER.test(work) ? 6 : 12;
    if (normalized.length >= wholeThreshold && card.includes(normalized)) return true;
    if (normalized.length >= 12) {
      for (let index = 0; index + 12 <= normalized.length; index++) {
        if (card.includes(normalized.slice(index, index + 12))) return true;
      }
    }
  }
  return false;
}

function validReviewCard(
  value: unknown,
  works: readonly string[],
): { question: string; answer: string } | null {
  const record = asRecord(value);
  if (!record) return null;
  const question = nonEmpty(record.question);
  const answer = nonEmpty(record.answer);
  if (!question || !answer) return null;
  if (characterCount(question) > MAX_REVIEW_QUESTION_CHARS) return null;
  if (characterCount(answer) > MAX_REVIEW_ANSWER_CHARS) return null;
  if (!HAN_CHARACTER.test(question) || !hasChineseAnswerBody(answer)) return null;
  if (!isStandaloneConceptualQuestion(question)) return null;
  if (!isAcceptableReviewAnswer(answer)) return null;
  if (containsVerbatimStudentWork(question, works) || containsVerbatimStudentWork(answer, works)) {
    return null;
  }
  return { question, answer };
}

function practiceReasoningQuestion(statement: string): string {
  return statement.trim();
}

function practiceReasoningAnswer(verdict: string): string {
  return verdict.trim();
}

function legacyPracticeCard(
  statement: string,
  verdict: string,
  works: readonly string[],
): { question: string; answer: string } | null {
  const question = practiceReasoningQuestion(statement);
  const answer = practiceReasoningAnswer(verdict);
  if (!question || characterCount(question) > MAX_REVIEW_QUESTION_CHARS) return null;
  if (!isStandaloneConceptualQuestion(question)) return null;
  if (!isCompactCorrectiveAnswer(answer)) return null;
  if (containsVerbatimStudentWork(question, works) || containsVerbatimStudentWork(answer, works)) {
    return null;
  }
  return { question, answer };
}

/** Extract grounded practice-reasoning recommendations from saved session
 * messages. Requires an actual missed conclusion (hinted / moved on /
 * surrendered), the learner's recorded reasoning, and saved feedback. */
export function buildPracticeReasoningCandidates(
  messages: readonly LhMessage[],
  extras: { sessionId?: string } = {},
): FlashcardKeyConditionInput[] {
  const candidates: FlashcardKeyConditionInput[] = [];
  let active: ActivePractice | undefined;

  for (let mi = 0; mi < messages.length; mi++) {
    const message = messages[mi]!;
    if (message.role === "custom") {
      const details = asRecord(message.details);
      if (message.customType === "practice-thinking") {
        const text = nonEmpty(details?.text);
        const problemCallId = nonEmpty(details?.problemCallId);
        if (active && text && (!problemCallId || problemCallId === active.callId)) {
          active.works.push(text);
        }
      } else if (message.customType === "plugin-problem-submission" && active) {
        const saved = readPluginProblemSubmission(message.details);
        if (
          saved?.thinking.trim() &&
          saved.problemId === active.pluginProblemId
        ) {
          active.works.push(saved.thinking.trim());
        }
      } else if (message.customType === "problem-dismissed") {
        active = undefined;
      }
      continue;
    }
    if (message.role !== "assistant") continue;

    for (const block of message.content) {
      if (block.type !== "toolCall") continue;
      const callId = nonEmpty(block.id);
      const toolName = nonEmpty(block.name);
      if (!callId || !toolName) continue;
      const result = cleanResultForCall(messages, mi, callId, toolName);
      if (!result) continue;
      const args = asRecord(block.arguments);

      if (toolName === PRACTICE_PROBLEM_TOOL) {
        const statement = nonEmpty(args?.statement);
        if (!statement) continue;
        const targets = Array.isArray(args?.target)
          ? args.target.filter((target): target is string => typeof target === "string" && target.trim().length > 0)
          : [];
        active = {
          callId,
          statement,
          modelSolution: nonEmpty(args?.modelSolution),
          targets,
          works: [],
        };
        continue;
      }

      if (toolName === PRACTICE_CONCLUDE_TOOL) {
        const outcome = nonEmpty(args?.outcome);
        const verdict = nonEmpty(args?.verdict);
        if (!active || outcome === "dismissed") {
          active = undefined;
          continue;
        }
        if (!["solvedWithHints", "movedOn", "surrendered"].includes(outcome)) {
          active = undefined;
          continue;
        }
        const reasoning = active.works.join("\n\n").trim();
        if (!reasoning || !verdict) {
          active = undefined;
          continue;
        }
        const hasReviewCard =
          args !== undefined && args.reviewCard !== undefined && args.reviewCard !== null;
        const card = hasReviewCard
          ? validReviewCard(args.reviewCard, active.works)
          : legacyPracticeCard(active.statement, verdict, active.works);
        if (!card) {
          active = undefined;
          continue;
        }
        const nodeId = active.targets.length === 1 ? active.targets[0] : undefined;
        candidates.push({
          kind: "missed_question",
          origin: "missed_practice",
          sourceKey: `missed_practice:${extras.sessionId ? `${extras.sessionId}:` : ""}${active.callId}`,
          question: card.question,
          answer: card.answer,
          name: shortName(card.question) || "错题回顾",
          ...(nodeId ? { nodeId } : {}),
          ...(extras.sessionId ? { sessionId: extras.sessionId } : {}),
        });
        active = undefined;
        continue;
      }

      // Plugin-defined problems share the native lifecycle; their pose ack
      // carries the readable snapshot under details.pluginProblem.
      const rawPlugin = asRecord(result.details)?.pluginProblem;
      const plugin = rawPlugin ? readPluginProblemSnapshot(rawPlugin) : null;
      if (plugin && plugin.protocolVersion === 1) {
        const input = plugin.input;
        if (input.statement.trim()) {
          active = {
            callId,
            statement: input.statement.trim(),
            modelSolution: input.modelSolution.trim(),
            targets: input.target?.filter((target) => target.trim().length > 0) ?? [],
            pluginProblemId: plugin.problemId,
            works: [],
          };
        }
      }
    }
  }

  return candidates.reverse();
}
