"use client";

import { useEffect, type ReactNode, type RefObject } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { ConversationContent, ConversationEmptyState } from "@/components/ai-elements/conversation";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { BrailleSpinner } from "@/components/braille-spinner";
import { cn } from "@/lib/utils";
import { SessionEvidenceLedger, SessionEvidenceProvider } from "@/components/session/session-evidence";

/** The transcript stream's presentational shell (C5 split): the reading
 *  column wrapper, the fresh-session empty state, the quiet status lines
 *  and the scroll-element reporter. The message renderer stays in chat.tsx
 *  and arrives as children. */
export function TranscriptStream({
	className,
	sessionId,
	singleTargetId,
	keyConditions,
	examShieldActive = false,
	completed = false,
	empty = false,
	exitFloor = 0,
	columnRef,
	tail,
	children,
}: {
	className: string;
	sessionId?: string;
	singleTargetId?: string;
	keyConditions?: readonly import("../flashcards/types").FlashcardKeyConditionInput[];
	examShieldActive?: boolean;
	completed?: boolean;
	empty?: boolean;
	/** Pending dock-exit floor (px) keeps the viewport from jumping on shrink. */
	exitFloor?: number;
	columnRef?: RefObject<HTMLDivElement | null>;
	tail?: ReactNode;
	children: ReactNode;
}) {
	return (
		<SessionEvidenceProvider sessionId={sessionId} singleTargetId={singleTargetId} keyConditions={keyConditions}>
			<ConversationContent className="min-h-full gap-0 p-0" style={exitFloor ? { minHeight: `max(100%, ${exitFloor}px)` } : undefined}>
				<div
					ref={columnRef}
					data-session-find-root=""
					data-exam-shield={examShieldActive ? "active" : undefined}
					className={cn(
						`${className} flex ${exitFloor ? "flex-none" : "flex-1"} flex-col gap-4 pt-4`,
						examShieldActive && "[&_[data-testid='metadata-toggle']]:hidden",
					)}
				>
					{empty && (
						<ConversationEmptyState
							title="New session"
							description="The teacher will open by probing what you already know."
						/>
					)}
					{children}
					{!examShieldActive && <SessionEvidenceLedger completed={completed} />}
				</div>
				{tail}
			</ConversationContent>
		</SessionEvidenceProvider>
	);
}

/** The quiet system line (custom-message scheme rendering): centered, muted,
 *  small — the transcript's voice for events that are not speech (wake
 *  scaffolding). */
export function SystemLine({ children, testId }: { children: React.ReactNode; testId?: string }) {
	return (
		<div
			data-testid={testId}
			className="flex items-center justify-center gap-1.5 py-1 text-xs text-muted-foreground"
		>
			{children}
		</div>
	);
}

/** One immediate optimistic placeholder; only its wording changes during
 * host-managed submission evaluation. The spinner keeps its identity. */
export function PendingTurnIndicator({ evaluating }: { evaluating: boolean }) {
	return (
		<span className="flex items-center gap-2 font-ui text-xs font-medium text-ink-secondary">
			<BrailleSpinner label={evaluating ? "Evaluating" : "Thinking"} />
			<Shimmer duration={1}>{evaluating ? "Evaluating…" : "Thinking…"}</Shimmer>
		</span>
	);
}

/** Reports the transcript's scroll element once StickToBottom attaches it
 *  (its ref lands after first render, like SessionMessageNavigation's). */
export function TranscriptElementReporter({ onElement }: { onElement: (element: HTMLElement | null) => void }) {
	const { scrollRef } = useStickToBottomContext();
	useEffect(() => {
		if (scrollRef.current) { onElement(scrollRef.current); return () => onElement(null); }
		const id = window.setInterval(() => {
			if (!scrollRef.current) return;
			window.clearInterval(id);
			onElement(scrollRef.current);
		}, 50);
		return () => { window.clearInterval(id); onElement(null); };
	}, [scrollRef, onElement]);
	return null;
}

