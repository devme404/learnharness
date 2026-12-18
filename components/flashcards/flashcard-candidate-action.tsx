"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { FlashcardCandidateSource } from "./types";
import {
  useFlashcardPlugin,
  type FlashcardPluginClient,
} from "./use-flashcard-plugin";

function newRequestId(): string {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return uuid;
  } catch {
    /* fall through to the non-crypto request identity */
  }
  return `candidate-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export interface FlashcardCandidateActionProps {
  source: FlashcardCandidateSource;
  client?: FlashcardPluginClient;
  onSaved?: (result: {
    propositionId?: string;
    cueId?: string;
    deduplicated?: boolean;
  }) => void;
}

interface CandidateActionBodyProps extends FlashcardCandidateActionProps {
  client: FlashcardPluginClient;
}

function CandidateActionBody({
  source,
  client,
  onSaved,
}: CandidateActionBodyProps) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(source.name ?? "");
  const [question, setQuestion] = useState(source.question);
  const [answer, setAnswer] = useState(source.answer);
  const [requestId, setRequestId] = useState(newRequestId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<"saved" | "already" | null>(null);

  if (!client.enabled) return null;

  const label = source.name?.trim() || source.question.trim();
  const edited = () => {
    setRequestId(newRequestId());
    setError(null);
  };
  const openPreview = () => {
    setName(source.name ?? "");
    setQuestion(source.question);
    setAnswer(source.answer);
    setRequestId(newRequestId());
    setError(null);
    setOpen(true);
  };
  const confirm = async () => {
    if (busy) return;
    if (!question.trim() || !answer.trim()) {
      setError("Question and answer must not be blank.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await client.call<{
        propositionId?: string;
        cueId?: string;
        deduplicated?: boolean;
      }>("create-candidate", {
        requestId,
        sourceKey: source.sourceKey,
        kind: source.kind,
        question: question.trim(),
        answer: answer.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(source.nodeId ? { nodeId: source.nodeId } : {}),
        ...(source.deckName ? { deckName: source.deckName } : {}),
        ...(source.kind === "key_condition"
          ? { condition: source.answer.trim() }
          : {}),
        ...(source.questionKey ? { questionKey: source.questionKey } : {}),
        ...(source.confidence !== undefined
          ? { confidence: source.confidence }
          : {}),
        ...(source.dontKnow ? { dontKnow: true } : {}),
      });
      setSaved(result?.deduplicated ? "already" : "saved");
      setOpen(false);
      onSaved?.(result ?? {});
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  if (saved) {
    return (
      <span
        data-testid="flashcard-candidate-saved"
        data-source-key={source.sourceKey}
        className="text-xs text-ink-tertiary"
      >
        {saved === "already" ? "Already in Flashcards" : "Saved to Flashcards"}
      </span>
    );
  }

  if (!open) {
    return (
      <Button
        type="button"
        variant="outline"
        size="xs"
        data-testid="flashcard-candidate-create"
        data-source-key={source.sourceKey}
        aria-label={`Create flashcard from ${label}`}
        onClick={openPreview}
      >
        Create flashcard
      </Button>
    );
  }

  return (
    <div
      data-testid="flashcard-candidate-preview"
      data-source-key={source.sourceKey}
      role="group"
      aria-label="Flashcard preview"
      className="mt-2 flex max-w-xl flex-col gap-2 rounded-card border border-border-subtle bg-surface-elevated p-3"
    >
      <p className="m-0 text-xs font-medium text-ink-secondary">
        {source.kind === "key_condition"
          ? "Preview key-condition card"
          : "Preview card from missed question"}
      </p>
      <label className="flex flex-col gap-1 text-xs font-medium text-ink-secondary">
        Name
        <input
          data-testid="flashcard-candidate-name"
          value={name}
          disabled={busy}
          onChange={(event) => {
            setName(event.target.value);
            edited();
          }}
          className="w-full rounded-control border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm font-normal text-ink-primary outline-none focus:border-accent-border disabled:opacity-60"
        />
      </label>
      <label className="flex flex-col gap-1 text-xs font-medium text-ink-secondary">
        Question (Markdown)
        <textarea
          data-testid="flashcard-candidate-question"
          rows={3}
          value={question}
          disabled={busy}
          onChange={(event) => {
            setQuestion(event.target.value);
            edited();
          }}
          className="w-full resize-y rounded-control border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm font-normal text-ink-primary outline-none focus:border-accent-border disabled:opacity-60"
        />
      </label>
      <label className="flex flex-col gap-1 text-xs font-medium text-ink-secondary">
        Answer (Markdown)
        <textarea
          data-testid="flashcard-candidate-answer"
          rows={3}
          value={answer}
          disabled={busy}
          onChange={(event) => {
            setAnswer(event.target.value);
            edited();
          }}
          className="w-full resize-y rounded-control border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm font-normal text-ink-primary outline-none focus:border-accent-border disabled:opacity-60"
        />
      </label>
      {error && (
        <p role="alert" data-testid="flashcard-candidate-error" className="m-0 text-xs text-danger-fg">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="xs"
          data-testid="flashcard-candidate-confirm"
          disabled={busy || !question.trim() || !answer.trim()}
          onClick={() => void confirm()}
        >
          {busy ? "Saving…" : "Confirm & save"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="flashcard-candidate-cancel"
          disabled={busy}
          onClick={() => {
            setOpen(false);
            setError(null);
          }}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}

function ConnectedCandidateAction(props: FlashcardCandidateActionProps) {
  const client = useFlashcardPlugin();
  return <CandidateActionBody {...props} client={client} />;
}

/** One-click source candidate -> editable preview -> explicit save. When the
 * Flashcards plugin is disabled or missing this renders nothing and never
 * sends a plugin request. */
export function FlashcardCandidateAction(props: FlashcardCandidateActionProps) {
  if (props.client) return <CandidateActionBody {...props} client={props.client} />;
  return <ConnectedCandidateAction {...props} />;
}

export function FlashcardCandidateList({
  sources,
  client,
  testId,
}: {
  sources: ReadonlyArray<FlashcardCandidateSource>;
  client?: FlashcardPluginClient;
  testId?: string;
}) {
  if (sources.length === 0) return null;
  return (
    <div data-testid={testId} className="flex flex-col gap-2">
      {sources.map((source) => (
        <div
          key={source.sourceKey}
          className="flex flex-col gap-1.5 rounded-card border border-border-subtle bg-surface-subtle p-2.5"
        >
          <p className="m-0 text-xs leading-relaxed text-ink-primary">
            {source.question.trim()}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <FlashcardCandidateAction source={source} client={client} />
          </div>
        </div>
      ))}
    </div>
  );
}
