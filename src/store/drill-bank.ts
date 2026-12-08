/**
 * DrillBankStore — append-only / atomic-rewrite persistence for offline
 * pre-compiled and verified drills (`drills/compiled.jsonl`).
 *
 * Implements `DrillBankStore` from `src/core/ports.ts` using paths centralized
 * in `config.ts` (`DRILL_FILES`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { DRILL_FILES } from "../../config.ts";
import type { CompiledDrillItem } from "../core/contracts/lab.ts";
import type { DrillBankFilter, DrillBankStore } from "../core/ports.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isString(v: unknown): v is string {
	return typeof v === "string";
}

function isCompiledDrillItem(v: unknown): v is CompiledDrillItem {
	return (
		isRecord(v) &&
		isString(v.drillId) &&
		v.drillId.length > 0 &&
		isString(v.nodeId) &&
		isString(v.questionType) &&
		isString(v.prompt) &&
		isString(v.verifiedBy) &&
		isString(v.createdAt)
	);
}

function readAllDrills(file: string): CompiledDrillItem[] {
	let raw: string;
	try {
		raw = fs.readFileSync(/* turbopackIgnore: true */ file, "utf-8");
	} catch {
		return [];
	}
	const out: CompiledDrillItem[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (isCompiledDrillItem(parsed)) out.push(parsed);
		} catch {
			// Skip corrupt JSONL lines gracefully.
		}
	}
	return out;
}

/**
 * Creates a `DrillBankStore` adapter bound to `file` (defaults to `DRILL_FILES.compiled`).
 */
export function createDrillBankStore(file: string = DRILL_FILES.compiled): DrillBankStore {
	return {
		appendDrills(items: ReadonlyArray<CompiledDrillItem>): number {
			if (items.length === 0) return 0;
			const knownIds = new Set(readAllDrills(file).map((item) => item.drillId));
			const toAppend: CompiledDrillItem[] = [];
			for (const item of items) {
				if (!isCompiledDrillItem(item)) continue;
				if (knownIds.has(item.drillId)) continue;
				knownIds.add(item.drillId);
				toAppend.push(item);
			}
			if (toAppend.length === 0) return 0;
			fs.mkdirSync(path.dirname(file), { recursive: true });
			const payload = toAppend.map((item) => JSON.stringify(item)).join("\n") + "\n";
			fs.appendFileSync(/* turbopackIgnore: true */ file, payload, "utf-8");
			return toAppend.length;
		},

		readDrills(filter: DrillBankFilter = {}): CompiledDrillItem[] {
			const items = readAllDrills(file);
			return items.filter((item) => {
				if (!filter.includeRetired && item.retiredAt !== undefined) return false;
				if (filter.courseId !== undefined && item.courseId !== filter.courseId) return false;
				if (filter.nodeId !== undefined && item.nodeId !== filter.nodeId) return false;
				if (filter.questionType !== undefined && item.questionType !== filter.questionType) return false;
				return true;
			});
		},

		rewriteDrills(items: ReadonlyArray<CompiledDrillItem>): void {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			const valid = items.filter(isCompiledDrillItem);
			const body = valid.map((item) => JSON.stringify(item)).join("\n") + (valid.length > 0 ? "\n" : "");
			writeFileAtomicSync(file, body);
			removeLeftoverTemps(file);
		},
	};
}

export const drillBankStore: DrillBankStore = createDrillBankStore();
