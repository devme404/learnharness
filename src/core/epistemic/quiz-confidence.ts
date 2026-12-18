import type { ChatRecord } from "../contracts/chat.ts";
import type { EpistemicEvent } from "../contracts/epistemic.ts";

/** Native quiz sliders store percentages. The ledger stores fractions. */
export function quizConfidence(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return;
	return value / 100;
}

/** Read-time migration. Only the original quiz result can supply a missing
 * confidence. Never infer a grade or change a historical course binding. */
export function recoverQuizConfidence(
	events: EpistemicEvent[],
	read: (id: string) => Pick<ChatRecord, "id" | "learningContext" | "messages"> | null,
): EpistemicEvent[] {
	const byChat = new Map<string, Map<string, number>>();
	return events.map(event => {
		if (event.sourceKind !== "teach_check" || !event.directAttempt || event.confidence !== undefined) return event;
		const separator = event.eventId.indexOf(":");
		const chatId = event.eventId.slice(0, separator);
		if (separator < 1 || !/^chat_[a-zA-Z0-9_-]+$/.test(chatId) || !event.eventId.endsWith(":" + event.nodeId)) return event;
		const callId = event.eventId.slice(separator + 1, -event.nodeId.length - 1);
		if (!callId) return event;
		let answers = byChat.get(chatId);
		if (!answers) {
			answers = new Map();
			byChat.set(chatId, answers);
			const chat = read(chatId);
			if (!chat || chat.id !== chatId) return event;
			for (const msg of chat.messages) {
				if (msg.role !== "toolResult" || msg.isError || msg.toolName !== "quiz") continue;
				const detail = msg.details as { confidence?: unknown; correct?: unknown; dontKnow?: unknown } | undefined;
				if (!detail || detail.dontKnow || typeof detail.correct !== "boolean") continue;
				const confidence = quizConfidence(detail.confidence);
				const status = detail.correct ? "demonstrated" : "failed";
				if (confidence !== undefined) answers.set(JSON.stringify([chat.learningContext?.courseId, msg.toolCallId, status]), confidence);
			}
		}
		const confidence = answers.get(JSON.stringify([event.courseId, callId, event.status]));
		return confidence === undefined ? event : { ...event, confidence };
	});
}
