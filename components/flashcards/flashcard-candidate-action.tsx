"use client";

import { useState } from "react";
import { HostMarkdown } from "@/components/host-markdown";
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
  onIgnored?: (sourceKey: string) => void;
}

interface CandidateActionBodyProps extends FlashcardCandidateActionProps {
  client: FlashcardPluginClient;
}

function candidateNodePayload(source: FlashcardCandidateSource) {
  return source.nodeId ? { nodeId: source.nodeId } : {};
}

function CandidateActionBody({
  source,
  client,
  onSaved,
  onIgnored,
}: CandidateActionBodyProps) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(source.name ?? "");
  const [question, setQuestion] = useState(source.question);
  const [answer, setAnswer] = useState(source.answer);
  const [requestId, setRequestId] = useState(newRequestId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<"saved" | "already" | "ignored" | null>(null);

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
      setError("Question and answer cannot be empty.");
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
        ...candidateNodePayload(source),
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
  const ignore = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await client.call("ignore-candidate", {
        sourceKey: source.sourceKey,
        question: source.question.trim(),
        answer: source.answer.trim(),
        ...candidateNodePayload(source),
      });
      setSaved("ignored");
      setOpen(false);
      onIgnored?.(source.sourceKey);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  if (saved === "saved" || saved === "already") {
    return (
      <span
        data-testid="flashcard-candidate-saved"
        data-source-key={source.sourceKey}
        className="text-xs text-ink-tertiary"
      >
        {saved === "already" ? "Already in flashcards" : "Saved to flashcards"}
      </span>
    );
  }

  if (saved === "ignored") {
    return (
      <span
        data-testid="flashcard-candidate-ignored"
        data-source-key={source.sourceKey}
        className="text-xs text-ink-tertiary"
      >
        Ignored
      </span>
    );
  }

  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-2">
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
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="flashcard-candidate-ignore"
          data-source-key={source.sourceKey}
          disabled={busy}
          onClick={() => void ignore()}
        >
          Ignore
        </Button>
      </div>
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
        {source.origin === "missed_practice"
          ? "Preview missed-reasoning flashcard"
          : source.kind === "key_condition"
            ? "Preview key-condition flashcard"
            : "Preview missed-question flashcard"}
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
      <div className="flex flex-col gap-2 rounded-control border border-border-subtle bg-surface-subtle p-2.5">
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-ink-secondary">Question preview</span>
          <div
            data-testid="flashcard-candidate-preview-question"
            className="lh-prose text-sm text-ink-primary"
          >
            <HostMarkdown text={question.trim() || "(Question preview)"} />
          </div>
        </div>
        <div className="flex flex-col gap-1 border-t border-border-subtle pt-2">
          <span className="text-xs font-medium text-ink-secondary">Answer preview</span>
          <div
            data-testid="flashcard-candidate-preview-answer"
            className="lh-prose text-sm text-ink-primary"
          >
            <HostMarkdown text={answer.trim() || "(Answer preview)"} />
          </div>
        </div>
      </div>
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
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="flashcard-candidate-preview-ignore"
          disabled={busy}
          onClick={() => void ignore()}
        >
          Ignore
        </Button>
      </div>
    </div>
  );
}

function ConnectedCandidateAction(props: FlashcardCandidateActionProps) {
  const client = useFlashcardPlugin();
  return <CandidateActionBody {...props} client={client} />;
}

/** One-click source candidate -> editable rich-Markdown preview -> explicit
 * save/ignore. When the Flashcards plugin is disabled or missing this renders
 * nothing and never sends a plugin request. */
export function FlashcardCandidateAction(props: FlashcardCandidateActionProps) {
  if (props.client) return <CandidateActionBody {...props} client={props.client} />;
  return <ConnectedCandidateAction {...props} />;
}

export function FlashcardCandidateList({
  sources,
  client,
  testId,
  onIgnored,
}: {
  sources: ReadonlyArray<FlashcardCandidateSource>;
  client?: FlashcardPluginClient;
  testId?: string;
  onIgnored?: (sourceKey: string) => void;
}) {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const visible = sources.filter((source) => !hidden.has(source.sourceKey));
  if (visible.length === 0) return null;
  return (
    <div data-testid={testId} className="flex flex-col gap-2">
      {visible.map((source) => (
        <div
          key={source.sourceKey}
          data-testid="flashcard-candidate-item"
          data-source-key={source.sourceKey}
          data-origin={source.origin}
          className="flex flex-col gap-1.5 rounded-card border border-border-subtle bg-surface-subtle p-2.5"
        >
          <div
            data-testid="flashcard-candidate-item-question"
            className="lh-prose text-xs leading-relaxed text-ink-primary"
          >
            <HostMarkdown text={source.question} />
          </div>
          <div
            data-testid="flashcard-candidate-item-answer"
            className="lh-prose border-t border-border-subtle pt-1.5 text-xs leading-relaxed text-ink-secondary"
          >
            <HostMarkdown text={source.answer} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <FlashcardCandidateAction
              source={source}
              client={client}
              onIgnored={(key) => {
                setHidden((previous) => {
                  const next = new Set(previous);
                  next.add(key);
                  return next;
                });
                onIgnored?.(key);
              }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}
