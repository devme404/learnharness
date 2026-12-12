/**
 * DOM shims for mounting HostDialog-based surfaces (Sheet/Dialog) under
 * linkedom (frontend-redesign C2).
 *
 * HostDialog pulls in Radix FocusScope and react-remove-scroll:
 * - FocusScope constructs a global MutationObserver,
 * - react-remove-scroll-bar reads window.getComputedStyle() padding/border,
 * - the scroll lock constructs a ResizeObserver.
 * linkedom provides none of them; real browsers do, so this helper only
 * completes the test environment rather than changing product behavior.
 *
 * Usage (after `dom` and the usual global bridges are in place, before the
 * first mount):
 *
 *   installHostDialogShims(dom);
 */
export function installHostDialogShims(dom: { window: Window & typeof globalThis }): void {
	const computedStyle = () => ({
		paddingLeft: "0px",
		paddingRight: "0px",
		paddingTop: "0px",
		paddingBottom: "0px",
		borderLeftWidth: "0px",
		borderRightWidth: "0px",
		overflow: "visible",
		overflowX: "visible",
		overflowY: "visible",
		getPropertyValue: () => "",
	});

	class ShimsResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	}

	class ShimsMutationObserver {
		observe() {}
		disconnect() {}
		takeRecords() {
			return [];
		}
	}

	Object.assign(dom.window, {
		ResizeObserver: ShimsResizeObserver,
		MutationObserver: ShimsMutationObserver,
		getComputedStyle: computedStyle,
	});

	const globalScope = globalThis as Record<string, unknown>;
	if (typeof globalScope.ResizeObserver === "undefined") {
		globalScope.ResizeObserver = ShimsResizeObserver;
	}
	if (typeof globalScope.MutationObserver === "undefined") {
		globalScope.MutationObserver = ShimsMutationObserver;
	}
	if (typeof globalScope.getComputedStyle === "undefined") {
		globalScope.getComputedStyle = computedStyle;
	}
}
