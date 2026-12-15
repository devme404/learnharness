"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ClipboardListIcon,
  Link2Icon,
  RefreshCwIcon,
  SparklesIcon,
  UnlinkIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { StatusDot } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { CourseScope, NaturalChapter } from "@/src/core";
import type { MaterialItem, MaterialList } from "@/src/core";
import { milestoneKindLabel } from "./use-courses-workspace";

interface SourceAssignment {
  assignmentId: string;
  courseId: string;
  title: string;
  dueAt: string | null;
  submitted: boolean | null;
  submissionState: string | null;
  submittedAt: string | null;
  availability: string;
  actionState: string;
  version: string;
  observedAt: string | null;
  missing: boolean;
  late: boolean;
  redoRequested: boolean;
}

interface PendingSourceChange {
  kind:
    | "due_changed"
    | "submitted"
    | "resubmitted"
    | "withdrawn"
    | "source_unavailable"
    | "source_incomplete";
  sourceVersion: string | null;
  officialDueAt: string | null;
  submissionState: string | null;
  observedAt: string | null;
  detectedAt: string;
}

interface SourceLink {
  sourceVersion: string;
  sourceObservedAt: string | null;
  officialDueAt: string | null;
  submissionState: string | null;
  state: "active" | "paused";
  pendingChange?: PendingSourceChange;
}

interface AssignmentCandidate {
  assignment: SourceAssignment;
  linkedMilestoneId?: string;
  linkState?: "active" | "paused";
  sourceLink?: SourceLink;
}

interface MilestoneChoice {
  milestoneId: string;
  title: string;
  kind: string;
  dueDate: string;
  chapterIds: string[];
  nodeIds: string[];
  linkedAssignmentId?: string;
}

interface DiscoveryResult {
  status: "ready" | "incomplete" | "unbound" | "source_unavailable";
  courseId: string;
  canvasCourseId?: string;
  observedAt?: string | null;
  attemptedAt?: string | null;
  complete?: boolean;
  error?: string | null;
  reason?: string;
  nextOffset?: number | null;
  total?: number;
  candidates: AssignmentCandidate[];
  milestones: MilestoneChoice[];
}

interface RecommendedCandidate {
  title: string;
  kind: string;
  chapterIds: string[];
  nodeIds: string[];
  reason?: string;
}

interface RecommendResult {
  status: "ready" | "manual_required";
  reason?: string;
  candidates: RecommendedCandidate[];
  rejected: Array<{ index: number; reason: string }>;
}

const PAGE_SIZE = 20;
const MILESTONE_KINDS = ["assignment", "exam", "quiz", "project", "checkpoint"];
const PENDING_LABELS: Record<PendingSourceChange["kind"], string> = {
  due_changed: "Official due date changed — your plan is paused until you decide",
  submitted: "Source shows a submission — your plan is paused until you decide",
  resubmitted: "Source shows a resubmission — your plan is paused until you decide",
  withdrawn: "Assignment is no longer in the source — your goal is paused",
  source_unavailable: "Personal System source is unavailable — your goal is paused",
  source_incomplete: "Source observation is incomplete — your goal is paused",
};
const MANUAL_REASONS: Record<string, string> = {
  model_unavailable: "No model is configured. Choose the scope manually below.",
  model_failed: "The model request failed. Choose the scope manually below.",
  invalid_model_response: "The model did not return a usable scope. Choose manually.",
  empty_candidates: "The model returned no scope. Choose manually.",
  no_valid_candidates: "No recommended scope belonged to this course. Choose manually.",
};

function formatDue(value: string | null | undefined): string {
  if (!value) return "No due date";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString(undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function dateInputValue(value: string | null | undefined): string {
  if (!value) return "";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value.slice(0, 10);
  return parsed.toISOString().slice(0, 10);
}

function dueDateIso(dateOnly: string): string {
  return new Date(`${dateOnly}T23:59:00+08:00`).toISOString();
}

function submissionLabel(item: SourceAssignment): string {
  if (item.redoRequested) return "resubmission requested";
  if (item.submissionState) return item.submissionState;
  if (item.submitted === true) return "submitted";
  if (item.submitted === false) return "unsubmitted";
  return "Submission unknown";
}

function mergeCandidates(
  previous: AssignmentCandidate[],
  next: AssignmentCandidate[],
): AssignmentCandidate[] {
  const seen = new Set(previous.map((item) => item.assignment.assignmentId));
  return [
    ...previous,
    ...next.filter((item) => !seen.has(item.assignment.assignmentId)),
  ];
}

async function responseError(response: Response, fallback: string): Promise<string> {
  const payload = (await response.json().catch(() => ({}))) as {
    error?: string | { message?: string };
  };
  if (typeof payload.error === "string" && payload.error.trim()) {
    return payload.error;
  }
  if (
    payload.error &&
    typeof payload.error !== "string" &&
    typeof payload.error.message === "string"
  ) {
    return payload.error.message;
  }
  return `${fallback} (${response.status})`;
}

export function CourseAssignments({
  course,
  chapters,
  onChanged,
  onOpenMaterials,
}: {
  course: CourseScope;
  chapters: NaturalChapter[];
  onChanged: () => Promise<boolean | void>;
  onOpenMaterials: () => void;
}) {
  const requestRef = useRef(0);
  const actionLock = useRef(false);
  const [discovery, setDiscovery] = useState<DiscoveryResult | null>(null);
  const [candidates, setCandidates] = useState<AssignmentCandidate[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [openAssignmentId, setOpenAssignmentId] = useState<string | null>(null);

  const [targetMode, setTargetMode] = useState<"existing" | "new">("existing");
  const [existingMilestoneId, setExistingMilestoneId] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newKind, setNewKind] = useState("assignment");
  const [newDueDate, setNewDueDate] = useState("");
  const [selectedChapters, setSelectedChapters] = useState<string[]>([]);
  const [recommendedNodeIds, setRecommendedNodeIds] = useState<string[]>([]);
  const [formError, setFormError] = useState<string | null>(null);

  const [materialList, setMaterialList] = useState<MaterialList | null>(null);
  const [materialsOpen, setMaterialsOpen] = useState(false);
  const [materialsLoading, setMaterialsLoading] = useState(false);
  const [selectedMaterialIds, setSelectedMaterialIds] = useState<string[]>([]);
  const [recommendation, setRecommendation] = useState<RecommendResult | null>(
    null,
  );
  const [recommendError, setRecommendError] = useState<string | null>(null);

  const courseChapters = useMemo(
    () => chapters.filter((chapter) => chapter.courseId === course.courseId),
    [chapters, course.courseId],
  );
  const materialOptions = useMemo<MaterialItem[]>(() => {
    if (!materialList) return [];
    return [
      ...materialList.personalSystem.items,
      ...materialList.personalSystem.mineru,
      ...materialList.insights.items,
      ...materialList.local.items,
    ].slice(0, 40);
  }, [materialList]);
  const milestoneTitles = useMemo(
    () =>
      new Map(
        (discovery?.milestones ?? []).map((milestone) => [
          milestone.milestoneId,
          milestone.title,
        ]),
      ),
    [discovery],
  );

  const loadPage = useCallback(
    async (offset: number, append: boolean) => {
      const request = ++requestRef.current;
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({
          courseId: course.courseId,
          offset: String(offset),
          limit: String(PAGE_SIZE),
        });
        const res = await fetch(`/api/learning/associations?${params}`, {
          cache: "no-store",
        });
        if (request !== requestRef.current) return;
        if (!res.ok) {
          throw new Error(await responseError(res, "Could not load assignments"));
        }
        const payload = (await res.json()) as DiscoveryResult;
        if (request !== requestRef.current) return;
        setDiscovery(payload);
        setCandidates((prev) =>
          append ? mergeCandidates(prev, payload.candidates) : payload.candidates,
        );
      } catch (err) {
        if (request !== requestRef.current) return;
        setError(
          err instanceof Error ? err.message : "Could not load assignments",
        );
      } finally {
        if (request === requestRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [course.courseId],
  );

  useEffect(() => {
    setDiscovery(null);
    setCandidates([]);
    setOpenAssignmentId(null);
    setNotice(null);
    setError(null);
    setMaterialList(null);
    setMaterialsOpen(false);
    setSelectedMaterialIds([]);
    setRecommendation(null);
    setRecommendError(null);
    let cancelled = false;
    const init = async () => {
      await loadPage(0, false);
      if (cancelled) return;
      try {
        const res = await fetch("/api/learning/associations/refresh", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ courseId: course.courseId }),
        });
        if (!res.ok || cancelled) return;
        const payload = (await res.json().catch(() => ({}))) as {
          status?: string;
        };
        if (payload.status === "ready" || payload.status === "partial") {
          await loadPage(0, false);
        }
      } catch {
        // The discovery load already surfaces source availability.
      }
    };
    void init();
    return () => {
      cancelled = true;
      requestRef.current += 1;
    };
  }, [course.courseId, loadPage]);

  const guard = async (key: string, work: () => Promise<void>) => {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      await work();
    } finally {
      actionLock.current = false;
      setBusyKey(null);
    }
  };

  const resetLinkForm = () => {
    setTargetMode("existing");
    setExistingMilestoneId("");
    setNewTitle("");
    setNewKind("assignment");
    setNewDueDate("");
    setSelectedChapters([]);
    setRecommendedNodeIds([]);
    setFormError(null);
    setRecommendation(null);
    setRecommendError(null);
    setMaterialsOpen(false);
    setSelectedMaterialIds([]);
  };

  const openLinkForm = (candidate: AssignmentCandidate) => {
    resetLinkForm();
    setNewTitle(candidate.assignment.title);
    setNewDueDate(dateInputValue(candidate.assignment.dueAt));
    setOpenAssignmentId(candidate.assignment.assignmentId);
  };

  const toggleChapter = (chapterId: string) => {
    setSelectedChapters((previous) =>
      previous.includes(chapterId)
        ? previous.filter((id) => id !== chapterId)
        : [...previous, chapterId],
    );
    setRecommendedNodeIds([]);
  };

  const refreshSource = () =>
    guard("refresh", async () => {
      const res = await fetch("/api/learning/associations/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ courseId: course.courseId }),
      });
      if (!res.ok) {
        throw new Error(await responseError(res, "Could not refresh associations"));
      }
      const payload = (await res.json()) as {
        status?: string;
        errors?: string[];
      };
      await loadPage(0, false);
      await onChanged();
      if (payload.errors?.length) {
        setNotice(null);
        setError(
          `Source check completed with gaps: ${payload.errors.join("; ")}`,
        );
      } else {
        setNotice("Source changes checked.");
      }
    });

  const confirmLink = (candidate: AssignmentCandidate) =>
    guard(`confirm:${candidate.assignment.assignmentId}`, async () => {
      setFormError(null);
      let target:
        | { mode: "existing"; milestoneId: string }
        | {
            mode: "new";
            title: string;
            kind: string;
            dueDate: string;
            chapterIds: string[];
            nodeIds: string[];
          };
      if (targetMode === "existing") {
        if (!existingMilestoneId) {
          setFormError("Choose a study goal to link this assignment.");
          return;
        }
        target = { mode: "existing", milestoneId: existingMilestoneId };
      } else {
        const title = newTitle.trim();
        if (!title) {
          setFormError("Enter a title for the new study goal.");
          return;
        }
        if (!newDueDate) {
          setFormError("Choose a target date for the new study goal.");
          return;
        }
        if (selectedChapters.length === 0) {
          setFormError("Choose at least one chapter from this course.");
          return;
        }
        target = {
          mode: "new",
          title,
          kind: newKind,
          dueDate: dueDateIso(newDueDate),
          chapterIds: [...selectedChapters],
          nodeIds: [...recommendedNodeIds],
        };
      }
      const res = await fetch("/api/learning/associations/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          courseId: course.courseId,
          assignmentId: candidate.assignment.assignmentId,
          expectedSourceVersion: candidate.assignment.version,
          target,
        }),
      });
      if (!res.ok) {
        throw new Error(await responseError(res, "Could not link assignment"));
      }
      const payload = (await res.json()) as {
        milestone?: { title?: string };
        idempotent?: boolean;
      };
      const label = payload.milestone?.title ?? titleForTarget();
      await loadPage(0, false);
      await onChanged();
      setOpenAssignmentId(null);
      resetLinkForm();
      setNotice(
        `${payload.idempotent ? "Already linked to" : "Linked to"} “${label}”.`,
      );
    });

  function titleForTarget(): string {
    if (targetMode === "existing") {
      return milestoneTitles.get(existingMilestoneId) ?? "study goal";
    }
    return newTitle.trim() || "study goal";
  }

  const unlink = (candidate: AssignmentCandidate) =>
    guard(`unlink:${candidate.assignment.assignmentId}`, async () => {
      const res = await fetch("/api/learning/associations/unlink", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          courseId: course.courseId,
          assignmentId: candidate.assignment.assignmentId,
        }),
      });
      if (!res.ok) {
        throw new Error(await responseError(res, "Could not unlink assignment"));
      }
      await loadPage(0, false);
      await onChanged();
      if (openAssignmentId === candidate.assignment.assignmentId) {
        setOpenAssignmentId(null);
        resetLinkForm();
      }
      setNotice("Unlinked the assignment. The study goal and its history remain.");
    });

  const resolveChange = (
    candidate: AssignmentCandidate,
    decision: "keep_plan" | "align_plan" | "unlink",
  ) =>
    guard(`resolve:${candidate.assignment.assignmentId}:${decision}`, async () => {
      const sourceLink = candidate.sourceLink;
      const res = await fetch("/api/learning/associations/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          courseId: course.courseId,
          assignmentId: candidate.assignment.assignmentId,
          expectedSourceVersion: sourceLink?.pendingChange?.sourceVersion ?? "",
          decision,
        }),
      });
      if (!res.ok) {
        throw new Error(
          await responseError(res, "Could not resolve the source change"),
        );
      }
      await loadPage(0, false);
      await onChanged();
      setNotice(
        decision === "unlink"
          ? "Unlinked the assignment after the source change."
          : decision === "align_plan"
            ? "Updated the study goal to the latest official source values."
            : "Kept your plan and accepted the official source state.",
      );
    });

  const toggleMaterial = (id: string) => {
    setSelectedMaterialIds((previous) =>
      previous.includes(id)
        ? previous.filter((item) => item !== id)
        : previous.length >= 10
          ? previous
          : [...previous, id],
    );
  };

  const loadMaterials = async () => {
    if (materialsOpen) {
      setMaterialsOpen(false);
      return;
    }
    setMaterialsOpen(true);
    if (materialList || materialsLoading) return;
    setMaterialsLoading(true);
    setRecommendError(null);
    try {
      const res = await fetch(
        `/api/materials/${encodeURIComponent(course.courseId)}`,
        { cache: "no-store" },
      );
      if (!res.ok) {
        throw new Error(await responseError(res, "Could not load course materials"));
      }
      setMaterialList((await res.json()) as MaterialList);
    } catch (err) {
      setRecommendError(
        err instanceof Error ? err.message : "Could not load course materials",
      );
    } finally {
      setMaterialsLoading(false);
    }
  };

  const recommendScope = (candidate: AssignmentCandidate) =>
    guard(`recommend:${candidate.assignment.assignmentId}`, async () => {
      setRecommendError(null);
      if (selectedMaterialIds.length === 0) {
        setRecommendError("Select at least one material for the model.");
        return;
      }
      const selected = materialOptions.filter((item) =>
        selectedMaterialIds.includes(item.id),
      );
      const materials = [];
      for (const item of selected) {
        const res = await fetch(
          `/api/materials/${encodeURIComponent(course.courseId)}/read`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ kind: item.kind, sourceId: item.id }),
          },
        );
        if (!res.ok) {
          throw new Error(await responseError(res, `Could not read ${item.title}`));
        }
        const read = (await res.json()) as { text?: string };
        materials.push({
          id: item.id,
          title: item.title,
          text: (read.text ?? "").slice(0, 4000),
        });
      }
      const res = await fetch("/api/learning/associations/recommend", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          courseId: course.courseId,
          assignmentId: candidate.assignment.assignmentId,
          selectedMaterials: materials,
        }),
      });
      if (!res.ok) {
        throw new Error(await responseError(res, "Could not get a recommendation"));
      }
      setRecommendation((await res.json()) as RecommendResult);
    });

  const useRecommendedCandidate = (recommended: RecommendedCandidate) => {
    setTargetMode("new");
    setNewTitle(recommended.title);
    setNewKind(recommended.kind);
    setSelectedChapters([...recommended.chapterIds]);
    setRecommendedNodeIds([...recommended.nodeIds]);
    setFormError(null);
  };

  const loadMore = () => {
    if (!discovery?.nextOffset) return;
    void loadPage(discovery.nextOffset, true);
  };

  const renderCandidate = (candidate: AssignmentCandidate) => {
    const assignment = candidate.assignment;
    const id = assignment.assignmentId;
    const linked = Boolean(candidate.linkedMilestoneId);
    const link = candidate.sourceLink;
    const pending = link?.pendingChange;
    const linkedTitle =
      (candidate.linkedMilestoneId
        ? milestoneTitles.get(candidate.linkedMilestoneId)
        : undefined) ?? "study goal";
    const isOpen = openAssignmentId === id;
    const idBusy = busyKey?.endsWith(`:${id}`) || busyKey === `unlink:${id}`;
    return (
      <li
        key={id}
        data-testid={`association-assignment-${id}`}
        className="flex flex-col gap-2 rounded-card border border-border-subtle bg-surface-elevated p-3"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-sm font-medium text-ink-primary">
              {assignment.title}
            </p>
            <p className="text-xs text-ink-tertiary">
              {formatDue(assignment.dueAt)} · {submissionLabel(assignment)}
              {assignment.missing ? " · missing" : ""}
              {assignment.late ? " · late" : ""}
              {assignment.availability !== "available"
                ? ` · ${assignment.availability}`
                : ""}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {linked ? (
              <StatusDot
                tone={link?.state === "active" ? "success" : "warning"}
                label={link?.state === "active" ? "Linked" : "Paused"}
              />
            ) : (
              <StatusDot tone="neutral" label="Not linked" />
            )}
          </div>
        </div>

        {linked && link && (
          <div
            data-testid={`association-linked-${id}`}
            className="flex flex-col gap-2 rounded-control border border-border-subtle bg-surface-subtle p-2.5 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-ink-secondary">
                Study goal · <strong className="text-ink-primary">{linkedTitle}</strong>
                {" · "}
                {link.sourceVersion ? `source ${link.sourceVersion.slice(0, 12)}` : "source"}
                {" · "}
                official due {formatDue(link.officialDueAt)}
              </span>
              {!pending && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid={`association-unlink-${id}`}
                  disabled={Boolean(busyKey)}
                  onClick={() => void unlink(candidate)}
                >
                  <UnlinkIcon className="size-3" />
                  Unlink goal
                </Button>
              )}
            </div>
            {pending && (
              <div
                data-testid={`association-pending-${id}`}
                className="flex flex-col gap-2 rounded-control border border-warning-border bg-warning-subtle p-2.5 text-warning-fg"
              >
                <p className="flex items-start gap-1.5 font-medium">
                  <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                  {PENDING_LABELS[pending.kind] ?? pending.kind}
                </p>
                <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-ink-secondary">
                  <dt>Old official due</dt>
                  <dd>{formatDue(link.officialDueAt)}</dd>
                  <dt>New official due</dt>
                  <dd>{formatDue(pending.officialDueAt)}</dd>
                  <dt>Old submission</dt>
                  <dd>{link.submissionState ?? "unknown"}</dd>
                  <dt>New submission</dt>
                  <dd>{pending.submissionState ?? "unknown"}</dd>
                  <dt>Detected</dt>
                  <dd>{formatDue(pending.detectedAt)}</dd>
                </dl>
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid={`association-keep-${id}`}
                    disabled={Boolean(busyKey)}
                    onClick={() => void resolveChange(candidate, "keep_plan")}
                  >
                    Keep my plan
                  </Button>
                  {pending.officialDueAt && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid={`association-align-${id}`}
                      disabled={Boolean(busyKey)}
                      onClick={() => void resolveChange(candidate, "align_plan")}
                    >
                      Align plan to source
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    data-testid={`association-resolve-unlink-${id}`}
                    disabled={Boolean(busyKey)}
                    onClick={() => void resolveChange(candidate, "unlink")}
                  >
                    Unlink goal
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {!linked && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid={`association-link-${id}`}
              disabled={Boolean(busyKey)}
              onClick={() =>
                isOpen ? setOpenAssignmentId(null) : openLinkForm(candidate)
              }
            >
              <Link2Icon className="size-3" />
              {isOpen ? "Close" : "Link to study goal"}
            </Button>
          </div>
        )}

        {!linked && isOpen && (
          <form
            data-testid={`association-form-${id}`}
            className="flex flex-col gap-3 rounded-control border border-border-subtle bg-surface-canvas p-3"
            onSubmit={(event) => {
              event.preventDefault();
              void confirmLink(candidate);
            }}
          >
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                data-testid={`association-mode-existing-${id}`}
                className={cn(
                  "rounded-control border px-2.5 py-1 text-xs",
                  targetMode === "existing"
                    ? "border-accent-border bg-surface-subtle text-ink-primary"
                    : "border-border-subtle text-ink-secondary",
                )}
                onClick={() => setTargetMode("existing")}
              >
                Link existing goal
              </button>
              <button
                type="button"
                data-testid={`association-mode-new-${id}`}
                className={cn(
                  "rounded-control border px-2.5 py-1 text-xs",
                  targetMode === "new"
                    ? "border-accent-border bg-surface-subtle text-ink-primary"
                    : "border-border-subtle text-ink-secondary",
                )}
                onClick={() => setTargetMode("new")}
              >
                Create new goal
              </button>
            </div>

            {targetMode === "existing" ? (
              <label className="flex flex-col gap-1 text-xs text-ink-secondary">
                Study goal in {course.title ?? course.courseId}
                <Select
                  data-testid={`association-existing-${id}`}
                  value={existingMilestoneId}
                  onChange={(event) => setExistingMilestoneId(event.target.value)}
                >
                  <option value="">Choose a study goal…</option>
                  {(discovery?.milestones ?? []).map((milestone) => {
                    const linkedElsewhere = Boolean(milestone.linkedAssignmentId);
                    return (
                      <option
                        key={milestone.milestoneId}
                        value={milestone.milestoneId}
                        disabled={linkedElsewhere}
                      >
                        {milestone.title} · {milestoneKindLabel(milestone.kind)} ·{" "}
                        {milestone.dueDate.slice(0, 10)}
                        {linkedElsewhere ? " · already linked" : ""}
                      </option>
                    );
                  })}
                </Select>
              </label>
            ) : (
              <>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <label className="flex-1 text-xs text-ink-secondary">
                    Goal title
                    <input
                      type="text"
                      data-testid={`association-title-${id}`}
                      value={newTitle}
                      onChange={(event) => setNewTitle(event.target.value)}
                      className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
                    />
                  </label>
                  <label className="w-full text-xs text-ink-secondary sm:w-44">
                    Type
                    <Select
                      data-testid={`association-kind-${id}`}
                      className="mt-1"
                      value={newKind}
                      onChange={(event) => setNewKind(event.target.value)}
                    >
                      {MILESTONE_KINDS.map((kind) => (
                        <option key={kind} value={kind}>
                          {milestoneKindLabel(kind)}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <label className="w-full text-xs text-ink-secondary sm:w-44">
                    Target date
                    <input
                      type="date"
                      data-testid={`association-due-${id}`}
                      value={newDueDate}
                      onChange={(event) => setNewDueDate(event.target.value)}
                      className="mt-1 w-full rounded-card border border-border-subtle bg-surface-canvas px-2.5 py-1.5 text-sm outline-none focus:border-[var(--lh-accent)]"
                    />
                  </label>
                </div>
                <fieldset className="flex flex-col gap-1">
                  <legend className="text-xs text-ink-secondary">
                    Chapters in {course.title ?? course.courseId}
                  </legend>
                  {courseChapters.length === 0 ? (
                    <p className="text-xs text-warning-fg">
                      This course has no chapters. Add a chapter in the Outline tab
                      before creating a goal.
                    </p>
                  ) : (
                    <div className="flex flex-wrap gap-x-3 gap-y-1">
                      {courseChapters.map((chapter) => (
                        <label
                          key={chapter.chapterId}
                          className="flex items-center gap-1.5 text-xs text-ink-secondary"
                        >
                          <input
                            type="checkbox"
                            data-testid={`association-chapter-${id}-${chapter.chapterId}`}
                            checked={selectedChapters.includes(chapter.chapterId)}
                            onChange={() => toggleChapter(chapter.chapterId)}
                          />
                          {chapter.title}
                        </label>
                      ))}
                    </div>
                  )}
                </fieldset>

                <div className="flex flex-col gap-2 rounded-control border border-border-subtle bg-surface-elevated p-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs text-ink-secondary">
                      Optional: get an AI scope suggestion from selected course
                      materials
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      data-testid={`association-materials-toggle-${id}`}
                      disabled={Boolean(busyKey)}
                      onClick={() => void loadMaterials()}
                    >
                      <SparklesIcon className="size-3" />
                      {materialsOpen ? "Hide materials" : "Choose materials"}
                    </Button>
                  </div>
                  {materialsOpen && (
                    <div className="flex flex-col gap-2">
                      {materialsLoading ? (
                        <p className="text-xs text-ink-tertiary">
                          Loading course materials…
                        </p>
                      ) : materialOptions.length === 0 ? (
                        <p className="text-xs text-ink-tertiary">
                          No materials are available for this course; you can still
                          choose the scope manually.
                        </p>
                      ) : (
                        <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                          {materialOptions.map((item) => (
                            <label
                              key={item.id}
                              className="flex items-center gap-2 text-xs text-ink-secondary"
                            >
                              <input
                                type="checkbox"
                                data-testid={`association-material-${id}-${item.id}`}
                                checked={selectedMaterialIds.includes(item.id)}
                                onChange={() => toggleMaterial(item.id)}
                              />
                              <span className="min-w-0 truncate">
                                {item.title}
                                {item.subtitle ? ` · ${item.subtitle}` : ""}
                              </span>
                            </label>
                          ))}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          data-testid={`association-recommend-${id}`}
                          disabled={
                            Boolean(busyKey) ||
                            selectedMaterialIds.length === 0 ||
                            materialsLoading
                          }
                          onClick={() => void recommendScope(candidate)}
                        >
                          <SparklesIcon className="size-3" />
                          Get AI recommendation
                        </Button>
                        <span className="text-xs text-ink-tertiary">
                          Sends only the selected materials and this course&apos;s
                          chapters.
                        </span>
                      </div>
                      {recommendError && (
                        <p role="alert" className="text-xs text-danger-fg">
                          {recommendError}
                        </p>
                      )}
                      {recommendation && (
                        <div
                          data-testid={`association-recommendation-${id}`}
                          className="flex flex-col gap-2 rounded-control border border-border-subtle bg-surface-canvas p-2.5"
                        >
                          {recommendation.status === "ready" ? (
                            <>
                              <p className="text-xs font-medium text-ink-primary">
                                Suggested scope — review or edit before confirming
                              </p>
                              {recommendation.candidates.map((option, index) => (
                                <div
                                  key={`${option.title}-${index}`}
                                  data-testid={`association-recommendation-option-${id}-${index}`}
                                  className="flex flex-wrap items-start justify-between gap-2 rounded-control border border-border-subtle p-2 text-xs"
                                >
                                  <span className="min-w-0">
                                    <strong className="text-ink-primary">
                                      {option.title}
                                    </strong>
                                    {" · "}
                                    {milestoneKindLabel(option.kind)}
                                    {" · "}
                                    {option.chapterIds
                                      .map(
                                        (chapterId) =>
                                          courseChapters.find(
                                            (chapter) =>
                                              chapter.chapterId === chapterId,
                                          )?.title ?? chapterId,
                                      )
                                      .join(", ")}
                                    {option.reason ? ` · ${option.reason}` : ""}
                                  </span>
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    data-testid={`association-use-recommendation-${id}-${index}`}
                                    onClick={() =>
                                      useRecommendedCandidate(option)
                                    }
                                  >
                                    Use this scope
                                  </Button>
                                </div>
                              ))}
                              {recommendation.rejected.length > 0 && (
                                <p className="text-xs text-ink-tertiary">
                                  Rejected {recommendation.rejected.length}{" "}
                                  suggestion(s) outside this course.
                                </p>
                              )}
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                data-testid={`association-cancel-recommendation-${id}`}
                                onClick={() => setRecommendation(null)}
                              >
                                Cancel recommendation
                              </Button>
                            </>
                          ) : (
                            <div className="flex flex-col gap-1.5">
                              <p className="text-xs text-ink-secondary">
                                {MANUAL_REASONS[recommendation.reason ?? ""] ??
                                  "AI recommendation is unavailable. Choose the scope manually."}
                              </p>
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                onClick={() => setRecommendation(null)}
                              >
                                Dismiss
                              </Button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}

            {formError && (
              <p role="alert" className="text-xs text-danger-fg">
                {formError}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-testid={`association-cancel-form-${id}`}
                onClick={() => {
                  setOpenAssignmentId(null);
                  resetLinkForm();
                }}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="xs"
                data-testid={`association-confirm-${id}`}
                disabled={Boolean(busyKey) || idBusy}
              >
                <CheckCircle2Icon className="size-3" />
                Confirm link
              </Button>
            </div>
          </form>
        )}
      </li>
    );
  };

  return (
    <section
      data-testid="course-assignments-tab"
      className="flex flex-col gap-3"
      aria-label="Assignments and study goals"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-medium text-ink-primary">
            <ClipboardListIcon className="size-3.5" />
            Assignments and study goals
          </h3>
          {discovery?.observedAt && (
            <p className="text-xs text-ink-tertiary">
              Source observed {formatDue(discovery.observedAt)}
              {discovery.canvasCourseId
                ? ` · Canvas source ${discovery.canvasCourseId}`
                : ""}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="associations-refresh-source"
            disabled={Boolean(busyKey) || loading}
            onClick={() => void refreshSource()}
          >
            <RefreshCwIcon className="size-3" />
            {busyKey === "refresh" ? "Checking…" : "Check source changes"}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={Boolean(busyKey) || loading}
            onClick={() => void loadPage(0, false)}
          >
            Reload
          </Button>
        </div>
      </div>
      {notice && (
        <p
          role="status"
          data-testid="associations-notice"
          className="rounded-control border border-success-border bg-success-subtle px-2.5 py-2 text-xs text-success-fg"
        >
          {notice}
        </p>
      )}
      {error && (
        <p
          role="alert"
          data-testid="associations-error"
          className="rounded-control border border-danger-border bg-danger-subtle px-2.5 py-2 text-xs text-danger-fg"
        >
          {error}
        </p>
      )}
      {loading && !discovery ? (
        <p className="text-xs text-ink-tertiary">Loading assignments…</p>
      ) : discovery?.status === "unbound" ? (
        <div
          data-testid="associations-unbound"
          className="flex flex-col items-start gap-2 rounded-card border border-dashed border-border-subtle bg-surface-elevated p-4 text-xs text-ink-secondary"
        >
          <p>
            This course has no bound Personal System Canvas source. Bind the source
            first to see assignments and link them to study goals.
          </p>
          <Button type="button" size="xs" variant="outline" onClick={onOpenMaterials}>
            Open materials to bind a source
          </Button>
        </div>
      ) : discovery?.status === "source_unavailable" ? (
        <div
          data-testid="associations-source-unavailable"
          className="flex flex-col items-start gap-2 rounded-card border border-danger-border bg-danger-subtle p-4 text-xs text-danger-fg"
        >
          <p>
            Assignment source is unavailable:{" "}
            {discovery.reason ?? "Personal System could not be read"}.
          </p>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => void loadPage(0, false)}
          >
            Retry
          </Button>
        </div>
      ) : discovery?.status === "incomplete" ? (
        <div
          data-testid="associations-source-incomplete"
          className="rounded-control border border-warning-border bg-warning-subtle px-3 py-2 text-xs text-warning-fg"
        >
          Source observation is incomplete
          {discovery.error ? `: ${discovery.error}` : ""}. Available assignments are
          shown; refresh the course source before confirming changes.
        </div>
      ) : null}
      {discovery &&
        discovery.status !== "unbound" &&
        discovery.status !== "source_unavailable" && (
          <>
            {candidates.length === 0 ? (
              <p
                data-testid="associations-empty"
                className="rounded-card border border-dashed border-border-subtle bg-surface-elevated p-4 text-xs text-ink-secondary"
              >
                No assignments found for this course.
              </p>
            ) : (
              <ul className="flex flex-col gap-2 p-0">
                {candidates.map(renderCandidate)}
              </ul>
            )}
            {discovery.nextOffset ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="associations-load-more"
                  disabled={loadingMore}
                  onClick={loadMore}
                >
                  {loadingMore ? "Loading…" : "Load more assignments"}
                </Button>
                <span className="text-xs text-ink-tertiary">
                  Showing {candidates.length}
                  {typeof discovery.total === "number"
                    ? ` of ${discovery.total}`
                    : ""}
                </span>
              </div>
            ) : candidates.length > 0 ? (
              <p className="text-xs text-ink-tertiary">
                Showing {candidates.length}
                {typeof discovery.total === "number"
                  ? ` of ${discovery.total}`
                  : ""}
              </p>
            ) : null}
          </>
        )}
    </section>
  );
}
