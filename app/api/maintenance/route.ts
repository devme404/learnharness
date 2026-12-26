import {
	getMaintenanceStatus,
	MaintenanceError,
	runMaintenanceTask,
	testLlamaEmbeddingConnection,
	updateMaintenanceConfig,
	type LlamaEmbedConfig,
	type MaintenanceConfigPatch,
	type RunMaintenanceTaskInput,
} from "@/src/server";

export const dynamic = "force-dynamic";

const VALID_KINDS = new Set([
	"llama_embed_batch",
	"consolidation_batch",
	"chapter_materialize",
	"drill_precompile",
	"reconcile_epistemic",
	"migrate_v1",
]);

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export async function GET() {
	try {
		const status = await getMaintenanceStatus();
		return Response.json(status);
	} catch (err) {
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to read maintenance status" },
			{ status: 500 },
		);
	}
}

export async function POST(req: Request) {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (!isRecord(body)) {
		return Response.json({ error: "Body must be a JSON object" }, { status: 400 });
	}

	const action = body.action;
	if (action !== "update_config" && action !== "run" && action !== "test_llama") {
		return Response.json(
			{ error: "action must be 'update_config', 'run', or 'test_llama'" },
			{ status: 400 },
		);
	}

	const payload = isRecord(body.payload) ? body.payload : body;
	if (body.summary !== undefined && typeof body.summary !== "boolean") {
		return Response.json({ error: "summary must be a boolean" }, { status: 400 });
	}
	if (
		isRecord(body.payload) &&
		body.payload.summary !== undefined &&
		typeof body.payload.summary !== "boolean"
	) {
		return Response.json({ error: "summary must be a boolean" }, { status: 400 });
	}
	const summaryMode = body.summary === true || payload.summary === true;

	try {
		if (action === "update_config") {
			const rawPatch = isRecord(body.config) ? body.config : body;
			const patch: MaintenanceConfigPatch = {};
			if (rawPatch.nightWindowEnabled !== undefined) {
				patch.nightWindowEnabled = rawPatch.nightWindowEnabled as boolean;
			}
			if (rawPatch.startHour !== undefined) {
				patch.startHour = rawPatch.startHour as number;
			}
			if (rawPatch.endHour !== undefined) {
				patch.endHour = rawPatch.endHour as number;
			}
			const rawLlama = rawPatch.llamaEmbed !== undefined ? rawPatch.llamaEmbed : body.llamaEmbed;
			if (rawLlama !== undefined) {
				patch.llamaEmbed = rawLlama as Partial<LlamaEmbedConfig>;
			}
			const config = updateMaintenanceConfig(patch);
			return Response.json({ ok: true, config });
		}

		if (action === "test_llama") {
			const override =
				body.llamaEmbed !== undefined
					? (body.llamaEmbed as Partial<LlamaEmbedConfig>)
					: undefined;
			const result = await testLlamaEmbeddingConnection(override);
			return Response.json(result);
		}

		const kind = body.kind;
		if (typeof kind !== "string" || !VALID_KINDS.has(kind)) {
			return Response.json({ error: "Invalid or missing maintenance kind" }, { status: 400 });
		}

		const result = await runMaintenanceTask({
			...payload,
			kind,
			...(summaryMode ? { summary: true } : {}),
		} as RunMaintenanceTaskInput);

		return Response.json({ ok: true, kind, result });
	} catch (err) {
		if (err instanceof MaintenanceError) {
			return Response.json({ error: err.message, code: err.code }, { status: err.status });
		}
		return Response.json(
			{ error: err instanceof Error ? err.message : "Maintenance operation failed" },
			{ status: 500 },
		);
	}
}
