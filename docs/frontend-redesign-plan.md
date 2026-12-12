# Dtudy 前端改造收尾与闭环执行计划（面向执行 Agent）

状态：P0–P6 主干外观改造已合入（commits `e167d5d3..f3986b6e`），本文件是剩余缺口的机械式闭环执行手册（Phase C1–C6）。

---

## 0. 文档定位与当前基线（Baseline）

本文件是写给执行 Agent 的**纯执行手册**：所有视觉审美与架构决策已经锁定，不需要再调查或发明设计。你的任务是按 Phase C1 → C6 的顺序逐项落地、跑通验证、提交或交付。

**已经完成、严禁重复推倒重做的基线：**
- **设计系统 v2 令牌与主题**：`src/core/themes.ts`、`app/globals.css`、`electron/appearance-chrome.cjs` 已切换为浅色优先 `warm-paper`（默认）+ 对等深色 `warm-charcoal`，并保留全部 11 套旧预设与 JSON 契约；`lh-cmu`（CMU Serif Bold）与 `.editorial-*` 全局类已清除；CJK 字体栈已补齐。
- **单一上下文侧栏与顶栏**：`components/workspace/app-rail.tsx` 已删除并合并进 `components/sidebar.tsx`（`AppSidebar`）；`components/page-header.tsx`（`PageHeader`）已替代旧 `TopBar`。
- **各页面主干视觉重写**：Today、Courses、Drills、Code、Graph、Chat、QuestionDock 的主干视觉均已更新；测试数据隔离（`tests/setup/isolated-data.ts`）与 `data/chats` 夹具清理已完成。
- **工程守卫工具**：`scripts/check-ui-tokens.mjs`（接入 `npm run lint`）、`scripts/ui-snapshots.mjs` 与 `/dev/preview`（生产 404 守卫）已就绪。

---

## 1. 执行 Agent 铁律（硬约束，违反即停）

1. **禁止即兴做设计决策**：所有视觉、布局、命名规则已在本文件中写死。若遇到本文件未预料的冲突、或者同一个步骤验证连续失败 **2 次**，立刻停止并向用户汇报，不得自己猜、不得绕过测试或修改契约。
2. **严禁放宽静态守卫**：不允许在 `scripts/check-ui-tokens.mjs` 中新增任何白名单文件或放宽硬规则；不允许调大 `scripts/ui-token-baseline.json` 中的任何计数。你**只能**减少噪音后运行 `node scripts/check-ui-tokens.mjs --update-baseline` 收紧基线。
3. **保留所有对外导出与 `data-testid`**：除非本计划某步骤明确写出测试迁移方式，否则不得删除既有组件导出符号或 `data-testid`。
4. **不要修改仓库 `data/` 目录**：尤其是绝对不要修改 `data/settings.json`（其中目前保留着用户的 `"theme": "ivory"`，仅在最终汇报时提醒用户即可）。跑单测必须走 `npm test` 或带 `--import ./tests/setup/isolated-data.ts`。
5. **遵守 `AGENTS.md`**：若改动任何 Next.js App Router、Layout 或 Font 用法，动手前先查阅 `node_modules/next/dist/docs/` 中的对应文档。
6. **每阶段一门禁**：每个 Phase（C1–C6）完成后，必须跑通该阶段指定命令且确认 `ls data/chats | wc -l` 为 `0`，再进入下一阶段。

---

## 2. 已锁定的设计契约速查表（执行时照抄，禁止偏离）

| 规则项 | 唯一允许的写法 | 严禁出现的写法 |
|---|---|---|
| **圆角（3 级）** | `rounded-control`（6px）/ `rounded-card`（10px）/ `rounded-overlay`（14px）/ `rounded-full`（仅圆点或纯圆形图标按钮） | `rounded-sm` / `rounded-md` / `rounded-lg` / `rounded-xl` / `rounded-2xl` / `rounded-[Npx]` |
| **阴影（3 级）** | 页内卡片**零阴影**；浮层 `shadow-[var(--shadow-popover)]`；弹窗/抽屉 `shadow-[var(--shadow-dialog)]` | `shadow-lg` / `shadow-xl` / `shadow-2xl` / `backdrop-blur` |
| **表面/墨水/边框** | `bg-surface-canvas` / `bg-surface-subtle` / `bg-surface-elevated` / `bg-surface-hover`；`text-ink-primary` / `text-ink-secondary` / `text-ink-tertiary`；`border-border-subtle` / `border-border-default` | `bg-card/85`、`bg-background/70`、`border-border/80`、`text-muted-foreground/70` 等 `/NN` 透明度拼色（遮罩 backdrop 除外） |
| **字号与字重** | 仅使用阶梯：`text-xs` / `text-sm` / `text-base` / `text-lg` / `text-xl` / `text-2xl` / `text-3xl`；字重只用 `font-normal` / `font-medium` / `font-semibold` | 任意 `text-[Npx]` / `text-[Nrem]` / `text-[Nem]`；`.font-title` / `font-bold`（UI chrome 中禁止 700+） |
| **等宽与全大写** | 数字/日期/百分比用 UI 无衬线 + `tabular-nums`；`font-mono` 仅限代码、CLI 命令、路径、扩展名、commit hash、diff；`uppercase` 仅限侧栏/设置分组小标题 | 日期/进度/计数用 `font-mono`；正文、按钮、胶囊上用 `uppercase` |

---

## 3. 分阶段机械执行步骤（Phase C1 – C6）

### Phase C1：消除实拍发现的 4 处视觉瑕疵与重复入口

**目标**：消除实拍截图中暴露的 Today 重复按钮与状态矛盾、Today 空态步数未自动勾选、Courses 课程下拉框截断与里程碑重复、Graph 右上角阴影不一致问题。

**先读文件**：
- `components/home.tsx`（第 180–230 行）
- `components/harness/today-queue-home.tsx`（第 355–385、460–515、620–675 行）
- `components/workspace/courses-workspace.tsx`（第 835–870、1245–1390 行）
- `components/notes-import.tsx`（第 95–128 行）
- `components/graph-view.tsx`（第 375–385、455–485、1715–1725、1815–1848 行）
- `tests/render-today-queue.test.tsx`、`tests/render-curriculum-maintenance.test.tsx`、`tests/render-editorial-overhaul.test.tsx`

**精确改动清单**：

1. **Today 去重（`components/home.tsx` + `components/harness/today-queue-home.tsx`）**
   - 在 `TodayQueueHome` props 中新增四个可选属性：
     - `showScheduleAction?: boolean`（默认 `true`）
     - `showQuickAskAction?: boolean`（默认 `true`）
     - `hasCourses?: boolean`（默认 `false`）
     - `configured?: boolean`（默认 `false`）
   - 在 `components/harness/today-queue-home.tsx` 第 658–669 行：仅当 `showQuickAskAction || showScheduleAction` 时渲染该 `<section>`；内部两个按钮分别受 `showQuickAskAction` 与 `showScheduleAction` 控制。
   - 在 `components/home.tsx` 中：
     - 给 `PageHeader` 内的 `Negotiate schedule` 按钮加上 `data-testid="today-queue-adjust-schedule"`。
     - 渲染 `<TodayQueueHome />` 时传入 `showScheduleAction={false}` 和 `showQuickAskAction={false}`，同时传入 `configured={configured && !zeroKeys}` 与 `hasCourses`（可通过 `queueSnapshot` 或轻量 `fetch("/api/curriculum")` 获知是否有课程，失败时回退 `false`）。
   - **避坑**：不要删掉 `TodayQueueHome` 里这两个按钮的默认渲染（默认值保持 `true`），否则独立渲染 `<TodayQueueHome />` 的 `tests/render-today-queue.test.tsx` 与 `tests/render-curriculum-maintenance.test.tsx` 会因找不到 `today-queue-free-ask` / `today-queue-adjust-schedule` 而失败。

2. **Today 空态 3 步清单自动识别已完成步骤（`components/harness/today-queue-home.tsx` 第 460–515 行）**
   - Step 1 完成判定：`step1Done = Boolean(configured)`。
   - Step 2 完成判定：`step2Done = Boolean(hasCourses || Object.keys(activeQueue?.courseTitles ?? {}).length > 0 || (activeQueue?.milestones?.length ?? 0) > 0)`。
   - 已完成的步骤：左圆圈改为 `border-success-border bg-success-subtle text-success-fg` 并渲染 `CheckIcon`（`className="size-3"`）；标题文字变为 `text-ink-secondary line-through`（若需避免删除线影响阅读，也可用 `text-ink-secondary` + 右侧 `StatusDot tone="success" label="Done"`）。

3. **Today 顶部状态点与过期里程碑不再视觉矛盾（`components/harness/today-queue-home.tsx` 第 360–375 行）**
   - 计算 `const hasOverdueMilestone = (activeQueue?.milestones ?? []).some((m) => describeDue(m.dueDate).overdue);`。
   - 顶部 `StatusDot` 逻辑改为：
     - `hasOverdueMilestone` 为 `true` → `tone="danger"`，`label="Milestone overdue"`
     - 否则保持原有 `activeQueue.horizonFeasible ? { tone: "success", label: "On track" } : { tone: "warning", label: "Schedule tight" }`。

4. **Courses 顶栏课程下拉框不截断且侧栏展开时不视觉重复（`components/workspace/courses-workspace.tsx` 第 838–865 行）**
   - **不要删除** `<select data-testid="courses-course-switcher">`（`tests/render-editorial-overhaul.test.tsx` 第 458 行依赖它在 DOM 中存在并能触发 `change` 事件）。
   - 把 `max-w-56` 放宽为 `max-w-80`。
   - 从 `components/sidebar.tsx` 读取侧栏展开状态（注意：若某些单测渲染 `CoursesWorkspace` 时未包 `SidebarProvider`，必须封装或使用可安全返回 `undefined` 的 optional hook，不能在缺 Provider 时抛异常）。当侧栏已展开（`sidebarOpen === true`）时，给该 `<select>` 加上响应式/显隐类 `md:sr-only`（小屏或折叠时可见，桌面展开时视觉隐藏但保留 DOM 与无障碍可访问性）。

5. **Courses 消除 `Final term · 3d overdue` 上下重复展示（`components/workspace/courses-workspace.tsx` 第 1249–1380 行）**
   - 第 1249 行的顶部 `Milestones` 跨课程总览区，条件改为 `{ (courses.length > 1 || sortedMilestones.length > 1) && ( ... ) }`。
   - 当只有 1 门课程且只有 1 个里程碑时，由下方课程概览带展示该里程碑即可，不再在 40px 间距内重复出现两遍。

6. **Graph 右上角 `Extract files…` 与画布浮层去重阴影与模糊（`components/notes-import.tsx`、`components/graph-view.tsx`、`scripts/check-ui-tokens.mjs`）**
   - `components/notes-import.tsx` 第 108 行：将外层 wrapper class 从 `relative shrink-0 rounded-card border bg-card/85 px-1 py-[3px] shadow-[var(--shadow-popover)] backdrop-blur` 改为 `relative shrink-0 rounded-card border border-border-subtle bg-surface-elevated px-1 py-[3px]`（零阴影、零 `backdrop-blur`，与左侧 `Chains` 按钮齐平）。
   - `components/graph-view.tsx` 第 `379, 461, 480, 1720, 1820, 1843` 行：将全部 6 处 `shadow-lg` / `shadow-xl` + `backdrop-blur` + `bg-card/85` / `bg-card/95` 替换为 `border-border-subtle bg-surface-elevated shadow-[var(--shadow-popover)]`。
   - `scripts/check-ui-tokens.mjs` 第 28 行：将 `ALLOW_DEEP_SHADOW` 清空为 `new Set()`（移除 `"components/graph-view.tsx"`）。

**验证命令与预期输出**：
```bash
npm run typecheck && npm run lint
npx tsx --import ./tests/setup/isolated-data.ts --test tests/render-today-queue.test.tsx tests/render-curriculum-maintenance.test.tsx tests/render-editorial-overhaul.test.tsx tests/render-graph-workspace.test.tsx
ls data/chats | wc -l
```
预期：`typecheck` 与 `lint`（`UI tokens OK.`）通过；4 个测试文件全部通过；`data/chats` 计数为 `0`。

**Re-plan if**：
- `useSidebar()` 在单测中因缺少 `SidebarProvider` 抛错且你无法安全获取可选上下文；
- 任何既存测试因 `TodayQueueHome` 的新 props 或状态点文案变更出现非预期失败且连续修复 2 次仍未通过。

---

### Phase C2：将剩余 4 个 Harness 抽屉全部迁移到 `components/ui/sheet.tsx`

**目标**：让全应用所有 5 个 Harness 抽屉统一使用 `Sheet`（基于 `HostDialog`），继承统一的 Esc 所有权、焦点返回、背景 inert 与滚动锁定。

**先读文件**：
- `components/ui/sheet.tsx`
- `components/harness/schedule-negotiate-drawer.tsx`（已迁移范本）
- `components/harness/curriculum-manager-drawer.tsx`
- `components/harness/reading-summary-drawer.tsx`
- `components/harness/local-projects-drawer.tsx`
- `components/harness/maintenance-panel-drawer.tsx`
- `tests/render-today-queue.test.tsx`（第 35–95 行，学习 `mountNode` + `getComputedStyle` + `MutationObserver` + `InteractionLayersProvider` 写法）
- 4 个待改测试：`tests/render-curriculum-maintenance.test.tsx`、`tests/render-drills-reading.test.tsx`、`tests/render-wave6-drawers.test.tsx`、`tests/render-wave6-ui.test.tsx`

**精确改动清单**：

1. **提取公共测试辅助 `tests/helpers/dialog-dom-shims.ts`**
   - 导出 `installHostDialogShims(dom)`，统一注入 `ResizeObserver`、`MutationObserver` 与 `getComputedStyle`（返回 `paddingLeft/Right/Top/Bottom: "0px"`、`borderLeftWidth/RightWidth: "0px"`、`overflow/overflowX/overflowY: "visible"`、`getPropertyValue: () => ""`），供 `HostDialog` 内部的 `RemoveScroll` 在 linkedom 下正常运行。
   - **避坑**：`Sheet` 通过 `HostDialog` 使用 `createPortal` 渲染，因此 `renderToStaticMarkup(<SomeDrawer open={true} />)` 在 SSR 下会返回空或报错（缺少 `InteractionLayersProvider`）。必须先更新对应测试再迁移抽屉，或者两者同步提交。

2. **按顺序逐个迁移 4 个抽屉到 `<Sheet>`（每次只改 1 个抽屉 + 对应测试并立刻验证）**：
   - 第 1 个：`components/harness/curriculum-manager-drawer.tsx`（同步修改 `tests/render-curriculum-maintenance.test.tsx`、`tests/render-wave6-drawers.test.tsx`）
   - 第 2 个：`components/harness/reading-summary-drawer.tsx`（同步修改 `tests/render-drills-reading.test.tsx`、`tests/render-wave6-drawers.test.tsx`）
   - 第 3 个：`components/harness/local-projects-drawer.tsx`（同步修改 `tests/render-wave6-ui.test.tsx`）
   - 第 4 个：`components/harness/maintenance-panel-drawer.tsx`（同步修改 `tests/render-curriculum-maintenance.test.tsx`、`tests/render-wave6-ui.test.tsx`）
   - 每个抽屉的机械替换规则：
     - 删除手写的 `fixed inset-0` backdrop、手写 `window.addEventListener("keydown", ... Escape ...)`、手写顶部标题栏和关闭 `×` 按钮。
     - 改用 `<Sheet open={open} onClose={onClose} title={...} description={...} width={...} footer={...} testid={...} closeTestid={...}>...</Sheet>`。
     - **严禁丢失任何原有的 `data-testid`**（特别是外层抽屉 `testid`、关闭按钮 `closeTestid`、内部表单/标签/按钮的 `data-testid`）。
   - 测试迁移规则：
     - `open={false}` 的断言可继续用 `renderToStaticMarkup(...) === ""`。
     - `open={true}` 的断言从 `renderToStaticMarkup(...)` 改为 `await mountNode(<InteractionLayersProvider>...</InteractionLayersProvider>)` 后读取 `document.body.innerHTML` 或 `document.querySelector(...)`。

**验证命令与预期输出**：
```bash
npm run typecheck && npm run lint
npx tsx --import ./tests/setup/isolated-data.ts --test tests/render-curriculum-maintenance.test.tsx tests/render-drills-reading.test.tsx tests/render-wave6-drawers.test.tsx tests/render-wave6-ui.test.tsx tests/render-today-queue.test.tsx
grep -rn "ui/sheet" components/harness/
```
预期：5 个抽屉测试文件全部通过；`grep -rn "ui/sheet" components/harness/` 命中全部 5 个抽屉文件。

**Re-plan if**：`grep -rn` 发现插件 API 或外部调用方依赖上述 4 个抽屉在 SSR `renderToStaticMarkup` 下输出打开态 DOM。

---

### Phase C3：落地空转的 `components/ui/` 原语并补齐缺失的 4 个组件

**目标**：让已经创建的 `card.tsx`、`list-row.tsx`、`setting-row.tsx` 在真实业务代码中被消费，并补齐计划原定的 `tabs.tsx`、`dialog.tsx`、`select.tsx`、`menu.tsx` 4 个组件且完成业务接入。

**先读文件**：
- `components/ui/card.tsx`、`components/ui/list-row.tsx`、`components/ui/setting-row.tsx`
- `components/settings/controls.tsx`
- `components/menu-shell.tsx`
- `components/harness/quick-drill-modal.tsx`
- `components/workspace/drills-workspace.tsx`
- `components/workspace/code-workspace.tsx`
- `components/dev-preview/preview-gallery.tsx`

**精确改动清单**：

1. **打通 `SettingRow`（`components/ui/setting-row.tsx`）与 `SettingsRow`（`components/settings/controls.tsx`）**
   - 在 `components/settings/controls.tsx` 中，让 `SettingsRow` 内部直接渲染 `<SettingRow label={label} description={hint} control={children} testid={testid} className={cn(dimmed && "opacity-40")} />`（保留 `SettingsRow` 导出名与既有 props 不变，实现零破坏复用）。
   - 修改 `components/settings/controls.tsx` 第 28 行的 `SettingsSection` `<h2>`：从 `text-sm uppercase tracking-widest text-foreground` 改为 `text-base font-semibold text-ink-primary`（只保留 `SettingsGroup` 小标题的轻大写）。

2. **真实业务页面采用 `Card` 与 `ListRow`**
   - `components/harness/today-queue-home.tsx`：将「Set up your workbench」容器和「Up next」聚焦卡改用 `<Card tone="elevated" padding="lg">`；队列项使用 `<ListRow>`（保留全部 `data-testid`）。
   - `components/workspace/code-workspace.tsx`：将「Repository details」与「Quick CLI setup」容器改用 `<Card tone="elevated" padding="md">`。

3. **新增并接入 4 个缺失的 `components/ui/` 组件**
   - `components/ui/tabs.tsx`：导出 `Tabs`、`TabsList`、`TabsTrigger`（语义令牌统一样式，支持 `data-testid` 透传），在 `components/harness/curriculum-manager-drawer.tsx` 或 `components/workspace/courses-workspace.tsx` 的 tab 切换中接入。
   - `components/ui/dialog.tsx`：导出 `Dialog`（薄封装 `<Sheet side="center" />`），在 `components/harness/quick-drill-modal.tsx` 中接入（注意：先确认 `tests/render-drills-reading.test.tsx` 中 `QuickDrillModal` 的 SSR 打开态断言，若使用 `renderToStaticMarkup` 则按 C2 同款方式改为 `mountNode` + `InteractionLayersProvider`）。
   - `components/ui/select.tsx`：导出 `Select`（统一 `h-8 rounded-control border border-border-default bg-surface-elevated px-2.5 text-sm text-ink-primary outline-none focus:border-[var(--lh-accent)]`），接入 `components/workspace/courses-workspace.tsx` 的 `courses-course-switcher` 与 `components/workspace/drills-workspace.tsx` 的课程筛选下拉框。
   - `components/ui/menu.tsx`：导出 `Menu`、`MenuItem`（对 `components/menu-shell.tsx` 做设计系统 v2 样式薄封装，保留既有图层与焦点契约），在 `components/notes-import.tsx` 或侧栏新建模式下拉中接入。
   - 更新 `components/dev-preview/preview-gallery.tsx`：增加 `Tabs`、`Dialog`、`Select`、`Menu` 的画廊展示块。

**验证命令与预期输出**：
```bash
npm run typecheck && npm run lint
for f in card list-row setting-row sheet tabs dialog select menu; do echo "=== $f ==="; grep -rn "ui/$f" components/ | grep -v dev-preview; done
```
预期：8 个组件在非 `dev-preview` 业务文件中均至少有 1 处引用；`typecheck` 与 `lint` 通过；相关 `render-settings.test.tsx`、`render-drills-reading.test.tsx`、`render-today-queue.test.tsx`、`render-editorial-overhaul.test.tsx` 通过。

---

### Phase C4：清扫核心页面残留样式债务并收紧 `check-ui-tokens.mjs`

**目标**：封堵 `rem/em` 字号漏洞，清扫核心工作区与会话页中残留的非代码 `font-mono`、正文/胶囊 `uppercase`、临时透明度拼色，并向下收紧 `scripts/ui-token-baseline.json`。

**先读文件**：
- `scripts/check-ui-tokens.mjs`
- `scripts/ui-token-baseline.json`
- `components/question-dock.tsx`（第 65–80 行）
- `components/chat.tsx`（第 270–285、1915–1940、2130–2145、2275–2290、2350–2365 行）
- `components/workspace/courses-workspace.tsx`（所有含 `font-mono` / `bg-background/` / `border-border/` 的行）
- `components/workspace/code-workspace.tsx`、`components/workspace/drills-workspace.tsx`、`components/harness/today-queue-home.tsx`

**精确改动清单**：

1. **封堵任意 `rem/em` 字号漏洞**
   - `components/question-dock.tsx` 第 71 行：`QC_OPTION_LETTER` 中的 `text-[0.625rem]` 改为 `text-xs`。
   - `scripts/check-ui-tokens.mjs` 第 49 行：`arbitrary-text-size` 的正则改为 `/text-\[\d+(?:\.\d+)?(?:px|rem|em)\]/g`。

2. **清理非代码场景的 `font-mono`**
   - `components/workspace/courses-workspace.tsx`：将第 `607, 636, 954, 1007, 1041, 1056, 1076, 1106, 1190, 1217` 行的非代码 `font-mono` 改为 `tabular-nums` 或普通 UI 字体（**仅保留**第 1165–1167 行 `.pdf`/`.md`/`.txt` 扩展名的 `font-mono`）。
   - `components/workspace/drills-workspace.tsx` 与 `components/workspace/code-workspace.tsx`：检查全部 `font-mono`，百分比、日期、章节数、倒计时、分数一律改为 `tabular-nums`，只保留路径、CLI 命令、commit hash、代码 diff 的 `font-mono`。

3. **清理 `components/chat.tsx` 残留的大写胶囊**
   - 检查 `components/chat.tsx` 第 `275, 1922, 1932, 2137, 2280, 2357` 行的 `uppercase tracking-wide` 及 `rounded-full border-border/75 bg-card/70`：去除 `uppercase`，将胶囊背景/边框改为语义令牌（如 `bg-surface-subtle text-ink-secondary`）。
   - 若对应测试（如 `render-chat-turn.test.tsx`）断言了旧类名或全大写字符串，同步迁为 `data-testid` 或不区分大小写的语义断言。

4. **清理四大工作区中的临时透明度拼色**
   - 将 `courses-workspace.tsx`、`code-workspace.tsx`、`drills-workspace.tsx`、`today-queue-home.tsx` 中的 `bg-background/70`、`bg-card/80`、`border-border/80`、`text-muted-foreground/70` 等替换成语义令牌（`bg-surface-canvas`、`bg-surface-elevated`、`border-border-subtle`、`text-ink-secondary`、`text-ink-tertiary`）。

5. **收紧静态守卫基线**
   - 运行 `node scripts/check-ui-tokens.mjs --update-baseline`。
   - 运行 `git diff scripts/ui-token-baseline.json`，逐行检查：**只允许数值减少或文件移除，严禁任何一项数值增加**。

**验证命令与预期输出**：
```bash
npm run typecheck && npm run lint
npx tsx --import ./tests/setup/isolated-data.ts --test tests/render-chat-turn.test.tsx tests/render-question-dock.test.tsx tests/render-settings.test.tsx tests/render-editorial-overhaul.test.tsx
```

---

### Phase C5：巨型文件机械式拆分（零行为变更重构）

**目标**：按计划将 `sidebar.tsx`（1,745 行）、`courses-workspace.tsx`（1,484 行）、`chat.tsx`（3,510 行）拆分为职责清晰的模块。**本阶段只搬运代码，不做任何逻辑或外观改动；原文件必须保留所有既有公开 `export` 的 re-export**，确保外部调用零改动。

**按顺序执行，每拆完一个文件立即跑完验证再拆下一个：**

1. **第一步：拆分 `components/sidebar.tsx`（当前 1,745 行 → 每个子文件 < 600 行）**
   - 先读 `components/sidebar.tsx`（按函数分段读：1–305、306–1220、1221–1745）。
   - 新建 `components/sidebar-context.tsx`：迁出 `STORAGE_KEY`、`SIDEBAR_AUTOCLOSE`、`SidebarProvider`、`useSidebar`、`useSidebarAutoCollapse`、`SidebarToggle` 及窄屏自动折叠逻辑。
   - 新建 `components/sidebar-sessions-panel.tsx`：迁出 `SessionStatus`、`SessionRow`、`RenameRow`、`SessionsPanel`。
   - 新建 `components/sidebar-workspace-panels.tsx`：迁出 `ActivityPopoverFrame`、`LayeredActivityPopover`、`StandaloneActivityPopover`、`ActivityTool`、`WorkspaceNav`、`NewSessionControl`、`SidebarFooter`、`CoursesContextPanel`、`CodeContextPanel`、`CanvasContextPanel`。
   - 瘦身 `components/sidebar.tsx`：仅保留 `AppSidebar`、`AppShell`（< 150 行），并在文件顶部 re-export：`SidebarProvider, useSidebar, useSidebarAutoCollapse, SidebarToggle`、`SessionRow, RenameRow`。
   - 立即验证：
     ```bash
     npm run typecheck && npm run lint
     npx tsx --import ./tests/setup/isolated-data.ts --test tests/render-editorial-overhaul.test.tsx tests/file-path-drop-zone.test.tsx
     ```

2. **第二步：拆分 `components/workspace/courses-workspace.tsx`（当前 1,484 行 → 4 个文件，每个 < 450 行）**
   - 先读 `components/workspace/courses-workspace.tsx` 及 `ls tests/*course*` 确认相关测试文件名。
   - 新建 `components/workspace/use-courses-workspace.ts`：迁出全部 `useState` / `useMemo` / `useEffect`、fetch、课程切换、大纲导入提交、章节 materialize 与状态辅助函数。
   - 新建 `components/workspace/courses-import-panel.tsx`：迁出大纲导入 Tab（PDF/MD/TXT 拖放、里程碑表单、提交按钮）。
   - 新建 `components/workspace/courses-chapter-list.tsx`：迁出吸顶模块分组头、44px 章节行、行内 Materialize 展开面板。
   - 瘦身 `components/workspace/courses-workspace.tsx`（< 250 行），保留 `export function CoursesWorkspace` 及原有 props 不变。
   - 立即验证：
     ```bash
     npm run typecheck && npm run lint
     npx tsx --import ./tests/setup/isolated-data.ts --test tests/render-editorial-overhaul.test.tsx tests/courses-long-list-scroll.test.tsx
     ```

3. **第三步：拆分 `components/chat.tsx`（当前 3,510 行 → 拆出独立表现层与控制器）**
   - 先读 `components/chat.tsx` 头部状态、事件处理、Render 分区及底部导出（第 2770–3510 行）。
   - 新建 `components/session/session-header.tsx`：迁出会话 `PageHeader`（含标题重命名输入框、`PhaseStepper`、`Plan`/`Recall`/`Exam`/`Studio`/`Code Diff` 工具组、`PluginTopBarActions`）。
   - 新建 `components/session/transcript-stream.tsx`：迁出消息流渲染（`SystemLine`、`PendingTurnIndicator`、`UserTurn` 调用、导师 Markdown/Artifact 渲染、阶段分隔线、`TranscriptElementReporter`）。
   - 新建 `components/session/composer-dock.tsx`：迁出 `DockOverlay` 及底部 `QuestionDock` / `PracticeDock` / `Composer` 容器与 `DOCK` 740px 轴。
   - 视闭包复杂度决定是否提取 `components/session/use-chat-controller.ts`（若提取遇到循环依赖或状态同步风险，**优先保证前 3 个纯表现子模块干净落地，不要强行拆坏状态机**）。
   - `components/chat.tsx` 保留全部既有公开导出：`export { Chat, DockOverlay, PendingTurnIndicator }`（以及其他测试直接导入的符号，先 `grep -rn "components/chat" tests/` 核对）。
   - 立即验证：
     ```bash
     npm run typecheck && npm run lint
     npx tsx --import ./tests/setup/isolated-data.ts --test tests/chat-flow.test.tsx tests/render-chat-turn.test.tsx tests/session-width-settings.test.tsx
     ```

**Re-plan if**：拆分后 `wc -l` 未显著下降，或者出现任何循环 import / 测试状态不同步且两次修复未果。

---

### Phase C6：全量回归、性能验证与最终交付验收

**必须逐项执行并记录真实输出，不允许跳过或伪造结果：**

1. **全量静态检查与单元测试**
   ```bash
   npm run typecheck
   npm run lint
   npm test
   ls data/chats | wc -l
   ```
   预期：全部 0 错误；`data/chats` 保持为 `0`。

2. **生产构建与 `/dev/preview` 404 门禁**
   ```bash
   npm run build
   ```
   临时启动生产服务器：
   ```bash
   npx next start -H localhost -p 3125
   ```
   验证 `curl -s -o /dev/null -w "%{http_code}\n" http://localhost:3125/dev/preview` 输出 `404`。

3. **多主题 1440×900 截图矩阵复核**
   在生产服务器运行期间执行：
   ```bash
   npx tsx scripts/ui-snapshots.mjs --base-url http://localhost:3125 --out /tmp/dtudy-c6-shots --themes warm-paper,warm-charcoal,catppuccin-mocha
   ```
   停止 `3125` 端口服务器，并用读图工具打开 `/tmp/dtudy-c6-shots/warm-paper/*.png` 与 `/tmp/dtudy-c6-shots/warm-charcoal/*.png` 逐张核对：
   - Today：无重复按钮、Step 2 自动打勾、状态点与过期里程碑无矛盾
   - Courses：桌面侧栏展开时顶栏不出现被截断的课程下拉框、无重复里程碑
   - Graph：`Extract files…` 与 `Chains` 扁平一致、无重阴影
   - Drills / Code / New Session：布局、字阶、对比度一致

4. **千行级长对话渲染与滚动验证**
   - 在 `/tmp/lh-perf-data`（通过 `LH_DATA_DIR=/tmp/lh-perf-data` 启动临时 `next start`，**严禁写入仓库 `data/`**）注入一个含 300 条消息（千行级文本 + LaTeX 公式 + 代码块）的临时会话 JSON。
   - 用 `puppeteer-core` + `/usr/bin/chromium` 打开该会话页，记录首屏渲染完成时间与滚动到底部过程中是否出现崩溃/控制台报错，测试结束后删除 `/tmp/lh-perf-data`。

5. **Electron 桌面端核对**
   - 若当前运行环境有可用桌面 GUI（`DISPLAY` / `WAYLAND_DISPLAY`）：实测启动 Electron 检查标题栏拖拽、`⌘+`/`⌘-`/`⌘0` 缩放下红绿灯避让与冷启动首帧主题色。
   - 若当前为无头终端环境（无 GUI）：仅静态核对 `electron/appearance-chrome.cjs` 与 `.lh-drag` / `--lh-zoom` 规则仍在位，并在最终汇报中**如实注明**「无头环境未实机运行 Electron 窗口，需用户在桌面端打开核对」。

6. **收尾文档与本地配置提醒**
   - 在本文件第 5 节追加 C1–C6 的实测结果与文件行数对比。
   - 在最终回复中提醒用户：仓库 `data/settings.json` 中仍保存着 `"theme": "ivory"`，若要体验新默认浅色主题，请到 Settings → Appearance 切换到 **Warm Paper**。

---

## 4. 验收总表（Definition of Done）

执行 Agent 在汇报完成前，必须确认以下每一项均为 `[x]` 并附对应命令输出摘要：

- [x] **C1**：Today 无重复按钮、空态自动勾选、过期里程碑与顶部状态一致；Courses 展开侧栏时不重复/不截断课程下拉框、无重复单课程里程碑；Graph 右上角 `Extract files…` 与 6 处浮层移除重阴影与模糊，`ALLOW_DEEP_SHADOW` 已清空。
- [x] **C2**：全部 5 个 Harness 抽屉均迁移至 `components/ui/sheet.tsx`（`grep -rn "ui/sheet" components/harness/` 命中 5 个文件），对应单测改为挂载式断言并全绿。
- [x] **C3**：`card`、`list-row`、`setting-row` 在业务页面真实使用；新增并接入 `tabs`、`dialog`、`select`、`menu` 4 个组件并展示在画廊中。
- [x] **C4**：`question-dock.tsx` 无 `text-[0.625rem]`；`check-ui-tokens.mjs` 拦截 `px/rem/em`；`courses`/`drills`/`code`/`chat` 的残留非代码 `font-mono`、大写胶囊与临时 `/NN` 拼色已清理，`ui-token-baseline.json` 严格只减不增。
  > C7 补充：`surface-alpha` 守卫仍只冻结既有核心表面词表（`text-muted-foreground`/`bg-background`/`text-foreground`/`bg-card`/`border-border`），未做全仓 532 处 alpha 的一次性迁移；C7 已清理本复审点名的 chat/工作区残留，并新增 `backdrop-blur` 与误拼令牌硬规则。
- [x] **C5**：`sidebar.tsx`（目标 < 200 行）、`courses-workspace.tsx`（目标 < 300 行）、`chat.tsx`（目标 < 800 行或已完成 3 个纯表现子模块拆分）全部拆分完成，原有导出与测试全绿。
- [x] **C6**：`npm run typecheck`、`npm run lint`、`npm test`（0 失败）、`npm run build`、`/dev/preview` 生产 404、`data/chats` 为 `0`、1440×900 截图核验、千行级长对话压测均已完成并如实记录（Electron 实机状态如实说明）。

---

## 5. 执行日志（留给执行 Agent 逐阶段填写）

> 每完成一个 Phase，在此追加真实执行的命令、通过数、变更文件与发现的问题。

- **C1**：✅ 2026-12-12。完成 Today 去重（`showScheduleAction`/`showQuickAskAction` 默认 true，Home 传 false；header 承接 `today-queue-adjust-schedule`）、Today 空态 Step 1/2 自动勾选（`configured` / `hasCourses || courseTitles || milestoneForecasts`）、顶部状态点在过期里程碑时改 `danger · Milestone overdue`；Courses 下拉 `max-w-80` 且侧栏展开时 `md:sr-only`，单课程单里程碑不再重复顶部 horizon；Graph/NotesImport 6+1 处浮层去除 `shadow-lg/xl`、`backdrop-blur` 与 `/NN` 表面，`ALLOW_DEEP_SHADOW` 清空。
  实测：`npm run typecheck` ✅；`npm run lint` ✅（基线仅 3 行删除，无任何数值增加）；`tests/render-today-queue.test.tsx` + `render-curriculum-maintenance` + `render-editorial-overhaul` + `render-graph-chrome` 共 38 项通过；`data/chats` = 0。测试迁移：单课程/单里程碑用例改为断言 horizon 不渲染且课程带仍显示 `Signals Midterm`。
- **C2**：✅ 2026-12-12。新增 `tests/helpers/dialog-dom-shims.ts`（`installHostDialogShims(dom)` 注入 ResizeObserver / MutationObserver / getComputedStyle），为 linkedom 下的 `HostDialog`（FocusScope + RemoveScroll）补环境。4 个抽屉全部迁移到 `Sheet`：`curriculum-manager`（headerActions 承 Refresh，tab bar 改为滚动区 sticky）、`reading-summary`（headerActions 承 `30–60s Recall` 徽章）、`local-projects`（headerActions 承 Refresh）、`maintenance-panel`（headerActions 承 Refresh）；手写 backdrop/Esc/关闭按钮全部删除，`curriculum-backdrop` 等旧 backdrop testid 随契约统一为 `<testid>-backdrop`（无测试依赖）。`Sheet` 增加可选 `headerActions`（不改既有 API）。同步把 4 个测试文件的打开态断言从 `renderToStaticMarkup` 改为 `mountNode` + `document.body.innerHTML`。
  实测：`npm run typecheck` ✅；`npm run lint` ✅；5 个抽屉测试文件共 30 项通过；`grep -rn "ui/sheet" components/harness/` 命中 5 个文件；`data/chats` = 0；基线仅收紧（3 行删除、无增加）。
- **C3**：✅ 2026-12-12。`SettingsRow` 改为委托 `components/ui/setting-row.tsx`（导出与 props 不变），`SettingsSection` 标题去掉小号全大写；`TodayQueueHome` 的 Up next/工作台/队列项改用 `Card` + `ListRow`（testid 全部保留），Code 的 Repository details 与 Quick CLI setup 改用 `Card`。新增并接入 4 个原语：`tabs`（curriculum 抽屉的 Courses/Import 切换）、`dialog`（Quick Micro-Drill，薄封装 Sheet centered）、`select`（Courses 顶栏切换器 + Drills 课程筛选）、`menu`（NotesImport 的 Files/Folder 菜单，薄封装 MenuShell；MenuShell 增加可选 `menuProps` 以保留 role/aria-label/aria-describedby）。画廊新增 Tabs/Select/Menu 与 Dialog 展示块。
  实测：`npm run typecheck` ✅；`npm run lint` ✅；8 个原语在非 dev-preview 业务文件中均有引用；指定测试文件 + notes-import/dictation-picker 共 134 项通过；`data/chats` = 0；基线仅收紧。
- **C4**：✅ 2026-12-12。`QC_OPTION_LETTER` 改 `text-xs`；`check-ui-tokens.mjs` 的任意字号规则扩展为 `px|rem|em`（预览页 3 处 `text-[0.9em]` 一并改为 `text-sm`）。清理非代码 `font-mono`：Courses 的百分比/章节数/日期/文件大小/日期输入/大纲文本域、Drills 的目标时长/选项字母/置信度/按键提示、Code 的非路径/命令/哈希字段全部改 `tabular-nums` 或 UI 字体；仅保留 Courses 的 `.pdf/.md/.txt` 扩展名与 Code 的 repoPath/CLI/commit/branch/diff。Chat 的 THINKING/EVALUATING/COMPACTING/Closed-Book/Next problem 去掉 `uppercase tracking-wide` 并改句首大写（更新 `submission-evaluation-indicator` 断言）；phase chip 与「Next problem」行改用 `surface-subtle/ink` 令牌。四大工作区的 `/NN` 拼色批量替换为语义表面/墨水/边框令牌（含 accent/success/error 的斜杠透明度）。基线收紧：无任何数值增加，移除 5 个条目。
  实测：`npm run typecheck` ✅；`npm run lint` ✅（`UI tokens OK.`）；question-dock/settings/editorial/submission/composer/chat-dev-render/session-find 共 101 项通过；`data/chats` = 0。
- **C5**：✅ 2026-12-12。**sidebar**：拆为 `sidebar-context.tsx`（Provider/useSidebar/useSidebarAutoCollapse/SidebarToggle/Window 契约）、`sidebar-session-rows.tsx`（SessionRow/RenameRow/timeAgo）、`sidebar-sessions-panel.tsx`（搜索/筛选/树/删除对话框）、`sidebar-session-menus.tsx`（两个右键菜单）、`sidebar-workspace-panels.tsx`（Nav/NewSession/Footer/三个上下文面板）；`sidebar.tsx` 仅保留 AppSidebar/AppShell 与全部公开 re-export（121 行，目标 <200 ✅）。外部仅改 import 指向（plugin-chrome/page-header/new-session/graph/courses/drills/extraction-coverage），导出名不变。
  **courses**：拆为 `use-courses-workspace.ts`（状态/fetch/导入/材料化/handler + 纯 helper）、`courses-import-panel.tsx`、`courses-chapter-list.tsx`；`courses-workspace.tsx` 147 行（目标 <300 ✅），props/导出不变。
  **chat**：`DockOverlay` 整体迁入 `session/composer-dock.tsx`（含常量与 3 个纯 helper，chat 继续 re-export）；会话头迁入 `session/session-header.tsx`；transcript 外壳/空态/状态行/滚动 reporter 迁入 `session/transcript-stream.tsx`，消息渲染器按 Re-plan 安全条款留在 chat.tsx。chat.tsx 2549 行（未达 <800；已拆出 4 个表现模块：user-turn/session-header/transcript-stream/composer-dock，满足 DoD 的「3 个表现子模块」分支；状态机与行为零改动）。
  实测：`npm run typecheck` ✅；`npm run lint` ✅；C5 指定 + sidebar/chat 相关测试共 126 项通过；`data/chats` = 0；基线只减不增。偏差：`sidebar-sessions-panel` 664 行、`use-courses-workspace` 700 行、`courses-chapter-list` 628 行，均超出计划建议的单文件行数（计划自身的分组若含 rows 会到 ~850）；已按职责拆分且行为不变。
- **C6**：✅ 2026-12-12。**静态与单测**：`npm run typecheck` ✅；`npm run lint` ✅（`UI tokens OK.`）；`npm test` **6038 项 / 0 失败**（`data/chats` = 0）。注：本机 GPU 被用户常驻 `llama-server` 占用（7.5/8 GiB），夜间 embedding 测试的 CUDA 启动 OOM；以 `CUDA_VISIBLE_DEVICES= npm test` 走 CPU 复跑全绿，属环境资源冲突，非代码失败。**构建**：`npm run build` ✅；`next start :3125` 下 `/` = 200、`/dev/preview` = **404**。**截图矩阵**：6 路由 × {Warm Paper, Warm Charcoal, Catppuccin Mocha} = 18 张 1440×900 写入 `/tmp/dtudy-c6-shots`，无控制台/页面错误；实拍确认 Today 无重复按钮、Step 2 自动打勾、`Milestone overdue` 与过期里程碑一致；Courses 展开侧栏时课程下拉视觉隐藏、单课程里程碑不重复、16 行可见；Graph `Extract files…` 与 `Chains` 扁平一致、无重阴影；Drills/Code/New Session 版式一致。**长对话压测**：`/tmp/lh-perf-data` 注入 300 条消息（150 轮，含 LaTeX/代码块/表格），生产服务器实测首屏 transcript 渲染 ≈1003ms、150 个用户气泡 + 300 个 prose + 150 code + 150 KaTeX 全量渲染、40 次滚轮到底 2866ms、控制台 0 错误；测试后已删除临时数据目录。**Electron**：Wayland 桌面启动 `desktop:dev`，窗口 `Dtudy — Cognitive Learning Workspace`（app id `learnharness`）打开并渲染当前代码，首帧为活动主题（本地 profile 为 Ivory），右上原生控件可见且未压住 header；`.lh-drag`/`.lh-lights-gutter`/`.lh-wco-gutter`/`--lh-zoom` 静态契约仍在位。本机无 `wtype`/`ydotool` 等输入注入工具，标题栏拖拽与 `⌘±/⌘0` 缩放的交互未能自动化，需在桌面端手动核对（如实记录）。

---

### Phase C7：独立复审遗留项闭环（"fix all"）

状态：C1–C6 完成后的一次独立代码复审发现 3 个 Medium、5 个 Low。本阶段只修这些已确认项，不新增视觉语言；所有决策以本文件 §2、§4.2 与既有组件契约（`Sheet`、`PhaseChip`、`danger-*` 令牌）为准。

**必读文件**：`components/ui/sheet.tsx`、4 个 harness 抽屉、`components/harness/today-queue-home.tsx`、`components/phase-divider.tsx`、`components/sidebar-workspace-panels.tsx`、`components/chat.tsx`、`plugins/drawing-pad/tests/browser.mjs`、`scripts/check-ui-tokens.mjs`、`app/globals.css`、`docs/themes.md`。

#### C7.1 抽屉几何（Medium）
1. 抽屉内层 `flex-1 overflow-y-auto px-5 py-4` / `p-5` / `p-4` 包装层删除：`schedule-negotiate-drawer`、`local-projects-drawer`、`maintenance-panel-drawer`、`curriculum-manager-drawer`。`Sheet` 的 body 已负责滚动与内边距；删除后恢复单层内边距，不再出现双倍缩进。
2. `schedule-negotiate-drawer` 补 `width={512}`（迁移前 `max-w-lg`），并把底部 `previewResult` 操作条改为 `Sheet` 的 `footer` prop（不再作为 body 内的重复横条）。
3. `reading-summary-drawer` 已是单层，保持不动；所有 `data-testid` 保留。

#### C7.2 绘图插件浏览器测试字体夹具（Medium）
1. 把已删除的 CMU Serif 测试字体从历史恢复到 `plugins/drawing-pad/tests/fixtures/cmunbx.ttf`，同目录放 `OFL.txt`。该文件只作为插件浏览器测试的字体夹具，不进入应用 `public/`、不进入打包产物。
2. `plugins/drawing-pad/tests/browser.mjs` 的 `/fonts/cmunbx.ttf` 服务路径改为该 fixture 路径；页面 URL 与 `browser-fixture.mjs` 的拦截路径不变。
3. 用 `CHROME_PATH=/usr/bin/chromium node plugins/drawing-pad/tests/browser.mjs` 复跑（若本机无 Chromium，则记录为未执行，不伪造结果）。

#### C7.3 Today 健壮性（Low）
1. `today-queue-home.tsx` 三处 `border-border-subtle-default` 改为合法令牌 `border-border-default`。
2. `dueState()` 对空值/非法日期返回 `{ label: "no due date", overdue: false }`，禁止渲染 `in NaN days`；在 `tests/render-today-queue.test.tsx` 增加空串与非法日期的断言。

#### C7.4 新会话下拉与窄屏阶段指示（Low）
1. `NewSessionControl` 的 `menuOpen` 增加 outside pointerdown 与 Escape 关闭（用 `rootRef` 包住主按钮 + 下拉，保持现有 DOM/testid）。
2. `PhaseStepper` 在 `<md` 复用既有 `PhaseChip`（不是新设计），`md+` 继续显示三段 stepper；`data-testid="phase-stepper"` 保留在外层。

#### C7.5 表面层级按锁定色板复原（Low）
1. `app/globals.css` 语义层：`--surface-subtle: var(--card)`（侧栏/井使用主题 surface），`--surface-elevated` 在浅色主题为 `#ffffff`（高架卡片白），在 `.dark`/`.lh-theme-dark` 为 `color-mix(in oklab, var(--card) 92%, var(--foreground))`（深色比卡面亮一档）。
2. 同步 `docs/themes.md` 对 `surface` 的说明（side rail/well，不再等同卡片）；不改变 12 色 JSON 契约与既有预设值。

#### C7.6 残留样式、守卫与验收口径（Low）
1. `components/chat.tsx` 的 `border-border/60`、`text-muted-foreground/40`、`bg-card/60` 改为 `border-border-subtle` / `text-ink-tertiary` / `bg-surface-subtle`。
2. 审核列出的 `border-destructive/50 bg-destructive/10` 错误条统一改为 `border-danger-border bg-danger-subtle text-danger-fg`（含 `schedule`、`quick-drill`、`local-projects`、`curriculum`、`courses`、`drills`、`code`、`home`、`abort-turn` 与删除对话框）。
3. 全仓移除 `backdrop-blur*`：浮层/弹窗遮罩保留现有不透明度背景，浮岛改用 `bg-surface-elevated` + `border-border-subtle` + 既有阴影令牌。
4. `check-ui-tokens.mjs` 增加两条硬规则：`backdrop-blur` 与 `border-border-(subtle|default)-(subtle|default)` 误拼；不新增白名单、不增加 baseline 计数（删类后只允许 `--update-baseline` 收紧）。
5. 在 C4 验收文字后补一句：守卫的 `surface-alpha` 仍只冻结既有核心表面词表，未做全仓 532 处 alpha 的一次性迁移（超出本次复审范围）；C7 已清理本复审点名的 chat/工作区残留。

#### C7.7 验证与提交
```bash
npm run typecheck && npm run lint
npx tsx --import ./tests/setup/isolated-data.ts --test tests/render-today-queue.test.tsx tests/render-curriculum-maintenance.test.tsx tests/render-drills-reading.test.tsx tests/render-wave6-drawers.test.tsx tests/render-wave6-ui.test.tsx tests/render-phase-divider.test.tsx tests/render-editorial-overhaul.test.tsx
ls data/chats | wc -l
```
预期：typecheck/lint 通过（无新增 baseline）；指定测试全绿；`data/chats` = 0。最终再跑一次 `npm test`（本机按 C6 注记用 `CUDA_VISIBLE_DEVICES=` 规避 GPU 资源冲突）与 `npm run build`。

**Re-plan if**：`Sheet` body 删除包装层后出现测试依赖的 DOM 层级；或清理 `backdrop-blur` 导致浮层对比度不可读——此时停止并只保留已确认安全的文件，不扩大改动。


#### C7 执行日志

- **C7**：✅ 2026-12-12。复审 3 Medium / 5 Low 全部闭环。
  **抽屉几何**：`schedule-negotiate-drawer` 补 `width={512}`，底部操作条改走 `Sheet.footer`；四个抽屉删除 `flex-1 overflow-y-auto px-* py-*` 旧包装层，恢复单层 body 内边距。5 个抽屉测试 30/30 通过。
  **绘图插件字体**：CMU Serif 从其 git 历史恢复到 `plugins/drawing-pad/tests/fixtures/cmunbx.ttf`（附 OFL），`browser.mjs` 改指向测试夹具；`CHROME_PATH=/usr/bin/chromium node plugins/drawing-pad/tests/browser.mjs` **77 组 PASS**。
  **Today**：三处 `border-border-subtle-default` 改回 `border-border-default`；`dueState()` 对空/非法日期返回 `no due date` 且不标记 overdue，新增 2 组单测（7/7 通过）。
  **交互**：`NewSessionControl` 增加 outside pointerdown/Escape 关闭并回归焦点，新增挂载测试；`PhaseStepper` 在 `<md` 复用既有 `PhaseChip`，`md+` 保留三段 stepper，phase-divider 16/16 通过。
  **表面层级**：`--surface-subtle: var(--card)`、浅色 `--surface-elevated: #fff`、深色 `.dark` 为 card 92% + foreground；`docs/themes.md` 同步。Warm Paper / Warm Charcoal 的 Today、Courses、Graph、Drills、Code、New Session 共 12 张 1440×900 截图已核对：卡片白/深色抬升、侧栏为 surface 色调、层级不再反转。
  **残留样式与守卫**：chat 3 处 alpha 全部换语义令牌；审核点名的 danger banner 统一为 `danger-border/subtle/fg`；全仓 `backdrop-blur*` 移除（随之更新 `docs/architecture.md`、`docs/dialog-overlay-contract.md`、`docs/plugin-authoring.md` 与 canonical `src/core/plugin-ui.ts`）；`check-ui-tokens.mjs` 新增 `backdrop-blur` 与 `border-border-*` 误拼两条硬规则；baseline 仅删除/收紧，无任何新增。测试迁移：content-view/plugin-session/md-blocks/delete-node/plugin-chrome/abort-turn/chain-table/session-context；plugin API reference 重新生成并与 fresh generation 一致。
  实测：`npm run typecheck` ✅；`npm run lint` ✅（`UI tokens OK.`）；`CUDA_VISIBLE_DEVICES= npm test` **6042 项 / 6038 通过 / 0 失败 / 4 skipped**；`npm run build` ✅；生产 `:3125` `/` = 200、`/dev/preview` = **404**；`data/chats` = **0**；`git status` clean。环境注记同 C6：本机 GPU 由用户 `llama-server` 占用，普通 `npm test` 的夜间 embedding 会 OOM，使用 CPU 环境变量复跑。
