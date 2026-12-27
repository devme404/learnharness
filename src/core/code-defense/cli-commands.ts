/**
 * Pure Code Defense CLI command formatting helpers (browser-safe, zero Node/IO).
 */

export interface CodeDefenseCliCommands {
	hookInstall: string;
	capture: string;
	defend: string;
}

export interface FormatCodeDefenseCliCommandsOptions {
	repoPath?: string;
	dataDir?: string;
}

const NEEDS_SHELL_QUOTING = /[\s"'$`\\;&|<>()]/;

/**
 * Quote a CLI argument only when it contains whitespace or shell metacharacters.
 */
function formatShellArg(value: string): string {
	const trimmed = value.trim();
	if (!trimmed) return "";
	return NEEDS_SHELL_QUOTING.test(trimmed) ? JSON.stringify(trimmed) : trimmed;
}

/**
 * Build copy-ready `npm run dtudy -- ...` commands for Code Defense setup.
 */
export function formatCodeDefenseCliCommands(
	options?: FormatCodeDefenseCliCommandsOptions,
): CodeDefenseCliCommands {
	const repoArg = options?.repoPath?.trim()
		? formatShellArg(options.repoPath)
		: "<repoPath>";
	const dataDirArg = options?.dataDir?.trim()
		? ` --data-dir ${formatShellArg(options.dataDir)}`
		: "";

	return {
		hookInstall: `npm run dtudy -- hook-install --repo ${repoArg}${dataDirArg}`,
		capture: `npm run dtudy -- capture --repo ${repoArg}${dataDirArg} -- <command>`,
		defend: `npm run dtudy -- defend --repo ${repoArg}${dataDirArg}`,
	};
}
