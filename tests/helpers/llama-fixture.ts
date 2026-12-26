/** Synthetic llama.cpp config pointing at nonexistent fixture paths. */
import * as path from "node:path";

export function unavailableLlamaConfig(root: string) {
	return {
		mode: "managed" as const,
		serverBinaryPath: path.join(root, "missing-llama-server"),
		modelPath: path.join(root, "missing-embedding-model.gguf"),
	};
}
