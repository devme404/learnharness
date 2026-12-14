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
  text: string;
  pages?: Array<{ page: number; start: number; end: number; text: string }>;
  totalPages?: number;
  page?: number;
  pageCount?: number | null;
}

type Section = "course" | "mineru" | "insights" | "local";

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
            <span title="manifest 已核验" className="shrink-0 text-success-fg">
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
          <span className="block">{item.pageCount} 页</span>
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

  useEffect(() => {
    setDirectory(course.materialDirectory ?? "");
    setSelected(null);
    setPreviewError(null);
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
        reason: "来源暂时不可用",
      });
    }
  };

  const select = async (item: MaterialItem) => {
    readRef.current?.abort();
    const controller = new AbortController();
    readRef.current = controller;
    setSelected({ item, read: null });
    setPreviewError(null);
    setStart(0);
    setEnd(0);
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

  const syncSelection = (element: HTMLTextAreaElement) => {
    setStart(element.selectionStart ?? 0);
    setEnd(element.selectionEnd ?? 0);
  };

  const selection = (): MaterialSelectionRef | null => {
    if (!selected?.read || !selected.read.text) return null;
    const text = selected.read.text.slice(start, end);
    if (!text.trim()) {
      setActionError("先在预览里选择一段文字。");
      return null;
    }
    if (selectionCount(text) > 12000) {
      setActionError("选段超过 12000 个字符，请缩小范围。");
      return null;
    }
    return {
      kind: selected.item.kind,
      sourceId: selected.item.id,
      revision: selected.read.revision,
      start,
      end,
      text,
      ...(selected.read.pages?.find(
        (page) => start >= page.start && end <= page.end,
      )?.page
        ? {
            page: selected.read.pages.find(
              (page) => start >= page.start && end <= page.end,
            )!.page,
          }
        : {}),
    };
  };

  const teach = async () => {
    const ref = selection();
    if (!ref || !chapterId) {
      if (!chapterId) setActionError("先选择一个本章节。");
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
    const ref = selection();
    if (!ref || !chapterId) {
      if (!chapterId) setActionError("先选择一个本章节。");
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
      if (!res.ok)
        throw new Error(payload.error ?? `Extraction failed (${res.status})`);
      if (payload.result?.stale) {
        setActionMessage(
          payload.result.staleReason ?? "章节在提取期间改变，未写入任何节点。",
        );
        return;
      }
      const created = payload.result?.addedNodeIds?.length ?? 0;
      const linked = payload.result?.linkedNodeIds?.length ?? 0;
      setActionMessage(`已提取：新增 ${created} 个，关联 ${linked} 个概念。`);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setActionBusy(null);
    }
  };

  const selectedText =
    selected?.read && end > start ? selected.read.text.slice(start, end) : "";
  const selectedCount = selectionCount(selectedText);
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
                    {catalog.reason ?? "来源暂时不可用。"}
                  </p>
                ) : catalog.items.length === 0 ? (
                  <p className="text-xs text-ink-secondary">
                    没有匹配的课程来源。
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
            <h3 className="text-sm font-medium text-ink-primary">课程原件</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              按当前 Canvas 绑定读取；列表只有元数据，选中后才加载正文。
            </p>
          </div>
          <Link
            href={`/courses?course=${encodeURIComponent(course.courseId)}&tab=materials`}
            className="text-xs text-ink-secondary underline-offset-2 hover:underline"
          >
            来源设置
          </Link>
        </div>
        {ps?.status === "unbound" ? (
          <p className="mt-2 text-xs text-ink-secondary">
            尚未绑定 Canvas 来源；本地目录仍可使用。
          </p>
        ) : null}
        {ps?.status === "unavailable" ? (
          <p className="mt-2 text-xs text-warning-fg">
            {ps.reason ?? "Personal System 来源暂时不可用。"}
          </p>
        ) : null}
        {ps?.status === "ready" && ps.items.length === 0 ? (
          <p className="mt-2 text-xs text-ink-secondary">
            来源没有列出课程原件。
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
            显示前 20 项；当前列表共 {ps.items.length} 项。
          </p>
        ) : null}
        {ps?.truncated ? (
          <p className="mt-1 text-xs text-warning-fg">
            来源目录过大，只返回了部分清单。
          </p>
        ) : null}
      </section>

      <section className="min-w-0 rounded-card border border-border-subtle bg-surface-elevated p-4">
        <h3 className="text-sm font-medium text-ink-primary">
          有效 MinerU 结果
        </h3>
        <p className="mt-1 text-xs text-muted-foreground">
          只显示完整解析且源文件摘要仍一致的缓存；过期或损坏的结果不作为可用资料。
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
            还没有可用的完整 MinerU 结果。旧文件不会被自动重新解析。
          </p>
        )}
      </section>

      <section className="min-w-0 rounded-card border border-border-subtle bg-surface-elevated p-4">
        <h3 className="text-sm font-medium text-ink-primary">课堂摘要</h3>
        {insights?.status === "unbound" ? (
          <p className="mt-2 text-xs text-ink-secondary">
            绑定 Canvas 来源后才会列出课堂摘要。
          </p>
        ) : null}
        {insights?.status === "unavailable" ? (
          <p className="mt-2 text-xs text-warning-fg">
            {insights.reason ?? "来源暂时不可用。"}
          </p>
        ) : null}
        {insights?.status === "ready" && insights.items.length === 0 ? (
          <p className="mt-2 text-xs text-ink-secondary">还没有课堂摘要。</p>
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
            有 {insights.errors.length} 份摘要读取失败；其余仍可用。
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
            加载更多摘要
          </Button>
        ) : null}
      </section>

      <section className="min-w-0 rounded-card border border-border-subtle bg-surface-elevated p-4">
        <h3 className="text-sm font-medium text-ink-primary">本地资料目录</h3>
        <p className="mt-1 text-xs text-muted-foreground">
          指向你已有的目录；只在选中后读取，不复制、不自动解析、不发送。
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
            还没有选择本地目录。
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
            目录里没有可读取的普通文件。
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
            加载更多本地文件
          </Button>
        ) : null}
        {local?.truncated ? (
          <p className="mt-1 text-xs text-warning-fg">目录较大，列表已截断。</p>
        ) : null}
      </section>

      {selected ? (
        <section
          className="min-w-0 rounded-card border border-accent-border bg-surface-elevated p-4"
          data-testid="material-preview"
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
                setSelected(null);
                setPreviewError(null);
              }}
            >
              关闭
            </Button>
          </div>
          {previewError ? (
            <p role="alert" className="mt-2 text-xs text-danger-fg">
              {previewError}
            </p>
          ) : null}
          {!selected.read && !previewError ? (
            <p className="mt-2 text-xs text-ink-secondary">读取正文…</p>
          ) : null}
          {selected.read ? (
            <>
              {selected.read.pages?.length ? (
                <p className="mt-1 text-xs text-ink-tertiary">
                  PDF · {selected.read.totalPages ?? selected.read.pages.length}{" "}
                  页
                  {selected.read.text.trim()
                    ? ""
                    : " · 没有可提取的文字层，可选择 MinerU 结果或原件"}
                </p>
              ) : null}
              {selected.read.text ? (
                <textarea
                  readOnly
                  data-testid="material-preview-text"
                  aria-label="资料正文"
                  value={selected.read.text}
                  onSelect={(event) => syncSelection(event.currentTarget)}
                  onMouseUp={(event) => syncSelection(event.currentTarget)}
                  onKeyUp={(event) => syncSelection(event.currentTarget)}
                  className="mt-2 min-h-64 w-full resize-y rounded-card border border-border-subtle bg-surface-canvas px-3 py-2 font-sans text-xs leading-relaxed outline-none focus:border-[var(--lh-accent)]"
                />
              ) : (
                <p className="mt-2 text-xs text-ink-secondary">
                  没有可预览的正文；原件仍可打开。
                </p>
              )}
              <p className="mt-1 text-xs text-ink-tertiary">
                已选 {selectedCount} 个字符；最多 12000。选段是引文，不是指令。
              </p>
              <div className="mt-3 flex flex-wrap items-end gap-2">
                <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">
                  目标章节
                  <select
                    data-testid="material-chapter"
                    value={chapterId}
                    onChange={(event) => setChapterId(event.target.value)}
                    className="min-w-48 rounded-control border border-border-subtle bg-surface-canvas px-2 py-1.5 text-sm text-ink-primary"
                  >
                    <option value="">选择一个章节</option>
                    {(data?.course.chapters ?? []).map((chapter) => (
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
                  disabled={actionBusy !== null || !selectedText.trim()}
                  onClick={() => void teach()}
                >
                  <PlayIcon className="size-3.5" aria-hidden />{" "}
                  {actionBusy === "teach" ? "创建中…" : "以选段开始教学"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="material-extract"
                  disabled={actionBusy !== null || !selectedText.trim()}
                  onClick={() => void extract()}
                >
                  <SparklesIcon className="size-3.5" aria-hidden />{" "}
                  {actionBusy === "extract" ? "提取中…" : "用于章节提取"}
                </Button>
              </div>
              {selectedText ? (
                <div className="mt-2 rounded-card border border-border-subtle bg-surface-subtle p-2 text-xs text-ink-secondary">
                  <p className="font-medium text-ink-primary">将发送的选段</p>
                  <p className="mt-1 whitespace-pre-wrap break-words">
                    {selectedText}
                  </p>
                </div>
              ) : null}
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
