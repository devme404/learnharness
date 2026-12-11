"use client";

/**
 * The learner's turn (design system v2): a soft right-aligned bubble at most
 * 75% wide on the reading axis. Learner text renders plain — the model's
 * LaTeX pipeline never touches it — and images ride below it.
 *
 * Extracted from chat.tsx so the transcript's authorship styling has one
 * home; the message stream keeps ids, anchors and row virtualization flags
 * on the caller's wrapper.
 */
import { Fragment } from "react";
import { PathText } from "@/components/file-path-chip";
import { SubmittedImages } from "@/components/submitted-images";

export interface UserTurnProps {
	/** Concatenated text parts (already joined by the caller). */
	text: string;
	images: Array<{ type: "image"; data: string; mimeType: string }>;
}

export function UserTurn({ text, images }: UserTurnProps) {
	return (
		<div className="flex w-full justify-end">
			<div className="max-w-[75%] rounded-card bg-surface-subtle px-4 py-2.5 font-ui text-base">
				<div className="lh-prose whitespace-pre-wrap text-ink-primary">
					<PathText text={text} />
				</div>
				{images.length > 0 && <SubmittedImages images={images} />}
			</div>
		</div>
	);
}
