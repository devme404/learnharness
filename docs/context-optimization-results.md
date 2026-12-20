# Context 优化结果报告（Phase 0–10）

- 报告版本标记：`context-optimization-results-v1`（与本文件同版本标记）
- 基线：`c7364b9f`（第一批 Phase 0–2 与第二批 Phase 3–4 的已知基线文档提交）
- 已知阶段提交：Phase 5 台账 `8308e3ac`、Phase 5 接入与 Phase 6 加固 `926a1c15`、Phase 6 Schema/回收 `d03ed8ea`、Phase 7 侧聊 `297c68d7`、Phase 8 前缀 `ef298bec`、Phase 9 动态容量 `fbf8e1fc` 与 `5d3f4adc`、Phase 10 工具回放 `793fa267`、Phase 10 严格门禁 `3ce4a2e3`
- 提交说明：Phase 9 相关模块已提交 `fbf8e1fc` 与 `5d3f4adc`，仍默认关；Phase 10 未获放行。本报告对应的文档提交仅包含计划索引、压缩账目与结果报告。
- 结论边界：以下区分“已实现（代码/测试/离线门禁）”与“待验收（真实质量、真实渠道、真实压缩恢复、长期归因）”。保守能力限制：不保证自然语言承诺均被识别；未证实可恢复或低相关的层保留原文；未证实可缩短的 Schema 保留原文；Phase 8 按字节不变且仅作观测，不主张缓存收益。已完成三项初版合成试跑，不等同于完整盲评；通用目标与归因约束已在 `63dbe283` 中改为常驻，初版试跑不代表最终版。Phase 10 未获放行。未宣称教学等价、默认启用、真实节省或账单下降。未写入个人真实历史数据、个人测量数字或绝对路径。

## 1. 交付状态（Phase 0–10）

| 阶段 | 交付状态 | 开关/入口 | 回退与保守行为 | 对应结构测试 |
| --- | --- | --- | --- | --- |
| Phase 0 冻结基线 | 已实现离线只读回放、62 场景合成登记、脱敏机制；真实历史回放与盲评待验收 | `scripts/context-replay.ts`、`scripts/context-blind-review.ts` | 不改变线上构建；源读取异常停止并保留只读数据；历史固定回放与反事实分开 | `tests/context-replay.test.ts`、`tests/context-blind-review.test.ts` |
| Phase 1 成本账与 usage 锚点 | 已实现离线成本/校准聚合与默认关影子观察；真实分渠道成本、估算误差与真实候选计费待验收 | `LH_USAGE_OBSERVATION=1`（默认关）；`scripts/context-cost.ts`、`scripts/context-calibration.ts` | 未知/缺失/未定价保持未知或下界，不伪造 $0；shadow 失败不阻断请求；取消变量即关闭 | `tests/usage-observation*.test.ts`、`tests/context-cost.test.ts`、`tests/context-calibration.test.ts` |
| Phase 2 实际工具门控 | 已实现默认关说明裁剪与默认生效性能索引/源缓存；真实工具质量对照待验收 | `LH_CONTEXT_TOOL_GUIDANCE=1`（默认关）；历史反向索引与静态源缓存为性能路径 | 只裁不适用说明，不改工具注册/权限；已有禁用规则与启用覆盖保留；取消变量或恢复旧实现 | `tests/context-tool-guidance.test.ts`、`tests/context-history-index.test.ts` |
| Phase 3 近期证据 | 已实现默认关优化投影与默认生效证据读缓存；真实恢复率与多轮盲评待验收 | `LH_CONTEXT_EVIDENCE=1`（默认关）、`LH_CONTEXT_EVIDENCE_CACHE`（默认开；未设置或 `1` 开启，显式 `0` 或其他显式值关闭，下次读取清缓存） | 可见性不确定不去重；原文/来源/修复关系保留；缓存只读且可显式关闭（热读仍逐项安全打开并用文件句柄 stat 复核，命中跳过正文读取与解析）；空可见消息不作去重收益声明 | `tests/recent-evidence-phase3.test.ts`、`tests/evidence-read-cache.test.ts`、`tests/recent-evidence-server.test.ts`、`tests/context-evidence-compare.test.ts` |
| Phase 4 课程范围 | 已实现默认关局部范围投影与只读对比脚本；真实 token/往返与多节点召回待验收 | `LH_CONTEXT_SCOPE=1`（默认关） | 仅内置活跃练习命中时投影目标/授权前置/确认混淆；其余情况按原因回退全量授权范围；权限不扩大；受限回退显式 | `tests/scope-projection.test.ts`、`tests/turn-scope-projection.test.ts`、`tests/context-scope-compare.test.ts` |
| Phase 5 教学规则台账 | 已实现默认关逐条台账、Practice 能力门控、单规则回退与 62 场景结构保护；真实教学盲评待验收 | `LH_CONTEXT_RULES=1`；`LH_CONTEXT_RULES_FALLBACK=<ruleId,...>` | 源摘要变化/缺失、未解决冲突、台账无效回退原组合；启用用户覆盖保持原文；提示/验证/停止/安全规则保留 | `tests/context-prompt-rules.test.ts`、`tests/context-agent-integration.test.ts`、`tests/context-release.test.ts` |
| Phase 6 Schema 与工具输出回收 | 已实现默认关稳定分组与纯请求视图可逆回收、离线工具回放；真实调用成功率/恢复验收待验收 | `LH_CONTEXT_TOOL_SCHEMA=1`、`LH_CONTEXT_TOOL_OUTPUT=1`（默认关） | 未证实可缩短的 Schema 保留原文；仅紧张压力+已确认渠道+可见完全重复原始载荷才回收，否则原样返回；不截断大输出；不修改持久化历史 | `tests/context-tool-context.test.ts`、`tests/context-agent-integration.test.ts`、`tests/context-tool-replay.test.ts` |
| Phase 7 侧聊上下文 | 已实现默认关七类意图选择、保守扩大、普通/ACP 独立开关与公开来源标记；真实渠道隔离验收待验收 | `LH_CONTEXT_SIDE_CHAT=1`、`LH_CONTEXT_SIDE_CHAT_ACP=1`（默认关） | 信息不足/未分类扩大原已授权公开课程；私有答案/隐藏评分/未公开解析隔离；普通侧聊保持无工具；主会话原始增量不改写 | `tests/side-chat-phase7.test.ts` |
| Phase 8 稳定前缀与缓存 | 已实现默认关纯内存稳定前缀布局、分渠道断点策略与脱敏缓存 usage 账目；真实分渠道缓存命中/成本待验收 | `LH_CONTEXT_PREFIX=1`（默认关） | 仅当新布局与既有系统提示逐字节相同才采用；Claude Code/ACP 保持原顺序；未知 provider/插件/未知类型回退原文；缺失缓存字段保持 `null`；仅观测，不主张缓存收益 | `tests/context-prefix.test.ts`、`tests/context-agent-integration.test.ts` |
| Phase 9 动态容量与分级回收 | 已提交 `fbf8e1fc` 与 `5d3f4adc`（默认关）；已实现容量规划、保护项、显式过载、摘要说明与 provenance；真实硬上限校验含实际工具与动态内容；真实压缩恢复与 7 天样本待验收 | `LH_CONTEXT_CAPACITY=1`（默认关） | 未知窗口保留配置阈值与未知标记；保护项/尾窗/摘要预留显式；不保证自然语言承诺均被识别；未证实可恢复或低相关的层保留原文；无法推进不重复摘要；不提交超硬容量或丢失保护项的摘要；预检过载显式拒绝且保留历史 | `tests/context-capacity-phase9.test.ts`、`tests/context-final-capacity.test.ts` |
| Phase 10 全面回归与长期归因 | 已实现本地只读工具回放聚合与严格 fail-closed 离线发布门禁；未获放行；真实 62 场景盲评、人工复核、24h/7d 长期归因、真实候选计费与分渠道成本对照待验收 | `scripts/context-tool-replay.ts`、`scripts/context-release.ts`（离线，无线上开关） | 62 场景只算覆盖不算通过；自动/人工/长期分开；缺配对证据、置信区间、未知成本、样本不足、阶段缺失或全禁用均保留基线/阻止放行；不输出原文/标识/路径/哈希；Phase 10 未获放行 | `tests/context-tool-replay.test.ts`、`tests/context-release.test.ts` |

## 2. 实际开关、回退与过渡路径

所有第三、四批线上行为均为独立环境变量开关，默认关；未设置或值不是精确 `1` 走原路径。开关互不依赖，无需 schema 迁移或长期重索引。取消任一开关恢复对应旧路径，原聊天、任务、事件、证据档案、图谱、用户覆盖与本地诊断文件不被删除，manifest 只读保留。

| 过渡双路径 | 维护角色 | 启用条件 | 移除条件 | 当前状态 |
| --- | --- | --- | --- | --- |
| Phase 5 原 `composeInstructions` 缓存/直接组合 vs 规则台账组合器 | Dtudy 上下文模块维护者 | 仅在独立开关打开、源摘要校验通过、无未解决冲突且 62 场景结构保护与后续盲评门禁满足后按阶段启用 | 规则台账稳定且完成真实质量验收后，移除旧组合分支与临时回退分支，仅保留单一组合路径；单规则回退保留至规则稳定 | 双路径保留，开关默认关 |
| Phase 6 原始工具数组/请求视图 vs 稳定分组与输出回收 | Dtudy 工具上下文维护者 | 分组在工具清单契约结构测试通过后可按阶段启用；输出回收另需真实恢复校验与容量紧张证据 | 工具分组稳定后移除旧顺序分支；回收在真实恢复/调用成功率验收通过并稳定后移除旧直通分支 | 双路径保留，两个开关默认关 |
| Phase 7 原公开课程全量侧聊上下文 vs 意图选择上下文与公开标记 | Dtudy 侧聊模块维护者 | 普通与 ACP 分别通过隔离测试，且生效前完成对应渠道真实交互验收 | 两类渠道均稳定且私有泄漏为 0、回主会话边界验收通过后，移除旧装配/标记分支 | 双路径保留，两个开关默认关 |
| Phase 8 原提示布局/断点 vs 分渠道稳定前缀布局 | Dtudy 前缀与缓存维护者 | 各渠道分别通过前缀稳定性、断点与缓存字段验收；不跨渠道外推断言 | 各渠道真实缓存与质量门禁通过并稳定后，逐渠道移除旧布局分支；未知/插件回退分支保留 | 双路径保留，开关默认关 |
| Phase 9 旧阈值压缩路径 vs 动态容量规划与过载报告 | Dtudy 压缩与容量维护者 | 已提交 `fbf8e1fc` 与 `5d3f4adc` 且仍默认关；保护项零丢失、真实压缩恢复与过载场景验收通过后才可评估启用 | 真实压缩恢复与长期证据稳定后，移除旧阈值/回收顺序分支；保护项与不可恢复回退保留 | 已提交 `fbf8e1fc`、`5d3f4adc`，开关默认关，尚未获放行 |
| Phase 10 快速离线观察/单版本聚合 vs 配对证据严格门禁 | Dtudy 发布门禁维护者与上下文维护者 | 仅在配对基线/候选、人工复核、24h/7d 复测、分渠道成本与置信区间齐全后允许 `proceed` | 所有阶段稳定且双路径清理完成后，旧临时脚本/单版本路径仅保留历史只读或移除；未知/缺失处理不可移除 | 严格门禁已实现，默认阻断/保留基线，Phase 10 未获放行 |

临时路径不得写双份学习状态、不得产生重复后台任务、不得把私有内容自动并入主会话。维护角色沿用现有代码评审、配置发布与运维流程，不新增审批流程。

## 3. 62 场景与 12 维质量对照

### 3.1 已实现的结构检查

- 冻结合成场景登记共 62 个，覆盖方案规定的各类边界；Phase 5 规则台账的场景引用均登记在案，并在 62 场景上做结构保护检查（提示、验证、停止、安全与教学语义保留）。
- Phase 10 门禁将 62 个登记场景明确视为“覆盖”，不自动计为已评估或已通过；场景评估结果缺失、无效、失败或严重退化分别阻塞或停止/回退。
- 12 个固定质量维度为：正确、基础、动机、推导、诊断、适应、验证、迁移、连续、效率、清晰、边界。门禁按维度独立汇总场景覆盖、自动盲评与人工复核，长期归因单独报告；维度没有完整配对证据时不得声称等价。

### 3.2 待验收

- 完整真实多轮教学盲评、人工复核与 12 维逐项对照尚未形成配对的基线与候选结果；自动评委只能辅助，不能替代人工或唯一结论。
- 未观察到显著差异不构成等价证明；当前门禁对缺失/不足证据默认保留基线。
- 侧聊、长会话、压缩、跨会话、工具失败恢复和权限限制等真实场景仍需按发布门禁补齐，不以合成结构测试替代。

### 3.3 已完成的三项初版合成试跑（与完整盲评缺失区分）

- 已完成三项初版合成试跑：`guess-cond-prob`、`hint-level-one`、`long-drift`；均为非个人合成数据，不使用真实个人历史。
- 试跑形式：双方各两轮纯口头、无工具；每题一对回答由同一模型生成，左右位置互换两次自动评分。三项合计三对比较；三对不等于六个独立样本，不能据此作独立样本统计或等价结论。
- 初版试跑记录：无严重失败；效率维度候选 1 胜 / 基线 3 胜 / 2 平；边界记录 1/2/3；效率与边界仍有风险。
- 通用目标与归因约束已在 `63dbe283` 中改为常驻，初版试跑不代表最终版；完整盲评（62 场景、12 维配对、人工复核与长期复测）仍缺失，Phase 10 未获放行。

## 4. 三层评测与长期归因

| 层 | 已实现 | 待验收/限制 |
| --- | --- | --- |
| 确定性回放 | 本地只读 as-of 回放、结构隔离、无副作用与脱敏聚合测试；工具使用回放只在显式只读源目录上按消息顺序检查配对、参数差异、压缩可见性与模拟回收上界 | 真实历史回放样本覆盖仍有限；工具回放可能没有 7 天样本或真实压缩，未必包含可回收的重复工具输出；失败率只作观察，不作为新版本质量证据 |
| 多轮盲评 A/B | 盲评数据包/聚合结构与 Phase 10 结构门禁已实现；自动评分与人工复核分层；已完成三项初版合成试跑（`guess-cond-prob`、`hint-level-one`、`long-drift`） | 初版试跑仅为三对、双方各两轮纯口头无工具、同一模型左右互换两次自动评分，三对不等于六个独立样本；通用目标与归因约束已在 `63dbe283` 中改为常驻，初版不代表最终版；完整真实自动盲评、人工复核与 62 场景 12 维配对结论仍未完成，自动评分仅作辅助 |
| 长期复测与归因 | 复用现有 24 小时/7 天独立无提示复测口径的离线观察折叠；门禁要求正确保持、高置信错误复发与角色分项的非退化配对证据和置信区间 | 真实 24 小时与 7 天的足量样本、长期归因与高置信错误复发结论均缺失；样本不足时门禁保留基线并阻断发布 |

长期归因缺失并不因短期结构通过而消失；效率收益不能抵消质量或长期保持下降。当前没有真实候选计费、真实 7 天样本或真实压缩恢复样本可报告，本报告不使用任何个人真实历史聚合数字。

## 5. 真实 usage、估算误差与分渠道成本

### 5.1 已实现

- 真实 usage 锚点与影子观察代码默认关，记录缺失字段保持 `null`；成本聚合区分 API 估计、订阅逻辑用量、Claude Code/ACP 未定价以及自定义端点未知成本。已知美元在存在未知/订阅/未定价调用时仅作为下界，不写成账单承诺。
- 校准脚本仅从本地 shadow 请求按 `requestId` 去重，排除失败、ACP、未校准与不完整 usage 样本，按中英文、公式、代码、图像、工具 Schema 分组报告“整请求估计”相对完整供应商提示 usage 的误差；组间可重叠，缺失计数单列，不发布单一校准系数，也不声称获得真实分项 token。
- 离线回放路径不含真实工具往返、CPU、I/O、存储与延迟的完整观测，缺失保持未知而非 0。

### 5.2 待验收与限制

- 真实按供应商、角色、渠道、请求类型的成本分解仍需在授权本地数据上按只读命令生成；本报告不记录个人测量数字，不用估计替代真实账单。
- 分渠道成本与估计误差（API、订阅、Claude Code、ACP、自定义）尚未完成配对对照；跨供应商不套用同一缓存拆分或单价口径。
- 校准范围仅支持整请求总量对照，不能声称各分类真实 token 已测得；历史聊天不保存完整 wire 请求，转录级校准存在系统性误差。
- 无真实候选计费对照，不能宣称任何成本节省或账单下降；未知成本在 Phase 10 门禁中直接阻断放行并保留基线。

## 6. 缓存分渠道、范围与工具/Schema、侧聊、压缩保护

### 6.1 缓存与前缀

- 已实现纯内存稳定前缀分区、分渠道断点策略（API、订阅 provider-managed、Claude Code cli-owned、ACP session-owned、自定义 endpoint-unknown）、前缀哈希与缓存 usage 字段拆分（未缓存输入、缓存读、缓存写、1 小时写子集、输出；缺失为 `null`）；新布局与既有系统提示逐字节相同才采用，按字节不变，仅作观测，不主张缓存收益。
- 待验收：真实 API/订阅/Claude Code/ACP/自定义渠道的前缀稳定性、断点行为、缓存失效条件、缓存命中与成本字段；当前仅有单元/合成夹具，不将一种渠道结论外推至另一种。缓存命中改善不得以证据召回、规则缺失或即时覆盖延迟为代价；临时覆盖仍为后缀并当轮生效。

### 6.2 范围（10 到 1000 节点）与工具/Schema

- 已实现只读范围对比脚本的合成模式覆盖 10/100/500/1000 节点及既有方案合成基线记录，并有局部投影/权限回退结构测试；本次未采集新的真实 token、延迟、构建往返或前置召回数字，不把合成基线写成真实测量。
- 待验收：真实课程图谱上的目标/直接前置/混淆召回、越权节点为 0、用户显式选择丢失为 0、受限回退原因与范围往返成本。全局规划与执行局部化分别验证。
- 工具/Schema：已实现稳定分组保持每个工具对象、描述、约束与示例逐字节不变，未证实可缩短的 Schema 保留原文；可逆回收只在已验证紧张压力与可见完全重复原始载荷下进行，不截断大输出（含 50KB `read`），不改变活动/证明/引用/版本配对。离线工具回放只描述真实消息前缀上的模拟上界，不代表线上容量紧张或实际节省。
- 待验收：真实工具调用成功率、参数正确率、Schema 约束遵守率、回收后恢复成功率与失败恢复数；当前没有真实压缩恢复样本，历史回放也未必出现可回收重复载荷。

### 6.3 侧聊

- 已实现普通与 ACP 独立默认关开关、七类意图确定性分类（无额外模型）、防剧透公开课程边界选择、信息不足保守扩大、私有答案/隐藏评分/未公开解析隔离、普通侧聊无工具、ACP 仅原生 handoff 应用且主记录不变、回主会话显式来源与公开可见性标记。
- 待验收：真实普通与 ACP 渠道的权限/工具/历史/生命周期交互、跨会话私有隔离与回主会话边界；当前以合成夹具与离线 ACP 流程测试为主，不宣称真实侧聊零泄漏已验收。

### 6.4 压缩保护、过载与摘要

- 已提交 `fbf8e1fc` 与 `5d3f4adc`（仍默认关）；已实现动态容量规划、触发阈值与硬容量分离、usage 锚点不重复计提示、未知窗口保守标记、结构化保护项、显式过载报告/预检拒绝、不可推进裁剪不重复摘要、摘要后重估算拒绝超限/丢保护项/桥接失败、容量说明提示避免重复常驻与保护事实。真实硬上限校验包含实际工具 Schema 与动态内容（当前轮输入、证据、覆盖层等），对应补充测试 `tests/context-final-capacity.test.ts`。保守限制：不保证自然语言承诺均被识别；未证实可恢复或低相关的层保留原文。压缩账目字段见 [compaction-accounting.md](./compaction-accounting.md)。
- 待验收：真实压缩会话中的保护项零丢失、关键推理原文与来源恢复率、摘要重复显著项对照、真实过载与接近模型硬上限场景；当前仅有合成单元/服务测试。已知真实历史回放可能没有 7 天样本或真实压缩，未必有可回收工具输出，不能据此宣称恢复率或实际节省。

## 7. 结构检查与本地只读命令

本次文档交付前执行的验证（使用相对路径，不接触真实记录、data/、私有覆盖、凭据或网络；未调用额外模型）：

```bash
NODE_ENV=test node --import tsx --import ./tests/setup/isolated-data.ts --test \
  tests/context-prompt-rules.test.ts tests/context-agent-integration.test.ts \
  tests/context-tool-context.test.ts tests/side-chat-phase7.test.ts \
  tests/context-prefix.test.ts tests/context-capacity-phase9.test.ts \
  tests/context-final-capacity.test.ts tests/context-tool-replay.test.ts
NODE_ENV=test node --import tsx --import ./tests/setup/isolated-data.ts --test \
  tests/context-release.test.ts
npx tsc --noEmit --incremental false
npx eslint src/agent/prompt-rules.ts src/agent/tool-context.ts \
  src/agent/context-prefix.ts src/core/side-chat-context.ts \
  src/core/context-capacity.ts scripts/context-release.ts \
  scripts/context-tool-replay.ts tests/context-prompt-rules.test.ts \
  tests/context-tool-context.test.ts tests/side-chat-phase7.test.ts \
  tests/context-prefix.test.ts tests/context-capacity-phase9.test.ts \
  tests/context-final-capacity.test.ts tests/context-release.test.ts \
  tests/context-tool-replay.test.ts
git diff --check
```

上述指定的合成/结构测试、TypeScript 检查、定向 ESLint 与差异空白检查均通过。它们只证明结构、隔离、确定性、脱敏与默认关回退契约，不构成真实教学质量、真实节省、真实渠道缓存或真实压缩恢复的验收。

如需在授权本机对真实历史做只读聚合，仅运行审核过的本地只读 CLI，并显式传入只读路径占位符；输出只保留脱敏聚合，禁止提交原始记录、个人测量结果或绝对路径：

```bash
node --import tsx scripts/context-replay.ts scenarios
node --import tsx scripts/context-replay.ts replay --source <read-only-chats-dir>
node --import tsx scripts/context-cost.ts --source <read-only-chats-dir> [--jobs <read-only-jobs-dir>]
node --import tsx scripts/context-calibration.ts --source <read-only-requests.jsonl>
node --import tsx scripts/context-followup.ts --source <read-only-chats-dir> --events <read-only-events.jsonl>
node --import tsx scripts/context-evidence-compare.ts --source <read-only-chats-dir>
node --import tsx scripts/context-scope-compare.ts --synthetic
node --import tsx scripts/context-scope-compare.ts --source <read-only-chats-dir> --graph <read-only-graph-dir> --courses <read-only-courses.json>
node --import tsx scripts/context-tool-replay.ts --source <read-only-chats-dir>
node --import tsx scripts/context-release.ts --input <sanitized-release-input.json>
```

## 8. 发布限制、停止条件与回退记录

- 当前发布意见：**不放行新行为、保持基线**；Phase 10 未获放行。Phase 0–10 的完整真实 62 场景 12 维配对盲评/人工复核、24 小时与 7 天长期归因、真实分渠道成本与缓存验证、真实压缩恢复/保护验收、真实侧聊隔离与工具调用成功率均未齐备；已完成的三项初版合成试跑不等同于完整盲评，通用目标与归因约束已在 `63dbe283` 中改为常驻，初版试跑不代表最终版；Phase 10 严格门禁对缺失/不足/未知证据按设计阻止 `proceed` 并保留基线。
- 保守能力限制：不保证自然语言承诺均被识别；未证实可恢复或低相关的层保留原文；未证实可缩短的 Schema 保留原文；Phase 8 按字节不变且仅作观测，不主张缓存收益。
- 已知真实回放没有 7 天样本或真实压缩，未必存在可回收工具输出；无真实候选计费；现有触发器与回收器只支持部分触发条件（例如范围局部化、证据可见去重、规则 Practice 门控、工具输出回收、动态容量触发均有明确前置条件，其他情况保守回退原路径）。这些是待验收缺口，不是等价证据。
- 停止条件沿用方案 §15.4：出现保护信息丢失、关键证据不可恢复、错误证据强化、私有答案或权限泄漏、Schema 调用可靠性下降、缓存导致成本失控、长期复测理解/保持下降、无法解释的非确定性、未知成本失控或样本不足却宣称等价时，立即停止推进并回退相关独立开关；涉及隐私/权限先隔离缓存与索引再复核。
- 回退记录：当前全部第三、四批新行为默认关，未在真实流量中启用，因此没有因真实事故触发的回退事件；最近一次已知基线文档回退记录为 `c7364b9f` 所载 Phase 3–4 状态。本次仅将 Phase 3 证据读缓存改为默认生效（显式 `0` 或其他非 `1` 值关闭并在下次读取清缓存），其余原默认关开关继续默认关闭，教学放行状态不变。回退以阶段开关为单位，不删除原始数据、证据档案、旧版本或 manifest。
- 上线前置：在已提交 `fbf8e1fc` 与 `5d3f4adc` 的 Phase 9 模块基础上，按本机只读命令生成脱敏配对聚合，补齐全量真实盲评（三项初版合成试跑不能替代），经自动盲评（辅助）、人工复核与 24h/7d 长期复测独立通过，按渠道验证缓存与成本，完成真实压缩恢复与工具/侧聊验收，再由 Phase 10 门禁输出 `proceed`；未通过前继续保持默认关与基线行为，Phase 10 未获放行。未执行任何 push。

## 附录　最终工程回归与合成试跑

代码版本 `63dbe283`。全量回归共 8114 项，通过 8110 项，跳过 4 项，失败 0 项。TypeScript、全仓库 lint、两个离线评测脚本的单独 lint 和差异空白检查均通过。定向测试记录见[工程验证记录](./context-optimization-verification.md)。

加固后使用同一组三个合成案例再次对照。两臂仅切换 `LH_CONTEXT_RULES`，均采用不计时、非章节、非分组、无实验工具的内置练习提示。用 opencode-go / deepseek-v4.1-flash 在无工具条件下模拟两轮口头引导，第二轮加入对应的第一轮答复和固定追问。每个案例产生一对回答，同一模型作为自动评委，隐藏方案身份并交换左右位置再评一次。表中每行共六次判断，只有三对回答，不能视作六个独立样本。两次完整试跑之间有一次因输出格式无效而中止，未纳入评分。初始超时也未计分。

| 维度 | 候选较好 | 基线较好 | 持平 |
| --- | ---: | ---: | ---: |
| 正确 | 0 | 0 | 6 |
| 基础 | 0 | 1 | 5 |
| 动机 | 2 | 0 | 4 |
| 推导 | 0 | 1 | 5 |
| 诊断 | 3 | 1 | 2 |
| 适应 | 1 | 1 | 4 |
| 验证 | 1 | 0 | 5 |
| 迁移 | 0 | 1 | 5 |
| 连续 | 1 | 0 | 5 |
| 效率 | 2 | 3 | 1 |
| 清晰 | 2 | 2 | 2 |
| 边界 | 2 | 2 | 2 |

自动评委没有标记严重失败。基础、推导、迁移、效率仍有偏向基线的信号。试跑不覆盖真实工具执行，仅用于定位风险。62 个场景的结构检查不能代替全量多轮教学盲评。人工复核与长期配对样本缺失，发布决定维持 `blocked / keep-baseline`。
