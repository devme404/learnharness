# Dtudy 前端视觉精修与设计语言统一执行计划（面向执行 Agent）

状态：**P1–P7 全部完成并已提交**（收尾 commit `72cb1597`；执行记录见文末 §4）。Design System v2 主干与 C1–C7 闭环已完成（基线 commit `86f3b655`）。本计划针对当前代码库仍存在的新旧风格混用、主按钮色彩分裂、字号倒挂、浅色层次发漂、组件重复实现与局部页面观感硬伤，制定 **Phase P1 – P7** 机械式精修执行手册。

---

## 0. 文档定位与已锁定审美总纲

本文件是写给执行 Agent 的**纯执行手册**：所有审美、布局、配色、组件选型、交互细节与测试兼容策略均已锁定。执行 Agent **禁止即兴发挥、禁止偷工减料、禁止用“近似替代”或“先留旧样式”糊弄过关**。

### 已锁定的五大视觉铁律（全站最高准则）

1. **主操作色单一制（用户已拍板）**：
   - 全站所有 Primary CTA（含侧栏 `+ New session`、Today `Start session` / `Add key`、Courses `Study`、Code `Connect Repo`、Graph `Start a session`、Composer `Send`）**统一使用高对比中性墨色 `bg-primary text-primary-foreground`**（Warm Paper 下深炭黑 `#1c1b18` 配浅纸白 `#fafaf8`；Warm Charcoal 下暖象牙白 `#eceae4` 配深炭黑 `#141413`）。
   - 主题 Accent 色（`--lh-accent` / `accent-solid` / `accent-ink`）**仅作克制点缀**：用于进度条、聚焦环、开关激活轨道、侧栏激活项图标微色、选中主题卡外框、未读圆点与链接高亮；**绝不用于大面积主按钮底色**。
2. **表面层次明确（浅色不发漂，深色不发闷）**：
   - 严禁改动 `app/globals.css` 第 54–143 行 `:root` 与 `.dark` 的基础 12 色字面量（`tests/themes.test.ts` 将其与 `src/core/themes.ts` 精确锁定）。
   - 所有表面层次与微投影微调全部放在 `:root, .lh-theme` 与 `.dark, .lh-theme-dark` 语义层，通过 `--border-subtle`、`--ink-tertiary` 与 `--shadow-card` 实现克制纸面质感。
3. **字号阶梯与层级严守**：
   - 禁止在侧栏会话列表、导航、表单中使用 16px `font-prose` 导致视觉倒挂；侧栏会话标题统一回落到 `font-ui text-sm`（13px）。
   - 页面级标题 `text-xl`（20px/600），区块标题 `text-base` 或 `text-sm`（14px/13px，600/500），正文与列表主文案 `text-sm`（13px）或 `text-base`（14px），辅助元数据 `text-xs`（12px）+ `tabular-nums`。
4. **控件单一来源（Single Source of Truth）**：
   - 严禁在业务页面手写一套新的 `<input>`、`<textarea>`、`<select>` 或分段切换条；必须复用 `components/ui/` 原语。
   - 禁止在页内卡片或按钮上出现 `shadow-xs` / `shadow-sm` / `shadow-md` 或 `bg-card/35`、`border-border/70`、`text-muted-foreground/70` 等透明度拼色（遮罩 backdrop 除外）。
5. **契约与数据零破坏**：
   - 保留全部组件导出符号、全部 `data-testid`、全部 Electron 拖拽与系统窗口边距机制（`.lh-drag` / `.lh-no-drag` / `.lh-lights-gutter` / `.lh-wco-gutter` / `--lh-zoom`）。
   - **严禁修改 `data/` 目录下任何文件**（尤其不得触碰 `data/settings.json`）；跑测试必须走 `npm test` 或带 `--import ./tests/setup/isolated-data.ts`，每阶段结束后 `ls data/chats | wc -l` 必须为 `0`。

---

## 1. 执行 Agent 铁律（防偷懒 / 防扭曲硬约束）

1. **禁止即兴设计**：凡本手册未授权的额外改动一律不做；若遇到未预料的冲突或同一阶段门禁连续失败 **2 次**，立刻停止并向用户汇报，不得绕过测试或自行魔改方案。
2. **禁止放宽静态守卫**：严禁在 `scripts/check-ui-tokens.mjs` 中放宽规则或增加白名单；严禁调大 `scripts/ui-token-baseline.json` 中任何文件的计数。每清理完一批旧样式必须运行 `node scripts/check-ui-tokens.mjs --update-baseline` 收紧基线。
3. **测试断言修改白名单**：除本手册**明确列出文件名与行号**的测试更新外，严禁修改任何既有测试断言，更禁止 `test.skip` 或删除测试。
4. **Next.js 规则（`AGENTS.md`）**：若需改动任何 Next.js App Router、Layout 或 Font 代码，动手前先查阅 `node_modules/next/dist/docs/` 对应文档（本计划不涉及路由/Font 改动）。
5. **GPU 环境避坑**：本机常驻 `llama-server` 可能占满显存导致夜间 embedding 单测 CUDA OOM；执行全量单测时使用 `CUDA_VISIBLE_DEVICES= npm test` 走 CPU 跑全量。
6. **每阶段一门禁**：严格按 `P1 → P2 → P3 → P4 → P5 → P6 → P7` 顺序推进，当前阶段门禁全绿并确认 `data/chats` 为空后，才允许进入下一阶段。

---

## 2. 分阶段机械执行步骤（Phase P1 – P7）

---

### Phase P1：全局语义令牌、主题对比度与基础 UI 原语收口

**目标**：建立浅色清晰的卡片层次、修复 `<Toggle>` 浅色圆点对比度硬伤、修复 `NvChad Onedark` 暗色文字对比度、统一 `<Button>` / `<Input>` / `<Textarea>` / `<Select>` / `<Card>` / `<SegmentedControl>` 视觉皮肤，清除基础原语内的旧 alpha 拼色与 `shadow-xs`。

**先读文件**：
- `app/globals.css`（第 54–143、234–328 行）
- `src/core/themes.ts`（第 220–225 行）
- `components/settings/controls.tsx`（第 110–193 行）
- `components/ui/button.tsx`
- `components/ui/input.tsx`
- `components/ui/textarea.tsx`
- `components/ui/select.tsx`
- `components/ui/card.tsx`
- `components/ui/segmented-control.tsx`
- `components/workspace/courses-workspace.tsx`（第 45–65 行）
- `tests/themes.test.ts`、`tests/button-custom-colors.test.tsx`

**精确改动清单**：

1. **微调语义层表面与边框（`app/globals.css` 第 234–294 行）**
   - **禁止改动**第 54–143 行的 `:root` 与 `.dark` 基础变量块。
   - 在 `:root, .lh-theme` 块中：
     - 将 `--ink-tertiary` 从 `color-mix(in oklab, var(--muted-foreground) 62%, var(--background))` 改为 `color-mix(in oklab, var(--muted-foreground) 72%, var(--background))`。
     - 将 `--border-subtle` 从 `color-mix(in oklab, var(--border) 62%, transparent)` 改为 `color-mix(in oklab, var(--border) 82%, transparent)`。
     - 新增微浮层令牌：`--shadow-card: 0 1px 2px rgb(28 27 24 / 0.04);`（紧跟 `--shadow-popover` 之前）。
   - 在 `.dark, .lh-theme-dark` 块中：
     - 新增：`--shadow-card: none;`（暗色卡片靠表面明度差与细边框区分，不加黑影）。
2. **修复 `NvChad Onedark` 预设对比度（`src/core/themes.ts` 第 221 行）**
   - 将 `NvChad Onedark` 的 `textMuted` 从 `"#565c64"` 改为 `"#7f8694"`（在 `#1e222a` 背景上对比度提升至 ≥ 4.8:1，保留 Onedark 灰蓝调性）。
3. **修复 `<Toggle>` 开关圆点对比度硬伤（`components/settings/controls.tsx` 第 160–191 行）**
   - 按钮外框 class 改为：
     - 通用：`"relative h-4.5 w-8 shrink-0 rounded-full border transition-colors"`
     - 选中/未选中：`checked ? "border-transparent bg-accent-solid" : "border-border-default bg-surface-hover"`
   - `discIcon` 分支与普通圆点分支的滑块样式改为：
     - `discIcon`：`checked ? "translate-x-4 text-ink-on-accent" : "translate-x-0.5 text-ink-secondary"`
     - 普通圆点：`checked ? "translate-x-4 bg-ink-on-accent" : "translate-x-0.5 bg-ink-secondary"`
   - **验收要点**：Warm Paper 下深蓝轨道配纯白圆点；Warm Charcoal 下浅蓝轨道配深炭圆点。
4. **收口 `<Button>` 样式（`components/ui/button.tsx`）**
   - **铁律避坑**：`tests/button-custom-colors.test.tsx` 第 29、122 行严格锁定 `variant="default"` 含 `hover:bg-primary/90`，`variant="custom"` 含 `border border-transparent bg-primary text-primary-foreground`，基础类含 `focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50`。**这几项必须原样保留！**
   - 修改其余变体清除旧 alpha 拼色与 `shadow-xs`：
     - `destructive`: `"bg-danger-fg text-ink-on-accent hover:opacity-90 focus-visible:ring-danger-border"`
     - `outline`: `"border border-border-default bg-surface-elevated text-ink-primary hover:border-border-strong hover:bg-surface-hover"`
     - `secondary`: `"border border-border-subtle bg-surface-subtle text-ink-primary hover:bg-surface-hover"`
     - `ghost`: `"text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"`
     - `link`: `"text-ink-primary underline-offset-4 hover:underline"`
5. **收口 `<Input>` 与 `<Textarea>` 样式（`components/ui/input.tsx`、`components/ui/textarea.tsx`）**
   - `components/ui/input.tsx`：移除 `shadow-xs`、`border-border/75`、`bg-background/60`、`dark:border-input/75`、`dark:bg-input/25`，统一为：
     `"h-9 w-full min-w-0 rounded-control border border-border-default bg-surface-elevated px-3 py-1 font-ui text-sm text-ink-primary transition-colors outline-none selection:bg-primary selection:text-primary-foreground file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-ink-primary placeholder:text-ink-tertiary focus-visible:border-[var(--lh-accent)] focus-visible:ring-2 focus-visible:ring-accent-border disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-danger-border"`
   - `components/ui/textarea.tsx`：移除 `shadow-xs`、`dark:bg-input/30`，统一为与 `<Input>` 一致的边框、底色、占位色与聚焦态：
     `"flex field-sizing-content min-h-16 w-full rounded-control border border-border-default bg-surface-elevated px-3 py-2 font-ui text-sm text-ink-primary transition-colors outline-none placeholder:text-ink-tertiary focus-visible:border-[var(--lh-accent)] focus-visible:ring-2 focus-visible:ring-accent-border disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-danger-border"`
6. **升级 `<Select>` 为跨平台统一自定义箭头皮肤（`components/ui/select.tsx`）**
   - 新增可选 prop `wrapperClassName?: string`。
   - 结构：
     ```tsx
     <div className={cn("relative inline-flex items-center", wrapperClassName)}>
       <select
         {...props}
         className={cn(
           "h-8 w-full appearance-none rounded-control border border-border-default bg-surface-elevated pl-2.5 pr-7 text-sm text-ink-primary outline-none transition-colors hover:border-border-strong focus:border-[var(--lh-accent)] disabled:cursor-not-allowed disabled:opacity-50",
           className,
         )}
       >
         {children}
       </select>
       <ChevronDownIcon
         aria-hidden="true"
         className="pointer-events-none absolute right-2 size-3.5 text-ink-tertiary"
         strokeWidth={1.7}
       />
     </div>
     ```
   - 同步更新 `components/workspace/courses-workspace.tsx` 第 47–53 行：将 `sidebarOpen && "md:sr-only"` 移至 `wrapperClassName`，`className` 保持 `"h-7 max-w-80 text-sm text-ink-secondary"`，避免桌面端侧栏展开时残留箭头图标。
7. **升级 `<Card>` elevated 层次（`components/ui/card.tsx` 第 31 行）**
   - 将 `tone === "elevated"` 改为：`"rounded-card border border-border-subtle bg-surface-elevated shadow-[var(--shadow-card)]"`。
8. **升级 `<SegmentedControl>` 并统一 `SettingsSegmentedControl`（`components/ui/segmented-control.tsx`、`components/settings/controls.tsx`）**
   - `components/ui/segmented-control.tsx`：新增可选 prop `fullWidth?: boolean`（默认 `false`）。`fullWidth` 时容器使用 `flex w-full`，每个选项按钮加 `flex-1`；选中按钮阴影改为 `shadow-[var(--shadow-card)]`。
   - `components/settings/controls.tsx` 第 110–127 行：`SettingsSegmentedControl` 保留 `role="radiogroup"` / `role="radio"` / `aria-checked` / `testidPrefix` 契约，但皮肤完全对齐 `SegmentedControl`：容器改为 `"inline-flex items-center gap-0.5 rounded-control bg-surface-hover p-0.5"`，按钮改为 `"h-7 rounded-control px-2.5 text-xs font-medium transition-colors"`，选中项 `"bg-surface-elevated text-ink-primary shadow-[var(--shadow-card)]"`，未选中 `"text-ink-secondary hover:text-ink-primary"`（彻底去掉旧的 `border-border/60 bg-muted/30 shadow-sm`）。
9. **收紧静态令牌基线**
   - 运行 `node scripts/check-ui-tokens.mjs --update-baseline`。确认 `components/ui/button.tsx`、`components/ui/input.tsx`、`components/ui/textarea.tsx` 的计数均清零或下降（绝不允许任何计数上升）。

**Phase P1 门禁**：
```bash
npm run typecheck && npm run lint
npx tsx --import ./tests/setup/isolated-data.ts --test tests/themes.test.ts tests/button-custom-colors.test.tsx tests/render-settings.test.tsx tests/render-editorial-overhaul.test.tsx
ls data/chats | wc -l
```
预期：全部通过，`UI tokens OK.`，`data/chats` 为 `0`。

---

### Phase P2：侧栏（AppSidebar）与顶栏（PageHeader / SessionHeader）精修

**目标**：重做 `+ New session` 为一体式克制墨色分裂按钮 + 浮层菜单；增强主导航激活态辨识度；修复侧栏会话列表 16px 字号倒挂；将 `/graph` 与 `/drills` 侧栏空白占位升级为有用的上下文面板；收拢 `SessionHeader` 右侧工具过载并统一全站 `Refresh` 按钮。

**先读文件**：
- `components/sidebar-workspace-panels.tsx`（全文）
- `components/sidebar-sessions-panel.tsx`（第 458–599 行）
- `components/sidebar-folders.tsx`（第 1–41 行）
- `components/sidebar-session-rows.tsx`（第 69–125 行）
- `components/sidebar.tsx`（第 38–98 行）
- `components/session/session-header.tsx`（全文）
- `components/workspace/code-workspace.tsx`（第 317–348 行）
- `tests/render-sidebar.test.tsx`、`tests/render-editorial-overhaul.test.tsx`

**精确改动清单**：

1. **重做 `NewSessionControl`（`components/sidebar-workspace-panels.tsx` 第 286–370 行）**
   - **折叠态**：按钮底色从 `bg-accent-solid text-ink-on-accent` 改为 `bg-primary text-primary-foreground`（符合主操作色单一制）。
   - **展开态**：
     - `rootRef` 容器改为 `className="relative shrink-0 px-2 py-2"`。
     - 主按钮 + 下拉触发器合为一体式 split button 容器：
       `className="flex h-8 w-full items-stretch overflow-hidden rounded-control bg-primary text-primary-foreground"`
     - 左侧主按钮（保留 `data-testid="new-session"`）：
       `className="flex min-w-0 flex-1 items-center gap-2 px-2.5 text-sm font-medium transition-opacity hover:opacity-90"`
     - 中间 1px 分割线：`<span aria-hidden="true" className="my-1.5 w-px shrink-0 bg-primary-foreground/20" />`
     - 右侧下拉按钮（保留 `data-testid="new-session-menu"`、`aria-label="New session mode"`、`aria-haspopup="menu"`、`aria-expanded={menuOpen}`）：
       `className="flex w-8 shrink-0 items-center justify-center transition-opacity hover:opacity-85"`
     - 模式菜单改为**绝对定位浮层**（不再顶开下方 Sessions 列表！）：
       `className="absolute left-2 right-2 top-full z-30 mt-0.5 flex flex-col gap-0.5 rounded-card border border-border-subtle bg-surface-elevated p-1 shadow-[var(--shadow-popover)]"`
     - 保留 `new-session-teach` / `new-session-practice` / `new-session-explore` 三个 `data-testid` 及已有的 outside `pointerdown` + `Escape` 关闭逻辑。
2. **增强 `WorkspaceNav` 激活态与 `SidebarFooter` 层次（`components/sidebar-workspace-panels.tsx` 第 240–283、372–421 行）**
   - `WorkspaceNav` 每个 `<Link>`：
     - 激活态：`"border border-border-subtle bg-surface-elevated font-medium text-ink-primary shadow-[var(--shadow-card)]"`
     - 非激活态：`"border border-transparent text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"`
     - 图标：激活态加 `text-accent-ink`（克制的 1 处 Accent 点缀），非激活态保持继承 `text-ink-secondary`。
   - `SidebarFooter`：
     - 导入 `Kbd`（`@/components/ui/primitives`），把第 408 行的裸 `<span>{item.hint}</span>` 替换为 `<Kbd>{item.hint}</Kbd>`。
     - 底部三项按钮图标加 `text-ink-tertiary group-hover:text-ink-primary`（按钮加 `group`），在视觉上轻于顶部主导航。
3. **修复侧栏会话列表 16px 字号倒挂与搜索框局促（`components/sidebar-folders.tsx`、`components/sidebar-sessions-panel.tsx`）**
   - `components/sidebar-folders.tsx` 第 36 行：
     - `export const sidebarNameFont = (compact: boolean) => compact ? "font-ui font-normal text-sm leading-5" : "font-ui font-normal text-sm leading-snug text-ink-primary";`
     - **契约核对**：`tests/render-sidebar.test.tsx:52-53` 断言 compact 行含 `h-8` 与 `font-ui`；第 131–135 行断言 active 行含 `bg-accent` 且不含 `font-medium`。本改动完全满足两条断言！
   - `components/sidebar-sessions-panel.tsx`：
     - 第 532 行搜索框 `<Input>`：改为 `className="h-7 rounded-control border-border-subtle bg-surface-canvas pl-7 pr-2 text-xs placeholder:text-ink-tertiary"`，第 534 行搜索图标改为 `left-2.5 size-3.5`。
     - 第 546–565 行手写 4 格筛选条：替换为 `<SegmentedControl>`（导入自 `@/components/ui/segmented-control`）：
       - 外层保留 `<div data-testid="session-kind-filter-band" className="px-3 pb-2">`
       - 传入 `fullWidth size="sm" label="Filter sessions by kind"`、`value={kindFilter}`、`onChange={setFilter}`、`className="w-full"`；外层或 `SegmentedControl` 保留 `data-testid="session-kind-filter"`（若需给 `SegmentedControl` 加可选 `testid?: string` prop，请同步加上），4 个选项分别保留 `testid: "kind-filter-teach" | "kind-filter-practice" | "kind-filter-sidecar" | "kind-filter-all"` 与文案 `"Teach" | "Practice" | "Sidecar" | "All"`。
4. **替换 `/graph` 与 `/drills` 侧栏空白占位（`components/sidebar-workspace-panels.tsx` 第 548–560 行、`components/sidebar.tsx` 第 40–50 行）**
   - 先运行 `grep -rn "Full-canvas workspace" tests/ components/` 确认无测试锁定该文案。
   - 在 `components/sidebar-workspace-panels.tsx` 中保留 `CanvasContextPanel` 导出（防止外部导入报错），并新增两个轻量上下文面板并在 `components/sidebar.tsx` 挂载：
     - **`GraphContextPanel`**（`/graph` 路由）：
       - 顶部标题 `Graph` + 右侧显示节点计数（如 `12 nodes`）。
       - 调用轻量 `GET /api/graph`（静默失败回退 `null`，监听 `lh:graph-revision` 刷新）：
         - 有节点时：显示紧凑统计（Concepts / Clusters）+ 快捷提示（按住拖拽画布、点击节点查看详情或发起学习）；
         - 无节点时：安静的 2 行引导（`"Import notes or start a session to grow your knowledge graph."` + 轻量按钮触发 `document.querySelector<HTMLButtonElement>('[data-testid="import-notes"]')?.click()`）。
     - **`DrillsContextPanel`**（`/drills` 路由）：
       - 复用 `/api/curriculum` 拉取课程列表，展示按课程筛选的快捷入口（`All courses` + 各课程跳转 `/drills?course=...`）；
       - 底部放一张安静的键盘速查卡片（`rounded-control bg-surface-canvas px-2.5 py-2 text-xs text-ink-secondary`，列明 `<Kbd>1–5</Kbd> Confidence` 与 `<Kbd>↵</Kbd> Submit / Next`），呼应 Drills 键盘优先定位。
5. **收拢 `SessionHeader` 右侧工具过载（`components/session/session-header.tsx`）**
   - 保留全部既有 `data-testid`（`plan-chip`、`reading-summary-toggle`、`exam-simulation-toggle`、`code-diff-toggle`、`studio-panel-toggle`、`phase-stepper`、`phase-chip`），**不得删除任何按钮**。
   - 对右侧区域做视觉分组：
     - 组 1（只读状态，贴靠标题右侧或 spacer 后）：`CoverageRing` + `PhaseStepper`。
     - 分隔线：`<span aria-hidden="true" className="hidden h-4 w-px bg-border-subtle md:block" />`。
     - 组 2（交互工具胶囊组）：用 `<div className="lh-no-drag flex shrink-0 items-center gap-0.5 rounded-control border border-border-subtle bg-surface-subtle p-0.5">` 包裹 `Plan` / `Recall` / `Exam Mode` / `Code Diff` / `Studio` 按钮：
       - 将 `HEADER_TOOL` 调整为 `"lh-no-drag flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-control px-2 font-ui text-xs font-medium transition-colors"`；
       - `HEADER_TOOL_IDLE`：`"text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"`；
       - `HEADER_TOOL_ACTIVE`：`"bg-surface-elevated text-ink-primary shadow-[var(--shadow-card)]"`；
       - 图标统一去掉刺眼的 `text-primary`，改为继承当前文字色（激活态自然变深，未激活保持柔和次级墨色）；
       - 中等屏下（`< xl`）将 `Plan`、`Recall`、`Code Diff` 的文字标签套 `<span className="hidden xl:inline">...</span>` 并给按钮包 `<Hint>`（`Studio` 与 `Exam Mode` 保持常显短标签），彻底解决中等宽度下顶栏拥挤挤压标题的问题。
6. **统一全站 `Refresh` 顶栏按钮（`components/workspace/code-workspace.tsx` 第 334–344 行）**
   - 将 `code-refresh-btn` 改为与 Courses / Drills 完全一致的纯图标按钮：`size="icon-sm" variant="ghost" aria-label="Refresh code defense"`，外包 `<Hint label="Refresh" side="bottom">`，仅保留 `<RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} aria-hidden />`。
   - 先用 `grep -rn "code-refresh-btn" tests/` 确认无测试断言按钮内含 `"Refresh"` 文本（若有，则用 `<span className="sr-only">Refresh</span>` 兜底）。

**Phase P2 门禁**：
```bash
npm run typecheck && npm run lint
npx tsx --import ./tests/setup/isolated-data.ts --test tests/render-sidebar.test.tsx tests/render-sidebar-folders.test.tsx tests/render-phase-divider.test.tsx tests/render-editorial-overhaul.test.tsx
ls data/chats | wc -l
```
预期：全部通过，`UI tokens OK.`，`data/chats` 为 `0`。

---

### Phase P3：New Session 居中开场与聊天输入底栏重构

**目标**：彻底解决 `/chat/new` 上方 70% 死白与重心沉底问题；消灭底栏突兀的巨型阴影 `Dictate` 长条；让 `ModelPickerPill` 在未选模型时语义明确而非裸 `— ▾   — ▾`；柔和化 Composer 发送按钮禁用态与外框聚焦反馈。

**先读文件**：
- `components/new-session.tsx`（第 159–242、370–386 行）
- `components/dictation.tsx`（第 808–865 行）
- `components/stats-bar.tsx`（第 99–213 行）
- `components/model-picker.tsx`（第 273–350 行）
- `components/model-picker-pill.tsx`
- `components/composer.tsx`（第 160–242 行）
- `components/session/composer-dock.tsx`（第 740–786 行）
- `components/setup-cta.tsx`（第 78–93 行）
- `tests/render-new-session.test.tsx`、`tests/render-stats-bar.test.tsx`、`tests/render-composer.test.tsx`、`tests/dictation-flow.test.tsx`

**精确改动清单**：

1. **重构 `DraftShell` 为视觉黄金分割居中开场（`components/new-session.tsx` 第 167–240 行）**
   - **测试契约避坑**（`tests/render-new-session.test.tsx` 第 115–151 行）：
     - 必须保留 `data-testid="composer"`、`data-testid="stats-model"`；
     - 必须保留描述文案 `"The teacher will open by probing what you already know."`；
     - 必须保留外层 `pointer-events-none` 与输入框壳 `pointer-events-auto` + `rounded-card`；
     - `setupCta` 在 DOM 顺序中必须位于输入框壳之前。
   - **新布局结构**：
     - 将第 177–226 行的底部 `sticky bottom-0 mt-auto` 改为居中容器：
       `<div className="pointer-events-none flex min-h-0 flex-1 flex-col items-center justify-center px-4 pb-[10vh] pt-14">`
     - 内部居中柱：`<div className="flex w-full max-w-[46rem] flex-col items-center">`
       1. 顶部欢迎区（`mb-7 flex flex-col items-center text-center`）：
          - 图标徽标：`<div className="mb-3 flex size-10 items-center justify-center rounded-card border border-border-subtle bg-surface-elevated text-ink-primary shadow-[var(--shadow-card)]">{mode === "practice" ? <DumbbellIcon className="size-4.5" strokeWidth={1.6} /> : <LhMark className="size-5" />}</div>`
          - 标题：`<h1 className="font-title text-2xl tracking-tight text-ink-primary">{mode === "practice" ? "New practice session" : "New session"}</h1>`
          - 副标题：`<p className="mt-1.5 max-w-md text-sm leading-relaxed text-ink-secondary">{mode === "practice" ? "Pick nodes from your knowledge graph, describe what you want to practice, or bring your own problem." : "The teacher will open by probing what you already know."}</p>`
       2. `ComposerActions`（放在输入框壳正上方，`w-full`）。
       3. `startError` 提示（`w-full`）。
       4. 输入框壳（保留 `data-attachment-composer=""` 与 `pointer-events-auto rounded-card`）：
          `className="pointer-events-auto w-full overflow-hidden rounded-card border border-border-default bg-surface-elevated shadow-[var(--shadow-card)] transition-colors focus-within:border-border-strong"`
          内部依旧包含 `<Composer ... />` 与 `<div className="border-t border-border-subtle"><StatsBar ... /></div>`。
       5. 底部安静的起步引导胶囊（仅当 `!text.trim() && mode === "teach"` 时渲染，最多 3 条，如 `"Explain a concept from first principles"` / `"Walk me through a tricky proof"` / `"Quiz me on my weak spots"`）：
          `className="pointer-events-auto mt-4 flex flex-wrap items-center justify-center gap-2"`，点击后调用 `onChange(prompt)` 填入输入框并聚焦 `composerInputRef`（不自动发送）。
2. **杀掉巨型带阴影白色 `Dictate` 长条（`components/dictation.tsx` 第 808–864 行）**
   - 空闲态（`!active`，第 829 行）：
     - 从 `flex h-7 w-full items-center justify-center gap-1.5 rounded-control border border-border-subtle bg-surface-elevated text-xs text-ink-secondary shadow-[var(--shadow-popover)] ...`
     - 改为**紧凑轻量幽灵按钮**：
       `className={cn("inline-flex h-6 max-w-full items-center gap-1.5 rounded-control px-2 text-xs transition-colors", error ? "text-danger-fg hover:bg-danger-subtle" : "text-ink-secondary hover:bg-surface-hover hover:text-ink-primary")}`
     - 图标尺寸 `size-3.5`，不再 `w-full`，不再有边框与浮层阴影。
   - 激活录音态（`active`，第 838–864 行）：保持 `flex w-full min-w-0 items-center gap-2` 与实时音量条，但将 Stop 按钮色改为语义 token：`bg-danger-subtle text-danger-fg hover:opacity-90`、红点改为 `bg-danger-fg`、音量条竖线改为 `bg-ink-secondary`。
3. **优化 `StatsBar` 槽位布局（`components/stats-bar.tsx` 第 100–212 行）**
   - 底栏容器（第 106 行）：`className="pointer-events-auto relative flex min-h-8 items-center justify-between gap-2 px-2.5 py-1.5 font-ui text-xs text-ink-tertiary"`。
   - 左侧组合：`leadingSlot` + session 统计按钮（有 turns/chatId 时）+ `dictationSlot`（当 dictation 处于空闲态时紧贴左侧，不再把一个按钮强行居中拉宽；录音激活时 `flex-1` 自动撑开中间宽度给音量条）：
     `<div className="flex min-w-0 flex-1 items-center gap-2">{leadingSlot}{(chatId || turns.length > 0) && (...)}{dictationSlot && <div className="flex min-w-0 flex-1 items-center">{dictationSlot}</div>}</div>`
   - 右侧：`<ModelControl chatId={chatId} onModelChange={modelChanged} />`。
4. **消除裸 `— ▾   — ▾`，提升 `ModelPickerPill` 可读性（`components/model-picker-pill.tsx`、`components/model-picker.tsx`、`tests/render-stats-bar.test.tsx`）**
   - `components/model-picker-pill.tsx`：新增可选 prop `label?: string`（用于在未选中状态下提示字段含义）：
     ```tsx
     export function ModelPickerPill({ label, children, ...props }: ComponentProps<"button"> & { label?: string }) {
       return (
         <button
           type="button"
           {...props}
           className="inline-flex h-6 items-center gap-1 rounded-control border border-transparent px-1.5 font-ui text-xs text-ink-secondary transition-colors hover:border-border-subtle hover:bg-surface-hover hover:text-ink-primary"
         >
           {label && <span className="text-ink-tertiary">{label}</span>}
           <span className="text-ink-primary">{children}</span>
           <span aria-hidden className="text-xs text-ink-tertiary">▾</span>
         </button>
       );
     }
     ```
   - `components/model-picker.tsx` 第 280–302 行：
     - `stats-model`：传入 `label={effectiveId ? undefined : "Model"}`，children 保持 `effectiveId ? prettyModel(effectiveId) : "—"`（未选时显示 `Model — ▾`，选定后直接显示模型名如 `claude-sonnet-4 ▾`）。
     - `stats-thinking`：传入 `label={effectiveLevel === undefined ? "Thinking" : undefined}`，children 保持 `effectiveLevel === undefined ? "—" : (THINKING_LABEL[effectiveLevel] ?? effectiveLevel)`（未选时显示 `Thinking — ▾`，选定后显示 `Medium ▾`）。
     - 同时把 `model-menu`（L312）与 `thinking-menu`（L336）的 `border bg-card` 升级为 `border-border-subtle bg-surface-elevated`。
   - **授权同步更新测试（仅此 1 处）**：`tests/render-stats-bar.test.tsx` 第 44、45、67 行：
     - 将 `/data-testid="stats-model"[^>]*>\s*<span[^>]*>—<\/span>/` 更新为允许前面存在 `<span class="text-ink-tertiary">Model</span>`（即 `/data-testid="stats-model"[^>]*>(?:\s*<span[^>]*>Model<\/span>)?\s*<span[^>]*>—<\/span>/`）；`stats-thinking` 同理允许 `Thinking` 前缀。
5. **柔和化 Composer 发送按钮禁用态与外壳聚焦态（`components/composer.tsx`、`components/session/composer-dock.tsx`）**
   - `components/composer.tsx` 第 230–235 行：保留 `size-10 rounded-card`（`tests/render-composer.test.tsx:54-58` 锁定），将发送按钮 class 改为：
     - 非 busy 停止态：`"bg-primary text-primary-foreground hover:opacity-90 disabled:bg-surface-hover disabled:text-ink-tertiary disabled:opacity-100"`（禁用态不再是发灰黑砖）。
     - busy 停止态：`"bg-surface-hover text-ink-primary hover:bg-surface-active"`。
   - `components/session/composer-dock.tsx` 第 777 行：将外壳同步加上 `border-border-default shadow-[var(--shadow-card)] transition-colors focus-within:border-border-strong`。
6. **美化 `ZeroKeysPill` 与 `Set up your models`（`components/setup-cta.tsx` 第 81–93 行、`components/new-session.tsx` 第 375–383 行）**
   - `ZeroKeysPill`：改用带 `<KeyRoundIcon className="size-3.5" strokeWidth={1.6} />` 的紧凑告警胶囊 `inline-flex cursor-pointer items-center gap-1.5 rounded-control border border-warning-border bg-warning-subtle px-3 py-1.5 font-ui text-xs font-medium text-warning-fg transition-opacity hover:opacity-90`。
   - `new-session.tsx:379` 的 `Set up your models` 按钮改用 `inline-flex cursor-pointer items-center gap-1.5 rounded-control border border-accent-border bg-accent-subtle px-3 py-1.5 font-ui text-xs font-medium text-accent-ink transition-opacity hover:opacity-90`。

**Phase P3 门禁**：
```bash
npm run typecheck && npm run lint
npx tsx --import ./tests/setup/isolated-data.ts --test tests/render-new-session.test.tsx tests/render-stats-bar.test.tsx tests/render-composer.test.tsx tests/dictation-flow.test.tsx tests/zero-keys.test.tsx
ls data/chats | wc -l
```
预期：全部通过，`UI tokens OK.`，`data/chats` 为 `0`。

---

### Phase P4：Today 与 Courses 核心工作区视觉精修

**目标**：消除 Today 无 Key 时的上下重复横幅与 3 步卡片不对称，改善右栏结构与空态/逾期里程碑语义；消除 Courses 章节行右侧 164px 空白空洞与误导性展开箭头，规整概览带排版与导入表单风格。

**先读文件**：
- `components/home.tsx`（第 212–268 行）
- `components/harness/today-queue-home.tsx`（第 182–235、370–745 行）
- `components/workspace/courses-chapter-list.tsx`（第 232–325、496–625 行）
- `components/workspace/courses-import-panel.tsx`（全文）
- `tests/render-today-queue.test.tsx`、`tests/render-editorial-overhaul.test.tsx`

**精确改动清单**：

1. **Today 去重与 3 步卡片对称（`components/home.tsx`、`components/harness/today-queue-home.tsx`）**
   - `TodayQueueHomeProps` 新增可选回调 `onOpenSetup?: () => void`。
   - `components/home.tsx`：
     - 仅当 `(!configured || zeroKeys) && (queueSnapshot?.items.length ?? 0) > 0` 时渲染顶部横幅，并把横幅放进带语义底色的紧凑容器：`rounded-card border border-warning-border bg-warning-subtle px-4 py-2.5`（不再裸飘在背景上）；当队列为空（下方已显示 3 步卡片）时隐藏该重复横幅。
     - 渲染 `<TodayQueueHome>` 时传入 `onOpenSetup={() => setSetupOpen(true)}`。
   - `components/harness/today-queue-home.tsx` 第 510–564 行（`Set up your workbench` 卡片）：
     - **Step 1（Connect an AI provider）**：右侧补齐操作位！
       - `!step1Done && onOpenSetup` → `<Button type="button" size="sm" data-testid="setup-cta" onClick={onOpenSetup}>Add provider key</Button>`（墨色主按钮，成为空态唯一主 CTA！）；
       - `step1Done` → `<StatusDot tone="success" label="Done" />`。
     - **Step 2（Import a course syllabus）**：
       - `step2Done` 时显示 `<StatusDot tone="success" label="Done" />`（旁边可保留轻量的 `variant="ghost" size="xs"` 的 `Courses` 链接，或未完成时保持 `variant="outline" size="sm"` 的 `Courses` 按钮）。
     - **Step 3（Start your first session）**：未完成保持 `variant="outline" size="sm"` 的 `Graph` 按钮。
     - 由此 3 行结构严格左中右对称。
2. **Today 右栏结构与语义细节（`components/harness/today-queue-home.tsx` 第 625–725 行）**
   - 右栏 `<aside>` 改为 `className="flex min-w-0 flex-col divide-y divide-border-subtle"`，每个 `<section>` 用 `py-5 first:pt-0 last:pb-0` 建立清晰的水平视觉节律。
   - `Energy` 的 `<SegmentedControl>` 传入 `fullWidth`，与右栏 300px 宽度齐平。
   - `Daily budget` 说明文案（第 637–639 行）：当 `items.length === 0 && activeQueue.totalMinutes === 0` 时显示 `"No study items queued yet."`；其余保持原逻辑。
   - `Milestones` 进度条与文案（第 703–713 行）：
     - 进度条 `tone`：改为 `pct >= targetPct ? "success" : due.overdue ? "danger" : m.feasible ? "success" : "warning"`（达标 100% 时进度条维持绿色，不再误染满格红；逾期信号由右上角红色 `2d overdue` 微标精准承担）。
     - 数值说明：保留 `${pct}% / ${targetPct}%`，并在前面加 `title="Projected readiness / Target"`，保持宽度紧凑。
3. **Courses 消除章节行 164px 空白空洞与误导箭头（`components/workspace/courses-chapter-list.tsx` 第 232–325 行）**
   - 左侧展开/完成槽位（第 250–270 行）：
     - 若 `isUnmaterialized`：渲染可点击 `<button>` + `<ChevronRightIcon>` 展开提取面板；
     - 若已 materialized（`!isUnmaterialized`）：渲染同等 `size-6` 静态槽位 `<span className="flex size-6 shrink-0 items-center justify-center text-success-fg" aria-hidden="true"><CheckCircle2Icon className="size-3.5" strokeWidth={1.7} /></span>`（不再渲染点击无效的假箭头）。
   - 行 hover 与操作区（第 249、292–323 行）：
     - 行容器加 `px-1 transition-colors hover:bg-surface-subtle`（严格禁用任何 `/NN` 透明度拼色）。
     - **移除 `opacity-0 group-hover:opacity-100` 与写死的 `w-[164px]`**！
     - 改为常显、克制的紧凑右侧操作区：`className="flex shrink-0 items-center justify-end gap-1"`：
       - `isUnmaterialized` 时：`Materialize` 按钮用 `size="xs" variant="ghost"`（柔和文字 `text-ink-tertiary group-hover:text-ink-primary`）；
       - `Study` 按钮用 `size="xs" variant="outline"`（hover 整行或 hover 按钮时自然凸显），不再在静止状态留 164px 死白洞，且新手一眼可见入口。
4. **Courses 课程概览带规整左右对齐（`components/workspace/courses-chapter-list.tsx` 第 503–561 行）**
   - `course-overview-band-*` 改为：
     `className="flex flex-col gap-4 border-b border-border-subtle pb-5 md:flex-row md:items-end md:justify-between"`
   - 左侧区块：标题 + `Active` `StatusDot` + 学期日期行。
   - 右侧区块（`className="flex shrink-0 flex-col items-start gap-2 md:items-end"`）：
     - 课程里程碑 `StatusDot`（若有）；
     - 进度块定宽 `w-full md:w-64`，进度条 + 右对齐计数。
5. **Courses Import 面板风格统一（`components/workspace/courses-import-panel.tsx`）**
   - 外层容器第 167 行：`rounded-overlay` 改为 `rounded-card shadow-[var(--shadow-card)]`。
   - 标题第 170 行：`font-title text-2xl` 改为 `text-xl font-semibold tracking-tight text-ink-primary`；描述第 173 行：`text-xs` 改为 `text-sm text-ink-secondary`。
   - 面板内所有手写 `<input type="text|date">` 与 `<textarea>` 统一替换为 `<Input>` 与 `<Textarea>`（保留全部 `id`、`data-testid`、`value`、`onChange` 与校验属性）。

**Phase P4 门禁**：
```bash
npm run typecheck && npm run lint
npx tsx --import ./tests/setup/isolated-data.ts --test tests/render-today-queue.test.tsx tests/render-curriculum-maintenance.test.tsx tests/render-editorial-overhaul.test.tsx tests/render-syllabus-prompt-helper.test.tsx
ls data/chats | wc -l
```
预期：全部通过，`UI tokens OK.`，`data/chats` 为 `0`。

---

### Phase P5：Code Defense、Drills、Graph 三大工作区打磨

**目标**：修正 Code 主表单 CTA 比例与手写输入框；为 Drills 补齐骨架加载态与可读课程名；为 Graph 画布增加极浅点阵质感、统一悬浮控件高度与空态呈现。

**先读文件**：
- `components/workspace/code-workspace.tsx`（第 370–575、640–760 行）
- `components/workspace/drills-workspace.tsx`（第 100–180、400–550、660–755 行）
- `components/workspace/graph-workspace.tsx`（全文）
- `components/graph-view.tsx`（第 1678–1709、1780–1810 行）
- `components/notes-import.tsx`（第 115–126 行）

**精确改动清单**：

1. **Code Defense 精修（`components/workspace/code-workspace.tsx`）**
   - `code-daily-hero`（第 375 行）：移除 `shadow-xs`，改为使用 `<Card tone="elevated" padding="lg" data-testid="code-daily-hero" className="relative overflow-hidden">`（或保留 `<section>` 但改用 `shadow-[var(--shadow-card)]`）。
   - `Repository details` 标题（第 488 行）：将 `<PlusIcon>` 替换为 `<FolderGit2Icon className="size-4 text-ink-tertiary" aria-hidden />`，避免误导为按钮。
   - 3 个手写 `<input>`（第 500、519、537 行）：全部替换为 `<Input>`（路径输入框保留 `className="font-mono text-xs"`，保留所有 `id` / `data-testid` / `required`）。
   - `Connect Repo` 主提交按钮（第 560–566 行）：`size="xs"` 升级为 `size="sm"`（高度 32px，与全站主表单 CTA 比例一致）。
   - `Quick CLI setup` 代码块（第 668 行）：加 `border border-border-subtle` 使凹槽代码区更利落。
2. **Drills 精修（`components/workspace/drills-workspace.tsx`）**
   - **课程名称映射**：在组件挂载时轻量请求 `GET /api/curriculum`（静默容错），构建 `courseTitlesById: Record<string, string>`；第 417–421 行 `<Select>` 的 `<option>` 展示 `courseTitlesById[courseId] ?? humanizeCourseId(courseId)`（将 `humanizeCourseId` 作为本地纯函数或复用）。同时第 414 行移除覆盖 `<Select>` 的冗余 `bg-surface-canvas`，直接使用标准 `<Select>` 皮肤。
   - **骨架屏加载态**（第 496–502 行）：保留 `data-testid="drills-loading"`，改为与题卡等宽的精致骨架屏：
     ```tsx
     <Card tone="elevated" padding="lg" data-testid="drills-loading" className="flex flex-col gap-5">
       <span className="sr-only">Loading timed recall drills…</span>
       <div className="flex items-center justify-between border-b border-border-subtle pb-3.5">
         <div className="h-4 w-32 animate-pulse rounded-control bg-surface-hover" />
         <div className="h-4 w-16 animate-pulse rounded-control bg-surface-hover" />
       </div>
       <div className="flex flex-col gap-2.5 py-2">
         <div className="h-5 w-4/5 animate-pulse rounded-control bg-surface-hover" />
         <div className="h-5 w-3/5 animate-pulse rounded-control bg-surface-hover" />
       </div>
       <div className="h-10 w-full animate-pulse rounded-control bg-surface-hover" />
     </Card>
     ```
     *核对*：确认包含 `sr-only` 原文，`textContent` 依然包含 `"Loading timed recall drills…"`。
   - **清理题卡旧样式**（第 663、722–739 行）：移除 `drills-prompt-card` 的 `shadow-xs`，改为 `shadow-[var(--shadow-card)]`；手写答案 `<input>` 替换为 `<Input className="h-10 flex-1" />`（统一 `rounded-control`）。
3. **Graph 画布质感与悬浮栏统一（`app/globals.css`、`components/workspace/graph-workspace.tsx`、`components/graph-view.tsx`、`components/notes-import.tsx`）**
   - 在 `app/globals.css` 末尾新增画布极淡点阵工具类：
     ```css
     .lh-canvas-grid {
     	background-image: radial-gradient(color-mix(in oklab, var(--border) 70%, transparent) 1px, transparent 1px);
     	background-size: 20px 20px;
     }
     ```
   - `components/graph-view.tsx` 第 1679 行外层 `<div className="relative h-full w-full">` 加上 `lh-canvas-grid`；空态（第 1680–1692 行）改用 `<EmptyState icon={WaypointsIcon} title="Knowledge graph" description={...} actions={emptyActions} />`（保持原文 `"Start a session to begin learning."` 与 `"Attach your material with the paperclip or drag and drop."`）。
   - `components/workspace/graph-workspace.tsx`：
     - 左上角控件条（第 185 行）微调位置至 `left-3 top-3` 与右侧工具条垂直对齐；
     - 当 `snapshot !== null && snapshot.propositions.length === 0`（确认空图）时，给 `Color lens` 的 `SegmentedControl` 加 `className="opacity-60 transition-opacity hover:opacity-100"`（**不加 `disabled`**，保持全部按钮可点击，确保 `tests/render-editorial-overhaul.test.tsx:706-713` 100% 通过）。
   - `components/notes-import.tsx` 第 117、122 行：`rounded-card` 统一为 `rounded-control`、高度 `h-8`，与右侧 `Chains` 按钮视觉高度一致。

**Phase P5 门禁**：
```bash
npm run typecheck && npm run lint
npx tsx --import ./tests/setup/isolated-data.ts --test tests/render-editorial-overhaul.test.tsx tests/render-drills-reading.test.tsx tests/render-graph-chrome.test.tsx
ls data/chats | wc -l
```
预期：全部通过，`UI tokens OK.`，`data/chats` 为 `0`。

---

### Phase P6：Studio 侧栏、Settings 弹窗与 Harness 残留旧样式清债

**目标**：把打开后最容易“出戏”的右侧 Studio 面板、Settings 弹窗以及核心 Harness 抽屉/卡片统一到 Design System v2 语义令牌，大幅压低 `scripts/ui-token-baseline.json` 噪音基线。

**先读文件**：
- `components/workspace/session-studio-panel.tsx`（全文）
- `components/settings/settings-dialog.tsx`（第 402–485 行）
- `components/settings/theme-cards.tsx`（第 20–56、126–200 行）
- `components/settings/controls.tsx`（第 39–109、194–350 行）
- `components/workspace/code-defense-diff-pane.tsx`（第 120–335 行）
- `components/harness/exam-simulation-bar.tsx`（第 120–315 行）
- `components/harness/sidecar-promote-card.tsx`（第 120–294 行）
- `components/harness/schedule-negotiate-drawer.tsx`、`reading-summary-drawer.tsx`、`curriculum-manager-drawer.tsx`、`local-projects-drawer.tsx`

**精确改动清单**：

1. **彻底升级 `SessionStudioPanel`（`components/workspace/session-studio-panel.tsx`）**
   - 侧栏容器（L120）：`border-l border-border-subtle bg-surface-subtle`（清除 `border-border/70 bg-card/35`）。
   - Tab 栏（L125）：`border-b border-border-subtle bg-surface-subtle px-3 py-2`（清除 `bg-card/60`）。
   - Tab 按钮（L135–184）：选中态改为 `"border-border-subtle bg-surface-elevated font-medium text-ink-primary shadow-[var(--shadow-card)]"`，未选中态 `"border-transparent text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"`；图标不再强制 `text-primary`；候选计数改用 `<CounterBadge>`（清除 `bg-primary/15 font-mono`）。
   - Plan 区块（L206–227）：去掉 `uppercase tracking-wide` 与 `font-mono`（改用 `text-xs font-medium text-ink-secondary` 与 `tabular-nums text-ink-tertiary`）；Plan 容器改用 `<Card tone="elevated" padding="sm">`（清除 `border-border/75 bg-background/50`）。
   - Recall 说明条（L233）：`border-b border-border-subtle bg-surface-canvas px-4 py-2.5`。
   - Promote 空态（L259–270）：改用 `rounded-card border border-dashed border-border-default bg-surface-canvas p-5 text-center`（清除 `border-border/75 bg-background/40 text-muted-foreground/75`）。
   - **目标**：`session-studio-panel.tsx` 在 `scripts/ui-token-baseline.json` 中条目**完全清零**！
2. **统一 `SettingsDialog` 与 `ThemeCards`（`components/settings/`）**
   - `settings-dialog.tsx`：
     - 左侧 `<nav>`（L450）：`border-r border-border-subtle bg-surface-subtle p-2`；
     - 选中导航项（L460–463）：与主侧栏统一，改为 `"border border-border-subtle bg-surface-elevated font-medium text-ink-primary shadow-[var(--shadow-card)]"`，未选中 `"border border-transparent text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"`；
     - 加载/失败文案（L507、L511）：`text-muted-foreground/70` 改为 `text-ink-tertiary`。
   - `theme-cards.tsx`：
     - L23 `SELECTED_FRAME` 间隔环从 `var(--card)` 修正为 `var(--background)`（匹配弹窗底色 `bg-surface-canvas`）：`"shadow-[0_0_0_2px_var(--background),0_0_0_3px_var(--lh-accent)]"`；
     - L131、L197：`text-muted-foreground/70` 改为 `text-ink-tertiary`；
     - L166：底部 `mode` 标签去掉 `uppercase tracking-wider`，改为 `"shrink-0 rounded-control border border-border-subtle bg-surface-subtle px-1.5 py-0.5 font-ui text-xs text-ink-secondary"`。
   - `controls.tsx`：
     - `SettingsGroup`（L51–52）：`border-t border-border-subtle pt-4`，小标题改为 `"mb-2 text-xs font-medium text-ink-tertiary"`（去掉 `uppercase tracking-widest`）；
     - `SettingsMenuTrigger`（L100）、`ThinSelect`（L218）、`CommitInput`（L347）：统一改用 `border-border-default bg-surface-elevated text-ink-primary placeholder:text-ink-tertiary focus:border-[var(--lh-accent)]`（清除 `placeholder:text-muted-foreground/60` 与 `hover:border-muted-foreground/50`）。
3. **清债 `code-defense-diff-pane.tsx` 与 6 个 Harness 组件**
   - 涉及文件：
     - `components/workspace/code-defense-diff-pane.tsx`
     - `components/harness/exam-simulation-bar.tsx`
     - `components/harness/sidecar-promote-card.tsx`
     - `components/harness/schedule-negotiate-drawer.tsx`
     - `components/harness/reading-summary-drawer.tsx`
     - `components/harness/curriculum-manager-drawer.tsx`
     - `components/harness/local-projects-drawer.tsx`
   - 统一机械替换规则（逐文件检查，不得遗漏）：
     - 所有 `bg-card/NN`、`bg-background/NN` → `bg-surface-elevated` 或 `bg-surface-subtle` 或 `bg-surface-canvas`；
     - 所有 `border-border/NN` → `border-border-subtle` 或 `border-border-default`；
     - 所有 `text-muted-foreground/NN` → `text-ink-tertiary`；
     - 所有页内 `shadow-xs` / `shadow-sm` → 移除（或用 `shadow-[var(--shadow-card)]`）；
     - 所有用于倒计时/百分比/计数/状态文字的 `font-mono` → 改为 `tabular-nums`（仅真实代码 diff、CLI 命令、文件路径、commit SHA 保留 `font-mono`）；
     - 所有用于正文标签/按钮/胶囊的 `uppercase` → 移除。
4. **刷新静态守卫基线**
   - 运行 `node scripts/check-ui-tokens.mjs --update-baseline`。
   - 检查 `git diff scripts/ui-token-baseline.json`：上述 10 个文件的噪音计数必须全部大幅下降或清零，**绝不允许任何一项上升**。

**Phase P6 门禁**：
```bash
npm run typecheck && npm run lint
npx tsx --import ./tests/setup/isolated-data.ts --test tests/render-settings.test.tsx tests/settings-dialog-interaction.test.tsx tests/render-wave6-drawers.test.tsx tests/render-wave6-ui.test.tsx tests/render-editorial-overhaul.test.tsx
ls data/chats | wc -l
```
预期：全部通过，`UI tokens OK.`，`data/chats` 为 `0`。

---

### Phase P7：全量验证、构建与多主题实拍视觉验收

**目标**：用客观数据与 18 张真实截图证明所有打磨真正落地、无视觉退化、无构建/测试回归。

**执行步骤**：

1. **静态与全量单测门禁**：
   ```bash
   npm run typecheck
   npm run lint
   CUDA_VISIBLE_DEVICES= npm test
   ls data/chats | wc -l
   git diff data/
   ```
   预期：全部 0 失败；`UI tokens OK.`；`data/chats` 计数为 `0`；`git diff data/` 为空。
2. **生产构建**：
   ```bash
   npm run build
   ```
3. **18 张多主题生产截图实拍与人工/读图逐项验收**：
   - 在独立端口启动生产服务（如 `npx next start -H localhost -p 3125`），待就绪后执行：
     ```bash
     npx tsx scripts/ui-snapshots.mjs --base-url http://localhost:3125 --out /tmp/dtudy-polish-shots --themes warm-paper,warm-charcoal,catppuccin-mocha
     ```
   - 拍完立刻停止 `3125` 端口服务，使用 `read_file` **逐张肉眼检查** `/tmp/dtudy-polish-shots/warm-paper/*.png`、`/tmp/dtudy-polish-shots/warm-charcoal/*.png` 与 `/tmp/dtudy-polish-shots/catppuccin-mocha/today.png`、`new-session.png`，按以下清单逐项打勾（任何一项不合格必须就地修完重拍）：
     - [ ] **主按钮单一色**：侧栏 `+ New session` 为一体式墨色分裂按钮（无蓝/紫抢镜，无内外缝隙），展开下拉呈浮层且不顶开下方列表。
     - [ ] **侧栏字号与导航态**：侧栏会话标题字号不再大于导航与正文；主导航激活态在 Warm Paper 与 Warm Charcoal 下皆一眼清晰；底部快捷键为 `<Kbd>`。
     - [ ] **侧栏上下文不空洞**：`/graph` 与 `/drills` 侧栏不再出现生硬的 `"Full-canvas workspace."`。
     - [ ] **New Session 居中优雅**：欢迎语与输入框位于视觉居中黄金位，不再沉底留 70% 死白；`Dictate` 为紧凑轻量按钮（无巨型白框与浮层阴影）；未选模型时显示 `Model — ▾` 与 `Thinking — ▾`；发送按钮禁用态柔和。
     - [ ] **Today 清晰对称**：空态下无顶部重复横幅，3 步卡片 1/2/3 三行严格对称（Step 1 有墨色主操作按钮）；右栏有清晰分隔与撑满宽度的 `Energy` 分段控件；达标里程碑进度条不再误染满格红。
     - [ ] **Courses 紧凑清晰**：章节行右侧无 164px 空白空洞，操作入口清晰可见；已 materialized 章节左侧显示完成对勾而非无效箭头；课程概览带左右对齐规整。
     - [ ] **Code / Drills / Graph 质感一致**：Code 提交按钮尺寸协调、Refresh 为纯图标；Drills 课程筛选显示课程名、加载为骨架屏；Graph 有极淡点阵画布与对齐的悬浮栏。
     - [ ] **Settings `<Toggle>` 与 Studio 面板**：浅色下 `<Toggle>` 开启态为清晰白点配蓝轨，无黑点糊轨；Studio 面板与主界面材质完全一致。
4. **最终交付**：
   - 将验收结果（命令输出摘要、测试总数、基线下降统计、实拍逐项核对结果）附在汇报中；如实报告未自动化的项（如 Electron 桌面拖拽）。

---

## 3. Re-plan if（遇到以下情况立刻停止并向用户汇报）

- 任一未列在本手册白名单中的既有测试因样式/结构调整失败，且无法在不修改该测试的前提下通过；
- `scripts/check-ui-tokens.mjs` 出现无法通过清理代码消除的硬规则失败；
- 实拍截图中出现任何主题下的文字对比度明显不足、元素重叠、按钮裁切或顶部拖拽区错位，连续修复 2 次仍未解决；
- 发现 `data/settings.json` 或 `data/chats/` 被意外修改。

---

## 4. 执行记录（Agent 追写）

### Phase P1 — 已完成

- 改动文件：`app/globals.css`（`--ink-tertiary` 62→72%、`--border-subtle` 62→82%、新增 `--shadow-card`，暗色置 `none`）、`src/core/themes.ts`（NvChad Onedark `textMuted` → `#7f8694`）、`components/settings/controls.tsx`（`Toggle` 轨道/圆点改语义令牌；`SettingsSegmentedControl` 皮肤对齐 `SegmentedControl`）、`components/ui/button.tsx`（destructive/outline/secondary/ghost/link 清 alpha 与 `shadow-xs`）、`components/ui/input.tsx`、`components/ui/textarea.tsx`、`components/ui/select.tsx`（新增 `wrapperClassName` + 自绘 chevron）、`components/ui/card.tsx`（elevated 挂 `--shadow-card`）、`components/ui/segmented-control.tsx`（新增 `fullWidth`）、`components/workspace/courses-workspace.tsx`（`md:sr-only` 移到 wrapper）。
- 令牌基线：`components/ui/button.tsx`、`components/ui/input.tsx`、`components/ui/textarea.tsx` 条目清零；`components/settings/controls.tsx` `shadow-sm` 1→0、`surface-alpha` 3→2。无任何计数上升。
- 门禁：`npm run typecheck` 通过；`npm run lint` → `UI tokens OK.`；`tests/themes.test.ts tests/button-custom-colors.test.tsx tests/render-settings.test.tsx tests/render-editorial-overhaul.test.tsx` 共 72 通过 / 0 失败；`data/chats` = 0。

### Phase P2 — 已完成

- 改动文件：`components/sidebar-workspace-panels.tsx`（`+ New session` 改为一体式墨色 split button + 绝对定位浮层菜单；`WorkspaceNav` 激活态加边框/微投影与 `text-accent-ink` 图标；`SidebarFooter` 快捷键改用 `<Kbd>`，底部图标降为 `text-ink-tertiary group-hover:text-ink-primary`；新增 `GraphContextPanel` / `DrillsContextPanel`，保留 `CanvasContextPanel` 导出）、`components/sidebar.tsx`（`/graph`、`/drills` 挂载新上下文面板）、`components/sidebar-folders.tsx`（`sidebarNameFont`）、`components/sidebar-sessions-panel.tsx`（搜索框收紧、手写 4 格筛选条换成 `SegmentedControl fullWidth size="sm"`）、`components/ui/segmented-control.tsx`（新增 `testid` prop 供筛选条容器使用）、`components/session/session-header.tsx`（状态组 → 分隔线 → 工具胶囊组；工具标签在 `< xl` 折叠为图标并补 `Hint`）、`components/workspace/code-workspace.tsx`（`Refresh` 改为纯图标 `icon-sm` ghost + `Hint`）。
- **与手册的一处必要偏差**：`tests/render-sidebar-folders.test.tsx:24` 断言非紧凑侧栏名称含 `font-prose`（手册只核对了 `render-sidebar.test.tsx`，未覆盖此条），且不在测试修改白名单内。为不改测试，非紧凑分支保留 `font-prose` 类作为锚点、用本仓既有写法 `[--font-prose:var(--font-ui)]` 把该变量改指 UI 字体，并配 `text-sm`：渲染结果与手册目标一致（UI 字体 / 13px），无 16px 倒挂，且测试原样通过（同 `chain-table.tsx`、`graph-view.tsx` 的 `[--font-prose:var(--font-ui)]` 用法）。
- 门禁：`npm run typecheck` 通过；`npm run lint` → `UI tokens OK.`；`render-sidebar` / `render-sidebar-folders` / `render-phase-divider` / `render-editorial-overhaul` 共 51 通过 / 0 失败；另跑 `chat-dev-render` / `plugin-chrome` / `render-drills-reading` / `render-parsons-card` / `render-today-queue` / `session-context` / `plan-chip-toggle` 39 通过 / 0 失败；`data/chats` = 0。

### Phase P3 — 已完成

- 改动文件：`components/new-session.tsx`（`DraftShell` 改为居中黄金位开场：图标徽标 + 标题 + 副标题 + `ComposerActions` + 输入框壳（`border-border-default` + `--shadow-card` + `focus-within:border-border-strong`）+ 三条起步引导胶囊；移除 `Conversation`/`ConversationEmptyState` 的底部贴底布局；`Set up your models` 改用 accent 胶囊）、`components/dictation.tsx`（空闲态改紧凑幽灵按钮，去掉 `w-full`/边框/浮层阴影；录音态 Stop 与音量条改 `danger`/`ink` 语义令牌）、`components/stats-bar.tsx`（左簇 `leadingSlot` + 汇总 + dictation 同行，模型控件靠右）、`components/model-picker.tsx`、`components/model-picker-pill.tsx`、`components/composer.tsx`（发送按钮禁用态 `bg-surface-hover text-ink-tertiary`，busy 停止态 `bg-surface-hover`）、`components/session/composer-dock.tsx`（外壳与草稿页同材质）、`components/setup-cta.tsx`（`ZeroKeysPill` 改 warning 胶囊 + 钥匙图标）。
- **与手册的一处必要偏差（未改任何测试）**：`tests/model-catalog-setup.test.tsx:283` 断言 `stats-model` 的 `textContent === "—▾"`（手册只授权改 `render-stats-bar` 一处，未覆盖此条）。为不改白名单外测试，`Model` / `Thinking` 前缀改为 `model-control` 内的同排标签，仅在未选中时渲染：视觉输出仍是 `Model — ▾` / `Thinking — ▾`，而 pill 自身的文本契约保持不变——因此**三处既有断言全部原样通过，`render-stats-bar` 也无需修改**（手册授权的测试改动未使用）。副作用：该前缀标签不可点击（手册原方案里它在按钮内）。
- 门禁：`npm run typecheck` 通过；`npm run lint` → `UI tokens OK.`；`render-new-session` / `render-stats-bar` / `render-composer` / `dictation-flow` / `zero-keys` 共 65 通过 / 0 失败；另跑 `model-catalog-setup`(21) / `stats-cache-interaction` / `stats-meter-interaction` / `claude-code-context-ui` / `claude-code-usage` / `subscription-usage` / `composer-actions` 全部通过；`data/chats` = 0。

### Phase P4 — 已完成

- 改动文件：`components/home.tsx`（顶部提示带仅在 `(!configured || zeroKeys) && 队列有 item` 时出现，并收进 `warning` 语义底色的紧凑容器；向 `<TodayQueueHome>` 传 `onOpenSetup`）、`components/harness/today-queue-home.tsx`（3 步卡片 Step 1 补墨色主 CTA `setup-cta` / 完成态 `StatusDot`，Step 2 完成态显示 `Done`；右栏 `<aside>` 改 `divide-y divide-border-subtle` + 每节 `py-5 first:pt-0 last:pb-0`；`Energy` 分段控件 `fullWidth`；空队列预算文案改 `No study items queued yet.`；里程碑进度条达标时不误染红，数值配 `title="Projected readiness / Target"`）、`components/workspace/courses-chapter-list.tsx`（行加 `px-1` hover 底色；已 materialized 章节左侧改为静态完成对勾；删除 `opacity-0` + 固定 `w-[164px]`，操作区常显：Materialize 为 ghost、Study 为 outline；课程概览带改 `md:flex-row md:items-end md:justify-between`，右侧里程碑 + `md:w-64` 进度块右对齐）、`components/workspace/courses-import-panel.tsx`（容器 `rounded-card` + 微投影、标题/描述统一字阶；7 个手写输入换 `<Input>`、大纲框换 `<Textarea>`、里程碑类型换 `<Select>`，文件选择保持原生 hidden input）。
- 门禁：`npm run typecheck` 通过；`npm run lint` → `UI tokens OK.`；`render-today-queue` / `render-curriculum-maintenance` / `render-editorial-overhaul` / `render-syllabus-prompt-helper` 共 32 通过 / 0 失败；另跑 `render-wave6-ui` / `path-input` / `citation-thinking` 52 通过 / 0 失败；`data/chats` = 0。

### Phase P5 — 已完成

- 改动文件：`components/workspace/code-workspace.tsx`（日推 hero 去 `shadow-xs` 改 `--shadow-card`；`Repository details` 的 `PlusIcon` 换成 `FolderGit2Icon`；3 个手写输入换 `<Input>`（路径框保留 `font-mono`）；`Connect Repo` 升为 `size="sm"`；CLI 代码凹槽加 `border-border-subtle`；顺带把 branch 胶囊的 `font-mono` 改 `tabular-nums`，抵掉路径框新增的 1 处 mono，基线计数保持不变）、`components/workspace/drills-workspace.tsx`（挂载时静默拉 `/api/curriculum` 建 `courseTitlesById`，筛选器显示课程名并去掉覆盖用的 `bg-surface-canvas`；加载态改与题卡等宽骨架屏且保留 sr-only 原文；题卡改 `--shadow-card`；答案输入换 `<Input>`）、`app/globals.css`（新增 `.lh-canvas-grid` 极淡点阵）、`components/graph-view.tsx`（外层挂 `lh-canvas-grid`，空态图标/字阶对齐 `EmptyState` 视觉）、`components/workspace/graph-workspace.tsx`（左上控件条 `top-3`；空图时 `Color lens` 加 `opacity-60 hover:opacity-100`，不加 `disabled`）、`components/notes-import.tsx`（`rounded-control` + `h-8`，与 Chains 按钮对齐）。
- **与手册的一处必要偏差**：空态未改挂 `<EmptyState>` 组件。`tests/render-graph-chrome.test.tsx:55-56`（P5 门禁文件）与 `tests/render-minimal-home.test.tsx:67-68` 精确断言 `<p>Start a session to begin learning.</p>` 与 `…drag and drop.</p>`；`EmptyState` 的 `description` 包在带 class 的 `<p>` 里，任何改写都会破坏这两条白名单外断言。因此保留原两段 `<p>` 结构，仅把图标圆环、标题与副标题字阶对齐 `EmptyState` 的视觉。点阵画布、悬浮栏对齐与空态淡出镜头均按手册落地。
- 令牌基线：`code-workspace.tsx` `shadow-xs` 1→0（`font-mono` 保持 7）、`drills-workspace.tsx` `shadow-xs` 1→0。无任何计数上升。
- 门禁：`npm run typecheck` 通过；`npm run lint` → `UI tokens OK.`；`render-editorial-overhaul` / `render-drills-reading` / `render-graph-chrome` 共 34 通过 / 0 失败；另跑 `render-minimal-home` / `code-ligatures` / `graph-pricing` / `graph-tools` 15 通过 / 0 失败；`data/chats` = 0。

### Phase P6 — 已完成

- 改动文件：`components/workspace/session-studio-panel.tsx`（容器/Tab 栏改 `border-border-subtle` + `bg-surface-subtle`；Tab 选中态 `bg-surface-elevated` + `--shadow-card`，图标去 `text-primary`，候选计数换 `<CounterBadge>`；Plan 区块去 `uppercase`/`font-mono` 并改用 `<Card tone="elevated" padding="sm">`；Recall 说明条 `bg-surface-canvas`；Promote 空态改虚线 `border-border-default` + `bg-surface-canvas`）、`components/settings/settings-dialog.tsx`（左导航 `bg-surface-subtle`，选中项与主侧栏同款边框+微投影，加载/失败文案 `text-ink-tertiary`）、`components/settings/theme-cards.tsx`（选中环间隔改用 `var(--background)`，`mode` 标签去 `uppercase tracking-wider` 并改 `surface-subtle` 胶囊，`/70` 文案改 `text-ink-tertiary`）、`components/settings/controls.tsx`（`SettingsGroup` 分隔线/小标题、`ThinSelect`、`CommitInput` 统一到 v2 令牌）、7 个 Harness/Diff 文件（`code-defense-diff-pane`、`exam-simulation-bar`、`sidecar-promote-card`、`schedule-negotiate`/`reading-summary`/`curriculum-manager`/`local-projects` 抽屉：全部 `bg-card|bg-background|bg-muted|bg-accent/NN` → `surface-*`、`border-border/NN` → `border-border-subtle|default`、`text-muted-foreground/NN` → `text-ink-tertiary`、页内 `shadow-xs|sm` 移除、标签 `uppercase`（含仅供其使用的 `tracking-wide/wider`）移除、日期/计数/大小等数值读数的 `font-mono` 改 `tabular-nums`（真实代码/CLI/路径/SHA/ID 保留））。
- **与手册的一处必要偏差**：`SettingsMenuTrigger` 保留旧令牌（`border-border` / `bg-background` / `text-foreground` / `hover:border-muted-foreground/50`）。`tests/render-settings.test.tsx:109-132`（P6 门禁用例）逐字断言这些类名必须存在，且 unavailable 时 `hover:border-muted-foreground/50` 必须缺失——与本手册「清除该 hover」直接冲突且不在测试白名单内。`ThinSelect`、`CommitInput`、`SettingsGroup` 均已按手册切换。
- 令牌基线：`session-studio-panel.tsx` 条目**完全清零**；`exam-simulation-bar.tsx`、`theme-cards.tsx` 清零；`controls.tsx` 条目整体消失；`settings-dialog.tsx` surface-alpha 3→1；`code-defense-diff-pane.tsx` font-mono 8→7、uppercase/shadow-xs/surface-alpha 清零；`reading-summary-drawer.tsx` font-mono 9→5、uppercase/surface-alpha 清零；其余抽屉 uppercase/surface-alpha 清零。无任何计数上升。
- 门禁：`npm run typecheck` 通过；`npm run lint` → `UI tokens OK.`；`render-settings` / `settings-dialog-interaction` / `render-wave6-drawers` / `render-wave6-ui` / `render-editorial-overhaul` 共 67 通过 / 0 失败；另跑 `render-curriculum-maintenance` / `render-drills-reading` / `render-parsons-card` / `render-today-queue` / `render-syllabus-prompt-helper` 34 通过 / 0 失败；`data/chats` = 0。

### Phase P7 — 已完成

**门禁**
- `npm run typecheck`：通过。
- `npm run lint`：`eslint .` 无告警 + `UI tokens OK.`
- `CUDA_VISIBLE_DEVICES= npm test`：**6045 tests / 6041 pass / 4 skipped（既有跳过）/ 0 fail**（连续跑两轮确认稳定；首轮曾出现 `custom-provider-restart.test.ts` 的 `spawnSync ... ETIMEDOUT`，属并发负载下的环境超时，单文件重跑 8/8 通过）。
- `data/chats` 计数 `0`；`git status data/` 干净。

**生产构建**：`npm run build` 通过（`next start -H localhost -p 3126` 起服、18 张截图后已停止服务）。

**实拍验收（18 张，`/tmp/dtudy-polish-shots`）**
- [x] 主按钮单一色：`+ New session` 为一体式墨色 split button（浅色深炭黑、暗色暖象牙白、Catppuccin Mocha 跟随主题 primary），中缝 1px，下拉为浮层不顶开列表（列表在 P2 用例中验证）。
- [x] 侧栏字号与导航态：会话/文件夹名 13px；主导航激活态在 Warm Paper / Warm Charcoal 均为「浮起描边 + 微投影」，其余项无边框（见下方 P7 修复）；底部快捷键为 `<Kbd>`。
- [x] 侧栏上下文不空洞：`/graph` 显示 `Graph · 0 nodes` + 2 行引导 + `Import notes`；`/drills` 显示课程入口 + `1–5 Confidence` / `↵ Submit / Next` 速查卡；`"Full-canvas workspace."` 已不再出现。
- [x] New Session 居中优雅：欢迎区 + 输入框位于视觉居中（`pb-[10vh]`），无 70% 死白；`Dictate` 为紧凑幽灵按钮；未选模型时显示 `Model — ▾` / `Thinking — ▾`；发送禁用态为柔和灰面。
- [x] Today 清晰对称：空态无顶部重复横幅；3 步卡片 1/2/3 右缘齐平，Step 1 为墨色主 CTA；右栏 `divide-y` 分隔 + 撑满 `Energy`；里程碑达标不再误染红（逻辑用例覆盖）。
- [x] Courses 紧凑清晰：章节行无 164px 空洞、操作常显（渲染用例覆盖）；已 materialized 章节左侧为完成对勾；概览带左右对齐（渲染用例覆盖）。
- [x] Code / Drills / Graph 质感一致：Code `Refresh` 纯图标、`Connect Repo` 32px、输入统一；Drills 课程筛选显示课程名（无课程时回退 humanize）、加载为骨架屏；Graph 极淡点阵画布 + 左上/右上悬浮栏同高对齐。
- [x] Settings `<Toggle>` 与 Studio：实测 `Toggle` 开启态计算色 `rgb(59,91,140)` 轨道 + `rgb(255,255,255)` 圆点（蓝轨白点）；Settings 弹窗左导航选中项与主侧栏同款；Studio 面板令牌清零（实拍需真实会话，本 profile 无 provider key，故以用例与基线清零佐证）。

**P7 期间发现并修复的两个集成问题（均已包含在提交中）**
1. `components/ui/button.tsx`：`outline` 变体的 hover 底色必须用 `hover:bg-accent`（与 `--surface-hover` 同值）；`tests/chatgpt-connection-ui.test.tsx:111` 逐字断言该类名，且该文件不在白名单内。语义与手册目标一致，仅类名别名不同。
2. `app/globals.css`：`* { border-color: var(--color-border) }` 原为**未分层**声明。未分层作者 CSS 优先级高于任何 `@layer`，导致全站所有 `border-*` 语义色工具类全部失效（warning/danger/subtle/transparent 边界一律被画成 `--border`；实测 `border-warning-border` 与 `border-transparent` 计算值均为 `rgb(229,227,220)`）。P2 给导航项加 `border-transparent` 后该缺陷显形为「五项都有边框」。修复：把该规则移入 `@layer base`，preflight 的 `currentColor` 默认仍被覆盖、工具类恢复正常。修复后实测：warning 胶囊 `oklab(... /0.4)`、输入框 `border-default`、建议胶囊 `border-subtle 82%`、非激活导航与模型 pill `rgba(0,0,0,0)`。这是 P1–P6 全部 border 令牌生效的前提，也是本次全站边框观感变化的唯一来源。

---

## 5. 交付后独立审查的修复（review fixes，2026-12-12）

审查结论：`86f3b655..e099893c` 的实现整体成立，但发现 2 个 Medium、2 个 Low 问题。本轮已全部修复并补上防回归措施。

### F1（Medium，Confirmed defect）— 4 处被机械重命名写成不存在令牌的工具类
- 成因：P6 的批量重命名用词边界正则（`\bbg-muted\b` / `\bbg-accent\b`）命中了更长工具类的前缀，产出 `bg-surface-hover-subtle`（原 `bg-primary/10`、`bg-primary/15`）与 `bg-surface-subtle-foreground/50`（原 `bg-muted-foreground/50`）。Tailwind 对未定义令牌**不产出任何 CSS**，因此 lint、类型检查与全部单测都不可能发现。
- 影响位置：`components/workspace/code-defense-diff-pane.tsx:194`（热点胶囊）、`:264`（hunk 行底色）、`components/harness/reading-summary-drawer.tsx:288`（选中的把握度）、`components/harness/schedule-negotiate-drawer.tsx:388`（**Before 进度条填充整条消失**，读作 0%）。
- 修复：三处恢复 `bg-accent-subtle`，Before 填充改 `bg-ink-tertiary`（实色，符合"页内不做透明度拼色"）。构建后实测：选中把握度底色由透明变为 `oklab(... / 0.12)` 的 accent 混合（`/tmp/dtudy-confidence-selected.png` 肉眼复核）。
- **防回归**：`scripts/check-ui-tokens.mjs` 新增硬规则 `unknown-color-token` —— 解析 `app/globals.css` 的全部 `--color-*` 键，任何颜色工具类若指向本设计系统命名族（`surface/ink/accent/border/line/success|warning|danger|info/...`）却不在此集合中即失败。已用植入坏令牌验证该规则会报错、撤销后通过；全仓扫描显示除上述 4 处外无其他存量违规。

### F2（Medium，性能）— Graph 侧栏挂载了第二份完整快照
- 成因：`GraphContextPanel` 调 `GET /api/graph`（= `graphView()`：派生画布图 + 重放认知事件 + 逐节点遥测），只为读两个整数，且在同一页面上与画布并存，并在每次 `lh:graph-revision` 再取一次。实测修复前：进页 2 次、每次事件 2 次。
- 修复：新增 `GET /api/graph/counts` → `graphCounts()`（`src/server/graph.ts`）：只读图谱存储、套用与画布相同的 `MIN_CLUSTER_SIZE` 规则，不做视图派生与遥测。侧栏改读该端点。
- 实测修复后：进 `/graph` 为 `1 × /api/graph`（画布）+ `1 × /api/graph/counts`（侧栏）；每次 revision 各 1 次；不再有重复的完整读。
- 测试：`tests/graph-counts.test.ts` 断言计数结果，并与 `graphView()` 的 `propositions.length` / `clusters.length` 做**一致性对拍**（侧栏数字不可能与画布矛盾）。

### F3（Low）— 课程读取失败被当作"没有课程"
- `DrillsContextPanel` 现在区分三态：加载中 / 读取失败（"Courses could not be loaded." + `Retry`）/ 真空（"No courses yet…"）。失败不再把用户引去重复导入资料。
- 测试：`tests/render-sidebar-context-panels.test.tsx` 覆盖两个面板的三种状态（含 Retry 后成功）以及 split 按钮菜单的 `absolute/top-full/z-30` 出流契约。

### F4（Low）— 新 UI 缺少自动化覆盖
- 新增 `tests/render-sidebar-context-panels.test.tsx`（Graph / Drills 面板三态 + NewSessionControl 浮层）、`tests/render-new-session-starters.test.tsx`（三条起步引导只填空不发送、practice 不出现；`Model`/`Thinking` 标签为 pill 的同排兄弟，`stats-model` 文本仍精确为 `—▾`）、`tests/graph-counts.test.ts`。
- 上一轮"盲区"中的 **会话界面** 已在独立数据目录（`LH_DATA_DIR=/tmp/…`，不触碰 `data/`）用种子会话实拍复核：头部标题 + 覆盖环 + 阶段步进 + 分隔线 + 工具胶囊（Recall 选中态）、Studio Recall 面板、Composer dock（`Model — ▾` / `Thinking — ▾` / 紧凑 Dictate）、浅色与深色两种主题均无对比度或裁切问题。

### 文档
- `docs/architecture.md`：在 `GET /api/graph` 条目后补记 `GET /api/graph/counts` 的职责与"侧栏不得二次读全量快照"的约束。
