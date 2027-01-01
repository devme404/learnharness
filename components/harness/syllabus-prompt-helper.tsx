"use client";

import { useEffect, useRef, useState } from "react";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CopyIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

export const SYLLABUS_OUTLINE_PROMPT = [
	"把下面给你的资料整理成一份课程大纲，我要直接粘贴进学习软件解析。",
	"",
	"回复分两部分：",
	"1. 代码块外面，简短列出：课程英文名（附中文名），以及资料里提到的考试/作业日期（没有就跳过）。",
	"2. 一个 `markdown` 代码块，里面只放纯大纲，严格遵守下面的格式（软件按正则解析，违反会切错章节）：",
	"",
	"格式规则：",
	"- 只允许用 `##` 和 `###` 两级标题。不要写 `#` 总标题，也不要写 `####`。",
	"- `##` 是模块分组，不排日程；`###` 是最小学习单元，软件会把起止日期均匀分给每一个 `###`。",
	"- 每个 `##` 下至少有一个 `###`；所有 `###` 标题不能重名，前面加连续序号（`01`、`02`...）。",
	"- 每个 `###` 下面用 3–6 条平级 `- ` 要点列出核心知识点。不要用 `1. ` 数字列表，不要在正文行开头写 `第N章 / 第N讲 / Chapter N`，也不要插前言、总结、分隔线或嵌套子列表。",
	"",
	"内容要求：",
	"- 拆分粒度尽量均匀：每个 `###` 对应约 1–2 小时学习量（3–6 个核心概念），太大的章拆开，太碎的导论/小结并掉，按先修依赖排序。",
	"- 用简体中文写，但关键概念、模型、定律和参数用括号保留标准英文术语；涉及公式或近似模型时，顺手写明适用条件或边界。",
	"- 严格基于我给的资料整理，多份资料重叠的部分合并去重。",
	"",
	"格式样例：",
	"```markdown",
	"## 模块 1 · 放大电路基础 (Amplifier Fundamentals)",
	"",
	"### 01 · 基本共射放大电路 (Common-Emitter Amplifier)",
	"- 静态工作点 (Q-point / quiescent operating point) 的直流偏置计算与图解分析",
	"- 放大区 (active region) 的维持条件，以及截止失真 (cutoff distortion) 与饱和失真 (saturation distortion) 的判别",
	"- 微变等效电路 / 小信号模型 (small-signal model) 在小信号假设下的电压增益、输入电阻与输出电阻推导",
	"```",
	"",
	"下面是我的课程目标与原始资料：",
	"- 目标/范围：[例如：模电期末考，偏重分析与推导]",
	"- 资料：",
	"[粘贴目录 / 大纲 / PPT 列表 / 笔记，或直接传文件]",
].join("\n");

export async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		/* fall through to the legacy path */
	}
	try {
		const ta = document.createElement("textarea");
		ta.value = text;
		ta.setAttribute("readonly", "");
		ta.style.position = "fixed";
		ta.style.opacity = "0";
		document.body.appendChild(ta);
		ta.select();
		const ok = document.execCommand("copy");
		ta.remove();
		return ok;
	} catch {
		return false;
	}
}

export function SyllabusPromptHelper({
	testIdPrefix = "syllabus-prompt",
}: {
	testIdPrefix?: string;
}) {
	const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
	const [previewOpen, setPreviewOpen] = useState(false);
	const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		return () => {
			if (resetTimerRef.current !== null) {
				clearTimeout(resetTimerRef.current);
			}
		};
	}, []);

	async function handleCopy() {
		if (resetTimerRef.current !== null) {
			clearTimeout(resetTimerRef.current);
			resetTimerRef.current = null;
		}
		const ok = await copyText(SYLLABUS_OUTLINE_PROMPT);
		setCopyState(ok ? "copied" : "failed");
		resetTimerRef.current = setTimeout(() => {
			resetTimerRef.current = null;
			setCopyState("idle");
		}, 2000);
	}

	const copyLabel =
		copyState === "copied"
			? "Copied"
			: copyState === "failed"
				? "Copy failed"
				: "Copy AI Outline Prompt";

	return (
		<div className="flex flex-col gap-2">
			<div className="flex flex-wrap items-center gap-1.5">
				<Button
					type="button"
					size="xs"
					variant="outline"
					data-testid={`${testIdPrefix}-copy-btn`}
					onClick={() => void handleCopy()}
				>
					{copyState === "copied" ? (
						<CheckIcon className="size-3" />
					) : (
						<CopyIcon className="size-3" />
					)}
					{copyLabel}
				</Button>
				<Button
					type="button"
					size="xs"
					variant="ghost"
					aria-expanded={previewOpen}
					data-testid={`${testIdPrefix}-preview-toggle`}
					onClick={() => setPreviewOpen((prev) => !prev)}
				>
					{previewOpen ? (
						<ChevronDownIcon className="size-3" />
					) : (
						<ChevronRightIcon className="size-3" />
					)}
					Preview
				</Button>
			</div>
			{previewOpen && (
				<div
					data-testid={`${testIdPrefix}-preview`}
					className="rounded-card border border-border-subtle bg-surface-canvas p-3"
				>
					<pre className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-ink-secondary">
						{SYLLABUS_OUTLINE_PROMPT}
					</pre>
				</div>
			)}
		</div>
	);
}
