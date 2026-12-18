export type FlashcardCandidateKind = "missed_question" | "key_condition";

/** Source-backed flashcard candidate. The source key is the durable dedup key
 * shared with the Flashcards plugin; edits never change which source it came
 * from. */
export interface FlashcardCandidateSource {
  kind: FlashcardCandidateKind;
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

export interface FlashcardKeyConditionInput {
  key?: string;
  sourceKey?: string;
  label?: string;
  name?: string;
  condition?: string;
  question?: string;
  answer?: string;
  nodeId?: string;
  deckName?: string;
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
