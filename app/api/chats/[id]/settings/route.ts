import {
	clampChatLevel,
	effectiveSettings,
	getChat,
	parseSettingsBody,
	stores,
	validateChatSettings,
} from "@/src/server";
import type { ChatSettings } from "@/src/core";

/**
 * The per-chat model control (model-control wave): replace-whole settings —
 * the picker sends the complete desired model/thinking object ({} clears
 * those overrides). PER-SESSION MODELS (owner, 2026-09-28): this route is
 * THE in-session model writer — the composer's control binds the session's
 * own record; the strong slot is only the birth default and never reaches
 * an existing session again. The teaching pace has its own PATCH below and
 * survives a PUT that omits it (review fix, 2026-12-12).
 * Validation is the catalog gate (src/server/model-catalog.ts): unknown
 * provider/model is a 400. Thinking levels never reject (owner,
 * interlude 2026-09-22): a pinned level clamps to the named model's
 * nearest supported and the clamped value is stored. Effective next turn
 * by construction (agents are stateless per turn).
 *
 * The body parsing itself is shared with the draft route
 * (src/server/settings-body.ts, default-settings wave 2026-09-18).
 */
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!getChat(id)) return Response.json({ error: "Not found" }, { status: 404 });

	const body = await req.json().catch(() => null);
	const parsed = parseSettingsBody(body);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });

	// RE-READ AFTER THE BODY (review fix): the request body is an await, so
	// the pre-body snapshot could have raced a pace PATCH. The merge and the
	// write below have no await between them.
	const current = getChat(id);
	if (!current) return Response.json({ error: "Not found" }, { status: 404 });

	// MODEL-CONTROL CARVE-OUT (review fix, 2026-12-12): the teaching pace is
	// preserved when the body omits it. The model picker's replace-whole
	// write never carries the pace, and it used to erase a pace chosen in
	// the header because that choice was simply absent from its snapshot.
	// Model/thinkingLevel stay replace-whole; the pace's own writer is PATCH.
	const desired =
		parsed.settings.teachingPace === undefined && current.settings?.teachingPace !== undefined
			? { ...parsed.settings, teachingPace: current.settings.teachingPace }
			: parsed.settings;

	const verdict = validateChatSettings(desired);
	if (!verdict.ok) {
		return Response.json({ error: verdict.error, supported: verdict.supported }, { status: 400 });
	}

	// Replace-whole persists the validated, level-clamped object — no
	// merges, so a stale client can never resurrect a cleared model/level
	// override. Clamp-on-write (owner, interlude 2026-09-22): a pinned
	// thinking level never rejects — it clamps to the named model's nearest
	// supported (body model, else the record's strong slot).
	const settings = clampChatLevel(desired, effectiveSettings().models.strong);
	stores.chatStore.saveSettings(id, settings);
	return Response.json({ settings });
}

/**
 * PACE-ONLY WRITE (review fix, 2026-12-12): the header's teaching-pace
 * control. It merges one field into the saved settings, so it can never
 * revert a model/thinking choice made in the composer's picker (the old
 * replace-whole PUT composed from a stale snapshot and did exactly that).
 */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!getChat(id)) return Response.json({ error: "Not found" }, { status: 404 });

	const body = await req.json().catch(() => null);
	const parsed = parseSettingsBody(body);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
	if (parsed.settings.teachingPace === undefined) {
		return Response.json({ error: "teachingPace is required" }, { status: 400 });
	}
	if (parsed.settings.model !== undefined || parsed.settings.thinkingLevel !== undefined) {
		return Response.json({ error: "PATCH accepts teachingPace only" }, { status: 400 });
	}

	// RE-READ AFTER THE BODY so a model write that landed while the body was
	// arriving is merged, not overwritten. No await separates read and write.
	const current = getChat(id);
	if (!current) return Response.json({ error: "Not found" }, { status: 404 });
	const settings = { ...current.settings, teachingPace: parsed.settings.teachingPace };
	stores.chatStore.saveSettings(id, settings);
	return Response.json({ settings });
}
