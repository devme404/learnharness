export interface IsolatedRuntime {
	root: string;
	env: Record<string, string> & { NODE_ENV: "test" };
	/** Idempotent synchronous teardown; also registered as a parent exit hook. */
	cleanup(): void;
}

export function createIsolatedRuntime(prefix?: string): IsolatedRuntime;

export { type IsolatedNetworkGuard, installIsolatedNetworkGuard } from "./isolated-network-guard.mjs";
