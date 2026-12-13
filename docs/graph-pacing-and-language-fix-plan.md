# 图谱调度、教学节奏与中文表达修复 — 待办执行计划

- **Status**: `approved — remaining tasks ready for mechanical execution`
- **Date**: `2026-12-13`
- **Target Audience**: 后续 Executor（仅按本文件机械执行，禁止在未获批准的情况下自行更改设计决策、公共契约或削弱测试断言）

---

## 1. 已完成基线（Executor 禁止重复执行或回滚）

以下主干工作均已完成并验收通过，本计划已将其从待办清单中移除：
- **Phase 1（代码主干修复）**：已提交 `7eb75e26`（P1.1–P1.6 全部代码与测试）。
- **Phase 2（教学与语言 Prompt 改造）**：已提交 `db85a9a8`（仓库 5 个 prompt 文件 + 本机 `/home/devme/.config/LearnHarness/data/prompts/shared/10-voice.md`）。
- **Phase 3（本机运行数据备份与重置）**：已完成（备份位于 `/home/devme/.config/LearnHarness/data.bak-2026-12-13`，`courses.json` 全部 66 章已重置为 `skeleton` / `nodeIds: []`，`settings.json` 已修正，`auth.json`、`terms.json`、`prompts/shared/10-voice.md` 均完整保留）。
- **Phase 4.1–4.2（全量测试、typecheck、lint 与数据核验）**：均已通过。

---

## 2. Executor 硬性纪律（Execution Rules）

- **绝不修改** `src/agent/prompts/**`、`src/core/settings.ts`（`FACTORY_SETTINGS.agent.teachingPace` 保持 `"standard"`）、`/home/devme/.config/LearnHarness/data/**` 及 `/home/devme/.config/LearnHarness/auth.json`。
- **绝不删弱既有测试断言**。
- `src/agent/**` 严守 Hexagonal 架构边界，禁止导入 `src/server/**` 或 `src/store/**`（仅可从 `../../core/ports.ts` 导入端口接口）。
- 严格按 **Task 1 → Task 2 → Task 3** 顺序执行。

---

## 3. 待办任务

### Task 1 — 修复 `extraction.ts` 多行聚合缺漏（derivedIndex 同步与课程作用域解析）

#### 背景
`nodes.jsonl` 为追加写账本：当已有节点在后续会话中被链接并丰富（link-append）时，新增的 `aliases`、`surfaceTerms`、`courseIds`、`regime` 及升级后的 `bearer`/`canonicalKey` 写在**后续追加行**，而首行仅保留初始创建时的字段。当前两处函数仅读取 `firstRowById`，导致：
1. `syncTouchedNodesToDerivedIndex` 推送给 `derivedIndex.syncIncremental` 的节点丢失 link-append 追加的别名、中文术语、课程归属与适用条件；
2. `resolveSessionExtractionScope` 仅读首行 `courseIds`，若节点是在后续 link-append 行才关联到某课程（且未落在章节 `nodeIds` 中），会漏掉该 `courseId`。

#### 精确改动
- **文件**：`src/agent/subagents/extraction.ts`
  1. **`resolveSessionExtractionScope`（第 705–712 行）**：
     - 不再构造只保留首行的 `firstRowById`。
     - 遍历 `scoped` 中的**全部行**：若 `resolvedIds.includes(resolveTombstoneChain(node.id, tombstones))`，将 `node.courseIds` 全部调用 `addCourse(courseId)`（利用 `addCourse` 既有的去重与保序逻辑）。
  2. **`syncTouchedNodesToDerivedIndex`（第 748–775 行）**：
     - 新增局部纯辅助函数 `mergeScopedRowsForIndex(rows: ReadonlyArray<ScopedGraphNode>): ScopedGraphNode`（或在遍历 `scoped` 时按 `node.id` 聚合）：
       - 以**首行**为规范身份基线：保留首行的 `id`、`name`、`statement`；
       - `bearer` / `canonicalKey`：若首行 `bearer.entity` 非空且不等于 `"unknown"`，保持首行的 `bearer` 与 `canonicalKey`；否则采用后续行中最新一条 `bearer.entity` 非空且不等于 `"unknown"` 的 `bearer` 与 `canonicalKey`；
       - `aliases`：合并全部行的 `aliases`，且对于后续行中与首行不同的非空 `name` / `statement` 一并去重并入 `aliases`（复用文件内既有的 `mergeAliases`）；
       - `surfaceTerms`：依次通过文件内既有的 `mergeSurfaceTerms` 合并全部行；
       - `courseIds` 与 `regime`：跨全部行去重保序合并（`[...new Set(...)]`）。
     - 仅聚合 `touchedIdSet.has(node.id)` 对应的行，将聚合后的 `ScopedGraphNode` 通过 `toIndexedNode` 传入 `derivedIndex.syncIncremental`。
     - 保留 `try/catch` 告警容错与 `beforeNodes.length` 边界判定不变。

#### 必须新增的单元测试
- **文件**：`tests/wave5-prompts-and-extraction.test.ts`
  1. 在既有 `extraction scoping: course-bound sessions and identity-preserving links` 套件中补充用例：
     - 预置一条已有节点 `n_shm`（`aliases: ["SHM"]`、`courseIds: ["PHY1262"]`），再对课程绑定会话执行链接到 `n_shm` 的 `runExtraction`（传入新的中文 `aliases` / `surfaceTerms` / 替换表述），注入 mock `derivedIndex`；
     - 断言 `syncIncremental` 收到的 `IndexedNodeRecord` 保留规范 `name`/`statement`，且 `aliases` **包含**本次 link-append 新增的别名、中文 `surfaceTerms` 与新表述（不再仅停留在首行的 `["SHM"]`）。
  2. 补充用例验证 `resolveSessionExtractionScope`：
     - 同一节点 `id` 的首行 `courseIds: []`，后续 link-append 行 `courseIds: ["PHY1262"]`（不传 `curriculumStore`）；
     - 断言 `resolveSessionExtractionScope` 返回 `{ isCourseBound: true, courseIds: ["PHY1262"] }`。

---

### Task 2 — 修复 `daily-queue.ts` 中 `supporting` + `undefined` 角色合并展开 bug

#### 背景
在 `src/core/scheduler/daily-queue.ts` 第 427–442 行，注释明确要求「只要同一 `id` 任意行不是 `supporting`（含无 `nodeRole` 的旧行），就保持可调度，与 `computeOuterFringe` 对齐」。但当 `existing.nodeRole === "supporting"` 且后续行 `n.nodeRole === undefined` 时，`mergedRole` 为 `undefined`，`{ ...existing, ...(mergedRole ? { nodeRole: mergedRole } : {}) }` 未覆盖 `existing.nodeRole`，导致结果仍残留 `"supporting"`。

#### 精确改动
- **文件**：`src/core/scheduler/daily-queue.ts`（第 438–442 行）
  - 当 `mergedRole` 为 `undefined` 时显式移除 `nodeRole`（或解构去除 `existing` 上的 `nodeRole`）：
    ```ts
    const { nodeRole: _droppedRole, ...existingWithoutRole } = existing;
    nodeById.set(id, {
    	...existingWithoutRole,
    	...(mergedRole ? { nodeRole: mergedRole } : {}),
    	courseIds: [...new Set([...(existing.courseIds ?? []), ...mergedCourseIds])],
    });
    ```

#### 必须新增的单元测试
- **文件**：`tests/mpc-scheduler.test.ts`
  - 在 `MPC Scheduler — supporting nodes` 套件中补充用例：
    - 构造同一 `id` 的两行：`{ ...makeNode("mixed", "Supporting First"), nodeRole: "supporting" }` 在前，无 `nodeRole`（`undefined`）的原始节点行在后，且为该节点提供已 grounded + overdue 状态（使其走 `solveDailyQueue` Step 2，验证 `node.nodeRole === "supporting"` 不会误跳过它）；
    - 断言 `solveDailyQueue` 正常为其生成调度项（不为空）。

---

### Task 3 — 验证与重建本机 Linux AppImage（原 P4.3）

#### 3.1 代码验证门禁（打包前必须全部退出码 0）
1. 跑定向单测：
   ```sh
   NODE_ENV=test npx tsx --import "$PWD/tests/setup/isolated-data.ts" --test \
     tests/wave5-prompts-and-extraction.test.ts \
     tests/mpc-scheduler.test.ts
   ```
2. 跑全量检查：
   ```sh
   npm run typecheck
   npm run lint
   npm test
   ```
3. 提交 Task 1 & Task 2 的代码与测试改动（保持工作区干净）。

#### 3.2 重建 Linux AppImage
按 `docs/local-linux-install.md` 标准流程执行（切勿改动 `/*turbopackIgnore: true*/` 注释，切勿禁用 checksum 校验）：
```sh
# 若 node_modules/electron/dist 已存在则跳过第 1 行
node node_modules/electron/install.js
npm run build
node scripts/build-server.mjs
node scripts/smoke-server.mjs --electron
npx electron-builder --linux --x64 --publish never
```

#### 3.3 替换安装本机 AppImage
1. **进程安全门禁**：运行 `pgrep -af "LearnHarness|learnharness"` 确认桌面应用未在运行；若在运行，**立即停止并请用户关闭应用**，严禁强杀进程。
2. 核实 `$HOME/Applications/` 下现有 AppImage 文件名与 `dist/LearnHarness-<version>-x86_64.AppImage` 一致（以保持 `$HOME/.local/share/applications/learnharness.desktop` 指向不变），然后覆盖安装：
   ```sh
   cp dist/LearnHarness-<version>-x86_64.AppImage "$HOME/Applications/"
   chmod +x "$HOME/Applications/LearnHarness-<version>-x86_64.AppImage"
   ```
3. 验证目标文件时间戳与可执行权限已更新。

---

## 4. Re-plan 触发条件（遇到以下任一情况立刻停止并回报）

1. 任何既有测试因未预见的跨模块依赖失败；
2. Task 3 打包命令遇到缺失离线缓存或网络阻断（禁止绕过校验或禁用 checksum，需参考 `docs/local-linux-install.md` 的 Restricted networks 指引向用户回报）；
3. Task 3.3 安装替换时发现 LearnHarness 仍在运行，或 `$HOME/Applications/` 中原文件名与新生成的 `dist/LearnHarness-<version>-x86_64.AppImage` 版本号不一致（避免破坏 `.desktop` 快捷方式）。

---

## 5. 执行记录（Executor 维护）

### Task 1 — 完成（commit `5cb5eaed`）

- `resolveSessionExtractionScope`：删除 `firstRowById`，遍历 `scoped` 的全部行；凡 `resolveTombstoneChain(node.id) ∈ resolvedIds` 即把该行 `courseIds` 全部经 `addCourse` 合并（去重保序）。link-append 行携带的课程绑定不再被漏掉。
- 新增局部纯辅助 `mergeScopedRowsForIndex(rows)`：首行为身份基线（`id`/`name`/`statement`）；`bearer`/`canonicalKey` 首行无效（空或 `unknown`）时取**最新**一条有效 bearer 行；`aliases` 经既有 `mergeAliases` 合并全部行并并入后续行与首行不同的 `name`/`statement`；`surfaceTerms` 经既有 `mergeSurfaceTerms` 逐行合并；`courseIds`/`regime` 全行去重保序合并。
- `syncTouchedNodesToDerivedIndex`：仅按 `touchedIds` 收集全部行（`rowsById`），逐 id `mergeScopedRowsForIndex` 后经 `toIndexedNode` 推送；`beforeNodes.length` 追加边界与 `try/catch` 告警容错保持不变。

### Task 2 — 完成（commit `5cb5eaed`）

- `daily-queue.ts` 角色合并：当 `mergedRole === undefined` 时通过 `const { nodeRole: _droppedRole, ...existingWithoutRole } = existing` 显式移除累积的 `"supporting"`，再写入合并结果；不再因 `...(mergedRole ? ... : {})` 漏覆盖而残留 supporting。
- 新增测试：`tests/mpc-scheduler.test.ts` 覆盖「supporting 行在前、无 `nodeRole` 行在后」且节点已 grounded + overdue 的场景，确认进入 Step 2 并正常生成调度项。

### Task 3 — 完成

#### 3.1 代码验证门禁（打包前）
- 定向单测：`tests/wave5-prompts-and-extraction.test.ts` + `tests/mpc-scheduler.test.ts` → 25 例全绿（含新增 3 例）。
- `npm run typecheck` → exit 0。
- `npm run lint`（`eslint .` + `scripts/check-ui-tokens.mjs`）→ exit 0。
- `npm test` → exit 0，**6129 例：6125 pass / 4 环境固有跳过 / 0 fail**。
- 代码与测试已提交 `5cb5eaed`，工作区（除本计划文档外）干净。

#### 3.2 AppImage 重建（按 `docs/local-linux-install.md`，未改 `/*turbopackIgnore: true*/`，未禁用 checksum）
- `node_modules/electron/dist` 已存在，跳过 `electron/install.js`。
- `npm run build` → exit 0。
- `node scripts/build-server.mjs` → exit 0（payload 守卫通过，仅清理 standalone 内构建期文件）。
- `node scripts/smoke-server.mjs --electron` → exit 0（Electron bundled Node 启动、`/`、`/api/graph`、`/api/models`、`/api/settings`、`/api/plugins` 均 200；derived index 物化通过）。
- `npx electron-builder --linux --x64 --publish never` → exit 0，产物 `dist/LearnHarness-0.8.0-x86_64.AppImage`（190,243,123 bytes，SHA-256 `55cf91b3…`）。

#### 3.3 替换安装
- 进程门禁：`pgrep -af "LearnHarness|learnharness"` 无运行实例。
- **路径说明（未触发 re-plan）**：本机实际安装目录为 `$HOME/applications`（小写，桌面项 `~/.local/share/applications/learnharness.desktop` 的 `Exec` 指向该路径）；文件名 `LearnHarness-0.8.0-x86_64.AppImage` 与 `dist/` 产物**完全一致**，版本号相同，故按实际路径覆盖，`.desktop` 无需改动。
- 覆盖并 `chmod +x`：`$HOME/applications/LearnHarness-0.8.0-x86_64.AppImage` 时间戳 2026-12-13 13:53、权限 `-rwxr-xr-x`，SHA-256 与 `dist/` 产物一致（`55cf91b3…`）。
- 未启动应用（避免抢占用户焦点）；下次从桌面项启动即为新构建。
