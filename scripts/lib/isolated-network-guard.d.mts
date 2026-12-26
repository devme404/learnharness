export interface IsolatedNetworkGuard {
	restore(): void;
}

/** Refuse external network destinations while keeping loopback/Unix fixtures usable. */
export function installIsolatedNetworkGuard(): IsolatedNetworkGuard;
