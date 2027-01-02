"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface PdfRenderTask {
  cancel?: () => void;
  promise: Promise<void>;
}

interface PdfDocumentLike {
  numPages: number;
  getPage(page: number): Promise<{
    getViewport(options: { scale: number }): { width: number; height: number };
    render(params: { canvasContext: CanvasRenderingContext2D; viewport: unknown }): PdfRenderTask;
    cleanup(): void;
  }>;
}

interface PdfLoadingTaskLike {
  promise: Promise<PdfDocumentLike>;
  destroy(): Promise<void>;
}

export interface PdfOriginalViewerProps {
  courseId: string;
  kind: "course_file" | "mineru" | "local_file";
  sourceId: string;
  revision: string;
  bindingKey?: string;
  /** Controlled page (1-based) and zoom retained by the material panel. */
  page: number;
  onPageChange: (page: number) => void;
  zoom: number;
  onZoomChange: (zoom: number) => void;
  fitWidth?: boolean;
  onFitWidthChange?: (fit: boolean) => void;
  onTotalPages?: (total: number) => void;
  onError?: (message: string | null) => void;
  className?: string;
}

function friendlyPdfError(err: unknown): string {
  const name = (err as { name?: unknown } | null)?.name;
  const message = err instanceof Error ? err.message : String(err);
  if (name === "PasswordException" || /password|encrypted/i.test(message)) {
    return "This PDF is password-protected and cannot be previewed.";
  }
  return "This PDF is corrupted or cannot be previewed.";
}

/**
 * Controlled PDF original viewer. Bytes are fetched only for the selected
 * material via the course-scoped route; a single local worker/font set renders
 * one page at a time and releases old canvases. Viewing never calls the model.
 */
export function PdfOriginalViewer({
  courseId,
  kind,
  sourceId,
  revision,
  bindingKey,
  page,
  onPageChange,
  zoom,
  onZoomChange,
  fitWidth: controlledFitWidth,
  onFitWidthChange,
  onTotalPages,
  onError,
  className,
}: PdfOriginalViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const docRef = useRef<PdfDocumentLike | null>(null);
  const loadingTaskRef = useRef<PdfLoadingTaskLike | null>(null);
  const renderTaskRef = useRef<PdfRenderTask | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [totalPages, setTotalPages] = useState<number | null>(null);
  const [pageDraft, setPageDraft] = useState(String(page));
  const [fitLocal, setFitLocal] = useState(false);
  const fitWidth = controlledFitWidth ?? fitLocal;
  const setFitWidth = onFitWidthChange ?? setFitLocal;
  const [width, setWidth] = useState(0);
  const [renderTick, setRenderTick] = useState(0);

  useEffect(() => {
    setPageDraft(String(page));
  }, [page]);

  useEffect(() => {
    onError?.(error);
  }, [error, onError]);

  // Track the available pane width for fit-to-width.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () =>
      setWidth(el.clientWidth || Math.min(window.innerWidth, 800));
    measure();
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  // Fetch bytes + open the document only when this selected material identity
  // (course/kind/source/revision/binding) changes. Unmount aborts and destroys.
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setTotalPages(null);
    onTotalPages?.(0);
    const cleanupTask = () => {
      renderTaskRef.current?.cancel?.();
      renderTaskRef.current = null;
      const task = loadingTaskRef.current;
      loadingTaskRef.current = null;
      docRef.current = null;
      if (task) void task.destroy().catch(() => {});
    };
    cleanupTask();
    const load = async () => {
      try {
        const res = await fetch(
          `/api/materials/${encodeURIComponent(courseId)}/original`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              kind,
              sourceId,
              revision,
              ...(bindingKey ? { bindingKey } : {}),
            }),
            signal: controller.signal,
          },
        );
        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          const message = payload.error ?? `Could not load the PDF (${res.status})`;
          const error = new Error(message) as Error & { materialOriginal?: true };
          error.materialOriginal = true;
          throw error;
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (cancelled) return;
        const pdfjs = (await import(
          /* webpackChunkName: "pdfjs-original" */
          "pdfjs-dist/build/pdf.mjs"
        )) as unknown as {
          GlobalWorkerOptions: { workerSrc: string };
          getDocument(options: Record<string, unknown>): {
            promise: Promise<PdfDocumentLike>;
            destroy(): Promise<void>;
          };
        };
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdfjs/pdf.worker.min.mjs";
        const loadingTask = pdfjs.getDocument({
          data: bytes,
          cMapUrl: "/pdfjs/cmaps/",
          cMapPacked: true,
          standardFontDataUrl: "/pdfjs/standard_fonts/",
          verbosity: 0,
        }) as unknown as PdfLoadingTaskLike;
        loadingTaskRef.current = loadingTask;
        const doc = await loadingTask.promise;
        if (cancelled) {
          void loadingTask.destroy().catch(() => {});
          return;
        }
        docRef.current = doc;
        setTotalPages(doc.numPages);
        onTotalPages?.(doc.numPages);
        if (page < 1 || page > doc.numPages) onPageChange(1);
        setLoading(false);
        setRenderTick((tick) => tick + 1);
      } catch (err) {
        if (cancelled || controller.signal.aborted) return;
        if ((err as { name?: string }).name === "AbortError") return;
        console.error("[pdf-original] load failed:", err);
        setLoading(false);
        if (err instanceof Error && (err as { materialOriginal?: boolean }).materialOriginal) {
          setError(err.message);
        } else if (err instanceof Error && /failed to fetch|networkerror|load failed/i.test(err.message)) {
          setError("Could not read the original PDF (source unavailable).");
        } else {
          setError(friendlyPdfError(err));
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
      controller.abort();
      cleanupTask();
      const canvas = canvasRef.current;
      if (canvas) {
        const context = canvas.getContext("2d");
        context?.clearRect(0, 0, canvas.width, canvas.height);
        canvas.width = 0;
        canvas.height = 0;
      }
    };
    // page/onPageChange/onTotalPages are intentionally not dependencies: the
    // document identity is the binding tuple; page changes re-render below.
  }, [courseId, kind, sourceId, revision, bindingKey]);

  // Render only the current page into one canvas; cancel/release old page work.
  useEffect(() => {
    const doc = docRef.current;
    const canvas = canvasRef.current;
    if (!doc || !canvas || loading || error) return;
    if (page < 1 || page > doc.numPages) return;
    let cancelled = false;
    let pageProxy: Awaited<ReturnType<PdfDocumentLike["getPage"]>> | null = null;
    const run = async () => {
      renderTaskRef.current?.cancel?.();
      renderTaskRef.current = null;
      const context = canvas.getContext("2d");
      if (!context) {
        setError("Cannot render PDF pages in this environment.");
        return;
      }
      try {
        pageProxy = await doc.getPage(page);
        if (cancelled) return;
        const baseViewport = pageProxy.getViewport({ scale: 1 });
        const containerWidth = width || 640;
        const fitScale = containerWidth > 0 ? containerWidth / baseViewport.width : 1;
        const scale = Math.max(0.2, (fitWidth ? fitScale : 1) * zoom);
        const viewport = pageProxy.getViewport({ scale });
        const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
        canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
        canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
        canvas.style.width = `${Math.max(1, Math.floor(viewport.width))}px`;
        canvas.style.height = `${Math.max(1, Math.floor(viewport.height))}px`;
        const renderViewport = pageProxy.getViewport({ scale: scale * dpr });
        const task = pageProxy.render({
          canvasContext: context,
          viewport: renderViewport,
        });
        renderTaskRef.current = task;
        await task.promise;
        if (renderTaskRef.current === task) renderTaskRef.current = null;
      } catch (err) {
        if (cancelled || (err as { name?: string }).name === "RenderingCancelledException") return;
        console.error("[pdf-original] render failed:", err);
        setError(friendlyPdfError(err));
      } finally {
        pageProxy?.cleanup();
      }
    };
    void run();
    return () => {
      cancelled = true;
      renderTaskRef.current?.cancel?.();
      renderTaskRef.current = null;
      pageProxy?.cleanup();
    };
  }, [error, fitWidth, loading, page, renderTick, width, zoom]);

  const commitPageDraft = useCallback(() => {
    const parsed = Number(pageDraft);
    if (!Number.isInteger(parsed) || parsed < 1 || (totalPages !== null && parsed > totalPages)) {
      setError(
        totalPages
          ? `Page number must be between 1 and ${totalPages}.`
          : "Please enter a valid page number.",
      );
      setPageDraft(String(page));
      return;
    }
    setError(null);
    if (parsed !== page) onPageChange(parsed);
    setPageDraft(String(parsed));
  }, [onPageChange, page, pageDraft, totalPages]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
    if (event.key === "ArrowLeft" || event.key === "PageUp") {
      event.preventDefault();
      if (page > 1) onPageChange(page - 1);
    } else if (event.key === "ArrowRight" || event.key === "PageDown") {
      event.preventDefault();
      if (totalPages === null || page < totalPages) onPageChange(page + 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      onPageChange(1);
    } else if (event.key === "End" && (totalPages ?? 0) > 0) {
      event.preventDefault();
      onPageChange(totalPages!);
    }
  };

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      data-testid="pdf-original"
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-card border border-border-subtle bg-surface-canvas p-2 outline-none focus-visible:border-[var(--lh-accent)]",
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="pdf-prev"
          disabled={page <= 1}
          onClick={() => onPageChange(Math.max(1, page - 1))}
        >
          Previous
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="pdf-next"
          disabled={totalPages === null || page >= totalPages}
          onClick={() => onPageChange(totalPages ? Math.min(totalPages, page + 1) : page + 1)}
        >
          Next
        </Button>
        <label className="flex items-center gap-1 text-xs text-ink-secondary">
          Page
          <input
            type="text"
            inputMode="numeric"
            data-testid="pdf-page-input"
            aria-label="PDF page number"
            value={pageDraft}
            onChange={(event) => setPageDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitPageDraft();
              }
            }}
            onBlur={commitPageDraft}
            className="w-12 rounded-control border border-border-subtle bg-surface-canvas px-1.5 py-0.5 text-center text-xs tabular-nums outline-none focus:border-[var(--lh-accent)]"
          />
          /{" "}
          <span data-testid="pdf-total-pages" className="tabular-nums">
            {totalPages ?? "…"}
          </span>
        </label>
        <span className="ml-auto flex items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="pdf-zoom-out"
            onClick={() => onZoomChange(Math.max(0.5, +(zoom - 0.25).toFixed(2)))}
          >
            −
          </Button>
          <span className="text-xs tabular-nums text-ink-secondary" data-testid="pdf-zoom-value">
            {Math.round(zoom * 100)}%
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="pdf-zoom-in"
            onClick={() => onZoomChange(Math.min(4, +(zoom + 0.25).toFixed(2)))}
          >
            +
          </Button>
          <Button
            type="button"
            size="sm"
            variant={fitWidth ? "default" : "outline"}
            data-testid="pdf-fit-width"
            aria-pressed={fitWidth}
            onClick={() => setFitWidth(!fitWidth)}
          >
            Fit width
          </Button>
        </span>
      </div>
      {error ? (
        <p
          role="alert"
          data-testid="pdf-original-error"
          className="m-0 rounded-card border border-danger-border bg-danger-subtle px-3 py-2 text-xs text-danger-fg"
        >
          {error}
        </p>
      ) : loading ? (
        <p className="m-0 px-2 py-8 text-center text-xs text-ink-secondary" data-testid="pdf-original-loading">
          Loading PDF page…
        </p>
      ) : (
        <div className="min-w-0 overflow-auto">
          <canvas
            ref={canvasRef}
            data-testid="pdf-original-canvas"
            data-page={page}
            aria-label={`PDF page ${page}`}
            className="mx-auto block bg-white"
          />
        </div>
      )}
    </div>
  );
}
