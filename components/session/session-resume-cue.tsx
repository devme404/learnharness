"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { StickToBottomContext } from "use-stick-to-bottom";
import { ArrowDownIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

/** The real open loop the session is waiting on — a pending question or an
 *  active practice problem. `key` is its stable identity, so a new pending
 *  item resets any retry/focus work from the previous one. */
export type SessionResumeKind = "question" | "problem";

export interface SessionResumeTarget {
	kind: SessionResumeKind;
	key: string;
	label: string;
	actionLabel: string;
}

/** Only the live dock's own collapsed/expand affordances are reused. */
export const RESUME_COLLAPSED_SELECTOR =
	'[data-testid="question-dock-bar"], [data-testid="teach-check-reveal"], [data-testid="practice-dock-bar"]';

const DOCK_VIEWPORT_SELECTOR = "[data-dock-viewport]";
/** Layout effect on the client so measuring never paints a duplicate frame; SSR-safe. */
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
/** Distance from the transcript bottom that counts as reading above it. */
export const RESUME_READING_ABOVE_PX = 48;

/**
 * Whether the return-to-pending cue is needed right now. It stays out of the
 * way when the expanded dock is already visible at the bottom (normal study);
 * it appears when the dock is collapsed, obscured, or the learner is reading
 * above. A missing scope (before layout/SSR) keeps access visible rather than
 * guessing that the dock is available.
 */
export function sessionResumeNeedsCue(scope: HTMLElement | null, scroll: HTMLElement | null): boolean {
	if (!scope) return true;
	if (scope.querySelector(RESUME_COLLAPSED_SELECTOR)) return true;
	if (scroll) {
		const distance = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
		if (Number.isFinite(distance) && distance > RESUME_READING_ABOVE_PX) return true;
	}
	const dock = scope.querySelector<HTMLElement>(DOCK_VIEWPORT_SELECTOR);
	if (dock) {
		const view = dock.ownerDocument?.defaultView;
		const rect = dock.getBoundingClientRect?.();
		// Unmeasured style-only fixtures (zero rects) are not evidence that
		// the dock is obscured; require a real layout viewport first.
		if (view && view.innerHeight > 0 && rect && rect.width > 0 && rect.height > 0) {
			if (rect.bottom <= 0 || rect.top >= view.innerHeight) return true;
		}
	}
	return false;
}

/** Focus the real host field inside an expanded dock — never a submit/skip
 *  button, and never an opaque plugin editor internal. */
export function findResumeFocusTarget(root: HTMLElement): HTMLElement | null {
	const preferred = root.querySelector<HTMLElement>(
		'[data-testid="answer-field"] [data-file-path-input], ' +
			'[data-testid="thinking-field"] [data-file-path-input], ' +
			'[data-testid="practice-thinking-field"] [data-file-path-input]',
	);
	if (preferred) return preferred;
	return root.querySelector<HTMLElement>("[data-file-path-input]");
}

/**
 * The compact under-header open-loop cue. It is an absolute hairline overlay:
 * showing/hiding it never reflows the transcript or moves the dock/spacer.
 * The explicit action reuses the dock's existing reveal/expand affordance and
 * scroll context, then focuses the host field. It never submits an answer and
 * never touches reading/draft or plugin state.
 */
export function SessionResumeCue({
	target,
	scopeRef,
	scrollElement,
	scrollContextRef,
}: {
	target: SessionResumeTarget | null;
	scopeRef: RefObject<HTMLElement | null>;
	scrollElement: HTMLElement | null;
	scrollContextRef: RefObject<StickToBottomContext | null>;
}) {
	const [needsCue, setNeedsCue] = useState(true);
	const measureRef = useRef<(() => void) | null>(null);
	const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const focusGenerationRef = useRef(0);
	const targetKey = target?.key ?? null;

	const cancelFocus = useCallback(() => {
		focusGenerationRef.current++;
		if (focusTimerRef.current !== null) {
			clearTimeout(focusTimerRef.current);
			focusTimerRef.current = null;
		}
	}, []);

	useEffect(() => {
		cancelFocus();
	}, [targetKey, cancelFocus]);

	useEffect(() => () => cancelFocus(), [cancelFocus]);

	useIsoLayoutEffect(() => {
		if (!targetKey) {
			measureRef.current = null;
			setNeedsCue(false);
			return;
		}
		const scope = scopeRef.current;
		if (!scope) {
			setNeedsCue(true);
			return;
		}
		const view = scope.ownerDocument?.defaultView;
		const readScroll = () => scrollElement ?? scrollContextRef.current?.scrollRef.current ?? null;
		const measure = () => {
			const next = sessionResumeNeedsCue(scope, readScroll());
			setNeedsCue((previous) => (previous === next ? previous : next));
		};
		measureRef.current = measure;
		measure();
		const scroll = readScroll();
		scroll?.addEventListener("scroll", measure, { passive: true });
		const win = view ?? (typeof window !== "undefined" ? window : null);
		win?.addEventListener("resize", measure);
		const dock = scope.querySelector<HTMLElement>(DOCK_VIEWPORT_SELECTOR);
		const Mutation = view?.MutationObserver;
		const observer = Mutation && dock ? new Mutation(() => measure()) : null;
		observer?.observe(dock!, {
			subtree: true,
			childList: true,
			attributes: true,
			attributeFilter: ["class", "style", "hidden"],
		});
		const Resize = view?.ResizeObserver;
		const resize = Resize && dock ? new Resize(() => measure()) : null;
		resize?.observe(dock!);
		return () => {
			if (measureRef.current === measure) measureRef.current = null;
			scroll?.removeEventListener("scroll", measure);
			win?.removeEventListener("resize", measure);
			observer?.disconnect();
			resize?.disconnect();
		};
	}, [targetKey, scrollElement, scopeRef, scrollContextRef]);

	const focusResumeField = useCallback((scope: HTMLElement, kind: SessionResumeKind, generation: number) => {
		const rootSelector =
			kind === "problem"
				? '[data-testid="practice-dock"], [data-testid="plugin-problem-dock"]'
				: '[data-testid="question-dock"], [data-testid="plugin-question-dock"]';
		let attempts = 0;
		const attempt = () => {
			if (focusGenerationRef.current !== generation) return;
			focusTimerRef.current = null;
			const collapsed = scope.querySelector(RESUME_COLLAPSED_SELECTOR);
			const root = scope.querySelector<HTMLElement>(rootSelector);
			const field = root && !collapsed ? findResumeFocusTarget(root) : null;
			if (field) {
				try {
					field.focus({ preventScroll: true });
				} catch {
					field.focus();
				}
				measureRef.current?.();
				return;
			}
			if (++attempts >= 30) return;
			focusTimerRef.current = setTimeout(attempt, 50);
		};
		attempt();
	}, []);

	const jump = useCallback(() => {
		if (!target) return;
		const scope = scopeRef.current;
		if (!scope) return;
		cancelFocus();
		const generation = focusGenerationRef.current;
		const bar = scope.querySelector<HTMLElement>(RESUME_COLLAPSED_SELECTOR);
		if (bar) {
			// Existing reveal/expand path: finishes dictation first, flushes
			// reading state, suppresses the fold, and scrolls into view.
			const view = bar.ownerDocument?.defaultView;
			const EventCtor = view?.Event ?? Event;
			bar.dispatchEvent(new EventCtor("click", { bubbles: true, cancelable: true }));
		} else {
			try {
				const context = scrollContextRef.current;
				if (context) void Promise.resolve(context.scrollToBottom()).catch(() => {});
				else {
					const scroll = scrollElement ?? scope.querySelector<HTMLElement>('[role="log"]');
					if (scroll) scroll.scrollTop = scroll.scrollHeight;
				}
			} catch {
				/* Scroll is best-effort; focus still lands on the dock field. */
			}
		}
		focusResumeField(scope, target.kind, generation);
	}, [cancelFocus, focusResumeField, scrollContextRef, scrollElement, scopeRef, target]);

	if (!target || !needsCue) return null;

	return (
		<div
			data-testid="session-resume-cue"
			data-resume-kind={target.kind}
			data-session-find-exclude=""
			className="pointer-events-none absolute inset-x-0 top-0 z-20 flex"
		>
			<div className="pointer-events-auto flex h-9 w-full items-center gap-2.5 border-b border-border-subtle bg-background px-4 font-ui text-sm">
				<span aria-hidden="true" className="lh-ledger-tick" data-tone="pending" />
				<span className="min-w-0 flex-1 truncate text-ink-secondary">{target.label}</span>
				<Button
					type="button"
					variant="outline"
					size="xs"
					data-testid="session-resume-jump"
					onClick={jump}
					className="shrink-0"
				>
					<ArrowDownIcon aria-hidden className="size-3" strokeWidth={1.6} />
					{target.actionLabel}
				</Button>
			</div>
		</div>
	);
}
