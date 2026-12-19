export type FlashcardCandidateKind = "missed_question" | "key_condition";

export type FlashcardCandidateOrigin =
  | "missed_check"
  | "missed_practice"
  | "key_condition";

/** Source-backed flashcard candidate. The source key is the durable dedup key
 * shared with the Flashcards plugin; edits never change which source it came
 * from. */
export interface FlashcardCandidateSource {
  kind: FlashcardCandidateKind;
  origin?: FlashcardCandidateOrigin;
  sourceKey: string;
  question: string;
  answer: string;
  name?: string;
  nodeId?: string;
  deckName?: string;
  questionKey?: string;
  sessionId?: string;
  confidence?: number;
  dontKnow?: boolean;
}

/** Seed passed from the server session page or an in-session producer. Explicit
 * missed-check/practice seeds carry their grounded question and answer; key
 * conditions are only offered when a real pedagogical question is supplied. */
export interface FlashcardKeyConditionInput {
  kind?: FlashcardCandidateKind;
  origin?: FlashcardCandidateOrigin;
  key?: string;
  sourceKey?: string;
  label?: string;
  name?: string;
  condition?: string;
  question?: string;
  answer?: string;
  nodeId?: string;
  deckName?: string;
  sessionId?: string;
}

export interface FlashcardTodayReview {
  ready: number;
  due: number;
  new: number;
  maxCards: number;
  boundedCount: number;
  estimatedMinutes: number;
  propositionIds: string[];
  excludedNodeIds?: string[];
  skippedDuplicateNodeIds?: string[];
}

export interface FlashcardReviewTicket {
  id: string;
  propositionId: string;
  cueId: string;
  question: string;
  propositionName: string;
}

export interface FlashcardNextReviewResult {
  ticket: FlashcardReviewTicket | null;
  remaining?: number;
  nextDue?: number;
}

export interface FlashcardRevealResult {
  answer: string;
  intervals?: Record<string, number>;
}
