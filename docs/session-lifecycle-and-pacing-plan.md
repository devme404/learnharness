# Dtudy 会话生命周期、快车道与教学节奏重构执行计划（面向执行 Agent）

状态：已与用户完成全部 5 项设计决策拍板（基线 commit `ceb7b2eb`）。本手册针对当前学习会话存在的**前置两阶段（Probing / Planning）过重、Teaching 节奏过碎、QuestionDock 模态锁死、缺少 Session 结束闭环、以及 Today Queue / Courses / 图谱抽取数据断层**问题，制定 **Phase S1 – S6** 机械式执行手册。

## 执行进度（执行 Agent 维护）

| Phase | 状态 | 备注 |
| :--- | :--- | :--- |
| S1 会话完成态 / 数据闭环 | ✅ 完成 | `completedAt` + `setChatCompleted` + `session-lifecycle.ts` + `/complete` 路由 + `graph-context` slug 对齐 + `chapterId` 直通 + 完成态 plan 收口；`tests/session-lifecycle.test.ts` 覆盖全部门禁项 |
| S2 前置阶段快车道 | ✅ 完成 | `probeSkippedPair` + `POST /api/chats/[id]/skip-probe` + `HANDOFF_TEXT` 即时开讲 + Prober 1–2 轮预算 + Teacher “呈现即开讲”；新用例全绿 |
| S3 教学节奏档位 | ✅ 完成 | `TeachingPace` 全局 `agent.teachingPace` + 单会话 `ChatSettings.teachingPace` + `buildTeachingPaceNote` 动态注入 + Settings→Agent 分段控件 + 提示词三档语义；model-picker 写作保留 pace |
| S4 Dock 解锁与 check 默认展开 | ✅ 完成 | `Skip & reply` / `Skip problem` 幽灵按钮 + `AppearanceSettings.collapseTeachChecks`（默认 false，check 默认展开）+ `ReadingThinkingField` 仅 revealPending 时渲染；`questionNeedsReveal` 未动 |
| S5 全形态会话 UI 闭环 | ✅ 完成 | `FinishSessionDialog` + 顶栏 `Skip to teaching` / pace `Select` / `Finish` / `Reopen` + 完成态横幅 + `PhaseStepper completed` + 侧栏 `Completed · …` 与右键 Finish/Reopen + Plan 视图完成态收口 |
| S6 全量回归验证 | ✅ 完成 | `check-ui-tokens` / `typecheck` / `lint` 0 error；全量单测 6099 例（6095 pass / 4 环境跳过 / 0 fail）；`data/chats` 为空 |
| S6.5 独立审查修复 | ✅ 完成 | 10 项审查发现全部修复：设置双写入方、空图谱 slug、无目标总结、失败证据、插件输入、更新序、完成竞态、后台唤醒、名称回退、热路径性能；全量 6112 例（6108 pass / 4 跳过 / 0 fail） |

### Phase S1 实施记录

- 契约/存储：`ChatRecord.completedAt`、`ChatSummary.completedAt`、`EpistemicSourceKind += "session_complete"`；`ChatStore.setChatCompleted`（不触碰 `updatedAt`，写入后 `emit("chats-changed")`）；`store/epistemic.ts` 的读写白名单同步新增 `session_complete`（否则事件会被静默丢弃）。
- `derivePlanStatuses` / `derivePlanStatusesLh` 第三参数 `{ completed?: boolean }`：完成态把最后 `current` 归入 `visited`，缺省行为字节级不变。
- `epistemic-sync.ts`：`extractEffectiveChatEpistemicRecords(record, tombstones, knownGraphNodes?)`；忽略未传 `knownGraphNodes` 时保持纯函数旧行为；真实同步路径下 `plan_init` 本地 slug 先对齐会话唯一 `graph-context` 目标，其次按 plan 节点 title/名称规范化匹配，无法对齐则跳过写盘。
- `POST /api/chats` 支持 `chapterId`：由 `curriculumStore` + `graphStore` 解析章节节点并写入首条 `graph-context` 消息；`use-courses-workspace.ts` 启动章节学习时传 `chapterId`（`SessionCreation` 类型同步扩展）。
- `src/server/session-lifecycle.ts`：`completeChatSession`（挂起题/练习题静默结算 → Recall Summary 或幂等 `session_complete` → `completedAt` → Teach 尾段抽取）与 `reopenChatSession`；`/api/chats/[id]/complete` 提供 POST/DELETE；`chat-handler.ts` 在 write-ahead 持久化后对 `freshSubmission` 自动清除 `completedAt`。
- 验证：`npm run typecheck`、`npm run lint`（含 UI token 守卫）0 error；`tests/session-lifecycle.test.ts tests/epistemic-sync.test.ts tests/phases.test.ts` 全绿；`data/chats` 为空。

### Phase S2 实施记录

- `core/native-messages.ts`：新增 `probeSkippedPair(topicLabel)`——严格符合 `probeDoneInputSchema`（`strands` minItems 1）的合成 `probe_done` 调用对，附 `PROBE_DONE_ACK_TEXT` 与 `{ ok: true, skippedByLearner: true }`。
- `session-lifecycle.ts`：`skipProbeToTeaching(chatId)`——校验 teach/非运行中/未完成探测；静默答掉挂起探测题；无用户消息时补首条 `newUserMessage(title)`；写入合成对、清 `completedAt`、`emit("record-changed")`、经 wake 管线入队 `probe-handoff`（可注入 `deliverProbeHandoff`，失败只记日志）。幂等：已有 `probe_done` 返回 `{ ok: true, alreadyTeaching: true }`。
- `app/api/chats/[id]/skip-probe/route.ts`：`POST` 映射 200/400/404/409。
- 提示词：`HANDOFF_TEXT` 改为「2–4 句路线 + 同回合开讲」；Prober 新增 **Fast-lane probing budget**（默认 1–2 轮，带图/课程上下文最多 1 问，可立即 `probe_done`）；Teacher `10-planning.md` 的 Presenting 一节改为 **Present and begin immediately**（含 `graph-context` 节点命名对齐约束）；`tools/probe.ts` description 未改动。
- 验证：上述命令 + `tests/probe-done.test.ts tests/prober-stop-after-probe-done.test.ts tests/jobs.test.ts` 122 例全绿；`data/chats` 为空。

### Phase S3 实施记录

- 核心：`TEACHING_PACES` / `TeachingPace` / `isTeachingPace`（`core/settings.ts`）；`AgentSettings.teachingPace`、工厂默认 `"standard"`、`sanitizeAgent` 丢弃非法值；`ChatSettings.teachingPace`；`EffectiveSettings.agent.teachingPace` + `resolveTeachingPace(chat, agent)`。
- 解析器：`parseSettingsBody` / `parseAgentSettingsBody` 严格校验（非三档 → 400 文案 `teachingPace must be "concise", "standard", or "deep"`）；`clampChatLevel` 仅改 `thinkingLevel`，pace 透传不丢。
- 注入：`chat-handler.ts` 导出 `buildTeachingPaceNote(pace)`；Teacher 回合把 note 写入 `dynamicContextNote`（Prober 的 DAG-CAT hint / Practice 的 allocator hint 原样保留）。
- 提示词：`05-method.md` 尊重时间预算与 pace；`20-teaching.md` 步幅服从 pace + 新增 **Session Wrap-Up**；`28-predictions.md` 新增 **Pace — when the full cycle applies**（保留 `predict → teach → check` 字面串，jobs 锁定项仍绿）；`practice/10-doctrine.md` 收尾提示 `Finish`。
- UI：Settings → Agent 的 Tools 分组首行 `Teaching pace`（`data-testid="agent-teaching-pace"`，`SettingsSegmentedControl`），`composeTeachingPace` 整节替换写入，不丢 `tools`/`prompts`/`graphTools` 等；`components/model-picker.tsx` 切模型时合并现有 `settings`（保留 `teachingPace`）。
- 验证：`npm run typecheck`、`npm run lint` 0 error；`tests/teaching-pace.test.ts tests/settings-pure.test.ts tests/settings-body.test.ts tests/settings-resolution.test.ts tests/jobs.test.ts tests/prompt-overrides.test.ts` 176 例全绿；`data/chats` 为空。

### Phase S4 实施记录

- `AppearanceSettings.collapseTeachChecks`（默认 `false`）：工厂/解析器/`resolveSettings`/`resolveAppearance` 全链贯通；Appearance 设置新增 `Toggle`（`data-testid="setting-collapse-teach-checks"`）；`questionNeedsReveal` 未改，默认展开开关在 `components/chat.tsx` 消费侧。
- `components/session/composer-dock.tsx`：`ReadingThinkingField` 仅在 `revealPending` 时渲染（展开态不占垂直空间）。
- `QuestionDock` 新增可选 `onSkip`，操作栏渲染幽灵按钮 `Skip & reply`（`data-testid="question-skip-btn"`，`type="button"`，先 `finishDictation()`）；`PracticeDock` 新增可选 `onSkip`，渲染 `Skip problem`（`data-testid="practice-skip-btn"`）。省略 prop 时旧行为不变。
- `components/chat.tsx`：`skipPendingQuestion` / `skipActiveProblem`（复用 Esc 的静默 `dismissQuestion`/`dismissProblem`，运行中同时 abort，随后聚焦普通 composer）；`DockOverlay` 新增 `onSkipQuestion` / `onSkipProblem` 透传。`Esc → AbortTurnDialog` 防误触链路保留。
- 验证：`node scripts/check-ui-tokens.mjs`、`npm run typecheck`、`npm run lint` 0 error；`tests/question-dock-skip.test.tsx tests/render-cards.test.tsx tests/question-core.test.ts tests/pending-question-form.test.tsx tests/render-settings.test.tsx tests/appearance-chrome.test.ts tests/settings-pure.test.ts tests/settings-resolution.test.ts` 225 例全绿；`data/chats` 为空。

### Phase S5 实施记录

- 新建 `components/session/finish-session-dialog.tsx`：目标概念标签、Sidecar 待晋升提示（`Review candidates in Studio`）、可选 Recall 文本域（`finish-recall-textarea`）与 1–5 把握度（`finish-confidence-1..5`，再点取消）、错误 `role="alert"`（danger 令牌）、`Cancel` + 主按钮 `Finish session`（`finish-session-confirm`，提交中 `Finishing…`）；提交 `POST /api/chats/:id/complete`。
- `PhaseStepper` 新增可选 `completed`：`data-completed="true"`、`aria-label="Session phase: Completed"`、`CheckCircle2Icon` + `Completed`；缺省渲染不变。
- `SessionHeader` 新增全部可选 props：`completedAt` / `canSkipProbe` / `skippingProbe` / `onSkipProbe` / `teachingPace` / `onChangePace` / `canFinish` / `busy` / `onOpenFinish` / `onReopen`；渲染 `skip-probe-btn`、`session-pace-select`（仅 teach、未完成、非 sidecar）、`finish-session-btn` / `reopen-session-btn`。
- `app/chat/[id]/page.tsx` 传 `initialCompletedAt` 与 `initialSettings`；`chat.tsx` 新增完成态/会话设置/全局 pace/finish 弹窗/跳过探测等状态与 `syncFromServer` 同步、`lh:settings-saved` 刷新、发送时乐观清完成态；`handleChangePace` 整对象保留 `model`/`thinkingLevel`；`handleSkipProbe` 后 `syncFromServer` + `attachToRunningTurn`；完成态横幅（`session-completed-banner`）含结算摘要、`Back to Today`、`Reopen`；`completed` 透传 `SessionStudioPanel` / `PlanPopup` / `PlanMarginalia`（调用 `derivePlanStatuses(..., { completed })`）。
- 侧栏：`sessionMeta` 在 busy/compacting 后、pendingQuestion 前返回 `Completed · …`，非紧凑与紧凑行均显示 `CheckCircle2Icon`（`aria-label="Completed session"`）；`SessionContextMenu` 新增可选 `onToggleComplete` 与 `ctx-toggle-complete`（`Reopen session` / `Mark completed`）；`sidebar-sessions-panel.tsx` 实现 `toggleComplete`（POST/DELETE + 乐观 patch + `refresh()`）。
- 验证：`node scripts/check-ui-tokens.mjs`、`npm run typecheck`、`npm run lint` 0 error；`tests/render-session-lifecycle.test.tsx tests/render-phase-divider.test.tsx tests/render-sidebar.test.tsx tests/render-editorial-overhaul.test.tsx tests/chat-dev-render.test.tsx tests/render-layout.test.tsx` 62 例全绿；`data/chats` 为空。

### Phase S6 实施记录

- `node scripts/check-ui-tokens.mjs` 0 error，未调大 `scripts/ui-token-baseline.json`。
- `npm run typecheck`、`npm run lint`（含六边形边界与 token 守卫）0 error。
- `CUDA_VISIBLE_DEVICES= npm test`：6099 例，6095 pass / 4 环境固有跳过（Windows 路径、POSIX 权限、Claude CLI shebang）/ 0 fail。首轮暴露并修复的三处集成问题：
  - `plugin-api-reference`：契约新增字段后提交的 `docs/plugin-api` 需重新生成（`build-plugin-types.mjs` + `build-plugin-api-reference.mjs`），已重新生成 `README.md` / `contracts-chat.md` / `settings.md`。
  - `practice-agents` 对 `05-method.md` 的短语锁定：改写时保留 `nothing to rush` 原串（新句在 pace 说明前），提示词语义与新节奏不冲突。
  - `wave5-agent-dispatch` 的故障隔离：`epistemic-sync` 新增 `readNodesSafe`——图账本读失败降级为“无已知节点”（旧行为），不再让整次 reconciliation 失败。
- `tests/settings.test.ts` 的 `FACTORY_SETTINGS.agent` 精确 deepEqual 断言补齐新工厂默认 `teachingPace: "standard"`（机械性同步，无放宽）。
- 清洁检查：`ls data/chats | wc -l` = 0；`git status` 无 `data/` 改动。

---

## 0. 文档定位与已锁定设计总纲

本文件是写给执行 Agent 的**纯执行手册**：所有数据模型、API 契约、提示词规则、交互形态、默认值、`data-testid`、视觉规范与测试兼容策略均已锁定。执行 Agent **禁止即兴设计、禁止偷工减料、禁止改名字段或删减验收项**。

### 已锁定的六项核心决策（最高准则，不得偏离）

1. **会话结束与可重开闭环（覆盖 Teach / Practice / Sidecar 全部 4 种会话）**：
   - `ChatRecord` 新增可选字段 `completedAt?: string`（ISO 8601 字符串；存在 = 已完成，缺失 = 进行中，旧记录零迁移）。
   - 顶栏提供 `Finish` 按钮，点击弹出 `FinishSessionDialog`（基于 `components/ui/dialog.tsx`）：提供**可选** 30 秒 Recall Summary 文本框与可选 1–5 把握度评分（留空也可直接完成）；Sidecar 会话如存在未 promote 的候选概念则给出提示与跳转入口，也可直接作为记录完成。
   - 确认结束后，服务端原子/顺序完成：静默清理挂起未答题/未结练习题 → 如有填写则跑 Recall Summary 评估，如未填写但会话绑定了真实图谱目标节点则补写幂等 `session_complete` 认知事件（立刻更新 FSRS / 消掉 Today Queue）→ 写入 `completedAt` → 对 Teach 会话异步触发尾段未抽取内容的图谱抽取（无视 4096 token 阈值）。
   - 已完成会话可随时查看、导出，也可点击顶栏或完成态横幅上的 `Reopen` 按钮重新打开；若用户直接在底部输入框发送新消息，服务端也自动清除 `completedAt` 恢复进行中状态。
2. **前两阶段轻量快车道（Probing → Planning）**：
   - 保留三阶段状态机（`probe | plan | teach`）以保持历史记录与现有测试兼容。
   - **Probing 快车道**：提示词限制 Probing 在 1–2 轮内收敛（当会话携带课程/图谱 `graph-context` 或 `[DAG-CAT Probe Hint]` 时最多 1 轮，目标明确且已有前置证据时可直接 `probe_done`）；顶栏在 `probe` 阶段提供一键 `Skip to teaching` 按钮，点击后服务端写入标准合规的合成 `probe_done` 对并立刻触发 Teacher 接管。
   - **Planning 免停顿**：Teacher 调用 `plan_init` 后，用 2–4 句简明呈现路线图并**在同一回合直接开始第一个节点的教学**，不再强制结束回合等用户回复“同意计划”（用户想改路线随时插话即可）。
3. **教学节奏档位（`Concise / Standard / Deep`）**：
   - 新增枚举 `TeachingPace = "concise" | "standard" | "deep"`，工厂默认 `"standard"`。
   - 全局默认存放在 `AgentSettings.teachingPace`（`Settings → Agent` 分段控件可改）；单会话覆盖存放在 `ChatSettings.teachingPace`（Teach 会话顶栏可实时切换，复用 `PUT /api/chats/:id/settings`）。
   - 服务端在 `chat-handler.ts` 将当前解析后的 `[Teaching Pace: ...]` 动态注入 `dynamicContextNote`：
     - `standard`（默认）：按完整概念块（约 1 个 plan node）推进，每块 1 次高区分度 `check`；**不机械每步发 `predict`**，仅在存在明显反直觉认知冲突或关键推导分叉时才用 `predict`。
     - `concise`：高效精讲模式，跳过 `predict`，每节点 1 轮紧凑讲解 + 1 道应用型 `check`，答对立刻推进。
     - `deep`：保留原有逐推理步 `predict → teach → check` 精啃模式。
4. **`QuestionDock` / `PracticeDock` 解锁与 Teach `check` 默认展开**：
   - `QuestionDock` 操作栏增加显式幽灵按钮 `Skip & reply`（`data-testid="question-skip-btn"`）；`PracticeDock` 操作栏增加显式幽灵按钮 `Skip problem`（`data-testid="practice-skip-btn"`）。点击后**直接静默跳过**当前挂起问题/练习题并立即切回并聚焦普通聊天输入框（不再弹 `AbortTurnDialog`；`Esc` 键保持原有二次确认防误触机制）。
   - `AppearanceSettings` 新增可选布尔项 `collapseTeachChecks?: boolean`，**工厂默认 `false`**（Teach 阶段 `check` 默认直接展开，不再强制折叠在 `Check your understanding` 按钮后）；`ReadingThinkingField` 仅在真正处于折叠待展开态（`revealPending === true`）时渲染。
5. **数据闭环修复（Today Queue & Courses 联动）**：
   - 修复 `src/server/epistemic-sync.ts`：Teach 阶段 `quiz`/`explain` 的 `args.nodeId` 若不在全局 `graphStore` 中（即 `plan_init` 临时发明的本地 slug），禁止直接把假 slug 写入全局 `epistemic/events.jsonl`；改为尝试对齐到本会话 `graph-context` 绑定的真实图谱节点，无法对齐时跳过写假节点（交由抽取管线落图）。
   - 修复 `Courses → Study`（`use-courses-workspace.ts` + `app/api/chats/route.ts`）：启动章节学习会话时传 `chapterId`，由服务端从 `curriculumStore` 与 `graphStore` 解析章节关联节点并写入首条 `graph-context` 消息，使 Prober、Teacher、Recall Summary 与 Finish 结算全链路都能识别目标节点。
6. **工程架构、视觉规范与测试铁律**：
   - 严守六边形导入边界（`eslint.config.mjs`）：`components/**` 只能从 `@/src/core` 导入纯逻辑/类型，严禁导入 `src/server` 或 `src/store`；`src/core` 严禁导入 `node:fs` 或 adapter。
   - 严守 Design System v2 视觉规范：
     - Primary CTA 统一使用 `bg-primary text-primary-foreground`，禁止用 `--lh-accent` 作主按钮底色。
     - 严禁引入 `shadow-xs` / `shadow-sm` / `shadow-md`、`bg-card/35`、`border-border/70`、`text-muted-foreground/70` 等透明度拼色，严禁使用非阶梯圆角（只用 `rounded-control` / `rounded-card` / `rounded-overlay`）或任意像素字号 `text-[...]`。
     - 严禁放宽 `scripts/check-ui-tokens.mjs` 或调大 `scripts/ui-token-baseline.json` 中任何文件的计数。
   - 严禁修改 `data/` 下任何文件；测试必须走 `npm test` 或 `node --import ./tests/setup/isolated-data.ts --test ...`；每阶段结束后 `ls data/chats | wc -l` 必须为 `0`。
   - **GPU 避坑**：运行全量单测时使用 `CUDA_VISIBLE_DEVICES= npm test`。

---

## 1. 执行 Agent 铁律（防偷懒 / 防扭曲硬约束）

1. **严格按阶段串行推进**：必须按 `S1 → S2 → S3 → S4 → S5 → S6` 顺序执行，当前阶段门禁全绿并确认 `data/chats` 为空后，才允许进入下一阶段。
2. **禁止破坏既有关键测试锁定项**（以下断言必须保持通过，除非在本手册“测试白名单”中明确列出）：
   - `tests/probe-done.test.ts:93-94` 锁定 `probeDoneTool.description` 必须包含 `/A topic request alone isn't that evidence/` 和 `/Report bounds supported by the evidence/` —— **严禁改动 `src/agent/tools/probe.ts` 中的 tool description**。
   - `tests/jobs.test.ts:1527` 锁定 Teacher 组合后的系统提示词必须包含字面串 `"predict → teach → check"`，且 Prober 不得包含该串 —— **修改 `28-predictions.md` 时必须保留 `"predict → teach → check"` 原串**。
   - `tests/question-core.test.ts:762-778` 锁定 `questionNeedsReveal("quiz", { type: "check" }, "teach") === true` —— **严禁改动 `questionNeedsReveal` 的返回值，默认展开开关放在 `AppearanceSettings.collapseTeachChecks`（默认 `false`）及 `components/chat.tsx` 消费侧**。
   - `tests/render-cards.test.tsx:425-496` 锁定 `<QuestionDock expanded={false} reveal ... />` 仍能渲染 `Check your understanding` 折叠邀请条 —— **保留 `QuestionDock` 的 `reveal` 渲染分支不动**。
   - `tests/phases.test.ts` 锁定 `phaseAt3` / `phaseAt3Lh` 严格按 `probe_done` 和首个带 `nodeId` 的 `quiz/explain` 切换 —— **不改变 `Phase3` 枚举与转换条件**。
3. **禁止偷懒绕过测试**：严禁使用 `test.skip`、删除既有测试、注释断言或放宽 lint 规则。同一阶段门禁若连续失败 **2 次**，立即停止并向用户汇报失败原因，禁止自行魔改设计。
4. **Next.js 规则（`AGENTS.md`）**：本计划改动 `app/chat/[id]/page.tsx` 与新增 `app/api/chats/[id]/*/route.ts`，动手前先查阅 `node_modules/next/dist/docs/` 中对应 App Router Route Handlers 文档确认 `params: Promise<{ id: string }>` 约定。

---

## 2. 分阶段机械执行步骤（Phase S1 – S6）

---

### Phase S1：会话完成态、目标节点闭环与 Epistemic / Courses 数据修复

**目标**：建立会话 `completedAt` 持久化与服务层闭环（`completeChatSession` / `reopenChatSession`），修复 `epistemic-sync.ts` 本地 slug 污染与 Today Queue 脱节，修复 `Courses → Study` 未传 `graphContext` 的问题，并支持 `derivePlanStatuses` 完成态收口。

**先读文件**：
- `src/core/contracts/chat.ts`
- `src/core/contracts/plan.ts`
- `src/core/contracts/epistemic.ts`
- `src/core/ports.ts`（第 70–120 行）
- `src/store/chats.ts`
- `src/server/epistemic-sync.ts`
- `src/server/queue-service.ts`（第 790–995 行）
- `src/server/chat-handler.ts`（第 830–890、1160–1235 行）
- `app/api/chats/route.ts`
- `components/workspace/use-courses-workspace.ts`（第 403–432 行）
- `src/server/index.ts`

**精确改动清单**：

1. **核心契约扩展**：
   - `src/core/contracts/chat.ts`：
     - `ChatRecord` 新增可选字段：
       ```ts
       /** ISO timestamp when the learner explicitly finished this session; absent/undefined while active. */
       completedAt?: string;
       ```
     - `ChatSummary` 新增可选字段：`completedAt?: string;`。
   - `src/core/contracts/epistemic.ts`：
     - `EpistemicSourceKind` 联合类型末尾新增 `| "session_complete"`。
   - `src/core/contracts/plan.ts`：
     - 保持 `PlanNodeStatus = "current" | "visited" | "upcoming"` 不变。
     - 为 `derivePlanStatuses` 与 `derivePlanStatusesLh` 增加第三个可选参数 `options?: { completed?: boolean }`：
       - 当 `options?.completed === true` 且 `current !== null` 时，返回 `{ current: null, visited: new Set([...visited, current]) }`。
       - 当 `options?.completed` 缺省或为 `false` 时，行为与当前字节级一致。

2. **Store 与 Port 扩展**：
   - `src/core/ports.ts`：`ChatStore` 接口新增：
     ```ts
     /** Mark a session completed (ISO timestamp) or reopen it (null). Does NOT bump updatedAt. */
     setChatCompleted(id: string, completedAt: string | null): ChatRecord;
     ```
   - `src/store/chats.ts`：
     - 实现 `setChatCompleted(id: string, completedAt: string | null): ChatRecord`：
       - 读取 `record = getChat(id)`，不存在则 `throw new Error(\`Chat not found: ${id}\`)`。
       - 若 `completedAt` 为非空字符串，设 `record.completedAt = completedAt`；否则 `delete record.completedAt`。
       - **不修改 `record.updatedAt`**（避免标记完成/重开打乱侧栏排序）。
       - 调用 `writeChat(record)`，随后 `emit("chats-changed", {})`，返回 `record`。
     - 在 `listChats()` 中，`...summary` 已自动携带 `completedAt`；同时保持 `pendingQuestion` 在已完成会话时诚实反映记录（因为 `completeChatSession` 会先清理挂起题，详见下条）。
     - 导出 `setChatCompleted` 至 `chatStore` 对象。
   - **检查所有 mock `ChatStore` 的测试文件**：全局搜索 `ChatStore` 实现（如 `tests/` 内手写的 stub），若存在显式标注 `: ChatStore` 的测试 mock，按需补上 `setChatCompleted`（或在类型检查阶段一次性补齐）。

3. **修复 `src/server/epistemic-sync.ts` 本地 `plan_init` slug 污染与目标节点对齐**：
   - 在 `extractEffectiveChatEpistemicRecords` 中增加可选第三参数 `knownGraphNodes?: ReadonlyArray<Pick<GraphNode, "id" | "name">>`（缺省时保持兼容现有纯函数单测！）。
   - 提取会话 `graph-context` 中绑定的目标节点列表 `contextTargets: Array<{ id: string; name: string }>`（解析 `msg.role === "custom" && msg.customType === "graph-context"` 的 `details.propositions`）。
   - 在 `block.name === "quiz" || block.name === "explain"` 分支（第 457–495 行）：
     - 先计算 `resolvedNodeId = resolveTombstoneChain(rawNodeId.trim(), tombstones)`。
     - 仅当调用方传入了 `knownGraphNodes`（且 `knownGraphNodes.length > 0`，即 `syncChatEpistemicEvents` 真实运行时）时执行对齐校验：
       1. 若 `knownNodeIdSet.has(resolvedNodeId)` → 它是真实图谱节点，直接使用 `resolvedNodeId`。
       2. 否则（它是 `plan_init` 临时本地 slug）：
          - 尝试在 `contextTargets` 中找匹配：若 `contextTargets.length === 1`，映射为该唯一目标节点的 `resolveTombstoneChain(contextTargets[0].id, tombstones)`（前提是它在 `knownNodeIdSet` 中）；若 `contextTargets.length > 1`，尝试按 `plan_init` 对应节点 title 或 `rawNodeId` 做不区分大小写的规范化名匹配；
          - 若仍无法映射到任何真实图谱节点，则**跳过写入该假 slug 事件**（`continue`），禁止污染全局 `epistemic/events.jsonl`。
     - 注意 `eventId` 仍保留 `${record.id}:${block.id}:${finalNodeId}` 确保幂等且每次测验都能独立记录。
   - 在 `syncChatEpistemicEvents` 中调用 `extractEffectiveChatEpistemicRecords(record, tombstones, deps.graphStore?.readNodes())`。

4. **修复 `Courses → Study` 未传 `graphContext`**：
   - `app/api/chats/route.ts`：
     - `POST` 请求体新增可选 `chapterId?: unknown`。
     - 当 `picks.length === 0` 且 `typeof body.chapterId === "string" && body.chapterId.trim().length > 0` 时：
       - 从 `stores.curriculumStore.readCurriculum()` 找到对应 `NaturalChapter`；
       - 将 `chapter.nodeIds`（经 tombstone 解析）去重后查 `stores.graphStore.readNodes()`，构造成 `GraphContextPick[]`（`{ id: node.id, name: node.name, statement: node.statement }`）；
       - 若查到的 `picks.length > 0`，复用原有逻辑写入首条 `newGraphContextMessage(picks, chainLines)`。
   - `components/workspace/use-courses-workspace.ts`（第 420–424 行）：
     - `handleStudyChapter` 调用 `starterRef.current.start` 时，把 `{ title: promptTitle, chapterId: chapter.chapterId }` 传给 `POST /api/chats`（同时更新 `components/start-session.ts` 的 `SessionStarter` 参数类型以允许可选 `chapterId?: string`）。

5. **新建 `src/server/session-lifecycle.ts`（并在 `src/server/index.ts` 导出）**：
   - 导出类型与函数：
     - `CompleteChatSessionOptions = { summaryText?: string; confidence?: number; skipExtraction?: boolean; nowIso?: string }`
     - `CompleteChatSessionResult`:
       - `{ ok: true; completedAt: string; settledNodeIds: string[]; extractionStarted: boolean; summaryRecordedEvents: number; summaryEvaluation?: SubmitSectionReadingSummaryEvaluation }`
       - `{ ok: false; status: 404 | 409; code: "not_found" | "turn_in_flight"; error: string }`
     - `completeChatSession(chatId: string, opts?: CompleteChatSessionOptions, deps?: SessionLifecycleDeps)`:
       1. 查找 `record = chatStore.getChat(chatId)`，不存在返回 `{ ok: false, status: 404, code: "not_found", error: "Unknown chat" }`。
       2. 若 `isTurnRunning(chatId)` 返回 `{ ok: false, status: 409, code: "turn_in_flight", error: "Wait for the current response to finish before completing this session." }`。
       3. **静默清理挂起项**（防止已完成会话在侧栏一直卡 `Waiting for input` / `Problem waiting`）：
          - 若 `danglingQuestionOf(record.messages)` 存在：循环/逐个为未答原生问题追加 `newAnswerResult(pending.toolCallId, pending.tool, dismissedAnswer(toolQuestionKind(pending.tool), questionText))`（复用 `src/core/native-messages.ts` 已有工具函数）。
          - 若 `activeProblemOf(record.messages)` 存在（且非 plugin problem）：追加 `...concludedByDismissalPair(problem.toolCallId)`。
          - 若有追加消息，调用 `chatStore.saveMessages(chatId, nextMessages)` 并重新读取最新 `record`。
       4. **解析本会话绑定的真实图谱目标节点 `targetNodeIds`**：
          - 从 `record.messages` 的 `graph-context` custom message 提取 `propositions[].id`，经 `resolveTombstoneChain` 解析，并用 `graphStore.readNodes()` 过滤出真实存在的图谱节点去重列表。
       5. **结算认知账本（Today Queue 闭环）**：
          - 分支 A（用户填写了非空 `opts?.summaryText?.trim()`）：
            - 若 `targetNodeIds.length > 0`（或无目标节点但用户写了总结）：调用 `submitSectionReadingSummary({ chatId, nodeIds: targetNodeIds, summaryText: opts.summaryText.trim(), confidence: opts.confidence, nowIso })`（注意：仅当 `targetNodeIds.length > 0` 时才传 `nodeIds`，避免 `submitSectionReadingSummary` 报错）。
          - 分支 B（用户未填写 `summaryText`，直接点 Finish）：
            - 判断会话是否有实质学习交互：`hasSubstantiveProgress = record.messages.some(m => m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted")`（对 Practice 要求至少有 1 条非 `dismissed` 的 `conclude` 或 ≥1 条 `assistant` 回复）。
            - 若 `targetNodeIds.length > 0 && hasSubstantiveProgress && epistemicStore`：
              - 读取已有事件（或用 `syncChatEpistemicEvents` 先同步本会话），对每个尚未在本次会话或当日记为 `demonstrated` 的 `nodeId`，构造幂等事件：
                ```ts
                {
                  eventId: `session_complete:${chatId}:${nodeId}`,
                  timestamp: completedAt,
                  sourceKind: "session_complete",
                  nodeId,
                  status: "demonstrated",
                  tierEvaluated: 1,
                  directAttempt: true,
                  hintRung: 0,
                  ...(typeof opts?.confidence === "number" ? { confidence: opts.confidence } : {}),
                }
                ```
              - 在 `withLedgerWriteLock` 内 `epistemicStore.appendEvents(freshEvents)`，并通过 `applyIncrementalEvent` + `derivedIndex.upsertNodeStateDelta` 增量更新缓存，随后 `emit("epistemic-changed", { chatId, nodeIds: settledNodeIds })` 与 `emit("queue-changed", {})`。
       6. **标记完成态**：调用 `chatStore.setChatCompleted(chatId, completedAt)` 并 `emit("record-changed", { chatId })`。
       7. **尾段图谱抽取（Teach 会话专属）**：
          - 若 `(!record.kind || record.kind === "teach") && !opts?.skipExtraction && process.env.NODE_ENV !== "test" && extractionEnabled(effectiveSettings().graph)`：
            - 调用 `extraction.startExtraction(chatId)`；若返回 `status === "started"`，挂载 `void started.done.catch(...)` 并设 `extractionStarted = true`；其余状态（`nothing_uncovered`、`already_running`、模型未配置/缺 key 抛错）全部静默吞掉并设 `extractionStarted = false`，**绝不影响结束会话的成功返回**。
       8. 返回 `{ ok: true, completedAt, settledNodeIds, extractionStarted, summaryRecordedEvents, summaryEvaluation }`。
     - `reopenChatSession(chatId: string)`:
       - 若 `!chatStore.getChat(chatId)` 返回 404；调用 `chatStore.setChatCompleted(chatId, null)`，`emit("record-changed", { chatId })`，返回 `{ ok: true }`。

6. **新增完成/重开 API 路由 + 发送消息自动 Reopen**：
   - 新建 `app/api/chats/[id]/complete/route.ts`：
     - `POST`：解析可选 `{ summaryText?: string; confidence?: number; skipExtraction?: boolean }`（校验 `summaryText` 存在时须为字符串、`confidence` 存在时须为 `[0, 1]` 有限数字），调用 `completeChatSession(id, parsed)`，返回 200 / 400 / 404 / 409。
     - `DELETE`：调用 `reopenChatSession(id)`，返回 200 / 404。
   - `src/server/chat-handler.ts`：
     - 在 `handleChatInput` 中，在 write-ahead `stores.chatStore.saveMessages(chatId, merged)` 之后，若 `freshSubmission && record.completedAt`，调用 `stores.chatStore.setChatCompleted(chatId, null)`（用户直接在已完成会话发新消息时自动重开）。

**Phase S1 门禁**：
- 新增单测 `tests/session-lifecycle.test.ts`：覆盖 `completeChatSession`（有/无 Recall Summary、挂起题自动清理、Today Queue `new_encode` 节点完成即消账、幂等重复调用、运行中 409 拒绝）、`reopenChatSession`、发消息自动 Reopen、`epistemic-sync` 本地 `plan_init` slug 不污染全局 ledger 且正确对齐唯一 `graph-context` 节点、`POST /api/chats` 传 `chapterId` 自动注入 `graph-context`、`derivePlanStatuses(..., { completed: true })` 把最后 `current` 归入 `visited`。
- 执行：`npm run typecheck && npm run lint && node --import ./tests/setup/isolated-data.ts --test tests/session-lifecycle.test.ts tests/epistemic-sync.test.ts tests/phases.test.ts && test "$(ls data/chats | wc -l)" -eq 0`。

---

### Phase S2：前两阶段轻量快车道（Probing 一键跳过 + Planning 呈现即开讲）

**目标**：让教学会话不再被 2 个前置阶段反复卡停——提供 `POST /api/chats/[id]/skip-probe` 一键跳过探测直达 Teacher，并收紧 Prober 轮次预算、取消 Planning 的强制确认停顿。

**先读文件**：
- `src/core/contracts/probe.ts`
- `src/core/contracts/chat.ts`（第 218–238 行）
- `src/core/native-messages.ts`（第 410–460 行）
- `src/agent/tools/probe.ts`（**只读确认，禁止修改其 description**）
- `src/agent/prompts/prober/10-probe-doctrine.md`
- `src/agent/prompts/teacher/10-planning.md`
- `src/server/jobs.ts`（确认 `deliverJobResult` 导出与调用签名）
- `tests/probe-done.test.ts`、`tests/prober-stop-after-probe-done.test.ts`

**精确改动清单**：

1. **纯核心合成 `probe_done` 构造器（`src/core/native-messages.ts`）**：
   - 在 `concludedByDismissalPair` 旁新增导出函数 `probeSkippedPair(topicLabel: string): [LhMessage & AssistantMessage, LhMessage & ToolResultMessage]`：
     - 严格满足 `probeDoneInputSchema`（注意 `strands` 必须 `minItems: 1`！）：
       ```ts
       export function probeSkippedPair(
         topicLabel: string,
       ): [LhMessage & AssistantMessage, LhMessage & ToolResultMessage] {
         const callId = `call_skip_probe_${crypto.randomUUID().slice(0, 8)}`;
         const now = Date.now();
         const strand = topicLabel.trim() || "Session target";
         const syntheticStamps = {
           api: "faux",
           provider: "synthetic",
           model: "synthetic-probe-skip",
           usage: {
             input: 0,
             output: 0,
             cacheRead: 0,
             cacheWrite: 0,
             totalTokens: 0,
             cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
           },
           stopReason: "toolUse",
         } as const;
         return [
           {
             id: newMessageId(),
             role: "assistant",
             content: [
               {
                 type: "toolCall",
                 id: callId,
                 name: "probe_done",
                 arguments: {
                   assessment: {
                     strands: [
                       {
                         strand,
                         assessment:
                           "Probing skipped by the learner — start directly from a concise plan and calibrate during teaching.",
                       },
                     ],
                     summary:
                       "Learner skipped probing to move directly into planning and teaching.",
                   },
                 },
               },
             ],
             timestamp: now,
             ...syntheticStamps,
           },
           {
             id: newMessageId(),
             role: "toolResult",
             toolCallId: callId,
             toolName: "probe_done",
             content: [{ type: "text", text: PROBE_DONE_ACK_TEXT }],
             details: { ok: true, skippedByLearner: true },
             isError: false,
             timestamp: now,
           },
         ];
       }
       ```
     - 从 `src/core/contracts/probe.ts` 导入 `PROBE_DONE_ACK_TEXT`（纯常量，无循环依赖）。
     - 通过 `src/core/index.ts` 自动随 `export * from "./native-messages.ts"` 导出。

2. **后端一键跳过 Probing 服务与路由**：
   - `src/server/session-lifecycle.ts` 新增导出函数 `skipProbeToTeaching(chatId: string)`：
     1. 校验 `record = chatStore.getChat(chatId)`（不存在 404）；校验 `(!record.kind || record.kind === "teach")`（非 teach 返回 400）；校验 `!isTurnRunning(chatId)`（运行中返回 409）；若 `hasProbeDone(record.messages)` 已为 `true`，幂等返回 `{ ok: true, alreadyTeaching: true }`。
     2. 若存在挂起的未答原生问题（`danglingQuestionOf`），先静默追加对应 `dismissedAnswer` `toolResult`（确保工具调用配对合法）。
     3. 若会话 `messages` 中尚无任何用户消息，先追加一条 `newUserMessage(record.title || "Start teaching")`（确保 provider 历史以 user 消息起手）。
     4. 追加 `...probeSkippedPair(record.title)`，持久化 `chatStore.saveMessages(chatId, nextMessages)`；若 `record.completedAt` 存在则一并清除。
     5. `emit("record-changed", { chatId })`。
     6. 调用 `deliverJobResult(buildProbeHandoffSteer(chatId))`（放在 `try/catch` 中，日志兜底，与 `tools/probe.ts` 一致），触发 Teacher 立即自动生成计划并开讲第一步。
     7. 返回 `{ ok: true, alreadyTeaching: false }`。
   - 新建 `app/api/chats/[id]/skip-probe/route.ts`：暴露 `POST`，调用 `skipProbeToTeaching(id)`，按结果返回 200 / 400 / 404 / 409。

3. **升级 Handoff 文本与 Prober / Teacher Planning 提示词**：
   - `src/core/contracts/chat.ts`（第 232–237 行）更新 `HANDOFF_TEXT`：
     ```ts
     export const HANDOFF_TEXT =
       "Next: plan a tight, minimal teaching arc from my current understanding to the goal understanding, " +
       "call plan_init to draw the dependency map, briefly explain the route in 2–4 sentences, and immediately begin teaching the first concept in the same turn. " +
       "Do not stop merely to wait for plan approval unless the goal itself is genuinely ambiguous — I will tell you if I want to adjust the route.";
     ```
   - `src/agent/prompts/prober/10-probe-doctrine.md`：
     - 在 `## Hand off when the teacher has enough to plan` 前新增 `## Fast-lane probing budget` 小节：
       - 默认探测严格控制在 **1–2 轮**问答内完成并调用 `probe_done`，禁止把探测拖成长问答。
       - 当会话已携带课程/图谱上下文（`graph-context` 或 `[DAG-CAT Probe Hint]`）或学习者已经给出了具体学习目标时，**最多只问 1 个高信息量定位问题**；如果已有足够前置证据（或学习者明确表示“直接讲 / 跳过探测”），立刻调用 `probe_done` 进入教学。
     - **严禁改动 `src/agent/tools/probe.ts` 的 tool description**。
   - `src/agent/prompts/teacher/10-planning.md`：
     - 将第 35–44 行 `## Presenting the plan — always, before any teaching` 更新为 **Present and begin immediately**：
       - 调完 `plan_init` 后，用 2–4 句简明交代路线与切入点（不重复画图或列长纲），然后**在同一回合直接开始第一个节点的教学**，发出首个带 `nodeId` 的教学推进与检验（不要再硬停下来等用户说“同意”）。
       - 只有当学习者目标本身存在严重歧义、无法确定要教什么方向时，才在呈现计划后暂停确认。
       - 新增一条约束：当会话 `graph-context` 已给出课程目标节点时，确保计划图围绕这些核心概念展开，并在节点命名上与之一致。

**Phase S2 门禁**：
- 在 `tests/session-lifecycle.test.ts` 新增用例：验证 `probeSkippedPair` 通过 `probeDoneInputSchema` 校验、`skipProbeToTeaching` 在挂起 probe 问题时能安全清理并切换到 `phaseAt3Lh === "plan"` 且入队 `probe-handoff` steer、重复调用幂等、运行中 409、非 teach 会话 400。
- 执行：`npm run typecheck && npm run lint && node --import ./tests/setup/isolated-data.ts --test tests/session-lifecycle.test.ts tests/probe-done.test.ts tests/prober-stop-after-probe-done.test.ts tests/phases.test.ts tests/jobs.test.ts && test "$(ls data/chats | wc -l)" -eq 0`。

---

### Phase S3：教学节奏档位（`Concise / Standard / Deep`，全局设置 + 会话内切换）

**目标**：建立三档教学节奏模型，解决“一个微知识点 2 轮提问”的效率瓶颈，并将设置面板、单会话配置与 Teacher 动态提示词完整打通。

**先读文件**：
- `src/core/contracts/chat.ts`（`ChatSettings`）
- `src/core/settings.ts`（`AgentSettings`、`FACTORY_SETTINGS`、`sanitizeAgent`）
- `src/core/settings-resolution.ts`
- `src/server/settings-body.ts`（`parseSettingsBody`、`parseAgentSettingsBody`）
- `src/server/chat-handler.ts`（第 990–1015 行）
- `src/agent/prompts/teacher/05-method.md`、`20-teaching.md`、`28-predictions.md`
- `components/settings/agent-section.tsx`

**精确改动清单**：

1. **纯核心类型与校验（`src/core/settings.ts`、`src/core/contracts/chat.ts`、`src/core/settings-resolution.ts`）**：
   - 在 `src/core/settings.ts` 定义并导出：
     ```ts
     export const TEACHING_PACES = ["concise", "standard", "deep"] as const;
     export type TeachingPace = (typeof TEACHING_PACES)[number];
     export function isTeachingPace(value: unknown): value is TeachingPace {
       return typeof value === "string" && (TEACHING_PACES as readonly string[]).includes(value);
     }
     ```
   - `AgentSettings` 新增可选字段 `teachingPace?: TeachingPace;`。
   - `FactorySettings["agent"]` 改为 `Required<Pick<AgentSettings, "workerRequestConcurrency" | "teachingPace">>`，`FACTORY_SETTINGS.agent` 新增 `teachingPace: "standard"`。
   - `sanitizeAgent`：若 `isTeachingPace(raw.teachingPace)` 则保留 `out.teachingPace = raw.teachingPace`（非法值静默丢弃，回退 `"standard"`）。
   - `ChatSettings`（`src/core/contracts/chat.ts`）新增可选字段 `teachingPace?: TeachingPace;`。
   - `EffectiveSettings["agent"]`（`src/core/settings-resolution.ts`）新增 `teachingPace: TeachingPace;`，在 `resolveSettings` 中解析为 `agent.teachingPace ?? FACTORY_SETTINGS.agent.teachingPace`；并新增纯辅助函数：
     ```ts
     export function resolveTeachingPace(
       chat: Pick<ChatSettings, "teachingPace"> | undefined,
       agent: Pick<EffectiveSettings["agent"], "teachingPace">,
     ): TeachingPace {
       return chat?.teachingPace ?? agent.teachingPace;
     }
     ```

2. **Settings PUT 解析器（`src/server/settings-body.ts`）**：
   - `parseSettingsBody`（单会话 `PUT /api/chats/:id/settings`）：
     - 若 `raw.teachingPace !== undefined`：非 `isTeachingPace` 返回 `{ ok: false, error: 'teachingPace must be "concise", "standard", or "deep"' }`；合法则赋值 `settings.teachingPace = raw.teachingPace`。
     - **检查 `app/api/chats/[id]/settings/route.ts` 与 `clampChatLevel`**：确认 `clampChatLevel` 透传 `teachingPace` 不丢字段！
   - `parseAgentSettingsBody`（全局 `PUT /api/settings/agent`）：
     - 若 `raw.teachingPace !== undefined`：非 `isTeachingPace` 返回 400 同上错误信息；合法则赋值 `settings.teachingPace = raw.teachingPace`。

3. **动态节奏注入与 Teacher 提示词更新**：
   - 在 `src/server/chat-handler.ts` 新增纯构造 helper `buildTeachingPaceNote(pace: TeachingPace): string`：
     - `concise`:
       ```
       [Teaching Pace: concise]
       Optimize for high signal per minute. Cover one full plan node (core intuition, key formula/mechanism, and applicability regime) in a single tight, clear explanation. Skip `type: "predict"` questions. End each node with ONE sharp applied `type: "check"` question; once answered correctly, advance directly to the next node without extra filler.
       ```
     - `standard`:
       ```
       [Teaching Pace: standard]
       Teach in coherent concept chunks (roughly one plan node or one self-contained mechanism per turn) rather than micro-stepping every sentence. End each chunk with ONE diagnostic `type: "check"` question. Do NOT fire `type: "predict"` routinely on every step — reserve `type: "predict"` only for genuinely counter-intuitive twists or critical branching derivations where guessing exposes a live misconception.
       ```
     - `deep`:
       ```
       [Teaching Pace: deep]
       Use the full fine-grained `predict → teach → check` cycle one reasoning step at a time, verifying every foundation and derivation step individually until it lands as self-evident.
       ```
   - 在 `handleChatInput`（第 997–1004 行）：
     - 当 `isTeachSession` 时，计算 `const pace = resolveTeachingPace(record.settings, effective.agent);` 并构建 `paceNote = buildTeachingPaceNote(pace)`。
     - 当 `!teaching`（Prober）时保持原有 `probeHint`；当 `teaching`（Teacher）时将 `paceNote` 写入 `agentOpts.dynamicContextNote`（若未来有其它动态 note 则用 `\n\n` 拼接）。
   - 更新 Teacher 提示词文件：
     - `src/agent/prompts/teacher/05-method.md` 第 7 行：将 *"Sessions run as long as the understanding needs, plans grow as elaborate as the subject requires; there is no schedule to keep and nothing to rush."* 改为尊重当前 `[Teaching Pace]` 与学习者的时间预算：追求真正理解而不牺牲效率，根据 `[Teaching Pace]`（`concise` / `standard` / `deep`）调整步幅。
     - `src/agent/prompts/teacher/20-teaching.md`：
       - 明确单步粒度服从 `[Teaching Pace]`（`standard` 按概念块推进，`concise` 按完整节点精讲，`deep` 逐推理步推进）。
       - 在文件末尾新增 **Session Wrap-Up** 小节：当计划图最后一个节点检验通过且目标理解已建立时，**不要再硬发多余的 `quiz`**，直接给出 3–5 句结构化收束总结，并提示学习者可以点击顶栏 `Finish` 结束本节或继续追问。
     - `src/agent/prompts/teacher/28-predictions.md`：
       - **必须保留 `"predict → teach → check"` 字面串**（`tests/jobs.test.ts:1527` 锁定！），但改写语义：明确完整 `predict → teach → check` 循环仅用于 `deep` 档位或强反直觉节点；`standard` 默认以概念块 `teach → check` 为主，按需使用 `predict`；`concise` 跳过 `predict`。
     - `src/agent/prompts/practice/10-doctrine.md`：在 `## IX. The arc` 末尾补一句：完成复测收尾后，在文本中简明总结本次巩固情况，提示学习者可点击顶栏 `Finish` 结束本节。

4. **Settings → Agent UI 控件（`components/settings/agent-section.tsx`）**：
   - 在 `AgentSection`（如 Tools/Session 行为分组顶部）新增一行 `SettingsRow`：
     - `label="Teaching pace"`、`testid="agent-teaching-pace"`、`hint="Controls explanation chunk size and how often predictions & checks pause the lesson."`
     - 使用 `SettingsSegmentedControl` 渲染三选项：`Concise`（`"concise"`）、`Standard`（`"standard"`）、`Deep`（`"deep"`）。
     - 切换时按 `PUT /api/settings/agent` 的 replace-whole 契约携带完整 `agent` section 写盘，严禁丢掉 `tools` / `prompts` / `search` / `graphTools` / `fileAccess` / `models` / `workerRequestConcurrency`！

**Phase S3 门禁**：
- 在 `tests/settings-pure.test.ts`、`tests/settings-body.test.ts`、`tests/settings-resolution.test.ts`（或新建 `tests/teaching-pace.test.ts`）验证：`FACTORY_SETTINGS.agent.teachingPace === "standard"`、`sanitizeAgent` 丢弃非法值、`parseAgentSettingsBody` / `parseSettingsBody` 拒绝非法值并返回 400、`resolveTeachingPace` 单会话覆盖优先于全局默认、`PUT /api/chats/:id/settings` 保留 `teachingPace` 且不丢失 `model`/`thinkingLevel`。
- 执行：`npm run typecheck && npm run lint && node --import ./tests/setup/isolated-data.ts --test tests/teaching-pace.test.ts tests/settings-pure.test.ts tests/settings-body.test.ts tests/settings-resolution.test.ts tests/jobs.test.ts tests/prompt-overrides.test.ts && test "$(ls data/chats | wc -l)" -eq 0`。

---

### Phase S4：`QuestionDock` / `PracticeDock` 解锁与 Teach `check` 默认展开

**目标**：彻底消除“必须按 `Esc` 弹窗才能打字”以及“每道教学 check 都多点一次折叠按钮 + 多看一个思考框”的操作摩擦。

**先读文件**：
- `src/core/settings.ts`（`AppearanceSettings`、`FACTORY_SETTINGS.appearance`、`sanitizeAppearance`）
- `src/core/settings-resolution.ts`（`resolveSettings` appearance 块）
- `src/server/settings-body.ts`（`parseAppearanceSettingsBody`）
- `components/settings/appearance-section.tsx`
- `components/question-dock.tsx`（第 174–250、1180–1212 行）
- `components/practice-dock.tsx`（第 36–70、150–218 行）
- `components/session/composer-dock.tsx`（第 206–340、745–880 行）
- `components/chat.tsx`（第 518–565、790–815、2225–2350 行）

**精确改动清单**：

1. **Teach `check` 默认展开开关（`AppearanceSettings.collapseTeachChecks`，默认 `false`）**：
   - `src/core/settings.ts`：
     - `AppearanceSettings` 新增可选 `collapseTeachChecks?: boolean;`。
     - `FactorySettings["appearance"]` 新增 `collapseTeachChecks: boolean;`；`FACTORY_SETTINGS.appearance` 设 `collapseTeachChecks: false`。
     - `sanitizeAppearance` 透传布尔值 `raw.collapseTeachChecks`。
   - `src/core/settings-resolution.ts`：`resolveSettings` 的 `appearance` 增加 `collapseTeachChecks: appearance.collapseTeachChecks ?? factoryAppearance.collapseTeachChecks`。
   - `src/server/settings-body.ts`：`parseAppearanceSettingsBody` 校验 `raw.collapseTeachChecks`（非 boolean 返回 400）。
   - `components/settings/appearance-section.tsx`：在合适分组新增 `Toggle` 行 `Collapse teaching checks behind reveal button`（`testid="setting-collapse-teach-checks"`），默认关闭。
   - **保留 `src/core/question-core.ts` 中 `questionNeedsReveal` 实现不变**（保活 `tests/question-core.test.ts:762-778`）。
   - `components/chat.tsx`（第 800 行）：
     - 从 `useAppearance()` 读取 `appearance.collapseTeachChecks`（默认 `false`）。
     - 改为：
       ```ts
       const requiresReveal =
         appearance.collapseTeachChecks &&
         (pendingPlugin
           ? pendingPlugin.variant === "teach" && pendingPlugin.input.type === "check"
           : pending !== null && questionNeedsReveal(pending.tool, pending.input, phaseAt3(messages)));
       ```
   - `components/session/composer-dock.tsx`（第 758 行）：
     - 将 `ReadingThinkingField` 的渲染条件从 `(pending || pluginQuestion) && requiresReveal` 改为 `(pending || pluginQuestion) && revealPending`（只有真正处于折叠待展开态时才渲染，展开态不占垂直空间）。

2. **`QuestionDock` 与 `PracticeDock` 新增一键 `Skip & reply` / `Skip problem`**：
   - `components/question-dock.tsx`：
     - `QuestionDockProps` 新增可选 `onSkip?: () => void;`。
     - 在第 1196–1207 行操作栏（`Submit answer` 左侧）：当 `onSkip` 传入时渲染：
       ```tsx
       {onSkip && (
         <Button
           type="button"
           variant="ghost"
           size="sm"
           data-testid="question-skip-btn"
           disabled={compactionRunning || preparing}
           onClick={() => {
             void finishDictation().then(() => onSkip());
           }}
           className="h-9 rounded-control px-2.5 font-ui text-xs text-ink-secondary hover:text-ink-primary"
         >
           Skip &amp; reply
         </Button>
       )}
       ```
     - 注意：使用 `type="button"`，不得触发表单 submit；使用 Design System v2 令牌（零 alpha、零 `shadow-xs`）。
   - `components/practice-dock.tsx`：
     - `PracticeDockProps` 新增可选 `onSkip?: () => void;`。
     - 在底部操作栏（Send 按钮左侧）当 `onSkip` 传入时渲染 `Skip problem`（`variant="ghost"`, `size="sm"`, `data-testid="practice-skip-btn"`，点击调用 `void finishDictation().then(() => onSkip())`）。
   - `components/session/composer-dock.tsx`：
     - `DockOverlay` 新增可选 props `onSkipQuestion?: () => void` 与 `onSkipProblem?: () => void`，分别透传给 `QuestionDock` 的 `onSkip` 与 `PracticeDock` 的 `onSkip`。
   - `components/chat.tsx`：
     - 新增 `skipPendingQuestion` 回调：
       - 若存在 `pendingRef.current`：静默调用 `dismissQuestion`（带 `readingThinking` 若非空，逻辑复用 `confirmAbort` 的第 536–549 行），若 `busyRef.current` 则同时 `abortInFlightTurn()`，随后在 `requestAnimationFrame` 中尝试 `composerInputRef.current?.focus()` 让用户立刻开打！
     - 新增 `skipActiveProblem` 回调：
       - 若存在 `activeProblemRef.current`：调用 `dismissProblem(problem.toolCallId)`，若 `busyRef.current` 则同时 `abortInFlightTurn()`，随后聚焦 `composerInputRef.current`。
     - 传给 `DockOverlay`：`onSkipQuestion={skipPendingQuestion}`、`onSkipProblem={skipActiveProblem}`。
     - 保留 `Esc` → `AbortTurnDialog` 确认链路不变（满足键盘防误触测试）。

**Phase S4 门禁**：
- 新增/补充单测（如 `tests/question-dock-skip.test.tsx`）：验证 `QuestionDock` 渲染 `question-skip-btn` 并点击触发 `onSkip` 而不触发 `onSubmit`、`PracticeDock` 渲染 `practice-skip-btn`、`FACTORY_SETTINGS.appearance.collapseTeachChecks === false`、以及 `tests/render-cards.test.tsx` 与 `tests/question-core.test.ts` 全绿。
- 执行：`node scripts/check-ui-tokens.mjs && npm run typecheck && npm run lint && node --import ./tests/setup/isolated-data.ts --test tests/question-dock-skip.test.tsx tests/render-cards.test.tsx tests/question-core.test.ts tests/pending-question-form.test.tsx && test "$(ls data/chats | wc -l)" -eq 0`。

---

### Phase S5：全形态会话 UI 闭环（顶栏、Finish 弹窗、完成态横幅、侧栏、Plan 同步）

**目标**：把 S1–S3 的后端能力在前端闭环，让用户在会话顶栏一键 `Skip to teaching`、一键切换节奏档位、一键 `Finish`（含可选 30 秒 Recall Summary）、完成后清晰看到状态与 `Reopen` / `Back to Today`，并在侧栏与 Plan 视图中准确反映完成态。

**先读文件**：
- `app/chat/[id]/page.tsx`
- `components/chat.tsx`（第 265–390、650–705、1825–1875、2195–2225、2305–2350 行）
- `components/session/session-header.tsx`
- `components/phase-divider.tsx`
- `components/sidebar-session-rows.tsx`
- `components/sidebar-session-menus.tsx`
- `components/sidebar-sessions-panel.tsx`（第 390–425、550–662 行）
- `components/workspace/session-studio-panel.tsx`
- `components/plan-block.tsx`（第 585–630 行）、`components/plan-window.tsx`
- `components/ui/dialog.tsx`、`components/ui/select.tsx`、`components/ui/textarea.tsx`、`components/ui/button.tsx`

**精确改动清单**：

1. **新建 `components/session/finish-session-dialog.tsx`**：
   - 使用 `Dialog`（`components/ui/dialog.tsx`）、`Textarea`（`components/ui/textarea.tsx`）、`Button`（`components/ui/button.tsx`），**严禁手写裸 `<textarea>` 或 alpha 拼色 / `shadow-xs`**。
   - Props：
     ```ts
     export interface FinishSessionDialogProps {
       open: boolean;
       onClose: () => void;
       chatId: string;
       kind: "teach" | "practice" | "code_defense" | "free_explore";
       targetNodes: ReadonlyArray<{ id: string; name: string }>;
       sidecarCandidateCount: number;
       onOpenPromote?: () => void;
       onCompleted: (result: {
         completedAt: string;
         settledNodeIds: string[];
         extractionStarted: boolean;
       }) => void;
     }
     ```
   - 弹窗内容：
     - 标题：`Finish session`，描述：`Save your progress, update Today Queue, and wrap up this session. You can reopen it anytime.`
     - 目标节点区（仅 `targetNodes.length > 0` 时显示）：展示目标概念名称标签（`rounded-control border border-border-subtle bg-surface-subtle px-2 py-0.5 font-ui text-xs text-ink-secondary`），说明完成后将同步到学习进度与 Today Queue。
     - Sidecar 提示（仅 `(kind === "code_defense" || kind === "free_explore") && sidecarCandidateCount > 0`）：提示有待确认晋升的候选概念，提供 `Review candidates in Studio` 快捷按钮（调用 `onClose()` + `onOpenPromote?.()`），也可直接完成。
     - 可选 30 秒 Recall Summary（`kind === "teach" || kind === "practice"`）：
       - `label`: `Quick recall summary (optional)`
       - `Textarea`（`data-testid="finish-recall-textarea"`，`placeholder="In 2–3 sentences, summarize the key idea and when it applies (or leave blank to finish immediately)…"`）
       - 可选把握度 1–5 按钮行（`data-testid="finish-confidence-1"` .. `5`，再次点击取消选中）。
     - 错误提示（`role="alert"`，使用 `border-danger-border bg-danger-subtle text-danger-fg`）。
     - `footer`：`Cancel`（`variant="outline"`）+ `Finish session`（`data-testid="finish-session-confirm"`，默认 `variant="default"` 即 `bg-primary text-primary-foreground`，提交中 disabled 并显示 `Finishing…`）。
   - 提交逻辑：`POST /api/chats/${encodeURIComponent(chatId)}/complete`，body 为 `{ ...(summaryText.trim() ? { summaryText: summaryText.trim() } : {}), ...(confidenceLevel !== null ? { confidence: (confidenceLevel - 1) / 4 } : {}) }`；成功后回调 `onCompleted` 并关闭弹窗。

2. **PhaseStepper 完成态呈现（`components/phase-divider.tsx`）**：
   - `PhaseStepper` 新增可选 prop `completed?: boolean`：
     - 当 `completed` 为 `true` 时，在 `data-testid="phase-stepper"` 上增加 `data-completed="true"`，`aria-label="Session phase: Completed"`，并展示克制的 `Completed` 状态（使用 `CheckCircle2Icon` + `text-ink-primary font-medium`；非完成态保持原有 `Probing — Planning — Teaching` 渲染，零破坏既有测试）。

3. **顶栏集成（`components/session/session-header.tsx`）**：
   - 新增可选 props（全部可选，确保任何直接渲染 `SessionHeader` 的既有测试零破坏！）：
     - `completedAt?: string | null`
     - `canSkipProbe?: boolean`（Teach 会话、`phase === "probe"`、`!completedAt`）
     - `skippingProbe?: boolean`
     - `onSkipProbe?: () => void`
     - `teachingPace?: TeachingPace`
     - `onChangePace?: (pace: TeachingPace) => void`
     - `canFinish?: boolean`（`messages.length > 0 && !completedAt`）
     - `busy?: boolean`
     - `onOpenFinish?: () => void`
     - `onReopen?: () => void`
   - 控件排布（遵守 Design System v2 顶栏静默克制原则，不把顶栏塞满彩色药丸）：
     - `PhaseStepper` 传入 `completed={Boolean(completedAt)}`。
     - 当 `canSkipProbe && onSkipProbe`：在 `PhaseStepper` 右侧渲染紧凑幽灵/描边按钮 `Skip to teaching`（`data-testid="skip-probe-btn"`，busy 或 `skippingProbe` 时禁用）。
     - 当 `(!kind || kind === "teach") && !sidecarKind && !completedAt && teachingPace && onChangePace`：在工具栏分组旁放置紧凑 `Select`（`components/ui/select.tsx`，`aria-label="Teaching pace"`，`data-testid="session-pace-select"`，`className="h-7 text-xs"`，三项 `Concise` / `Standard` / `Deep`）。
     - 在工具栏分组最右侧：
       - 若 `completedAt && onReopen`：渲染 `Reopen` 按钮（`variant="outline"`，`size="xs"`，`data-testid="reopen-session-btn"`）。
       - 否则若 `canFinish && onOpenFinish`：渲染 `Finish` 按钮（`variant="outline"`，`size="xs"`，`data-testid="finish-session-btn"`，busy 时禁用）。

4. **`app/chat/[id]/page.tsx` 与 `components/chat.tsx` 完整串联**：
   - `app/chat/[id]/page.tsx`：向 `<Chat />` 新增传递 `initialCompletedAt={chat.completedAt}` 与 `initialSettings={chat.settings}`。
   - `components/chat.tsx`：
     - 新增状态：`completedAt`（初始 `initialCompletedAt ?? null`）、`chatSettings`（初始 `initialSettings ?? {}`）、`defaultTeachingPace`（从 `/api/settings` 读取 `resolveSettings(settings).agent.teachingPace`，默认 `"standard"`）、`finishOpen`、`skippingProbe`、`completionNotice`。
     - `effectiveTeachingPace = chatSettings.teachingPace ?? defaultTeachingPace`。
     - 在 `syncFromServer` / `record-changed` 刷新记录时，同步刷新 `completedAt` 与 `chatSettings`（同时监听 `lh:settings-saved` 刷新 `defaultTeachingPace`）。
     - 实现 `handleChangePace(nextPace: TeachingPace)`：先乐观更新 `chatSettings`，调用 `PUT /api/chats/${chatId}/settings`，payload 必须保留当前 `chatSettings.model` 与 `chatSettings.thinkingLevel`（replace-whole 语义，不能把模型覆写清空！）。
     - 实现 `handleSkipProbe()`：调用 `POST /api/chats/${chatId}/skip-probe`，成功后 `syncFromServer()` 并 `attachToRunningTurn()`（接住 Teacher 自动唤醒流）。
     - 实现 `handleReopen()`：调用 `DELETE /api/chats/${chatId}/complete`，成功后置 `completedAt = null`、`completionNotice = null`。
     - 从 `messages` 的 `data-graph-context` 提取 `targetGraphNodes: Array<{ id: string; name: string }>` 供 `FinishSessionDialog` 显示可读概念名。
     - 当 `completedAt` 存在时，在 Transcript 底部渲染克制的完成态横幅（`data-testid="session-completed-banner"`）：显示 `Session completed · <timeAgo>`、结算摘要（如有）、`Back to Today` 链接按钮（`/`）和 `Reopen` 按钮；下方 Composer 依然可用（发新消息后端自动 Reopen，前端发消息成功也同步清 `completedAt`）。
     - 将 `completed={Boolean(completedAt)}` 透传给 `SessionStudioPanel`、`PlanPopup`、`PlanMarginalia`，从而在 Plan 视图中调用 `derivePlanStatuses(planTree, messages, { completed })`，已完成的会话最后节点自动显示为 `visited`（不再卡在 `(N-1)/N`）。

5. **侧栏状态与右键菜单（`components/sidebar-session-rows.tsx`、`components/sidebar-session-menus.tsx`、`components/sidebar-sessions-panel.tsx`）**：
   - `components/sidebar-session-rows.tsx`：
     - `sessionMeta(chat)`：优先判断 `if (chat.completedAt) return \`Completed · ${timeAgo(chat.completedAt)}\`;`（置于 `busy`/`compacting` 之后、`pendingQuestion` 之前）。
     - 非紧凑与紧凑模式下，当 `chat.completedAt` 存在时在右侧展示 `CheckCircle2Icon`（`className="size-3.5 shrink-0 text-ink-tertiary"`，`aria-label="Completed session"`）。
   - `components/sidebar-session-menus.tsx`：
     - `SessionContextMenu` 新增可选 prop `onToggleComplete?: (chat: ChatListItem) => void`。
     - 当 `onToggleComplete` 传入且找到目标 `chat` 时，在 `Rename` 下方渲染菜单项（`data-testid="ctx-toggle-complete"`）：文案为 `chat.completedAt ? "Reopen session" : "Mark completed"`。
   - `components/sidebar-sessions-panel.tsx`：
     - 实现 `toggleComplete(chat)`：已完成的调 `DELETE /api/chats/${chat.id}/complete`，未完成的调 `POST /api/chats/${chat.id}/complete`（`{}` 空体直接完成），成功后乐观 patch `chats` 或调用 `refresh()`。

**Phase S5 门禁**：
- 新增组件与交互测试 `tests/render-session-lifecycle.test.tsx`：覆盖 `PhaseStepper` 完成态、`SessionHeader` 在 probe 阶段渲染 `skip-probe-btn`、在非空会话渲染 `finish-session-btn` 与 `session-pace-select`、已完成态渲染 `reopen-session-btn`、`FinishSessionDialog` 渲染目标节点标签与可选 Recall 表单、`SessionRow` 对 `completedAt` 显示 `Completed · ...` 与图标、`SessionContextMenu` 渲染 `ctx-toggle-complete`。
- 执行：`node scripts/check-ui-tokens.mjs && npm run typecheck && npm run lint && node --import ./tests/setup/isolated-data.ts --test tests/render-session-lifecycle.test.tsx tests/render-phase-divider.test.tsx tests/render-sidebar.test.tsx tests/render-editorial-overhaul.test.tsx && test "$(ls data/chats | wc -l)" -eq 0`。

---

### Phase S6：全量回归验证与收口

**目标**：确认全仓零类型错误、零 lint 违规、零 UI token 退化、全量单测通过且工作区干净无脏数据。

**机械检查清单**：
1. 运行静态 UI 令牌守卫：`node scripts/check-ui-tokens.mjs` —— 必须 0 error，且未调大 `scripts/ui-token-baseline.json` 中任何计数。
2. 运行类型检查：`npm run typecheck` —— 必须 0 error。
3. 运行全仓 Lint（含六边形架构边界校验）：`npm run lint` —— 必须 0 error。
4. 运行全量单测：`CUDA_VISIBLE_DEVICES= npm test` —— 全部通过（除环境固有的离线 Electron/Windows 跳过项外不得出现任何新增失败）。
5. 确认数据目录洁净：`ls data/chats | wc -l` 必须为 `0`，`git status` 中不得出现任何 `data/` 下未预期改动。

---

## S6.5：独立审查修复（2026-12-12）

状态：✅ 完成（2026-12-12）。本小节记录对 S1–S6 全部改动的独立审查结论及修复执行。审查发现 1 项 High、5 项 Medium、4 项 Low；全部按审查建议修复，不改变已完成功能的设计边界。

### R1：会话设置双写入方互不覆盖

- 新增 `PATCH /api/chats/[id]/settings`：仅接受 `teachingPace`，服务端读取现有记录后合并，保留 `model` / `thinkingLevel`。
- `PUT /api/chats/[id]/settings` 在请求未携带 `teachingPace` 时保留记录中已有的 pace（replace-whole 的模型写入不再清空节奏）。
- 顶栏 `handleChangePace` 改用 PATCH，只发送 pace，不再用本地可能陈旧的模型快照覆盖记录。
- 验收：PATCH 保留模型/思考等级；仅模型 PUT 保留 pace；非法 pace 400；404 未知会话。

### R2：完成/跳过探测的生命周期完整性

- **空图谱哨兵**：`resolveTeachNodeId` 以 `knownGraphNodes !== undefined` 区分“真实同步”与纯函数旧模式；真实同步下图谱为空或读取失败时，未对齐的 teach 事件跳过而非写本地 slug。
- **无目标 Recall Summary**：Finish 弹窗在没有图谱目标时隐藏 Recall 输入并给出说明，避免用户输入被静默丢弃。
- **失败证据不被覆盖**：无总结结算要求至少一次真实学习者交互（答题、thinking 提交或非 dismissed 的 conclude），且跳过在本会话/当日已有 failed/bypassed/slipped 证据的目标节点。
- **插件输入**：完成与跳过探测通过 `pendingPluginQuestionDismissal` 追加插件问题取消标记；插件练习题也追加 conclude dismissal 对（移除 plugin 例外）。
- **更新时间**：生命周期静默清理使用 `saveMessages(..., { preserveUpdatedAt: true })`，完成/清理不重排侧栏。
- **完成竞态**：写 `completedAt` 前再次检查 `isTurnRunning`；等待总结评估期间启动的回合返回 409，而不是把运行中的会话标为完成。
- **后台唤醒**：wake pump 对 `completedAt` 已存在的会话不再自动起回合；结果保留在队列中，学习者下一条新消息自动 Reopen 后由 `settleSteers` 重新投递。

### R3：对齐正确性、提示词与文档

- `contextTargets.length > 1` 时只在本会话的 graph-context 目标内做名称匹配，不再回退到任意图谱节点。
- Teacher `20-teaching.md` 改为“check 默认展开；只有学习者开启折叠设置时才经过 reveal 按钮”，并同步修正 `ask_user_question` 的到达描述。
- `HANDOFF_TEXT` 上方契约注释更新为“同一回合开讲”，与常量一致。

### R4：热路径性能

- 新增 `createTombstoneChainResolver(tombstones)`（redirect map 只构建一次）。
- `extractEffectiveChatEpistemicRecords` 每次提取只解析一次已知节点 id 集合，并向 `resolveTeachNodeId` 传入预解析结果；提取内的 tombstone 解析统一走一次性 resolver。
- 验收：既有 tombstone 语义不变；审查基准（2k/10/100、5k/20/200、20k/40/500）实测由 **89 / 658 / 11400 ms** 降到 **1.3 / 3.6 / 13.9 ms**。

### 实施记录与验证

- 设置：`app/api/chats/[id]/settings/route.ts` 新增 PATCH（仅 pace，读改写无 await 间隔）与 PUT 的 pace 保留；`handleChangePace` 改 PATCH；model-picker 只发 model/thinking，不再携带可能陈旧的 pace。
- 生命周期：`session-lifecycle.ts` 的清理改为 `preserveUpdatedAt`；插件问题/练习题统一结算；无总结结算改为要求真实学习者证据并跳过负证据目标；写 `completedAt` 前增加最终 liveness 门；`jobs.ts` 的 wake pump 对已完成会话停驻。
- 对齐/性能：新增 `createTombstoneChainResolver`；`epistemic-sync` 每次提取只构建一次 redirect map 与已解析 id 集合；空图谱/读取失败按真实空图谱处理（跳过假 slug）；多目标名称匹配仅限 `graph-context` 目标。
- UI/提示词：无目标 Finish 隐藏 Recall 并给出说明；`20-teaching.md` 与 `HANDOFF_TEXT` 契约注释同步默认展开/同回合开讲语义。
- 测试新增：设置 PATCH/PUT 共存、插件问题/练习题完成与跳过、失败证据不被覆盖、plan-only 不结算、practice thinking 结算、完成时 liveness 409、`updatedAt` 不变、空图谱、目标外名称不回退、tombstone resolver 等价、无目标弹窗。
- 门禁：`node scripts/check-ui-tokens.mjs`、`npm run typecheck`、`npm run lint` 0 error；定向集 **413** 例全绿；`CUDA_VISIBLE_DEVICES= npm test` **6112 例（6108 pass / 4 环境跳过 / 0 fail）**；`ls data/chats | wc -l` = 0；工作区仅本次修复文件。

---

## 3. 允许修改的既有测试断言白名单

除下表明确列出的兼容更新外，**严禁修改任何其他既有测试文件的断言**（允许新增测试文件或在既有文件末尾新增独立用例）：

| 文件 | 允许改动范围与原因 |
| :--- | :--- |
| 显式标注 `: ChatStore` 的测试 stub 文件 | 仅补齐新增接口方法 `setChatCompleted`（若 `npm run typecheck` 报缺方法） |
| `tests/settings-pure.test.ts` / `tests/settings-resolution.test.ts` / `tests/settings.test.ts` | 若有精确 `deepEqual` 断言 `FACTORY_SETTINGS`，仅补齐新增工厂默认值 `agent.teachingPace: "standard"` 与 `appearance.collapseTeachChecks: false` |
| `tests/probe-done.test.ts` / `tests/prober-stop-after-probe-done.test.ts` | 若有断言读取 `HANDOFF_TEXT`，确认其引用常量本身即可，无需修改断言；仅在发现硬编码旧 `HANDOFF_TEXT` 子串时对齐新常量 |

---

## 4. 风险点与止损触发条件（Re-plan / Escalate if）

遇到以下任意情况时，执行 Agent **必须立刻停止并向用户汇报**，不得自行绕过：
1. `tests/jobs.test.ts`、`tests/question-core.test.ts`、`tests/render-cards.test.tsx` 或 `tests/phases.test.ts` 中任一核心锁定用例失败且无法在不改断言的前提下修复。
2. `app/api/chats/[id]/settings/route.ts` 的 `clampChatLevel` 或前端 model picker 写入 `PUT /api/chats/:id/settings` 时存在隐式丢失 `teachingPace` 的竞态（例如切换模型时把 `teachingPace` 清空）—— 必须同步检查 `components/model-picker.tsx` 与 `components/stats-bar.tsx` 写入 `settings` 的调用点，确保保留已有 `teachingPace`！
3. `node scripts/check-ui-tokens.mjs` 报错且属于新增/修改组件中的样式违规 —— 必须改回语义令牌，严禁更新 baseline 掩盖。
4. 同一阶段门禁连续失败 2 次。
