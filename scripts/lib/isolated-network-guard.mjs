/**
 * Shared Node-only network boundary for isolated tests and server runtimes.
 *
 * Kept separate from `isolated-runtime.mjs` (which owns temporary filesystem
 * setup paths) so Next's server trace never pulls the scratch filesystem
 * helper into the production bundle. Refuses external fetch/socket/DNS
 * destinations while keeping loopback and Unix-socket fixtures usable.
 */
import dns from "node:dns";
import net from "node:net";

const NETWORK_GUARD = Symbol.for("dtudy.isolatedNetworkGuard");

/** True only for loopback names and addresses (localhost, 127.0.0.0/8, ::1). */
function isLoopbackHost(host) {
	if (host === undefined || host === null || host === "") return true;
	let value = String(host).trim().toLowerCase();
	if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
	if (value.endsWith(".")) value = value.slice(0, -1);
	if (value === "localhost" || value.endsWith(".localhost")) return true;
	if (net.isIP(value) === 4) return value.split(".")[0] === "127";
	if (net.isIP(value) === 6) {
		try {
			const normalized = new URL(`http://[${value}]`).hostname.slice(1, -1);
			if (normalized === "::1") return true;
			const mapped = normalized.match(/^::ffff:(.+(?::.+)?)$/i);
			if (!mapped) return false;
			const tail = mapped[1];
			if (net.isIP(tail) === 4) return tail.split(".")[0] === "127";
			const groups = tail.split(":");
			if (groups.length === 2 && groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) {
				const high = Number.parseInt(groups[0], 16);
				return (high >> 8) === 127;
			}
			return false;
		} catch {
			return false;
		}
	}
	return false;
}

function blockedNetworkError(target) {
	const error = new Error(`Network access to ${target} is blocked in the isolated test runtime`);
	error.code = "ECONNREFUSED";
	return error;
}

function wrapLookup(lookup, target) {
	return function guardedLookup(hostname, options, callback) {
		if (typeof options === "function") {
			callback = options;
			options = {};
		}
		const guardedCallback = (error, address, family) => {
			if (error) {
				callback(error, address, family);
				return;
			}
			const addresses = Array.isArray(address) ? address : [{ address, family }];
			if (addresses.some((entry) => !isLoopbackHost(entry?.address))) {
				callback(blockedNetworkError(target));
				return;
			}
			callback(null, address, family);
		};
		try {
			return lookup.call(this, hostname, options, guardedCallback);
		} catch (error) {
			callback(error);
		}
	};
}

function copyNormalizedArray(source, options) {
	const copy = source.slice();
	copy[0] = options;
	for (const symbol of Object.getOwnPropertySymbols(source)) {
		const descriptor = Object.getOwnPropertyDescriptor(source, symbol);
		if (descriptor) Object.defineProperty(copy, symbol, descriptor);
	}
	return copy;
}

function guardConnectArguments(args) {
	const [first, second] = args;
	if (Array.isArray(first) && first[0] && typeof first[0] === "object") {
		// Node's net.connect/http clients pass a normalized [options, cb] array
		// carrying an internal symbol. Preserve it when rewriting lookup.
		const options = first[0];
		if (options.path && options.port === undefined) return { args, target: "unix socket" };
		const host = options.host ?? "localhost";
		if (typeof options.lookup === "function") {
			const guarded = { ...options, lookup: wrapLookup(options.lookup, host) };
			return { args: [copyNormalizedArray(first, guarded), ...args.slice(1)], target: host };
		}
		if (isLoopbackHost(host)) return { args, target: host };
		return { blocked: host };
	}
	if (typeof first === "string") return { args, target: "unix socket" };
	if (typeof first === "number") {
		const host = typeof second === "string" ? second : "localhost";
		if (!isLoopbackHost(host)) return { blocked: host };
		return { args, target: host };
	}
	if (!first || typeof first !== "object") return { args, target: "connection" };
	if (first.path && first.port === undefined) return { args, target: "unix socket" };
	const host = first.host ?? "localhost";
	if (typeof first.lookup === "function") {
		const guarded = { ...first, lookup: wrapLookup(first.lookup, host) };
		return { args: [guarded, ...args.slice(1)], target: host };
	}
	if (isLoopbackHost(host)) return { args, target: host };
	return { blocked: host };
}

/**
 * Install a process-level network boundary for isolated tests and checks:
 * external fetch/socket/DNS destinations are refused, while loopback and
 * Unix-socket fixtures (and the usual test fetch/connect controls) remain
 * usable. Idempotent; returns the installed guard state.
 */
export function installIsolatedNetworkGuard() {
	if (globalThis[NETWORK_GUARD]) return globalThis[NETWORK_GUARD];

	const originalFetch = globalThis.fetch;
	const originalSocketConnect = net.Socket.prototype.connect;
	const originalLookup = dns.lookup;
	const originalPromiseLookup = dns.promises?.lookup;
	const dnsResolveMethods = [
		"resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa", "resolveCname",
		"resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTxt",
	];
	const originalResolvers = new Map();
	for (const method of dnsResolveMethods) {
		if (typeof dns[method] === "function") originalResolvers.set(method, dns[method]);
	}
	const originalPromiseResolvers = new Map();
	for (const method of dnsResolveMethods) {
		const fn = dns.promises?.[method];
		if (typeof fn === "function") originalPromiseResolvers.set(method, fn);
	}

	const guardedFetch = function guardedFetch(input, init) {
		let url;
		try {
			const raw = typeof input === "string" || input instanceof URL ? input : input?.url;
			if (raw !== undefined) url = new URL(raw);
		} catch {
			// Relative or non-URL inputs are left for the underlying implementation.
		}
		if (url && ["http:", "https:", "ws:", "wss:"].includes(url.protocol) && !isLoopbackHost(url.hostname)) {
			return Promise.reject(new TypeError("fetch failed", { cause: blockedNetworkError(url.host) }));
		}
		return originalFetch.call(this, input, init);
	};
	globalThis.fetch = guardedFetch;

	net.Socket.prototype.connect = function guardedSocketConnect(...args) {
		const guarded = guardConnectArguments(args);
		if (guarded.blocked) {
			const error = blockedNetworkError(guarded.blocked);
			process.nextTick(() => this.destroy(error));
			return this;
		}
		return originalSocketConnect.apply(this, guarded.args);
	};

	const guardedDnsLookup = function guardedDnsLookup(hostname, options, callback) {
		if (typeof options === "function") {
			callback = options;
			options = undefined;
		}
		if (!isLoopbackHost(hostname)) {
			const error = blockedNetworkError(hostname);
			error.code = "ENOTFOUND";
			error.hostname = hostname;
			process.nextTick(() => callback(error));
			return;
		}
		return originalLookup.call(this, hostname, options, callback);
	};
	dns.lookup = guardedDnsLookup;

	if (typeof originalPromiseLookup === "function") {
		dns.promises.lookup = async function guardedPromiseLookup(hostname, options) {
			if (!isLoopbackHost(hostname)) {
				const error = blockedNetworkError(hostname);
				error.code = "ENOTFOUND";
				error.hostname = hostname;
				throw error;
			}
			return originalPromiseLookup.call(this, hostname, options);
		};
	}

	for (const [method, original] of originalResolvers) {
		dns[method] = function guardedDnsResolve(hostname, ...args) {
			const callback = args.findLast((value) => typeof value === "function");
			if (!isLoopbackHost(hostname) && typeof callback === "function") {
				const error = blockedNetworkError(hostname);
				error.code = "ENOTFOUND";
				error.hostname = hostname;
				process.nextTick(() => callback(error));
				return;
			}
			return original.call(this, hostname, ...args);
		};
	}
	for (const [method, original] of originalPromiseResolvers) {
		dns.promises[method] = async function guardedPromiseResolve(hostname, ...args) {
			if (!isLoopbackHost(hostname)) {
				const error = blockedNetworkError(hostname);
				error.code = "ENOTFOUND";
				error.hostname = hostname;
				throw error;
			}
			return original.call(this, hostname, ...args);
		};
	}

	const state = {
		restore() {
			globalThis.fetch = originalFetch;
			net.Socket.prototype.connect = originalSocketConnect;
			dns.lookup = originalLookup;
			if (typeof originalPromiseLookup === "function") dns.promises.lookup = originalPromiseLookup;
			for (const [method, original] of originalResolvers) dns[method] = original;
			for (const [method, original] of originalPromiseResolvers) dns.promises[method] = original;
			delete globalThis[NETWORK_GUARD];
		},
	};
	Object.defineProperty(globalThis, NETWORK_GUARD, { value: state, configurable: true });
	return state;
}
