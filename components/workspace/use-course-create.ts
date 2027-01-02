"use client";

import { useCallback, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type {
  CourseScope,
  CurriculumOverviewData,
  Milestone,
  NaturalChapter,
} from "@/src/core";
import {
  isPdfFile,
  postCurriculumAction,
  type CourseCreateSource,
  type DraftMilestone,
  type ImportSummary,
} from "@/components/workspace/courses-workspace-helpers";

export interface UseCourseCreateDeps {
  setCurriculum: Dispatch<SetStateAction<CurriculumOverviewData | null>>;
  refreshWorkspace: (preserveError?: boolean) => Promise<void>;
  selectCourse: (courseId: string) => void;
  setActiveTab: (next: "courses" | "new") => void;
  setError: Dispatch<SetStateAction<string | null>>;
  setNotice: (text: string | null) => void;
}

export function useCourseCreate({
  setCurriculum,
  refreshWorkspace,
  selectCourse,
  setActiveTab,
  setError,
  setNotice,
}: UseCourseCreateDeps) {
  const [createSource, setCreateSource] = useState<CourseCreateSource>("blank");
  const [courseTitle, setCourseTitle] = useState("");
  const [courseCode, setCourseCode] = useState("");
  const [courseGoal, setCourseGoal] = useState("");
  const [termChoice, setTermChoice] = useState("");
  const [newTermName, setNewTermName] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [syllabusText, setSyllabusText] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [draftMilestones, setDraftMilestones] = useState<DraftMilestone[]>([]);
  const [msTitle, setMsTitle] = useState("");
  const [msDueDate, setMsDueDate] = useState("");
  const [msKind, setMsKind] = useState<DraftMilestone["kind"]>("exam");
  const [creating, setCreating] = useState(false);
  const [importSummary, setImportSummary] = useState<ImportSummary | null>(
    null,
  );

  const clearCreateForm = useCallback(() => {
    setCourseTitle("");
    setCourseCode("");
    setCourseGoal("");
    setTermChoice("");
    setNewTermName("");
    setStartDate("");
    setEndDate("");
    setSyllabusText("");
    setSelectedFile(null);
    setDraftMilestones([]);
    setMsTitle("");
    setMsDueDate("");
    setImportSummary(null);
  }, []);

  const handleClearSelectedFile = useCallback(() => {
    setSelectedFile(null);
    if (fileInputRef.current) {
      try {
        fileInputRef.current.value = "";
      } catch {
        // Ignore synthetic DOM restrictions
      }
    }
  }, []);

  const handleFileSelect = useCallback(
    (file: File | undefined) => {
      if (!file) return;
      if (isPdfFile(file)) {
        setSelectedFile(file);
        return;
      }
      setSelectedFile(null);
      const reader = new FileReader();
      reader.onload = () => {
        const content = typeof reader.result === "string" ? reader.result : "";
        if (content) setSyllabusText(content);
      };
      reader.onerror = () => setError("Failed to read the selected file");
      reader.readAsText(file);
    },
    [setError],
  );

  const handleAddMilestone = useCallback(() => {
    const title = msTitle.trim();
    const dueDate = msDueDate.trim();
    if (!title || !dueDate) return;
    setDraftMilestones((prev) => [...prev, { title, dueDate, kind: msKind }]);
    setMsTitle("");
    setMsDueDate("");
  }, [msDueDate, msKind, msTitle]);

  const handleCreateSubmit = useCallback(
    async (event?: React.FormEvent) => {
      event?.preventDefault();
      const title = courseTitle.trim();
      if (!title) {
        setError("A course needs a title");
        return;
      }
      if (creating) return;

      const pendingMilestones: DraftMilestone[] =
        msTitle.trim() && msDueDate.trim()
          ? [
              ...draftMilestones,
              {
                title: msTitle.trim(),
                dueDate: msDueDate.trim(),
                kind: msKind,
              },
            ]
          : draftMilestones;

      setCreating(true);
      setError(null);
      setNotice(null);
      setImportSummary(null);
      try {
        if (createSource === "blank") {
          let termId: string | undefined;
          if (termChoice === "__new") {
            if (!newTermName.trim() || !startDate.trim() || !endDate.trim()) {
              throw new Error(
                "A new term needs a name, a start date and an end date",
              );
            }
            const termValue = await postCurriculumAction<{
              term: { termId: string };
            }>({
              action: "createTerm",
              name: newTermName.trim(),
              startDate: startDate.trim(),
              endDate: endDate.trim(),
            });
            setCurriculum(termValue.curriculum);
            termId = termValue.value.term.termId;
          } else if (termChoice) {
            termId = termChoice;
          }
          const created = await postCurriculumAction<{ course: CourseScope }>({
            action: "createCourse",
            title,
            ...(courseCode.trim() ? { courseId: courseCode.trim() } : {}),
            ...(termId ? { termId } : {}),
            ...(courseGoal.trim() ? { goal: courseGoal.trim() } : {}),
          });
          setCurriculum(created.curriculum);
          selectCourse(created.value.course.courseId);
          setActiveTab("courses");
          setNotice(`Created "${title}". Add chapters whenever you are ready.`);
          clearCreateForm();
          return;
        }

        if (!syllabusText.trim() && !selectedFile) {
          throw new Error("Provide a syllabus file or paste the outline");
        }

        let res: Response;
        if (selectedFile) {
          const formData = new FormData();
          formData.append("file", selectedFile);
          formData.append("courseTitle", title);
          if (courseCode.trim()) formData.append("courseId", courseCode.trim());
          if (courseGoal.trim()) formData.append("goal", courseGoal.trim());
          if (termChoice && termChoice !== "__new")
            formData.append("termId", termChoice);
          if (termChoice === "__new" && newTermName.trim()) {
            formData.append("termTitle", newTermName.trim());
          }
          if (startDate.trim()) formData.append("startDate", startDate.trim());
          if (endDate.trim()) formData.append("endDate", endDate.trim());
          if (pendingMilestones.length > 0) {
            formData.append("milestones", JSON.stringify(pendingMilestones));
          }
          if (syllabusText.trim())
            formData.append("syllabusText", syllabusText.trim());
          res = await fetch("/api/curriculum/import-syllabus", {
            method: "POST",
            body: formData,
          });
        } else {
          res = await fetch("/api/curriculum/import-syllabus", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              courseTitle: title,
              ...(courseCode.trim() ? { courseId: courseCode.trim() } : {}),
              ...(courseGoal.trim() ? { goal: courseGoal.trim() } : {}),
              ...(termChoice === "__new"
                ? newTermName.trim()
                  ? { termTitle: newTermName.trim() }
                  : {}
                : termChoice
                  ? { termId: termChoice }
                  : {}),
              ...(startDate.trim() ? { startDate: startDate.trim() } : {}),
              ...(endDate.trim() ? { endDate: endDate.trim() } : {}),
              ...(pendingMilestones.length > 0
                ? { milestones: pendingMilestones }
                : {}),
              syllabusText: syllabusText.trim(),
            }),
          });
        }

        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
          course?: CourseScope;
          chapters?: NaturalChapter[];
          milestones?: Milestone[];
        };
        if (!res.ok) {
          if (res.status === 409 && data.code === "course_exists") {
            throw new Error(
              `A course with that id already exists. Open it and revise its outline instead.`,
            );
          }
          throw new Error(data.error || `Import failed (${res.status})`);
        }

        const importedChapters = data.chapters ?? [];
        setImportSummary({
          courseId: data.course?.courseId,
          courseTitle: data.course?.title ?? title,
          chapterCount: importedChapters.length,
          milestoneCount: (data.milestones ?? []).length,
          chapterTitles: importedChapters.map((chapter) => chapter.title),
        });
        if (data.course?.courseId) selectCourse(data.course.courseId);
        setActiveTab("courses");
        clearCreateForm();
        await refreshWorkspace();
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Could not create the course",
        );
      } finally {
        setCreating(false);
      }
    },
    [
      clearCreateForm,
      courseCode,
      courseGoal,
      courseTitle,
      createSource,
      creating,
      draftMilestones,
      endDate,
      msDueDate,
      msKind,
      msTitle,
      newTermName,
      refreshWorkspace,
      selectCourse,
      selectedFile,
      setActiveTab,
      setCurriculum,
      setError,
      setNotice,
      startDate,
      syllabusText,
      termChoice,
    ],
  );

  return {
    createSource,
    setCreateSource,
    courseTitle,
    setCourseTitle,
    courseCode,
    setCourseCode,
    courseGoal,
    setCourseGoal,
    termChoice,
    setTermChoice,
    newTermName,
    setNewTermName,
    startDate,
    setStartDate,
    endDate,
    setEndDate,
    syllabusText,
    setSyllabusText,
    selectedFile,
    setSelectedFile,
    dragActive,
    setDragActive,
    fileInputRef,
    draftMilestones,
    setDraftMilestones,
    msTitle,
    setMsTitle,
    msDueDate,
    setMsDueDate,
    msKind,
    setMsKind,
    creating,
    importSummary,
    handleCreateSubmit,
    handleClearSelectedFile,
    handleFileSelect,
    handleAddMilestone,
  };
}
