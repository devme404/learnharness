/**
 * Dtudy bounded record-reuse decorators for the upstream plugin agent/task fs
 * stores. Caches are shared across store instances, version-validated against
 * each file's high-resolution identity, cloned on return, and invalidated
 * around every save.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { PluginAgentRecordStore, PluginTaskRecordStore } from "../core/ports.ts";
import type { StoredPluginAgentRecord } from "../core/antigravity-resume.ts";
import type { PluginTaskRecord } from "../core/plugin-workers.ts";
import { BoundedFileRecordCache, cloneCachedRecord, fileVersionFromStat } from "./bounded-file-cache.ts";

const pluginAgentRecordCache = new BoundedFileRecordCache<StoredPluginAgentRecord>({
	maxEntries: 128,
	maxBytes: 16 * 1024 * 1024,
});

const pluginTaskRecordCache = new BoundedFileRecordCache<PluginTaskRecord>({
	maxEntries: 256,
	maxBytes: 16 * 1024 * 1024,
});

function pluginAgentFile(root: string, id: string): string {
	if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid plugin agent identifier");
	return path.join(/* turbopackIgnore: true */ root, `${id}.json`);
}

function pluginTaskFile(root: string, id: string): string {
	if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid plugin task id");
	return path.join(/* turbopackIgnore: true */ root, `${id}.json`);
}

function pluginTaskDirectoryExists(root: string): boolean {
	let stat: fs.Stats;
	try { stat = fs.lstatSync(root); } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe plugin task store directory");
	return true;
}

export function decoratePluginAgentRecordStore(
	base: PluginAgentRecordStore,
	directory: string,
): PluginAgentRecordStore {
	const root = path.resolve(/* turbopackIgnore: true */ directory);
	let decorated!: PluginAgentRecordStore;
	const get = (id: string): StoredPluginAgentRecord | null => {
		const file = pluginAgentFile(root, id);
		let version: string | undefined;
		let bytes = 0;
		try {
			const stat = fs.statSync(/* turbopackIgnore: true */ file, { bigint: true });
			if (stat.isFile()) {
				version = fileVersionFromStat(stat);
				bytes = Number(stat.size);
				const cached = pluginAgentRecordCache.get(file, version);
				if (cached !== undefined) return cloneCachedRecord(cached);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				pluginAgentRecordCache.delete(file);
				return null;
			}
			throw error;
		}
		try {
			const record = base.get(id);
			if (!record) {
				pluginAgentRecordCache.delete(file);
				return null;
			}
			if (version !== undefined) pluginAgentRecordCache.set(file, version, record, bytes);
			return cloneCachedRecord(record);
		} catch (error) {
			pluginAgentRecordCache.delete(file);
			throw error;
		}
	};
	decorated = {
		...base,
		get,
		list() {
			return fs.readdirSync(/* turbopackIgnore: true */ root).filter((name) => name.endsWith(".json")).sort().map((name) => {
				const id = name.slice(0, -5);
				const record = decorated.get(id);
				if (!record) throw new Error(`Plugin agent record disappeared while loading: ${id}`);
				return record;
			});
		},
		save(record) {
			const file = pluginAgentFile(root, record.id);
			try {
				base.save(record);
			} finally {
				pluginAgentRecordCache.delete(file);
			}
		},
	};
	return decorated;
}

export function decoratePluginTaskRecordStore(
	base: PluginTaskRecordStore,
	directory: string,
): PluginTaskRecordStore {
	const root = path.resolve(/* turbopackIgnore: true */ directory);
	let decorated!: PluginTaskRecordStore;
	const get = (id: string): PluginTaskRecord | null => {
		const file = pluginTaskFile(root, id);
		if (!pluginTaskDirectoryExists(root)) return null;
		let version: string | undefined;
		let bytes = 0;
		try {
			const stat = fs.lstatSync(file, { bigint: true });
			if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Unsafe plugin task file: ${id}`);
			version = fileVersionFromStat(stat);
			bytes = Number(stat.size);
			const cached = pluginTaskRecordCache.get(file, version);
			if (cached !== undefined) return cloneCachedRecord(cached);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				pluginTaskRecordCache.delete(file);
				return null;
			}
			pluginTaskRecordCache.delete(file);
			throw error;
		}
		try {
			const record = base.get(id);
			if (!record) {
				pluginTaskRecordCache.delete(file);
				return null;
			}
			if (version !== undefined) pluginTaskRecordCache.set(file, version, record, bytes);
			return cloneCachedRecord(record);
		} catch (error) {
			pluginTaskRecordCache.delete(file);
			throw error;
		}
	};
	decorated = {
		...base,
		get,
		list() {
			if (!pluginTaskDirectoryExists(root)) return [];
			let files: string[];
			try { files = fs.readdirSync(/* turbopackIgnore: true */ root); } catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
				throw error;
			}
			return files.filter((name) => name.endsWith(".json")).sort().map((name) => {
				const record = decorated.get(name.slice(0, -5));
				if (!record) throw new Error(`Plugin task disappeared during list: ${name}`);
				return record;
			});
		},
		save(record) {
			const file = pluginTaskFile(root, record.id);
			try {
				base.save(record);
			} finally {
				pluginTaskRecordCache.delete(file);
			}
		},
	};
	return decorated;
}
