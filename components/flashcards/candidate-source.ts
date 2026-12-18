import type { GradedQuizOutcome, QuestionAnswerData } from "@/src/core";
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

/** Build the answer preview for a missed graded quiz question from the saved
 * answer record. Correct option labels lead; the explanation follows when
 * present. The learner can edit both fields before confirming. */
export function missedQuestionAnswerPreview(
  answer: QuestionAnswerData | undefined,
): string {
  if (!answer) return "";
  if (answer.kind !== "quiz") return "";
  const correct = new Set(answer.correctIndices ?? []);
  const labels = [...(answer.options ?? [])]
    .filter((option) => correct.has(option.index))
    .sort((a, b) => a.index - b.index)
    .map((option) => option.label.trim())
    .filter(Boolean);
  const explanation =
    typeof answer.explanation === "string" ? answer.explanation.trim() : "";
  const parts: string[] = [];
  if (labels.length > 0) {
    parts.push(labels.map((label) => `- ${label}`).join("\n"));
  }
  if (explanation) parts.push(explanation);
  if (parts.length > 0) return parts.join("\n\n");
  // Never copy an incorrect submission into the answer key.
  return "";
}

export function buildMissedQuestionCandidate(
  outcome: GradedQuizOutcome,
  answer?: QuestionAnswerData,
  extras: { sessionId?: string; nodeId?: string; deckName?: string } = {},
): FlashcardCandidateSource {
  const question = outcome.questionText.trim();
  const key =
    outcome.key.trim() ||
    `question:${hashText(`${question}|${outcome.answeredAt ?? ""}`)}`;
  return {
    kind: "missed_question",
    sourceKey: `missed_question:${extras.sessionId ? `${extras.sessionId}:` : ""}${key}`,
    question,
    answer: missedQuestionAnswerPreview(answer),
    name: shortName(question) || "Missed question",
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

export function buildKeyConditionCandidate(
  input: FlashcardKeyConditionInput,
): FlashcardCandidateSource {
  const condition = (input.condition ?? input.answer ?? "").trim();
  const label = (input.label ?? input.name ?? "").trim();
  const question =
    (input.question ?? "").trim() ||
    (label ? `When does ${label} apply?` : "When does this condition apply?");
  const answer = (input.answer ?? condition).trim();
  const sourceKey =
    (input.sourceKey ?? input.key ?? "").trim() ||
    `key_condition:${hashText(`${question}|${condition}|${input.nodeId ?? ""}`)}`;
  return {
    kind: "key_condition",
    sourceKey,
    question,
    answer,
    name: (input.name ?? label).trim() || shortName(question) || "Key condition",
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    deckName: (input.deckName ?? "Key conditions").trim() || "Key conditions",
  };
}
