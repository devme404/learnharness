/**
 * Initial auto-fit stays framed when the graph pane changes size (e.g. the
 * sidebar finishes opening or a viewport capture changes size). Once the
 * learner moves the camera, or a persisted camera is restored, resize keeps
 * the existing center-anchor policy instead of re-fitting.
 */
import assert from "node:assert/strict";
import { it } from "node:test";
import { parseHTML } from "linkedom";
import { zoomIdentity } from "d3-zoom";
import { GraphCanvasRenderer, type CanvasData } from "../components/graph-canvas.ts";

it("initial fit re-frames across pane resizes, but a user camera move keeps its zoom", async () => {
	const dom = parseHTML("<html><body></body></html>");
	let resizeCallback: () => void = () => {
		throw new Error("ResizeObserver was not constructed");
	};
	class ResizeObserver {
		constructor(callback: () => void) {
			resizeCallback = callback;
		}
		observe() {}
		disconnect() {}
	}
	const canvas = dom.document.createElement("canvas") as HTMLCanvasElement & { clientWidth: number; clientHeight: number };
	let width = 600;
	let height = 400;
	Object.defineProperty(canvas, "clientWidth", { configurable: true, get: () => width });
	Object.defineProperty(canvas, "clientHeight", { configurable: true, get: () => height });
	Object.defineProperty(canvas, "width", { configurable: true, writable: true, value: 0 });
	Object.defineProperty(canvas, "height", { configurable: true, writable: true, value: 0 });
	const context = { setTransform() {} } as unknown as CanvasRenderingContext2D;
	Object.defineProperty(canvas, "getContext", { configurable: true, value: () => context });

	const globals = {
		window: dom.window,
		document: dom.document,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		Node: dom.window.Node,
		SVGElement: dom.window.SVGElement,
		ResizeObserver,
		Path2D: class {},
		requestAnimationFrame: () => 1,
		cancelAnimationFrame: () => {},
	};
	const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) {
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	Object.defineProperty(dom.window, "devicePixelRatio", { configurable: true, value: 1 });

	let cameraMoves = 0;
	const renderer = new GraphCanvasRenderer(canvas, {
		onSelect() {},
		onStageClick() {},
		onContext() {},
		onCameraMove() { cameraMoves++; },
		onCommit() {},
	});
	const internals = renderer as unknown as {
		data: CanvasData;
		worldBBox: { minX: number; maxX: number; minY: number; maxY: number };
		fit(): void;
		zoomBehavior: { transform: unknown };
		transform: { k: number; x: number; y: number };
	};
	try {
		internals.data = {
			nodes: [
				{ id: "a", x: -100, y: -50, label: "A" },
				{ id: "b", x: 100, y: 50, label: "B" },
			],
			edges: [],
			clusters: [],
			colors: {
				node: "#000000",
				edge: "#000000",
				label: "#000000",
				hoverText: "#000000",
				clusterLightness: { ring: 42, label: 30 },
			},
			fontFamily: "sans-serif",
		};
		internals.worldBBox = { minX: -100, maxX: 100, minY: -50, maxY: 50 };
		internals.fit();
		assert.equal(cameraMoves, 0, "the automatic fit is not reported/persisted as a user camera move");
		assert.ok(Math.abs(internals.transform.k - 2.6) < 1e-9, `initial fit uses the 600px pane (k=${internals.transform.k})`);

		width = 800;
		resizeCallback();
		assert.ok(Math.abs(internals.transform.k - 3.2) < 1e-9, `auto-fit re-frames the 800px pane (k=${internals.transform.k})`);
		assert.equal(internals.transform.x, 400);
		assert.equal(cameraMoves, 0);

		// A real camera move (e.g. wheel/pan via d3-zoom) takes ownership.
		const d3select = await import("d3-selection");
		d3select.select(canvas).call(
			internals.zoomBehavior.transform as never,
			zoomIdentity.translate(12, -8).scale(2),
		);
		assert.equal(cameraMoves, 1);
		width = 1000;
		resizeCallback();
		assert.equal(internals.transform.k, 2, "post-interaction resize keeps the chosen zoom (center-anchored)");
		assert.equal(cameraMoves, 2, "center-anchor persists the adjusted camera");
	} finally {
		renderer.destroy();
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
});
