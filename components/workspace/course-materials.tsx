"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  BookOpenIcon,
  CheckCircle2Icon,
  FileTextIcon,
  FolderOpenIcon,
  PlayIcon,
  SparklesIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { cn } from "@/lib/utils";
import type { CourseScope } from "@/src/core";
import type {
  MaterialItem,
  MaterialList,
  MaterialSelectionRef,
} from "@/src/core";
import { SessionStarter } from "@/components/start-session";
import { PdfOriginalViewer } from "@/components/workspace/pdf-original-viewer";

interface SourceCourseOption {
  id: string;
  name: string;
  code?: string;
  term?: string;
}

interface ReadMaterial {
  kind: MaterialItem["kind"];
  sourceId: string;
  title: string;
  sourceLabel: string;
  revision: string;
  bindingKey?: string;
  sourceSha256?: string;
  markdownSha256?: string;
  text: string;
  pages?: Array<{ page: number; start: number; end: number; text: string }>;
  totalPages?: number;
  page?: number;
  pageCount?: number | null;
}

type Section = "course" | "mineru" | "insights" | "local";

function isPdfItem(item: MaterialItem | undefined): boolean {
  if (!item || item.kind === "insight") return false;
  const name = item.title || item.relativePath || "";
  return /\.pdf$/i.test(name.trim());
}

function selectionCount(text: string): number {
  return [...text].length;
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function MaterialRow({
  item,
  active,
  onSelect,
  disabled,
}: {
  item: MaterialItem;
  active: boolean;
  onSelect: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      data-testid={`material-row-${item.id}`}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        "flex w-full items-start justify-between gap-3 rounded-control border px-2.5 py-2 text-left text-sm disabled:opacity-60",
        active
          ? "border-accent-border bg-surface-subtle"
          : "border-border-subtle hover:bg-surface-hover",
      )}
    >
      <span className="min-w-0">
        <span className="flex min-w-0 items-center gap-1.5">
          {kindIcon(item.kind)}
          <span className="truncate text-ink-primary">{item.title}</span>
          {item.verified ? (
            <span title="Manifest verified" className="shrink-0 text-success-fg">
              <CheckCircle2Icon className="size-3.5" />
            </span>
          ) : null}
        </span>
        <span className="mt-0.5 block truncate text-xs text-ink-tertiary">
          {item.subtitle ?? item.relativePath ?? ""}
        </span>
      </span>
      <span className="shrink-0 text-right text-xs text-ink-tertiary">
        {item.parsedAt ? (
          <span className="block">
            MinerU · {new Date(item.parsedAt).toLocaleDateString()}
          </span>
        ) : null}
        {item.pageCount != null ? (
          <span className="block">{item.pageCount} {item.pageCount === 1 ? "page" : "pages"}</span>
        ) : null}
        {item.sizeBytes != null ? (
          <span className="block">
            {Math.max(1, Math.round(item.sizeBytes / 1024))} KB
          </span>
        ) : null}
        {item.freshness ? (
          <span className="block">{item.freshness}</span>
        ) : null}
      </span>
    </button>
  );
}

function kindIcon(kind: MaterialItem["kind"]) {
  if (kind === "insight")
    return <SparklesIcon className="size-3.5 shrink-0" aria-hidden />;
  if (kind === "mineru")
    return <BookOpenIcon className="size-3.5 shrink-0" aria-hidden />;
  if (kind === "local_file")
    return <FolderOpenIcon className="size-3.5 shrink-0" aria-hidden />;
  return <FileTextIcon className="size-3.5 shrink-0" aria-hidden />;
}

export function CourseMaterials({
  course,
  onSave,
}: {
  course: CourseScope;
  onSave: (patch: Record<string, unknown>) => Promise<boolean>;
}) {
  const router = useRouter();
  const starter = useRef(new SessionStarter());
  const requestRef = useRef(0);
  const readRef = useRef<AbortController | null>(null);
  const [data, setData] = useState<MaterialList | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [localOffset, setLocalOffset] = useState(0);
  const [insightOffset, setInsightOffset] = useState(0);
  const [directory, setDirectory] = useState(course.materialDirectory ?? "");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [query, setQuery] = useState("");
  const [catalog, setCatalog] = useState<{
    status: "ready" | "unavailable";
    items: SourceCourseOption[];
    reason?: string;
  } | null>(null);
  const [candidate, setCandidate] = useState<SourceCourseOption | null>(null);
  const [boundCourse, setBoundCourse] = useState<SourceCourseOption | null>(
    null,
  );
  const [selected, setSelected] = useState<{
    item: MaterialItem;
    read: ReadMaterial | null;
  } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [chapterId, setChapterId] = useState(course.currentChapterId ?? "");
  const [actionBusy, setActionBusy] = useState<"teach" | "extract" | null>(
    null,
  );
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [altPdfText, setAltPdfText] = useState<{
    item: MaterialItem;
    read: ReadMaterial;
  } | null>(null);
  const [altMineru, setAltMineru] = useState<{
    item: MaterialItem;
    read: ReadMaterial;
  } | null>(null);
  const [altLoading, setAltLoading] = useState<"text" | "mineru" | null>(null);
  const [altError, setAltError] = useState<string | null>(null);
  const altReadRef = useRef<AbortController | null>(null);
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [previewTab, setPreviewTab] = useState<"original" | "text" | "mineru">("original");
  const [wideTextTab, setWideTextTab] = useState<"text" | "mineru">("text");
  const [previewWidth, setPreviewWidth] = useState(0);
  const [fitWidth, setFitWidth] = useState(false);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const [selectionStale, setSelectionStale] = useState(false);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const params = new URLSearchParams({
        localOffset: String(localOffset),
        insightOffset: String(insightOffset),
      });
      const res = await fetch(
        `/api/materials/${encodeURIComponent(course.courseId)}?${params}`,
        {
          cache: "no-store",
        },
      );
      const payload = (await res.json().catch(() => ({}))) as MaterialList & {
        error?: string;
      };
      if (request !== requestRef.current) return;
      if (!res.ok)
        throw new Error(payload.error ?? `Materials failed (${res.status})`);
      if (payload.course?.canvasCourseId) {
        try {
          const boundRes = await fetch(
            `/api/sources/courses/${encodeURIComponent(payload.course.canvasCourseId)}`,
            { cache: "no-store" },
          );
          const bound = (await boundRes.json().catch(() => ({}))) as {
            course?: SourceCourseOption;
          };
          if (request !== requestRef.current) return;
          if (boundRes.ok && bound.course) setBoundCourse(bound.course);
          else setBoundCourse(null);
        } catch {
          // A down Personal System must not hide the local-directory list.
          setBoundCourse(null);
        }
      } else {
        setBoundCourse(null);
      }
      setData(payload);
    } catch (err) {
      if (request !== requestRef.current) return;
      setLoadError(errorMessage(err));
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [course.courseId, insightOffset, localOffset]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(
    () => () => {
      readRef.current?.abort();
      altReadRef.current?.abort();
    },
    [],
  );

  useEffect(() => {
    const node = previewRef.current;
    if (!node) return;
    const measure = () => setPreviewWidth(node.clientWidth || window.innerWidth || 0);
    measure();
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(node);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [selected?.item.id]);

  useEffect(() => {
    setDirectory(course.materialDirectory ?? "");
    setSelected(null);
    setPreviewError(null);
    setPage(1);
    setZoom(1);
    setFitWidth(false);
    setAltPdfText(null);
    setAltMineru(null);
    setAltError(null);
    setAltLoading(null);
    altReadRef.current?.abort();
    setSelectionStale(false);
    setChapterId(course.currentChapterId ?? "");
    setLocalOffset(0);
    setInsightOffset(0);
  }, [course.courseId, course.materialDirectory, course.currentChapterId]);

  const save = async (patch: Record<string, unknown>) => {
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      const ok = await onSave(patch);
      if (!ok) throw new Error("The source change was not accepted");
      setSaved(true);
      setLocalOffset(0);
      setInsightOffset(0);
      await load();
      return true;
    } catch (err) {
      setSaveError(errorMessage(err));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const search = async () => {
    setCatalog(null);
    try {
      const res = await fetch(
        `/api/sources/courses?q=${encodeURIComponent(query.trim())}`,
        {
          cache: "no-store",
        },
      );
      const payload = (await res.json()) as {
        status: "ready" | "unavailable";
        items: SourceCourseOption[];
        reason?: string;
      };
      setCatalog(payload);
    } catch {
      setCatalog({
        status: "unavailable",
        items: [],
        reason: "Source unavailable for now",
      });
    }
  };

  const select = async (item: MaterialItem) => {
    readRef.current?.abort();
    altReadRef.current?.abort();
    const controller = new AbortController();
    readRef.current = controller;
    setSelected({ item, read: null });
    setPreviewError(null);
    setAltPdfText(null);
    setAltMineru(null);
    setAltError(null);
    setAltLoading(null);
    setPage(1);
    setZoom(1);
    setFitWidth(false);
    setPreviewTab(isPdfItem(item) ? "original" : "text");
    setWideTextTab(item.kind === "mineru" ? "mineru" : "text");
    setStart(0);
    setEnd(0);
    setSelectionStale(false);
    setActionMessage(null);
    setActionError(null);
    try {
      const res = await fetch(
        `/api/materials/${encodeURIComponent(course.courseId)}/read`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: item.kind, sourceId: item.id }),
          signal: controller.signal,
        },
      );
      const payload = (await res.json().catch(() => ({}))) as ReadMaterial & {
        error?: string;
      };
      if (controller.signal.aborted) return;
      if (!res.ok)
        throw new Error(payload.error ?? `Read failed (${res.status})`);
      setSelected({ item, read: payload });
    } catch (err) {
      if ((err as { name?: string }).name === "AbortError") return;
      setPreviewError(errorMessage(err));
    }
  };

  const loadAltRead = async (kind: "text" | "mineru", item: MaterialItem) => {
    altReadRef.current?.abort();
    const controller = new AbortController();
    altReadRef.current = controller;
    setAltLoading(kind);
    setAltError(null);
    try {
      const res = await fetch(
        `/api/materials/${encodeURIComponent(course.courseId)}/read`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: item.kind, sourceId: item.id }),
          signal: controller.signal,
        },
      );
      const payload = (await res.json().catch(() => ({}))) as ReadMaterial & {
        error?: string;
      };
      if (controller.signal.aborted) return;
      if (!res.ok) throw new Error(payload.error ?? `Read failed (${res.status})`);
      if (kind === "mineru") setAltMineru({ item, read: payload });
      else setAltPdfText({ item, read: payload });
    } catch (err) {
      if ((err as { name?: string }).name === "AbortError") return;
      setAltError(errorMessage(err));
    } finally {
      if (!controller.signal.aborted) setAltLoading(null);
    }
  };

  const psData = data?.personalSystem;
  const selectedPdf = Boolean(selected && isPdfItem(selected.item));
  const basePdfItem =
    selected && psData
      ? selected.item.kind === "mineru"
        ? psData.items.find(
            (item) =>
              item.kind === "course_file" &&
              item.relativePath === selected.item.relativePath,
          )
        : selectedPdf
          ? selected.item
          : undefined
      : undefined;
  const matchedMineru =
    selected && psData && selected.item.kind !== "mineru" && selectedPdf
      ? psData.mineru.find(
          (item) =>
            item.relativePath === selected.item.relativePath &&
            item.title === selected.item.title,
        ) ??
        psData.mineru.find(
          (item) => item.relativePath === selected.item.relativePath,
        )
      : undefined;
  const hasOriginal = Boolean(
    selected &&
      selected.read &&
      (selected.item.kind === "mineru"
        ? selectedPdf && basePdfItem
        : selectedPdf &&
          (selected.item.kind === "course_file" ||
            selected.item.kind === "local_file")),
  );
  const pdfTextRead =
    selected?.item.kind === "course_file" || selected?.item.kind === "local_file"
      ? (selected.read ?? null)
      : (altPdfText?.read ?? null);
  const pdfTextItem =
    selected?.item.kind === "course_file" || selected?.item.kind === "local_file"
      ? selected.item
      : (altPdfText?.item ?? basePdfItem);
  const mineruRead =
    selected?.item.kind === "mineru"
      ? (selected.read ?? null)
      : (altMineru?.read ?? null);
  const mineruItem =
    selected?.item.kind === "mineru"
      ? selected.item
      : (altMineru?.item ?? matchedMineru);
  const hasPdfText = Boolean(
    hasOriginal &&
      basePdfItem &&
      (basePdfItem.kind === "course_file" || basePdfItem.kind === "local_file"),
  );
  const hasMineru = Boolean(
    selected &&
      (selected.item.kind === "mineru" ||
        (matchedMineru && selectedPdf)),
  );
  const wideLayout = previewWidth >= 1000 && hasOriginal;
  const effectiveWideTextTab =
    wideTextTab === "mineru" && hasMineru ? "mineru" : "text";
  const narrowTab =
    previewTab === "original" && hasOriginal
      ? "original"
      : previewTab === "mineru" && hasMineru
        ? "mineru"
        : hasPdfText || !hasOriginal
          ? "text"
          : hasMineru
            ? "mineru"
            : "original";
  const bodyKind: "none" | "text" | "mineru" =
    !selected?.read
      ? "none"
      : !hasOriginal
        ? selected.item.kind === "mineru"
          ? "mineru"
          : "text"
        : wideLayout
          ? effectiveWideTextTab
          : narrowTab === "original"
            ? "none"
            : narrowTab;
  const bodyRead =
    bodyKind === "mineru"
      ? mineruRead
      : bodyKind === "text"
        ? hasOriginal
          ? pdfTextRead
          : (selected?.read ?? null)
        : null;
  const bodyItem =
    bodyKind === "mineru"
      ? mineruItem
      : bodyKind === "text"
        ? hasOriginal
          ? pdfTextItem
          : (selected?.item ?? undefined)
        : undefined;
  const bodyIsPdfText = Boolean(
    bodyRead?.pages?.length && bodyItem && bodyItem.kind !== "mineru",
  );
  const bodyLoading =
    (bodyKind === "text" && hasOriginal && !pdfTextRead && altLoading === "text") ||
    (bodyKind === "mineru" && !mineruRead && altLoading === "mineru");
  const bodyLoadError =
    (bodyKind === "text" && hasOriginal && !pdfTextRead) ||
    (bodyKind === "mineru" && !mineruRead)
      ? altError
      : null;

  const clearSelection = () => {
    setStart(0);
    setEnd(0);
    setActionError(null);
    setSelectionStale(false);
  };

  const chooseNarrowTab = (tab: "original" | "text" | "mineru") => {
    clearSelection();
    setPreviewTab(tab);
    if (tab === "text" && hasOriginal && !pdfTextRead && basePdfItem) {
      void loadAltRead("text", basePdfItem);
    }
    if (tab === "mineru" && !mineruRead && matchedMineru) {
      void loadAltRead("mineru", matchedMineru);
    }
  };

  const chooseWideTextTab = (tab: "text" | "mineru") => {
    clearSelection();
    setWideTextTab(tab);
    if (tab === "text" && !pdfTextRead && basePdfItem) {
      void loadAltRead("text", basePdfItem);
    }
    if (tab === "mineru" && !mineruRead && matchedMineru) {
      void loadAltRead("mineru", matchedMineru);
    }
  };

  const syncSelection = (element: HTMLTextAreaElement) => {
    setStart(element.selectionStart ?? 0);
    setEnd(element.selectionEnd ?? 0);
    setSelectionStale(false);
  };

  const selectionPages =
    bodyRead?.pages?.length && end > start
      ? bodyRead.pages.filter((item) => item.end > start && item.start < end)
      : [];
  const selectionCrossPage = selectionPages.length > 1;
  const selectionPage =
    selectionPages.length === 1 ? selectionPages[0]!.page : undefined;

  const selection = (): MaterialSelectionRef | null => {
    if (!bodyRead || !bodyItem || !bodyRead.text) return null;
    const text = bodyRead.text.slice(start, end);
    if (!text.trim()) {
      setActionError("Select some text in the preview first.");
      return null;
    }
    if (selectionCrossPage) {
      setActionError(
        `Selection spans pages ${selectionPages[0]!.page}–${selectionPages[selectionPages.length - 1]!.page}; select within one page.`,
      );
      return null;
    }
    if (selectionCount(text) > 12000) {
      setActionError("Selection exceeds 12,000 characters. Narrow it down.");
      return null;
    }
    return {
      kind: bodyItem.kind,
      sourceId: bodyItem.id,
      revision: bodyRead.revision,
      start,
      end,
      text,
      ...(selectionPage ? { page: selectionPage } : {}),
    };
  };

  const teach = async () => {
    if (selectionStale) {
      setActionError("The material or binding changed. Select the passage again before submitting.");
      return;
    }
    const ref = selection();
    if (!ref || !chapterId) {
      if (!chapterId) setActionError("Choose a target chapter first.");
      return;
    }
    setActionBusy("teach");
    setActionError(null);
    setActionMessage(null);
    try {
      const href = await starter.current.start(
        {
          title: `Study: ${selected?.item.title ?? "selected material"}`,
          learningContext: {
            courseId: course.courseId,
            chapterId,
            material: ref,
          },
        },
        fetch,
      );
      router.push(href);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setActionBusy(null);
    }
  };

  const extract = async () => {
    if (selectionStale) {
      setActionError("The material or binding changed. Select the passage again before submitting.");
      return;
    }
    const ref = selection();
    if (!ref || !chapterId) {
      if (!chapterId) setActionError("Choose a target chapter first.");
      return;
    }
    setActionBusy("extract");
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await fetch("/api/maintenance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "run",
          kind: "chapter_materialize",
          chapterId,
          sourceText: "",
          material: { courseId: course.courseId, ...ref },
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        result?: {
          addedNodeIds?: string[];
          linkedNodeIds?: string[];
          stale?: boolean;
          staleReason?: string;
        };
      };
      if (!res.ok) {
        if (payload.code === "material_changed" || payload.code === "stale") {
          setSelectionStale(true);
          setActionError("The material or source binding changed. The old selection can no longer be submitted; select again.");
          return;
        }
        throw new Error(payload.error ?? `Extraction failed (${res.status})`);
      }
      if (payload.result?.stale) {
        setSelectionStale(true);
        setActionMessage(
          payload.result.staleReason ?? "The chapter changed during extraction; no concepts were written.",
        );
        return;
      }
      const created = payload.result?.addedNodeIds?.length ?? 0;
      const linked = payload.result?.linkedNodeIds?.length ?? 0;
      setActionMessage(`Extracted ${created} new and linked ${linked} concepts.`);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setActionBusy(null);
    }
  };

  const selectedText =
    bodyRead && end > start ? bodyRead.text.slice(start, end) : "";
  const selectedCount = selectionCount(selectedText);
  const selectedPageLabel = selectionCrossPage
    ? `Pages ${selectionPages[0]!.page}–${selectionPages[selectionPages.length - 1]!.page}`
    : selectionPage
      ? `Page ${selectionPage}`
      : bodyIsPdfText
        ? "PDF text"
        : bodyKind === "mineru"
          ? "Full-text parse (no reliable page mapping)"
          : undefined;
  const targetChapterTitle =
    data?.course?.chapters?.find((chapter) => chapter.id === chapterId)?.title ??
    "No chapter selected";

  const renderBody = () => {
    if (bodyLoading) {
      return <p className="m-0 text-xs text-ink-secondary">Loading text…</p>;
    }
    if (bodyLoadError) {
      return (
        <p role="alert" className="m-0 text-xs text-danger-fg">
          {bodyLoadError}
        </p>
      );
    }
    if (!bodyRead || !bodyItem) {
      return (
        <p className="m-0 text-xs text-ink-secondary">
          Choose a text source to read it and select a passage here.
        </p>
      );
    }
    return (
      <>
        <p className="m-0 text-xs text-ink-secondary" data-testid="material-source-label">
          {bodyItem.title} · {bodyRead.sourceLabel}
          {bodyRead.pages?.length
            ? ` · PDF · ${bodyRead.totalPages ?? bodyRead.pages.length} pages`
            : ""}
          {bodyKind === "mineru" ? " · Full-text parse (no reliable page mapping)" : ""}
        </p>
        {bodyRead.text ? (
          <textarea
            readOnly
            data-testid="material-preview-text"
            data-source-kind={bodyItem.kind}
            aria-label="Material text"
            value={bodyRead.text}
            onSelect={(event) => syncSelection(event.currentTarget)}
            onMouseUp={(event) => syncSelection(event.currentTarget)}
            onKeyUp={(event) => syncSelection(event.currentTarget)}
            className="mt-2 min-h-64 w-full resize-y rounded-card border border-border-subtle bg-surface-canvas px-3 py-2 font-sans text-xs leading-relaxed outline-none focus:border-[var(--lh-accent)]"
          />
        ) : (
          <p className="m-0 mt-2 text-xs text-ink-secondary">
            No extractable text layer. The original is still viewable, or choose a valid MinerU result.
          </p>
        )}
      </>
    );
  };
  const ps = data?.personalSystem;
  const insights = data?.insights;
  const local = data?.local;

  return (
    <div
      className="flex min-w-0 flex-col gap-4"
      data-testid="course-materials-tab"
    >
      {loadError ? (
        <p
          role="alert"
          className="rounded-card border border-danger-border bg-danger-subtle px-3 py-2 text-xs text-danger-fg"
        >
          {loadError}
        </p>
      ) : null}

      <section className="min-w-0 rounded-card border border-border-subtle bg-surface-elevated p-4">
        <h3 className="text-sm font-medium text-ink-primary">Canvas source</h3>
        <p className="mt-1 text-xs text-muted-foreground">
          Binding is an explicit choice: search Personal System&apos;s courses
          and confirm the exact name, code and id. Nothing is matched by name or
          code automatically.
        </p>
        {course.canvasCourseId ? (
          <div
            className="mt-3 flex flex-wrap items-center gap-3"
            data-testid="course-canvas-bound"
          >
            <div className="min-w-0">
              <p className="truncate text-sm text-ink-primary">
                {boundCourse?.name ?? course.canvasCourseId}
              </p>
              <p className="text-xs text-ink-secondary">
                {boundCourse?.code ? `${boundCourse.code} · ` : ""}
                <span className="tabular-nums">{course.canvasCourseId}</span>
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="course-canvas-unbind"
              disabled={saving}
              onClick={() => void save({ canvasCourseId: null })}
            >
              Unlink
            </Button>
          </div>
        ) : (
          <div className="mt-3 flex flex-col gap-2">
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                type="text"
                data-testid="course-source-search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void search();
                  }
                }}
                placeholder="Course name or code"
                className="min-w-0 flex-1 rounded-card border border-border-subtle bg-surface-canvas px-3 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
              />
              <Button type="button" size="sm" onClick={() => void search()}>
                Search
              </Button>
            </div>
            {catalog ? (
              <div
                data-testid="course-source-catalog"
                className="flex flex-col gap-1"
              >
                {catalog.status === "unavailable" ? (
                  <p className="text-xs text-ink-secondary">
                    {catalog.reason ?? "Source unavailable for now。"}
                  </p>
                ) : catalog.items.length === 0 ? (
                  <p className="text-xs text-ink-secondary">
                    No matching course sources.
                  </p>
                ) : (
                  catalog.items.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`course-source-option-${item.id}`}
                      onClick={() => setCandidate(item)}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-control border px-2.5 py-1.5 text-left text-sm",
                        candidate?.id === item.id
                          ? "border-accent-border bg-surface-subtle"
                          : "border-border-subtle hover:bg-surface-hover",
                      )}
                    >
                      <span className="min-w-0 truncate">{item.name}</span>
                      <span className="shrink-0 text-xs text-ink-tertiary">
                        {item.code ? `${item.code} · ` : ""}
                        <span className="tabular-nums">{item.id}</span>
                      </span>
                    </button>
                  ))
                )}
              </div>
            ) : null}
            {candidate ? (
              <div
                data-testid="course-source-confirm"
                className="rounded-card border border-accent-border bg-surface-subtle p-3"
              >
                <p className="text-sm text-ink-primary">
                  {candidate.name}
                  {candidate.code ? ` · ${candidate.code}` : ""}
                </p>
                <p className="text-xs text-ink-secondary">
                  Canvas course{" "}
                  <span className="tabular-nums">{candidate.id}</span>
                  {candidate.term ? ` · ${candidate.term}` : ""}
                </p>
                <div className="mt-2 flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    data-testid="course-source-bind"
                    disabled={saving}
                    onClick={() => void save({ canvasCourseId: candidate.id })}
                  >
                    Bind this course
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setCandidate(null)}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        )}
      </section>

      <section className="min-w-0 rounded-card border border-border-subtle bg-surface-elevated p-4">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-sm font-medium text-ink-primary">Course files</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              Read through the current Canvas binding. The list is metadata only; text loads after you select an item.
            </p>
          </div>
          <Link
            href={`/courses?course=${encodeURIComponent(course.courseId)}&tab=materials`}
            className="text-xs text-ink-secondary underline-offset-2 hover:underline"
          >
            Source settings
          </Link>
        </div>
        {ps?.status === "unbound" ? (
          <p className="mt-2 text-xs text-ink-secondary">
            No Canvas source is bound. A local directory still works.
          </p>
        ) : null}
        {ps?.status === "unavailable" ? (
          <p className="mt-2 text-xs text-warning-fg">
            {ps.reason ?? "Personal System source unavailable for now."}
          </p>
        ) : null}
        {ps?.status === "ready" && ps.items.length === 0 ? (
          <p className="mt-2 text-xs text-ink-secondary">
            The source listed no course files.
          </p>
        ) : null}
        {ps?.items.length ? (
          <div className="mt-2 flex max-h-80 flex-col gap-1 overflow-y-auto pr-1">
            {ps.items.slice(0, 20).map((item) => (
              <MaterialRow
                key={item.id}
                item={item}
                active={selected?.item.id === item.id}
                onSelect={() => void select(item)}
                disabled={loading}
              />
            ))}
          </div>
        ) : null}
        {ps?.items.length && ps.items.length > 20 ? (
          <p className="mt-1 text-xs text-ink-tertiary">
            Showing the first 20 of {ps.items.length} items.
          </p>
        ) : null}
        {ps?.truncated ? (
          <p className="mt-1 text-xs text-warning-fg">
            The source catalog is large; only part of the list was returned.
          </p>
        ) : null}
      </section>

      <section className="min-w-0 rounded-card border border-border-subtle bg-surface-elevated p-4">
        <h3 className="text-sm font-medium text-ink-primary">
          Valid MinerU results
        </h3>
        <p className="mt-1 text-xs text-muted-foreground">
          Only complete parses whose source digest still matches are shown; stale or damaged results are not treated as usable materials.
        </p>
        {ps?.mineru.length ? (
          <div className="mt-2 flex max-h-64 flex-col gap-1 overflow-y-auto pr-1">
            {ps.mineru.map((item) => (
              <MaterialRow
                key={item.id}
                item={item}
                active={selected?.item.id === item.id}
                onSelect={() => void select(item)}
                disabled={loading}
              />
            ))}
          </div>
        ) : (
          <p className="mt-2 text-xs text-ink-secondary">
            No complete MinerU result yet. Old files are not re-parsed automatically.
          </p>
        )}
      </section>

      <section className="min-w-0 rounded-card border border-border-subtle bg-surface-elevated p-4">
        <h3 className="text-sm font-medium text-ink-primary">Lecture summaries</h3>
        {insights?.status === "unbound" ? (
          <p className="mt-2 text-xs text-ink-secondary">
            Bind a Canvas source to list lecture summaries.
          </p>
        ) : null}
        {insights?.status === "unavailable" ? (
          <p className="mt-2 text-xs text-warning-fg">
            {insights.reason ?? "Source unavailable for now。"}
          </p>
        ) : null}
        {insights?.status === "ready" && insights.items.length === 0 ? (
          <p className="mt-2 text-xs text-ink-secondary">No lecture summaries yet.</p>
        ) : null}
        {insights?.items.length ? (
          <div className="mt-2 flex flex-col gap-1">
            {insights.items.map((item) => (
              <MaterialRow
                key={item.id}
                item={item}
                active={selected?.item.id === item.id}
                onSelect={() => void select(item)}
                disabled={loading}
              />
            ))}
          </div>
        ) : null}
        {insights?.errors.length ? (
          <p className="mt-1 text-xs text-warning-fg">
            {insights.errors.length} summary read{insights.errors.length === 1 ? "" : "s"} failed; the rest are still available.
          </p>
        ) : null}
        {insights?.nextOffset != null ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="mt-2"
            onClick={() => setInsightOffset(insights.nextOffset!)}
          >
            Load more summaries
          </Button>
        ) : null}
      </section>

      <section className="min-w-0 rounded-card border border-border-subtle bg-surface-elevated p-4">
        <h3 className="text-sm font-medium text-ink-primary">Local materials directory</h3>
        <p className="mt-1 text-xs text-muted-foreground">
          Point to a directory you already have. Files are only read when selected; nothing is copied, parsed automatically, or sent.
        </p>
        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <input
            type="text"
            data-testid="course-material-directory"
            value={directory}
            onChange={(event) => setDirectory(event.target.value)}
            placeholder="/home/you/materials/analysis"
            className="min-w-0 flex-1 rounded-card border border-border-subtle bg-surface-canvas px-3 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
          />
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              disabled={saving}
              data-testid="course-material-directory-save"
              onClick={() =>
                void save({ materialDirectory: directory.trim() || null })
              }
            >
              {saving ? "Saving…" : "Save"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving || !course.materialDirectory}
              onClick={() => {
                setDirectory("");
                void save({ materialDirectory: null });
              }}
            >
              Clear
            </Button>
          </div>
        </div>
        {local?.status === "unconfigured" ? (
          <p className="mt-2 text-xs text-ink-secondary">
            No local directory selected.
          </p>
        ) : null}
        {local?.status === "forbidden" ? (
          <p className="mt-2 text-xs text-warning-fg">{local.reason}</p>
        ) : null}
        {local?.status === "unavailable" ? (
          <p className="mt-2 text-xs text-warning-fg">{local.reason}</p>
        ) : null}
        {local?.status === "ready" && local.items.length === 0 ? (
          <p className="mt-2 text-xs text-ink-secondary">
            No readable regular files in this directory.
          </p>
        ) : null}
        {local?.items.length ? (
          <div className="mt-2 flex flex-col gap-1">
            {local.items.map((item) => (
              <MaterialRow
                key={item.id}
                item={item}
                active={selected?.item.id === item.id}
                onSelect={() => void select(item)}
                disabled={loading}
              />
            ))}
          </div>
        ) : null}
        {local?.nextOffset != null ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="mt-2"
            onClick={() => setLocalOffset(local.nextOffset!)}
          >
            Load more local files
          </Button>
        ) : null}
        {local?.truncated ? (
          <p className="mt-1 text-xs text-warning-fg">The directory is large; the list is truncated.</p>
        ) : null}
      </section>

      {selected ? (
        <section
          ref={previewRef}
          className="min-w-0 rounded-card border border-accent-border bg-surface-elevated p-4"
          data-testid="material-preview"
          data-preview-layout={hasOriginal ? (wideLayout ? "wide" : "narrow") : "text"}
          data-preview-width={previewWidth}
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <h3 className="truncate text-sm font-medium text-ink-primary">
                {selected.item.title}
              </h3>
              <p className="mt-0.5 text-xs text-ink-secondary">
                {selected.item.kind} ·{" "}
                {selected.item.relativePath ?? selected.item.subtitle ?? ""}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                readRef.current?.abort();
                altReadRef.current?.abort();
                setSelected(null);
                setPreviewError(null);
                setAltPdfText(null);
                setAltMineru(null);
                setAltLoading(null);
                setAltError(null);
                setPage(1);
                setZoom(1);
                setFitWidth(false);
                setStart(0);
                setEnd(0);
                setSelectionStale(false);
              }}
            >
              Close
            </Button>
          </div>
          {previewError ? (
            <p role="alert" className="mt-2 text-xs text-danger-fg">
              {previewError}
            </p>
          ) : null}
          {!selected.read && !previewError ? (
            <p className="mt-2 text-xs text-ink-secondary">Loading text…</p>
          ) : null}
          {selected.read ? (
            <>
              {hasOriginal ? (
                wideLayout ? (
                  <div
                    className="mt-2 grid min-w-0 gap-3"
                    style={{ gridTemplateColumns: "minmax(0, 1.15fr) minmax(0, 1fr)" }}
                    data-testid="material-preview-wide"
                  >
                    <PdfOriginalViewer
                      courseId={course.courseId}
                      kind={selected.item.kind as "course_file" | "mineru" | "local_file"}
                      sourceId={selected.item.id}
                      revision={selected.read.revision}
                      bindingKey={selected.read.bindingKey}
                      page={page}
                      onPageChange={(next) => {
                        setPage(next);
                        clearSelection();
                      }}
                      zoom={zoom}
                      onZoomChange={setZoom}
                      fitWidth={fitWidth}
                      onFitWidthChange={setFitWidth}
                    />
                    <div className="flex min-w-0 flex-col gap-2">
                      <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Material text source">
                        {hasPdfText ? (
                          <Button
                            type="button"
                            size="sm"
                            variant={effectiveWideTextTab === "text" ? "default" : "outline"}
                            role="tab"
                            aria-selected={effectiveWideTextTab === "text"}
                            data-testid="material-text-tab"
                            onClick={() => chooseWideTextTab("text")}
                          >
                            PDF text
                          </Button>
                        ) : null}
                        {hasMineru ? (
                          <Button
                            type="button"
                            size="sm"
                            variant={effectiveWideTextTab === "mineru" ? "default" : "outline"}
                            role="tab"
                            aria-selected={effectiveWideTextTab === "mineru"}
                            data-testid="material-mineru-tab"
                            onClick={() => chooseWideTextTab("mineru")}
                          >
                            MinerU
                          </Button>
                        ) : null}
                      </div>
                      {renderBody()}
                    </div>
                  </div>
                ) : (
                  <div className="mt-2 flex min-w-0 flex-col gap-2">
                    <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Material preview">
                      <Button
                        type="button"
                        size="sm"
                        variant={narrowTab === "original" ? "default" : "outline"}
                        role="tab"
                        aria-selected={narrowTab === "original"}
                        data-testid="material-original-tab"
                        onClick={() => chooseNarrowTab("original")}
                      >
                        Original
                      </Button>
                      {hasPdfText ? (
                        <Button
                          type="button"
                          size="sm"
                          variant={narrowTab === "text" ? "default" : "outline"}
                          role="tab"
                          aria-selected={narrowTab === "text"}
                          data-testid="material-text-tab"
                          onClick={() => chooseNarrowTab("text")}
                        >
                          Text
                        </Button>
                      ) : null}
                      {hasMineru ? (
                        <Button
                          type="button"
                          size="sm"
                          variant={narrowTab === "mineru" ? "default" : "outline"}
                          role="tab"
                          aria-selected={narrowTab === "mineru"}
                          data-testid="material-mineru-tab"
                          onClick={() => chooseNarrowTab("mineru")}
                        >
                          MinerU
                        </Button>
                      ) : null}
                    </div>
                    {narrowTab === "original" ? (
                      <PdfOriginalViewer
                        courseId={course.courseId}
                        kind={selected.item.kind as "course_file" | "mineru" | "local_file"}
                        sourceId={selected.item.id}
                        revision={selected.read.revision}
                        bindingKey={selected.read.bindingKey}
                        page={page}
                        onPageChange={(next) => {
                          setPage(next);
                          clearSelection();
                        }}
                        zoom={zoom}
                        onZoomChange={setZoom}
                        fitWidth={fitWidth}
                        onFitWidthChange={setFitWidth}
                      />
                    ) : (
                      renderBody()
                    )}
                  </div>
                )
              ) : (
                <div className="mt-2 min-w-0">{renderBody()}</div>
              )}
              {bodyKind !== "none" && bodyRead && bodyItem ? (
                <>
                  <p className="mt-1 text-xs text-ink-tertiary">
                    Selected {selectedCount} characters (max 12,000). Selections are quotations, not instructions.
                  </p>
                  {selectionCrossPage ? (
                    <p role="alert" className="mt-1 text-xs text-warning-fg">
                      Selection spans pages {selectionPages[0]!.page}–
                      {selectionPages[selectionPages.length - 1]!.page};
                      select within one page.
                    </p>
                  ) : null}
                  {selectionStale ? (
                    <p role="status" data-testid="material-selection-stale" className="mt-1 text-xs text-warning-fg">
                      The material or source binding changed. Submitting the old selection is disabled; select again.
                    </p>
                  ) : null}
                  <div className="mt-3 flex flex-wrap items-end gap-2">
                    <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">
                      Target chapter
                      <select
                        data-testid="material-chapter"
                        value={chapterId}
                        onChange={(event) => setChapterId(event.target.value)}
                        className="min-w-48 rounded-control border border-border-subtle bg-surface-canvas px-2 py-1.5 text-sm text-ink-primary"
                      >
                        <option value="">Choose a chapter</option>
                        {(data?.course?.chapters ?? []).map((chapter) => (
                          <option key={chapter.id} value={chapter.id}>
                            {chapter.title}
                          </option>
                        ))}
                      </select>
                    </label>
                    <Button
                      type="button"
                      size="sm"
                      data-testid="material-teach"
                      disabled={
                        actionBusy !== null ||
                        !selectedText.trim() ||
                        selectionCrossPage ||
                        selectionStale
                      }
                      onClick={() => void teach()}
                    >
                      <PlayIcon className="size-3.5" aria-hidden />{" "}
                      {actionBusy === "teach" ? "Starting…" : "Study selection"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="material-extract"
                      disabled={
                        actionBusy !== null ||
                        !selectedText.trim() ||
                        selectionCrossPage ||
                        selectionStale
                      }
                      onClick={() => void extract()}
                    >
                      <SparklesIcon className="size-3.5" aria-hidden />{" "}
                      {actionBusy === "extract" ? "Extracting…" : "Extract for chapter"}
                    </Button>
                  </div>
                  <div
                    data-testid="material-selection-confirm"
                    className="mt-2 rounded-card border border-border-subtle bg-surface-subtle p-2 text-xs text-ink-secondary"
                  >
                    <p className="m-0 font-medium text-ink-primary">Confirm before submitting</p>
                    <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5">
                      <dt>Source</dt>
                      <dd>
                        {bodyItem.title} · {bodyRead.sourceLabel}
                        {bodyRead.revision ? ` · ${bodyRead.revision.slice(0, 12)}…` : ""}
                      </dd>
                      <dt>Page</dt>
                      <dd>{selectedPageLabel ?? "No reliable page mapping"}</dd>
                      <dt>Course / chapter</dt>
                      <dd>
                        {data?.course.title ?? course.courseId} / {targetChapterTitle}
                      </dd>
                      <dt>Selection</dt>
                      <dd>{selectedText ? `${selectedCount} characters` : "Nothing selected"}</dd>
                    </dl>
                    {selectedText ? (
                      <p className="mt-1 whitespace-pre-wrap break-words">
                        {selectedText}
                      </p>
                    ) : null}
                  </div>
                  {actionError ? (
                    <p role="alert" className="mt-2 text-xs text-danger-fg">
                      {actionError}
                    </p>
                  ) : null}
                  {actionMessage ? (
                    <p role="status" className="mt-2 text-xs text-success-fg">
                      {actionMessage}
                    </p>
                  ) : null}
                </>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}

      {saveError ? (
        <p role="alert" className="text-xs text-danger-fg">
          {saveError}
        </p>
      ) : null}
      {saved ? (
        <p role="status" className="text-xs text-ink-secondary">
          Saved.
        </p>
      ) : null}
    </div>
  );
}
