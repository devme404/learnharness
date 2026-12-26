#!/usr/bin/env tsx
/**
 * Standalone offline migration for one explicit maintenance-state file.
 *
 * Reads ONLY the file supplied with `--file`. It does not import the server
 * composition root, config.ts, settings, stores or the maintenance scheduler,
 * so no app startup or profile/settings load happens. Dry run is the default.
 *
 * `--apply` verifies the original bytes, writes a unique 0600 byte-exact
 * backup, verifies the backup and unchanged original again, atomically
 * replaces the file with bounded version-2 state (fixed scalar task summaries
 * <= 2 KiB, errors <= 1 KiB UTF-8, known task keys only), and verifies the
 * written fields. A failure preserves the original. Repeating after success is
 * a no-op (idempotent). Console output contains only counts, byte sizes and
 * backup path, never state content.
 *
 * Usage:
 *   node --import tsx scripts/migrate-maintenance-state.ts \
 *     --file /abs/path/to/maintenance-state.json [--apply]
 */

import {
	MaintenanceStateMigrationError,
	migrateMaintenanceStateFile,
} from "../src/server/maintenance-state.ts";

export interface CliOptions {
	filePath: string;
	apply: boolean;
}

export interface CliIo {
	out: (line: string) => void;
	err: (line: string) => void;
}

const USAGE =
	"usage: tsx scripts/migrate-maintenance-state.ts --file <path> [--apply]";

export function parseArgs(argv: readonly string[]): CliOptions {
	let filePath: string | undefined;
	let apply = false;
	let sawFile = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--apply") {
			if (apply) {
				throw new MaintenanceStateMigrationError(["duplicate --apply"]);
			}
			apply = true;
			continue;
		}
		if (arg === "--help" || arg === "-h") {
			throw new MaintenanceStateMigrationError([USAGE]);
		}
		if (arg === "--file" || arg.startsWith("--file=")) {
			if (sawFile) {
				throw new MaintenanceStateMigrationError(["duplicate --file"]);
			}
			const inline = arg.startsWith("--file=")
				? arg.slice("--file=".length)
				: undefined;
			if (inline !== undefined) {
				if (!inline) {
					throw new MaintenanceStateMigrationError([
						"--file needs a non-empty path",
					]);
				}
				filePath = inline;
			} else {
				const next = argv[i + 1];
				if (!next || next.startsWith("--")) {
					throw new MaintenanceStateMigrationError([
						"--file needs a path",
					]);
				}
				i += 1;
				filePath = next;
			}
			sawFile = true;
			continue;
		}
		throw new MaintenanceStateMigrationError([`unknown argument: ${arg}`]);
	}
	if (!filePath) {
		throw new MaintenanceStateMigrationError(["--file is required"]);
	}
	return { filePath, apply };
}

export function main(
	argv: readonly string[],
	io: CliIo = {
		out: (line) => console.log(line),
		err: (line) => console.error(line),
	},
): number {
	let options: CliOptions;
	try {
		options = parseArgs(argv);
	} catch (error) {
		const reasons =
			error instanceof MaintenanceStateMigrationError
				? error.reasons
				: ["invalid arguments"];
		for (const reason of reasons) io.err(`refused: ${reason}`);
		if (!reasons.includes(USAGE)) io.err(USAGE);
		return 1;
	}

	try {
		const result = migrateMaintenanceStateFile(options.filePath, {
			apply: options.apply,
		});
		if (result.status === "noop") {
			io.out("already current (version 2); no changes written");
			return 0;
		}
		if (result.status === "would-migrate") {
			io.out(
				`would migrate: version ${result.originalVersion ?? 1} -> 2 (tasks: ${result.taskCount}, bytes: ${result.originalBytes} -> ${result.migratedBytes})`,
			);
			io.out("dry run: no changes written (pass --apply to migrate)");
			return 0;
		}
		io.out(
			`migrated: version ${result.originalVersion ?? 1} -> 2 (tasks: ${result.taskCount}, bytes: ${result.originalBytes} -> ${result.migratedBytes})`,
		);
		if (result.backupPath) io.out(`backup: ${result.backupPath}`);
		return 0;
	} catch (error) {
		const reasons =
			error instanceof MaintenanceStateMigrationError
				? error.reasons
				: ["migration refused; original file was not replaced"];
		for (const reason of reasons) io.err(`refused: ${reason}`);
		return 1;
	}
}

const entry = process.argv[1] ?? "";
if (
	entry.endsWith("migrate-maintenance-state.ts") ||
	entry.endsWith("migrate-maintenance-state.js")
) {
	process.exitCode = main(process.argv.slice(2));
}
