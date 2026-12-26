import { tex, dvi2svg, BrowserResourceLoader } from "isomorphic-tikzjax";
import { checkSource, checkSvgSize } from "./contract.ts";
import { prepareTexSource } from "./tex-source.ts";
import { isTexCompilationFailure, texErrorMessage, type TexFailureKind } from "./tex-diagnostics.ts";

const worker = globalThis as unknown as {
  onmessage: ((event: MessageEvent<{ id: number; source: string; resourcesUrl: string }>) => void) | null;
  postMessage(value: unknown): void;
};
let loader: BrowserResourceLoader | undefined;
let resourceUrl: string | undefined;
worker.onmessage = async ({ data }) => {
  let kind: TexFailureKind = "infrastructure";
  try {
    try { checkSource("tikz", data.source); } catch (error) { kind = "limit"; throw error; }
    // Always use the plugin's explicit local resource root, never the package CDN default.
    const url = new URL(data.resourcesUrl);
    if (url.origin !== new URL(import.meta.url).origin) throw new Error("TeX resources must be local plugin assets.");
    if (!loader || resourceUrl !== url.href) { resourceUrl = url.href; loader = new BrowserResourceLoader(url.href); }
    let dvi: Awaited<ReturnType<typeof tex>>;
    try {
      dvi = await tex(prepareTexSource(data.source), { showConsole: false }, loader);
    } catch (error) {
      kind = isTexCompilationFailure(error) ? "compile" : "infrastructure";
      throw error;
    }
    // The library's DOM parse is NOT a sanitizer. Our main-thread static SVG
    // rebuilder is the only admission path to the page. No DOM/SVGO runs here.
    let svg: string;
    try {
      const raw = await dvi2svg(dvi, { disableSanitize: true, embedFontCss: false });
      // This pinned DVI writer omits the single outer closing SVG tag (its usual
      // HTML parser repairs it). Close only that known fragment shape, then use
      // strict inert XML parsing in our sanitizer; never parse generated HTML.
      svg = /^<svg\b/.test(raw) && (raw.match(/<svg\b/g) ?? []).length === 1 && !/<\/svg\s*>/.test(raw) ? raw + "</svg>" : raw;
      checkSvgSize(svg);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      kind = /2 MiB|exceeds the/i.test(message) ? "limit" : "infrastructure";
      throw error;
    }
    worker.postMessage({ id: data.id, svg });
  } catch (error) {
    worker.postMessage({ id: data.id, error: texErrorMessage(error, data.source), errorKind: kind });
  }
};
