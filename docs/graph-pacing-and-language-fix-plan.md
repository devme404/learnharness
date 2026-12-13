# 图谱调度、教学节奏与中文表达修复执行计划

- **Status**: `approved — ready for mechanical execution`
- **Date**: `2026-12-13`
- **Target Audience**: 后续 Executor（仅按本文件机械执行，禁止在未获批准的情况下自行更改设计决策、公共契约或削弱测试断言）

---

## 1. 元信息与审计基线（Audit Baseline）

### 1.1 修复范围（Scope）
修复 2026-12-13 审计本机运行记录（`/home/devme/.config/LearnHarness/data/`）及源码时发现的全部结构性问题：
1. 图谱与调度重复教学闭环（聊天提取微节点反哺 `new_encode` 抢占队列）；
2. 章节物化颗粒度过细且硬编码零先修依赖链（`"chains":[]`）；
3. `replay.ts` 中 `"structural"` / `"cue_miss"` 等通用错题标签永不清零导致永久卡在 `micro_repair`；
4. `graph-context` 丢弃真实 `statement`（被替换成 `item.title`）与节点名首末行不一致；
5. DAG-CAT Probe Hint 拉入已掌握邻节点劫持会话方向；
6. 聊天提取节点丢失 `courseIds` 导致跨学科串科（物理课漂移到电路/信号课）；
7. `derived.sqlite` 未同步聊天提取节点；
8. `corePolarity` 被写入完整英文 `statement` 污染极性字段、链接已有节点时覆写原节点 `name`/`statement`；
9. （**已完成 — 见 Phase 2**）中文翻译腔、英文内部教学黑话外泄、莫名其妙的比喻与复述式出题；
10. `thinkingLevel: "max"` 导致严重过思考、高延迟与连接超时；
11. `settings.json` 中 `compaction.thresholdTokens: 8000000` 异常配置；
12. 本机运行数据安全备份与干净重置。

### 1.2 审计客观事实（Audit Evidence Summary）
- **对话与 Token 消耗特征**：
  - 4 次会话：`chat_mxik92pa_c583c6a3`、`chat_mxjy71w9_7bcc368a`、`chat_mxkjfnet_cdf44950`、`chat_mxl989hb_dfe84811`，累计 62 轮、约 254K output tokens，其中约 209K（77.9%–85.6%）为英文 reasoning tokens。
  - 规划单轮耗时达 81s–238s；Chat 3 出现过 301s 空响应（`msg_mxkjtasr_cc9d5596`），且 Demo 后台任务 `job_mxkk4lsr_1efc3c78` 因 `UND_ERR_SOCKET` 断连崩溃。
- **图谱膨胀与自我投喂闭环**：
  - 第 1 章（`ch_PHY1262_1_0c6c92`）物化了 15 个节点、第 2 章（`ch_PHY1262_2_c1f91d`）物化了 16 个节点，且 `maintenance-state.json` 记录 `addedChainIds: []`（零先修依赖边）。
  - Chat 1 提取出 13 个微节点，Chat 2 提取出 16 个微节点，图谱 `nodes.jsonl` 膨胀至 74 行 / 60 个唯一节点。
  - 这些聊天提取节点全部 `courseIds: []`、`grounding: "unseen"`，又被提取器挂为目标节点的前提（高 `outDegree`）；在 `src/core/scheduler/daily-queue.ts` 中，已确认外部覆盖的大纲节点（`externally_covered`，$R \approx 0.65$）走 `l2_probe`（收益 $\Delta R \approx 0.27$ 且位于 `orderedPractice`），而刚提取的微节点走 `new_encode`（`deltaR = 0.88` + `hubLeverage` 加成，且 `orderedEncode` 强制置顶），导致 4 次会话全部困在第 2 章前半段反复重教。
- **7 项隐藏 Bug 实证**：
  1. `src/core/epistemic/replay.ts`（第 245–248 行）答错时写入 `"structural"`/`"cue_miss"` 到 `activeMisconceptions`，但答对时（第 189–198 行）只清 `misconceptionTag` 和 `"regime_bypassed"`，导致全部 4 个主节点（`n_05ae3713560e`、`n_b67b53663945`、`n_7455cc65476d`、`n_e0721d7ffdea`）在 `derived_node_states` 中永久挂着 `"activeMisconceptions": ["structural"]`。
  2. `components/home.tsx`（第 144 行）传入 `statement: item.title`，`app/api/chats/route.ts`（第 57–69 行）直接持久化，导致全部 4 次会话 `graph-context` 只显示标题复读。
  3. `app/api/chats/route.ts`（第 94 行）与 `src/server/chat-handler.ts`（第 250–252 行）读取最后一行节点覆盖首行，而 `src/core/graph.ts:getGraph()`（第 406–420 行）保留首行，导致 Chat 4 `graph-context` 中同一节点出现两个不同名字。
  4. `src/agent/subagents/extraction.ts`（第 518、522、498–499 行）写 `courseIds: []`、`corePolarity: appended.statement`、用新 `name`/`statement` 覆写原节点、且 merge 后未调用 `derivedIndex.syncIncremental()`（导致 `derived.sqlite` 中仅 31 条大纲节点，29 个聊天节点全部缺失）。
  5. Chat 4 因提取节点 `courseIds: []` 丢失 `PHY1262` 课程背景，漂移至电路放大器 / 1 kHz 与 10 kHz 电缆延迟 / 理想微分器电路（单位 V）。
  6. `events.jsonl` 与 `derived_node_states` 中残留 14 条无效临时计划 slug（如 `shadow`、`lead-meaning`、`circle-not-line`）。
  7. `/home/devme/.config/LearnHarness/data/settings.json`（第 46 行）存在异常配置 `"compaction": { "thresholdTokens": 8000000 }`。

---

## 2. 已锁定的用户设计决策（Non-Negotiable Constraints）

Executor **绝对禁止**自行更改以下 6 项已由人类确认的设计决策：

1. **聊天提取节点策略**：课程绑定会话（`courseIds.length > 0`）中，提取器仍可补充依赖链与别名，但新建节点一律标记为 `nodeRole: "supporting"`、默认不进入 Today Queue、必须继承会话的 `courseIds`、且大幅收紧提取粒度；非课程会话与笔记导入保持 `nodeRole: "concept"`。
2. **章节物化粒度与依赖链**：每章物化为 **4–7 个核心概念节点**（对齐章节 `keyPoints`，合并紧密关联的定义/公式），并**强制生成节点间先修依赖链（`chains`）**。
3. **教学/语言 Prompt 改造（已完成，Executor 禁止再改动）**：仓库内置 Prompt 5 个文件与本机 `/home/devme/.config/LearnHarness/data/prompts/shared/10-voice.md` 已完成更新并固化；后续 Executor **严禁**再修改 `src/agent/prompts/**` 与 `/home/devme/.config/LearnHarness/data/prompts/**`。（注：仅 Phase 1 中属于后端数据管道的图谱提取/章节物化结构约束，即 `src/agent/subagents/extraction.ts` 与 `src/server/maintenance-scheduler.ts`，仍由 Executor 负责。）
4. **本机运行数据重置策略**：先做时间戳备份，然后直接清除重置 `chats/`、`graph/`、`epistemic/`、`jobs/`、`index/`、`maintenance-state.json`。
5. **重置保留范围**：保留 `/home/devme/.config/LearnHarness/auth.json`、`data/curriculum/terms.json`、`data/curriculum/courses.json` 的课程与章节大纲骨架（仅把第 1、2 章 `ch_PHY1262_1_0c6c92` 与 `ch_PHY1262_2_c1f91d` 重置为 `materializationStatus: "skeleton"`、`nodeIds: []`），**原样保留 `/home/devme/.config/LearnHarness/data/prompts/**`（含已定稿的 `shared/10-voice.md`，禁止在重置时覆盖或删除）**，仅写入修正后的 `data/settings.json`。
6. **默认节奏与推理强度**：继续使用 `opencode-go` / `deepseek-v4.1-flash`；`settings.json` 中 `agent.teachingPace` 设为 `"concise"`（**不可改动仓库 `FACTORY_SETTINGS.agent.teachingPace = "standard"`**）；`models.strong.thinkingLevel = "medium"`，`models.cheap.thinkingLevel = "low"`，`models.vision.thinkingLevel = "low"`；删除 `compaction.thresholdTokens: 8000000`。

---

## 3. Executor 硬性纪律（Execution Rules）

- 严格按 **Phase 1 → Phase 3 → Phase 4** 顺序机械执行（Phase 2 已完成，跳过）；每完成一个 Phase 运行对应的定向测试，全部完成后跑全量 `npm run typecheck`、`npm test` 和 `npm run lint`。
- **绝不删弱既有测试断言**（尤其注意 `tests/practice-agents.test.ts`、`tests/settings.test.ts`、`tests/teaching-pace.test.ts`、`tests/epistemic-replay.test.ts`、`tests/wave5-prompts-and-extraction.test.ts` 中的精确断言，第 8 节已逐条标明）。
- **绝不修改 `src/agent/prompts/**` 及 `/home/devme/.config/LearnHarness/data/prompts/**`**（Phase 2 已全部定稿完成，必须原样保留）。
- **绝不读取或改动 `/home/devme/.config/LearnHarness/auth.json`**。
- 执行 Phase 3（重置本机运行数据）前，**必须先检查 LearnHarness 桌面端进程是否在运行**（`pgrep -af LearnHarness`）；若正在运行，**立刻停止并向用户汇报**，等用户关闭应用后再继续，绝不强杀或带锁覆盖正在写入的 SQLite WAL。

---

## 4. Phase 1 — 图谱、提取、认知回放与调度闭环修复（代码改动）

### P1.1 扩展 `NodeRole` 契约支持 `"supporting"`
- **文件**：`src/core/contracts/hypergraph.ts`（第 17 行）
- **改动**：
  ```ts
  export type NodeRole = "concept" | "language_semantic_rule" | "supporting";
  ```
- **核查**：确认 `src/core/hypergraph/projection.ts` 中 `upgradeLegacyGraphNode` 的 `if (isScopedNode(node))` 分支通过 `...node` 原样保留 `node.nodeRole`，无需更改；确认全库没有其他地方把 `"supporting"` 强转回 `"concept"`。

### P1.2 调度器与 Outer Fringe 排除 `"supporting"` 节点且不造成先修死锁
- **文件 1**：`src/core/scheduler/outer-fringe.ts`
  1. 在 `OuterFringeInput["nodes"]` 元素类型（第 27 行）增加 `nodeRole`：
     ```ts
     nodes: ReadonlyArray<Pick<GraphNode, "id" | "name"> & Partial<Pick<ScopedGraphNode, "courseIds" | "nodeRole">>>;
     ```
  2. 处理同名多行合并与 `"supporting"` 判定（替换/扩展第 158–187 行循环）：
     - 先按 `resolvedId = resolveTombstoneChain(rawNode.id, tombstones)` 聚合每个节点的有效 `nodeRole`：
       **只要该 `id` 任意活跃行（未因 `retiredByTombstone` 或 `shadow_retired` 被跳过）的 `nodeRole` 为 `"concept"`、`"language_semantic_rule"` 或缺失（`undefined`），就视为非 supporting**；仅当该 `id` 所有活跃行均显式为 `"supporting"` 时，才收入 `supportingNodeIds: Set<string>`。
     - 凡在 `supportingNodeIds` 中的节点：**不加入 `activeNodeMap`**（因此永远不会进入 `fringeNodes`，也不会触发 `weakPremiseIds` 热身）。
  3. 处理 `remappedChains`（第 189–205 行）：
     - 若 `supportingNodeIds.has(conclusion)`，跳过该 chain。
     - 对 `premises` 过滤掉 `p !== conclusion && !supportingNodeIds.has(p)`；若过滤后 `premises.length === 0`，跳过该 chain。
     - **关键不变量**：若一个 `"supporting"` 节点在图谱里作为某 `"concept"` 节点的前提存在，过滤掉该前提后，**绝不会**把该 `"concept"` 节点锁死在 `blockedNodeIds` 中。
- **文件 2**：`src/core/scheduler/daily-queue.ts`
  1. 在 `nodeById` 合并循环（第 419–435 行）中，合并 `nodeRole` 时遵循同样的「非 supporting 优先」规则：若 `existing.nodeRole && existing.nodeRole !== "supporting"`，保持 `existing.nodeRole`；否则若 `n.nodeRole && n.nodeRole !== "supporting"`，使用 `n.nodeRole`；若两者均为 `"supporting"`，保留 `"supporting"`。
  2. 在 Step 2（第 653–666 行，已 grounded 节点生成 `l2_probe`/`micro_repair`/`practice_interleave`/`review_recall`）开头增加：
     ```ts
     if (node.nodeRole === "supporting") continue;
     ```
- **文件 3**：`src/server/graph.ts`（仅核查确认）
  - `buildNodeTelemetry()` 已直接调用 `computeOuterFringe({ nodes: input.scopedNodes, ... })`，因此 `"supporting"` 节点在图谱界面上同样不会显示「Ready to learn」徽章，与 Today Queue 保持单一真相来源。

### P1.3 修复聊天提取管道（继承 `courseIds`、标记 `"supporting"`、修复 `corePolarity`、禁止覆写原节点、收紧提取粒度、同步 `derivedIndex`）
- **文件**：`src/agent/subagents/extraction.ts`
- **核查调用方**：`src/server/chat-handler.ts:406` 已通过 `createExtractionPipeline({ ...stores, ... })` 传入完整的 `stores`（包含 `derivedIndex` 与 `curriculumStore`）。
- **精确改动**：
  1. **扩展依赖接口 `ExtractionPipelineDeps`**（第 1090–1136 行附近）：
     - 从 `../../core/ports.ts` 导入 `CurriculumStore`、`DerivedIndexPort`、`IndexedNodeRecord`（严守 Hexagonal 边界：禁止导入 `src/server` 或 `src/store`）。
     - 在 `ExtractionPipelineDeps` 中增加可选字段：
       ```ts
       derivedIndex?: DerivedIndexPort;
       curriculumStore?: CurriculumStore;
       ```
  2. **新增纯辅助函数 `resolveSessionExtractionScope`**：
     - 签名：`resolveSessionExtractionScope(record: ChatRecord, graphStore: GraphStore, curriculumStore?: CurriculumStore): { isCourseBound: boolean; courseIds: string[] }`。
     - 扫描 `record.messages` 中所有 `msg.role === "custom" && msg.customType === "graph-context"` 的 `details.propositions` 列表中的 `id`。
     - 若 `graphStore` 实现 `readTombstones`，用 `resolveTombstoneChain` 解析每个 `id`。
     - 从两处汇总 `courseIds`（去重、保序）：
       1. `graphStore.readScopedNodes?.()` 中对应 `id`（解析 tombstone 后）的 `node.courseIds`；
       2. `curriculumStore?.readCourses().chapters` 中 `nodeIds`（解析 tombstone 后）包含该 `id` 的章节的 `chapter.courseId`。
     - 返回 `{ isCourseBound: courseIds.length > 0, courseIds }`。
  3. **新增可选 `corePolarity` 字段与规整函数 `normalizeCorePolarity`**：
     - 在 `propositionProps`（第 156–213 行）增加可选字段：
       ```ts
       corePolarity: Type.Optional(
       	Type.String({
       		description:
       			"Optional short canonical polarity token in English (e.g. 'positive', 'negative', 'neutral', or short snake_case label). Never paste the full statement.",
       	}),
       ),
       ```
     - 将 `corePolarity` 加入 `hasStructuredMetadata(p)` 的判定以及 `asSessionFindings` 的保留字段中（保留未传时 `undefined` 的行为，不破坏 legacy 判定）。
     - 新增 `normalizeCorePolarity(raw?: string): string`：
       - `const trimmed = raw?.trim() ?? "";`
       - 若 `trimmed.length > 0 && trimmed.length <= 48 && !/[.!?。！？]/.test(trimmed)`，则规范化为 `normalizeSnakeCase(trimmed) || "positive"`；否则默认返回 `"positive"`。
       - **绝对禁止把 `appended.statement` 写入 `corePolarity`**。
  4. **修复 `buildScopedNodeFromExtraction`（第 474–531 行）**：
     - 增加可选第 4 参数 `scope?: { isCourseBound: boolean; courseIds: readonly string[] }`。
     - **当 `prevRaw` 存在（链接到已有节点）时**：
       - **严格保留 `name: prev.name` 和 `statement: prev.statement`**（禁止用 `appended.name` / `appended.statement` 覆写原节点）。
       - **严格保留 `nodeRole: prev.nodeRole`**（绝不把已有 `"concept"` 降级为 `"supporting"`）。
       - `courseIds: [...new Set([...prev.courseIds, ...(scope?.courseIds ?? [])])]`。
       - `corePolarity`：若 `prev.corePolarity` 非空、不等于 `prev.statement`、长度 `<= 48` 且不含句末标点，则保留 `prev.corePolarity`；否则使用 `normalizeCorePolarity(p.corePolarity)`。
       - `aliases`：合并 `prev.aliases`、`appended.aliases`，若 `appended.statement && appended.statement !== prev.statement` 或 `appended.name && appended.name !== prev.name`，一并去重加入 `aliases`（与 `src/core/graph.ts:getGraph()` 规范对齐）。
     - **当 `prevRaw` 不存在（新建节点）时**：
       - `courseIds: [...(scope?.courseIds ?? [])]`
       - `nodeRole: scope?.isCourseBound ? "supporting" : "concept"`
       - `corePolarity: normalizeCorePolarity(p.corePolarity)`
  5. **修复 `persistStructuredPropositionMetadata`（第 538–583 行）**：
     - 增加可选第 4 参数 `scope?: { isCourseBound: boolean; courseIds: readonly string[] }`。
     - 更新早退条件（第 543 行）：
       ```ts
       if (!findings.propositions.some(hasStructuredMetadata) && !scope?.isCourseBound) return;
       ```
     - 更新循环内判定（第 567 行）：
       ```ts
       if (hasStructuredMetadata(p) || scope?.isCourseBound) {
       ```
       调用 `buildScopedNodeFromExtraction(appended, p, latestById.get(appended.id), scope)`。
     - **关键测试兼容性**：当 `scope?.isCourseBound` 为 `false` 且无任何可选结构字段时（对应 `tests/wave5-prompts-and-extraction.test.ts:230-235`），依然早退，不在原始节点行上写入 `bearer`/`canonicalKey`。
     - 在会话提取路径（第 1570 行）传入 `sessionScope`（由 `resolveSessionExtractionScope(record, graphStore, deps.curriculumStore)` 计算）；在笔记导入路径（第 1829 行）**不传** `scope`（保持 `nodeRole: "concept"`）。
  6. **增量同步 `derivedIndex`**：
     - 新增局部转换函数 `toIndexedNode(node: ScopedGraphNode): IndexedNodeRecord`（与 `src/agent/consolidation/chapter-materialize.ts:195-207` 保持一致）：
       ```ts
       function toIndexedNode(node: ScopedGraphNode): IndexedNodeRecord {
       	return {
       		id: node.id,
       		name: node.name,
       		statement: node.statement,
       		aliases: [...node.aliases, ...node.surfaceTerms.map((s) => s.term)],
       		courseIds: [...node.courseIds],
       		canonicalKey: node.canonicalKey,
       		bearerEntity: node.bearer.entity,
       		regime: [...node.regime],
       		retired: false,
       	};
       }
       ```
     - 无论 `persistStructuredPropositionMetadata` 是否修改了节点行，在会话提取 merge 后（第 1570 行后）与笔记导入 merge 后（第 1829 行后），若 `deps.derivedIndex` 存在：
       - 从 `graphStore.readScopedNodes?.()`（或 `graphStore.readNodes().map((n) => upgradeLegacyGraphNode(n))`）中收集本次涉及的节点 id（由 `findings.propositions` 与 `auditResult.links` 映射，或对比 `beforeNodes` 新增/追加的节点 id），去重构建最新 `IndexedNodeRecord[]`；
       - 在 `try/catch` 中执行：
         ```ts
         if (deps.derivedIndex && touchedNodes.length > 0) {
         	try {
         		await deps.derivedIndex.syncIncremental({ nodes: touchedNodes.map(toIndexedNode) });
         	} catch (err) {
         		console.warn(`[extraction ${jobKey}] derivedIndex sync failed:`, err);
         	}
         }
         ```
  7. **大幅收紧 `EXTRACTOR_INSTRUCTIONS`（第 676–685 行）**：
     - 在 `EXTRACTOR_INSTRUCTIONS` 的 `selection` 参数中明确加入硬约束（保持全英文指令风格，与既有测试兼容）：
       - 每次提取严格聚焦于 **at most 3–5 enduring, textbook-grade core propositions** per batch；
       - 优先使用 `THE GRAPH SO FAR` 中的已有 `n_...` id 串联推理链，而不是制造新节点；
       - **显式禁止提取为独立节点**：教学比喻与类比（如 `shadow`、`spoke`、`clock`、`ledger`、`ladder`）、讲解过渡句与推导脚手架、对已有父概念的换句话复述、单个例题的数值结论、以及应写入父节点 `regime` 的适用条件说明。

### P1.4 修复章节物化（4–7 个核心节点 + 强制生成先修依赖链 `chains`）
- **文件**：`src/server/maintenance-scheduler.ts`
- **改动**：
  1. `buildDeterministicChapterExtractor`（第 527 行）：将 `corePolarity: segment` 改为 `corePolarity: "positive"`。
  2. `buildStrongModelChapterExtractor`（第 565–582 行）：
     - 重写 `prompt` 与 `systemPrompt`：
       - **粒度要求**：整章只输出 **4 to 7** 个内聚、可独立教学的核心概念节点（与章节 `keyPoints` 大致对齐；将紧密相关的定义、参数和公式合并为一个完整可教单元，例如将振幅、角频率、周期、初相位合并为「简谐振动的运动学描述」，不要把每个符号拆成孤立节点）。
       - **依赖链强制要求**：删除原第 573 行硬编码的 `"chains":[]`，替换为非空示例结构：
         ```text
         Return strict JSON matching:
         {"nodes":[{"localId":"p1","linkToNodeId":"optional_existing_n_id","canonicalKey":"snake_case_key","name":"Short English Title","statement":"Self-contained English proposition.","bearer":{"kind":"other","entity":"snake_case_entity"},"regime":["applicability_condition"],"corePolarity":"positive","kliType":"principle","surfaceTerms":[{"term":"中文术语","lang":"zh"}]}],"chains":[{"premises":["p1"],"conclusion":"p2"}]}
         ```
       - 在指令中明确：必须给出本章节点之间（以及指向已有 `existingCandidates` 节点）的先修/推导依赖关系到 `chains` 中，使用 `localId` 或已有节点 id，构成无环 DAG（禁止自环或环路）；仅当全章只有 1 个孤立知识点时才允许返回 `"chains": []`。
       - **`corePolarity` 约束**：必须是简短英文极性标记（如 `"positive"`、`"negative"`、`"neutral"` 或简短 snake_case 词），禁止填整句陈述。
       - **`surfaceTerms` 约束**：当 `sourceText` 含中文标题或要点时，把对应的中文术语写入 `surfaceTerms`（`lang: "zh"`）。

### P1.5 修复 `replay.ts` 中 `"structural"` 等通用错题标签永不清零的 Bug
- **文件**：`src/core/epistemic/replay.ts`（第 189–198 行附近）
- **改动**：
  1. 定义常量：
     ```ts
     const GENERIC_ERROR_KIND_TAGS: ReadonlySet<string> = new Set([
     	"structural",
     	"cue_miss",
     	"execution_slip",
     	"careless",
     ]);
     ```
  2. 在 `if (event.status === "demonstrated")` 的 `else`（非 `regime_bypassed`）分支内、`if (event.directAttempt && event.hintRung === 0)` 代码块中，保留原有对 `event.misconceptionTag` 和 `"regime_bypassed"` 的清除逻辑，并追加清除所有 `GENERIC_ERROR_KIND_TAGS` 条目：
     ```ts
     for (let i = activeMisconceptions.length - 1; i >= 0; i--) {
     	if (GENERIC_ERROR_KIND_TAGS.has(activeMisconceptions[i]!)) {
     		activeMisconceptions.splice(i, 1);
     	}
     }
     ```
  - **关键测试兼容性**：**绝不能**在通用 `demonstrated` 事件中清除具名 `misconceptionTag`（如 `"confused_with_mosfet"`）或 `"confusable:*"`，否则会破坏 `tests/epistemic-replay.test.ts:132-177` 的 `merge_into` 测试。

### P1.6 修复 `graph-context` 丢弃真实 `statement`、首末行不一致与 DAG-CAT 邻节点劫持
- **文件 1**：`app/api/chats/route.ts`（第 57–100 行）
  1. 从 `@/src/core` 导入 `getGraph`（第 1 行）。
  2. 在 `POST` 中（第 75 行前或第 75–100 行共用）统一构建 canonical 节点映射（首行定义为准，与 `getGraph` 一致）及 tombstone 解析：
     ```ts
     const canonicalGraph = getGraph(stores.graphStore);
     const byId = new Map(canonicalGraph.nodes.map((n) => [n.id, n]));
     const tombstones = stores.graphStore.readTombstones();
     ```
  3. 对客户端传入的 `picks` 做服务端补全（hydrate）：
     - 对每一项 `p`，解析 `resolvedId = resolveTombstoneChain(p.id, tombstones)`，查找 `canonical = byId.get(resolvedId)`；
     - 若 `canonical` 存在，当 `p.statement.trim().length === 0 || p.statement.trim() === p.name.trim()` 时，替换 `name: canonical.name`、`statement: canonical.statement`（并可将 `id` 规范为 `canonical.id`）。
     - 若 `p` 原本就是完整自定义陈述（不等于 `p.name`），保留其 `statement`，但仍用 `canonical`（若有）或 `byId` 构建一致的 `chains`。
  4. `chapterId` 分支（第 75–92 行）同样改用上述 `tombstones` 与 `byId`（来自 `getGraph`），不再使用 `new Map(stores.graphStore.readNodes().map(...))`。
- **文件 2**：`src/server/chat-handler.ts`（第 239–303 行，`buildProberDagCatHint`）
  - **建议抽离或导出纯辅助函数**（或保留 `buildProberDagCatHint` 内部逻辑并导出一个仅用于测试的 pure helper，不改变外部调用行为）：
  1. 使用 `readScopedNodesSafe()` 构建节点映射与 `supportingIds`：
     - **严格使用首行优先**（`if (!nodeById.has(resolvedId)) nodeById.set(resolvedId, node)`，移除 `|| node.id === resolvedId` 造成的后行覆写首行问题）。
     - 若同一 `resolvedId` 任意活跃行的 `nodeRole !== "supporting"`，记录为非 supporting；仅当所有活跃行均为 `"supporting"` 时加入 `supportingIds`。
  2. 计算 `beliefs` 后，按以下规则确定 `candidateIds`：
     - 当 `pickedIds.length > 0` 时：
       - 从 `pickedIds` 开始，仅扩展**直接先修前提**（`edge.to === pickedId` 中的 `edge.from`），且必须同时满足：**不在 `supportingIds` 中**、**且未充分掌握（`(beliefs[edge.from] ?? 0.5) < 0.75`）**；
       - **禁止**扩展下游节点（`edge.from === pickedId`），**禁止**扩展已掌握（`belief >= 0.75`）的邻居。
     - 当 `pickedIds.length === 0` 时：
       - `candidateIds` 排除所有在 `supportingIds` 中的节点。

---

## 5. Phase 2 — `DONE (already completed)` — 教学与语言 Prompt 改造（Executor 跳过）

本阶段**已由前序步骤完成并通过 prompt 相关测试**，后续 Executor **严禁**再改动以下已定稿文件：

### 5.1 已完成的 Prompt 改动清单（Executor DO NOT TOUCH）
- **仓库内置 Prompt（5 个文件）**：
  1. `src/agent/prompts/shared/10-voice.md`：保留首句 `Everything in this section deletes a default. Nothing replaces it.`，改为自然、平实、清楚的人类讲师表达，禁止短句警句、生造比喻与内部规划黑话外泄。
  2. `src/agent/prompts/teacher/05-method.md`：明确方法论仅用于内部组织思路，不向学习者照搬术语。
  3. `src/agent/prompts/teacher/10-planning.md`：明确 `concise` / `standard` 节奏下专注主题控制在 3–5 个关键里程碑节点，不把单步拆成琐碎节点。
  4. `src/agent/prompts/teacher/20-teaching.md`：保留 `## Cross-Course Anchors, Regimes & Diagrams` 及工具/`regime`/`tikz`/`circuitikz`/`pgfplots` 关键字，改为用会话语言自然讲解并约束例子停留在课程所属学科域内。
  5. `src/agent/prompts/teacher/30-question-principles.md`：禁止把上一段刚讲过的句子换词复述作为 `check` 正确选项，要求新情境下的计算、方向/符号判断、边界检验或错步定位。
- **本机覆盖 Prompt（1 个文件）**：
  - `/home/devme/.config/LearnHarness/data/prompts/shared/10-voice.md`：已更新为自然、无 AI 腔、不生硬直译且保留合理英文术语表达的中文规范。
- **未改动**：`src/agent/prompts/practice/**` 等其余 Prompt 文件保持原样。

> **Executor 须知**：执行 Phase 3 重置本机数据时，务必**原样保留 `/home/devme/.config/LearnHarness/data/prompts/**`**（包括 `shared/10-voice.md`），绝不覆盖或清空。

---

## 6. Phase 3 — 本机运行数据重置与配置修正（`/home/devme/.config/LearnHarness/data/`）

严格按以下 5 步机械执行，**不可跳步**：

1. **进程安全门禁**：
   - 运行 `pgrep -af LearnHarness`（并检查是否有 `standalone/server.js` 在运行）。
   - **若检测到 LearnHarness 正在运行，立即停止执行并向用户汇报，请用户关闭桌面应用后再继续。严禁强杀进程或带锁覆盖正在写入的 SQLite WAL。**
2. **先完整备份**：
   - 将 `/home/devme/.config/LearnHarness/data` 完整复制备份至 `/home/devme/.config/LearnHarness/data.bak-2026-12-13`（若该目录已存在则附加时间戳后缀，例如 `data.bak-2026-12-13-HHMMSS`）。
   - 核实 `/home/devme/.config/LearnHarness/auth.json` 存在且保持只读不改动。
3. **重置课程章节物化状态（保留大纲骨架）**：
   - 保持 `/home/devme/.config/LearnHarness/data/curriculum/terms.json` 原样不动。
   - 修改 `/home/devme/.config/LearnHarness/data/curriculum/courses.json`：保留 `courses` 与全部章节的元数据（`chapterId`、`courseId`、`order`、`title`、`targetDate`、`groupTitle`、`keyPoints`），仅把 `ch_PHY1262_1_0c6c92` 与 `ch_PHY1262_2_c1f91d` 的 `"materializationStatus"` 改回 `"skeleton"`、`"nodeIds"` 清空为 `[]`。
   - 校验 `courses.json` 可合法解析，且总章节数与备份前完全一致。
4. **清空历史运行目录与派生文件**：
   - 清空 `data/chats/` 下全部文件；
   - 清空 `data/graph/` 下全部文件；
   - 清空 `data/epistemic/` 下全部文件；
   - 清空 `data/jobs/` 下全部文件；
   - 清空 `data/index/` 下全部文件（包括 `derived.sqlite`、`derived.sqlite-wal`、`derived.sqlite-shm`）；
   - 删除 `data/maintenance-state.json`；
   - 保留 `data/plugins/`、`data/local-projects/` 与 **`data/prompts/`（包括已定稿的 `data/prompts/shared/10-voice.md`，原封不动保留）**。
5. **写入修正后的 `/home/devme/.config/LearnHarness/data/settings.json`**（保留 `"prompts": { "shared/10-voice.md": true }`，精确 JSON 如下）：
   ```json
   {
   	"version": 1,
   	"general": {
   		"autoUpdate": false
   	},
   	"dictation": {
   		"language": "multi"
   	},
   	"agent": {
   		"teachingPace": "concise",
   		"prompts": {
   			"shared/10-voice.md": true
   		}
   	},
   	"appearance": {
   		"theme": "warm-paper",
   		"codeLigatures": true,
   		"expandByDefault": {
   			"agentThinking": false
   		}
   	},
   	"models": {
   		"strong": {
   			"model": {
   				"provider": "opencode-go",
   				"id": "deepseek-v4.1-flash"
   			},
   			"thinkingLevel": "medium"
   		},
   		"cheap": {
   			"model": {
   				"provider": "opencode-go",
   				"id": "deepseek-v4.1-flash"
   			},
   			"thinkingLevel": "low"
   		},
   		"vision": {
   			"model": {
   				"provider": "opencode-go",
   				"id": "deepseek-v4.1-flash"
   			},
   			"thinkingLevel": "low"
   		}
   	},
   	"compaction": {
   		"includeReasoning": true
   	}
   }
   ```

---

## 7. Phase 4 — 自动化测试、验证矩阵与桌面端重新打包说明

### P4.1 必须新增/补全的单元测试
1. **`tests/mpc-scheduler.test.ts`**：
   - `nodeRole: "supporting"` 节点不进入 `computeOuterFringe().fringeNodes`，也不进入 `solveDailyQueue().items`（无论其处于 `unseen`，还是处于已 `derived_once`/到期/有 `activeMisconceptions` 状态）。
   - 当 `supporting` 节点在 `chains` 中作为 `concept` 节点的前提时，**不会阻塞**该 `concept` 节点进入 `fringeNodes`，也不会触发 `warmup_review`。
   - 同一节点 id 同时存在 `"concept"` 行与 `"supporting"` 行时，以 `"concept"` 为准（仍可正常调度）。
2. **`tests/epistemic-replay.test.ts`**：
   - 先写入一条 `status: "failed", errorKind: "structural"`（无具名 `misconceptionTag`）事件，验证 `activeMisconceptions` 包含 `"structural"`；再写入一条 `status: "demonstrated", directAttempt: true, hintRung: 0` 事件，验证 `"structural"` 与 `"cue_miss"` 被清除。
   - 验证既有测试中具名 `misconceptionTag`（如 `"confused_with_mosfet"`）与 `"confusable:*"` 依然不被通用 `demonstrated` 事件误清。
3. **`tests/wave5-prompts-and-extraction.test.ts`**（或 `tests/extraction.test.ts`）：
   - 课程绑定会话（带 `graph-context` 指向属于 `PHY1262` 的大纲节点）提取出的新节点：`courseIds` 包含 `"PHY1262"`、`nodeRole === "supporting"`、`corePolarity === "positive"`（且不等于 `statement`）。
   - 链接到已有节点时：保留原节点的 `name`、`statement`、`nodeRole`、`corePolarity`，并将新的口语表述并入 `aliases`。
   - 注入 mock `derivedIndex` 时，提取合并后会调用 `syncIncremental` 传入受影响节点。
   - 非课程会话与笔记导入新建节点仍为 `nodeRole === "concept"`，且既有 legacy 测试（不在原始节点行附加 `bearer`/`canonicalKey`）继续通过。
4. **`tests/session-lifecycle.test.ts` 或新建 `tests/graph-context-and-dagcat.test.ts`**：
   - `POST /api/chats` 收到 `{ id, name: "Foo", statement: "Foo" }` 时自动从 `getGraph` 首行视图补全真实 `statement` 与 canonical `name`。
   - `buildProberDagCatHint`（通过导出纯辅助或集成测试验证）跳过 `"supporting"` 节点，且不会用已掌握（`belief >= 0.75`）的邻居节点覆盖未掌握的 `pickedId`。
5. **`tests/consolidation-graph-ci.test.ts` 或 `tests/maintenance-scheduler.test.ts`**：
   - 验证章节物化 prompt 要求 **4–7 个**核心节点并包含非空 `chains` 示例结构（不再出现硬编码 `"chains":[]`），以及 deterministic fallback extractor 写入 `corePolarity: "positive"`。

### P4.2 验证命令与通过标准
1. `npm run typecheck` → 退出码 0，零 TypeScript 报错。
2. `npm test` → 退出码 0，全部测试（含新增测试）通过，零跳过或削弱既有断言。
3. `npm run lint` → 退出码 0（修改文件零 lint/token 违规）。
4. 本机数据目录核验（Phase 3 完成后执行）：
   - 检查 `chats/`、`graph/`、`epistemic/`、`jobs/`、`index/` 均为空，`maintenance-state.json` 不存在，`auth.json` 完好，`data.bak-2026-12-13` 存在，且 `data/prompts/`（含 `shared/10-voice.md`）原样保留未被改写。
   - 使用 `node -e` 校验 `data/settings.json` 与 `data/curriculum/courses.json` 均可 JSON 解析，`settings.json` 中 `agent.teachingPace === "concise"`、`models.strong.thinkingLevel === "medium"`、`models.cheap.thinkingLevel === "low"`、`models.vision.thinkingLevel === "low"`、无 `compaction.thresholdTokens`；且 `courses.json` 中第 1、2 章均为 `materializationStatus === "skeleton"`、`nodeIds.length === 0`。

### P4.3 桌面端 AppImage 重新构建说明
本机运行的是打包后的 Linux AppImage（详见 [local-linux-install.md](file:///home/devme/src/workspace/Dtudy/docs/local-linux-install.md)）。Phase 3 的 `settings.json` 与已定稿的 `data/prompts/shared/10-voice.md` 会立即生效（无需重打包），但 **Phase 1 的仓库代码改动与 Phase 2 的仓库内置 Prompt 改动不会自动生效于旧 AppImage**。全部代码验证通过后，需按需执行标准打包流程并替换安装路径下的 AppImage（执行前需确认本机 Electron/AppImage 缓存及用户是否要求立即重新打包）：
```sh
npm run build
node scripts/build-server.mjs
node scripts/smoke-server.mjs --electron
npx electron-builder --linux --x64 --publish never
```
随后将 `dist/LearnHarness-<version>-x86_64.AppImage` 复制覆盖至 `$HOME/Applications/` 中的原安装文件并重启应用。

---

## 8. 已知陷阱与回退触发条件（Pitfalls & Re-plan Triggers）

### 8.1 已知测试与架构陷阱
- Executor 不改动 `src/agent/prompts/**`，因此既有的 prompt 文本锁定测试（`tests/practice-agents.test.ts:333,359` 与 `tests/wave5-prompts-and-extraction.test.ts:107-125`）不会被 Executor 破坏。
- `tests/settings.test.ts:24` 与 `tests/teaching-pace.test.ts:41-42` 锁定源码 `FACTORY_SETTINGS.agent.teachingPace === "standard"`，**绝不可改源码默认值**，只在用户 `settings.json` 中设为 `"concise"`。
- `tests/wave5-prompts-and-extraction.test.ts:230-235` 锁定无课程、无结构字段的 legacy 节点行不能被写入 `bearer`/`canonicalKey`。
- `tests/epistemic-replay.test.ts:132-177` 锁定 `merge_into` 必须保留具名 `misconceptionTag`（如 `"confused_with_mosfet"`）与 `"confusable:*"`。
- `src/agent/**` 严守 Hexagonal 架构边界，禁止 import `src/server/**` 或 `src/store/**`（仅可从 `../../core/ports.ts` 导入端口接口）。

### 8.2 Re-plan 触发条件（遇到以下任一情况立刻停止并回报）
1. 执行 Phase 3 时发现 LearnHarness 进程仍在运行且无法自行确认关闭；
2. 任何既有测试因未预见的跨模块依赖失败；
3. 拆分或导出 `buildProberDagCatHint` 辅助函数需要变更现有公共 API 签名；
4. Phase 4 执行打包命令时遇到缺失离线缓存或网络阻断（禁止绕过校验或禁用 checksum）。

---

## 9. 执行记录（Executor 维护）

### Phase 1 — 完成（commit `7eb75e26`，`fix(graph): close the extraction, scheduling and replay loops`）

- **P1.1** `NodeRole` 增加 `"supporting"`；`upgradeLegacyGraphNode` 经 `...node` 原样保留 `nodeRole`，全库无强转回 `"concept"` 的分支。
- **P1.2** `outer-fringe.ts`：先按 `resolveTombstoneChain` 聚合有效角色（任一活跃行非 supporting 即非 supporting），仅全 supporting 的 id 移出 `activeNodeMap`；`remappedChains` 跳过 supporting 结论，过滤 supporting 前提，过滤后为空则跳过链（不产生 `blockedNodeIds` 死锁）。`daily-queue.ts`：`nodeById` 合并角色遵循同一「非 supporting 优先」规则，Step 2 开头 `if (node.nodeRole === "supporting") continue;`。`src/server/graph.ts` 已直接传 `scopedNodes`，无需改动。
- **P1.3** `extraction.ts`：
  - `ExtractionPipelineDeps` 新增可选 `derivedIndex` / `curriculumStore`（仅从 `core/ports.ts` 导入）。
  - 新增并导出 `resolveSessionExtractionScope(record, graphStore, curriculumStore?)`：读取 graph-context picks → tombstone 解析 → 节点 `courseIds` + 章节 `courseId` 汇总（首行优先、容错读取课程目录）。
  - `propositionProps` 新增 `corePolarity`，并纳入 `hasStructuredMetadata` 与 `asSessionFindings`；新增导出 `normalizeCorePolarity`（>48 字符或含句末标点 → `"positive"`）。
  - `buildScopedNodeFromExtraction(..., scope?)`：链接已有节点时严格保留 `name`/`statement`/`nodeRole`，合并 `courseIds`，保留合法旧 `corePolarity`；新语句与新名称并入 `aliases`；新建节点继承 `courseIds`，课程会话为 `"supporting"`，否则 `"concept"`，`corePolarity` 走规整函数。
  - `persistStructuredPropositionMetadata(..., scope?)`：早退条件改为 `!hasStructuredMetadata && !scope.isCourseBound`，课程会话对每个 proposition 落 scoped 行。
  - 会话与笔记两条 merge 路径均新增 `syncTouchedNodesToDerivedIndex`（以 `beforeNodes.length` 为追加边界，首行优先取 `IndexedNodeRecord`，`try/catch` 仅告警）。
  - `EXTRACTOR_INSTRUCTIONS`：每批最多 3–5 个 textbook-grade 核心命题；优先引用 `THE GRAPH SO FAR` 的 `n_…` id；明确禁止比喻/过渡句/换词复述/单例数值结论/应归入 `regime` 的适用条件。
- **P1.4** `maintenance-scheduler.ts`：deterministic extractor 的 `corePolarity` 改为 `"positive"`；强模型 prompt 改为 4–7 个内聚概念节点 + 非空 `chains` 示例（无环 DAG、`corePolarity` 短标记、中文 `surfaceTerms`、`keyPoints` 注入）。为可测性导出 `CHAPTER_EXTRACTOR_SYSTEM_PROMPT`、`buildChapterExtractionPrompt`、`buildDeterministicChapterExtractor`。
- **P1.5** `replay.ts`：新增 `GENERIC_ERROR_KIND_TAGS`（`structural`/`cue_miss`/`execution_slip`/`careless`），仅在 `demonstrated` + `directAttempt` + `hintRung === 0` 且非 `regime_bypassed` 时清除；具名 `misconceptionTag` 与 `confusable:*` 保留。
- **P1.6** `app/api/chats/route.ts`：以 `getGraph`（首行权威）构建 canonical 映射 + tombstone 解析；标题式 pick（`statement === name` 或空）由服务端补全真实 `statement`/`name` 并规范化 id；`chapterId` 分支与链构建共用同一视图。`chat-handler.ts`：`buildProberDagCatHint` 改用 `readScopedNodesSafe()`、严格首行优先、全 supporting 才排除；新增并导出纯函数 `selectDagCatCandidateIds`——picked 仅扩展「直接、未掌握（`belief < 0.75`）、非 supporting」先修前提，禁止下游与已掌握邻居；无 picks 时排除 supporting。
- **决策/偏差记录**：
  1. `app/**` 受 ESLint 架构法约束只能 import `@/src/core` 与 `@/src/server`；`getGraph` 属 server-only core 模块，故在 `src/server/graph.ts` 重新导出并从 `@/src/server` 导入（等价于计划中的 `@/src/core` 导入，不破坏六边形边界）。
  2. `tests/extraction.test.ts` 的 `EXTRACTOR_INSTRUCTIONS` 逐字节哈希因 P1.3.7 的获批 prompt 收紧而重新基线为 `1afdb156…`（仍为逐字节锁定，未删除任何断言）。
  3. `derivedIndex.syncIncremental` 在 audit 锁内、`persistStructuredPropositionMetadata` 与 `settleGraphLayout` 之后 `await`，保证索引只看到已定型的节点行。
- **P4.1 新增/补全测试**：`tests/mpc-scheduler.test.ts`（supporting 不进 fringe/queue、不作前提死锁/暖场、同名 concept 行优先）、`tests/epistemic-replay.test.ts`（通用错误标签清除、具名/confusable 保留、hinted 不清除）、`tests/wave5-prompts-and-extraction.test.ts`（课程继承 + supporting + 极性、链接保身份并合并 aliases、derivedIndex 同步、笔记/普通会话保持 concept + legacy 行不变）、`tests/graph-context.test.ts`（服务端 hydration + `selectDagCatCandidateIds`）、`tests/consolidation-graph-ci.test.ts`（4–7 节点/非空 chains prompt + deterministic 极性）。
- **Phase 1 定向验证**：`tsc --noEmit` 0 error；`eslint`（全仓）0 error；`node scripts/check-ui-tokens.mjs` OK；`mpc-scheduler`、`epistemic-replay`、`extraction`、`wave5-prompts-and-extraction`、`graph-context`、`session-lifecycle`、`consolidation-graph-ci`、`graph-telemetry` 全部通过。

### Phase 3 — 完成（本机数据目录，无仓库提交）

1. **进程门禁**：`pgrep -af "LearnHarness|learnharness"` 与 `standalone/server.js` 均无运行实例（仅 pgrep 自身命令行匹配）；未强杀任何进程。
2. **备份**：`/home/devme/.config/LearnHarness/data` → `data.bak-2026-12-13`（1.9M，完整复制）。
3. **章节重置**：仅 `ch_PHY1262_1_0c6c92`（15 → 0）与 `ch_PHY1262_2_c1f91d`（16 → 0）改为 `materializationStatus: "skeleton"`、`nodeIds: []`；与备份逐字段比对后仅这 4 处差异；章节总数 66 不变，`keyPoints`/标题/顺序等元数据原样保留。
4. **清空运行目录**：`chats/`、`graph/`、`epistemic/`、`jobs/`、`index/`（含 `derived.sqlite`）均为空；`maintenance-state.json` 已删除；`plugins/`、`local-projects/`、`prompts/` 保留。
5. **配置修正**：`data/settings.json` 写入计划指定内容（`agent.teachingPace: "concise"`、strong `medium`、cheap/vision `low`、保留 `shared/10-voice.md` 覆盖、移除 `compaction.thresholdTokens`）。
- **核验**：`data/prompts/shared/10-voice.md` SHA-256 前后一致（`a71b8495…`），`auth.json` SHA-256 未变（`d3c560ad…`），`data.bak-2026-12-13` 存在；`settings.json` / `courses.json` 均可 JSON 解析且断言全部通过。

### Phase 4 — 完成（验证矩阵）

- `npm run typecheck` → exit 0，零 TypeScript 报错。
- `npm run lint`（`eslint .` + `scripts/check-ui-tokens.mjs`）→ exit 0，零 lint / token 违规。
- `npm test` → exit 0，全量 **6126 例：6122 pass / 4 环境固有跳过 / 0 fail**（新增 14 例覆盖 P4.1 全部条目）。
- 首轮全量运行出现 3 例与本次改动无关的 spawn 超时抖动（`tests/custom-provider-restart.test.ts` 2 例、`tests/job-delivery-recovery.test.ts` 1 例）；两文件单独重跑均全绿（8/8、18/18），第二轮全量运行 0 fail。
- 本机数据核验（P4.2.4）全部通过（见 Phase 3 记录）。
- **P4.3 未执行**：AppImage 重新打包需用户确认本机 Electron/AppImage 缓存与「是否立即重打包」，且会覆盖 `$HOME/Applications/` 下的安装文件；本计划将其保留为待用户批准的后续动作。
