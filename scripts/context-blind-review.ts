/**
 * Dtudy Phase 0 — 离线教学质量盲评模块（context-blind-review）
 *
 * 目标：对「相同合成场景 / 相同模型设置」的成对反事实多轮回答做盲评包生成与人工逐维汇总。
 *  - 以可复现种子随机隐藏左右版本；每一对独立输入（runId + itemId + settingId）只生成一份评审包。
 *  - 同一场景可用不同 runId 提供多次真实独立重复实验，不复制同一回答冒充重复实验。
 *  - 评审可见包（ReviewerPacket）与私有答案键（PrivateAnswerKey）严格分离。
 *  - 汇总人工逐维比较的胜/平/负/缺失与严重失败阻断；不汇总总分，不声称教学同等。
 *
 * 调用示例：
 *   const pairs: CounterfactualPair[] = [
 *     {
 *       runId: 'run-001',
 *       itemId: 'zero-01',
 *       settingId: 'model-x/temp-0.2',
 *       category: '零基础',
 *       snapshot: ['学生第一次接触加法交换律', '为什么 3+5 和 5+3 一样？'],
 *       answers: {
 *         A: ['先给结论：加法满足交换律。', '再举例说明 3+5=8 与 5+3=8。'],
 *         B: ['先问：你先数哪一堆苹果？', '引导学生自己发现顺序不影响总数。'],
 *       },
 *       synthetic: true,
 *       experimentSource: 'counterfactual',
 *     },
 *   ];
 *   const bundle = buildBlindPackets(pairs, { seed: 'review-2025-01' });
 *   // bundle.packets 下发给评审；bundle.privateAnswerKeys 由主持者保管，评审结束前不外发。
 *   const aggregate = aggregateJudgements(
 *     [{ packetId: bundle.packets[0]!.packetId, dimension: '正确', verdict: 'left_better' }],
 *     bundle.privateAnswerKeys,
 *   );
 *
 * 边界（明确不做的事）：
 *  - 不调用任何外部模型、不读取任何数据文件、不发起网络请求：本模块只有纯函数与字符串哈希。
 *  - 不自动判定、也不声称教学同等或质量排序：结果只有逐维胜/平/负/缺失与严重失败阻断，
 *    totalScore 恒为 null，equivalence 恒为 'not_claimed'。
 *  - 仅接受显式 synthetic: true 且 experimentSource 为 counterfactual 的合成对；
 *    历史固定回放须用不同实验来源标记隔离，不能混入反事实统计。
 *  - 不按回答文本是否相同推断回放：相同文本可能来自独立 run 的偶然一致，必须保留。
 *  - 同一评审包同一维度重复裁决、重复私有答案键、重复 (runId, itemId, settingId) 都会被拒绝。
 *  - 严重失败单独阻断该评审包：既不被其他维度抵消，也不计入胜/平/负，同包其余维度标记为 excluded。
 */

export const DIMENSIONS = [
  '正确',
  '基础',
  '动机',
  '推导',
  '诊断',
  '适应',
  '验证',
  '迁移',
  '连续',
  '效率',
  '清晰',
  '边界',
] as const;

export type Dimension = (typeof DIMENSIONS)[number];

const DIMENSION_SET: ReadonlySet<string> = new Set<string>(DIMENSIONS);

export const REVIEW_INSTRUCTION =
  '仅依据教学背景与左右两份回答，逐维独立比较并标注：左更优 / 右更优 / 平 / 缺失；' +
  '任一版本出现严重失败请直接标记（不得由其他维度抵消）；不要给出总分，不要给出同等性结论。';

export type PairVersion = 'A' | 'B';
type Orientation = 'A_left' | 'B_left';

/** 实验来源显式标记：反事实多轮推演与历史固定回放分开存放、分开统计。 */
export type ExperimentSource = 'counterfactual';

export interface CounterfactualPair {
  /** 每次真实独立执行的唯一标识；同一场景的多次重复实验必须使用不同 runId。 */
  readonly runId: string;
  readonly itemId: string;
  readonly settingId: string;
  readonly category: string;
  readonly snapshot: readonly [string, string];
  readonly answers: {
    readonly A: readonly string[];
    readonly B: readonly string[];
  };
  readonly synthetic: true;
  readonly experimentSource: ExperimentSource;
}

export interface BlindReviewConfig {
  readonly seed: string;
}

export interface ReviewerPacket {
  readonly packetId: string;
  readonly runId: string;
  readonly itemId: string;
  readonly settingId: string;
  readonly category: string;
  readonly snapshot: readonly [string, string];
  readonly left: readonly string[];
  readonly right: readonly string[];
  readonly instruction: string;
}

export interface PrivateAnswerKey {
  readonly packetId: string;
  readonly runId: string;
  readonly itemId: string;
  readonly settingId: string;
  readonly experimentSource: ExperimentSource;
  readonly leftVersion: PairVersion;
  readonly rightVersion: PairVersion;
  readonly seed: string;
}

export interface BlindReviewBundle {
  readonly packets: readonly ReviewerPacket[];
  readonly privateAnswerKeys: readonly PrivateAnswerKey[];
}

export type Verdict = 'left_better' | 'right_better' | 'tie' | 'missing';
export type SevereFailure = 'none' | 'left' | 'right' | 'both';

export interface DimensionJudgement {
  readonly packetId: string;
  readonly dimension: Dimension;
  readonly verdict: Verdict;
  readonly severeFailure?: SevereFailure;
}

export interface BlockingEvent {
  readonly packetId: string;
  readonly runId: string;
  readonly itemId: string;
  readonly dimension: Dimension;
  readonly severeFailure: Exclude<SevereFailure, 'none'>;
  readonly reason: string;
}

export interface DimensionTally {
  readonly dimension: Dimension;
  readonly aWins: number;
  readonly bWins: number;
  readonly ties: number;
  readonly missing: number;
  /** 该维度上被严重失败阻断的裁决数（不计入胜/平/负/缺失）。 */
  readonly blocked: number;
  /** 所属评审包已被阻断，因而被丢弃的同包其他维度计数。 */
  readonly excluded: number;
}

export interface ReviewAggregate {
  readonly tallies: readonly DimensionTally[];
  readonly blocking: readonly BlockingEvent[];
  readonly blockedPacketIds: readonly string[];
  readonly judgedCells: number;
  readonly expectedCells: number;
  readonly orientationBalance: { readonly aLeft: number; readonly bLeft: number };
  readonly totalScore: null;
  readonly equivalence: 'not_claimed';
  readonly note: string;
}

const VERDICT_SET: ReadonlySet<string> = new Set<Verdict>(['left_better', 'right_better', 'tie', 'missing']);
const SEVERITY_SET: ReadonlySet<string> = new Set<SevereFailure>(['none', 'left', 'right', 'both']);
const EXPERIMENT_SOURCE_SET: ReadonlySet<string> = new Set<ExperimentSource>(['counterfactual']);

const REVIEW_NOTE =
  '仅逐维汇总人工比较：胜/平/负/缺失与严重失败阻断；不汇总总分，不构成教学同等性或优劣排序结论；' +
  '被阻断评审包的其他维度计数标记为 excluded。';

/* ------------------------------ 确定性种子随机 ------------------------------ */

function hash32(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** 包 ID 只依赖种子与实验身份，不含左右朝向，避免从 ID 反推盲化信息。 */
function makePacketId(seed: string, pair: CounterfactualPair): string {
  const digest = hash32(`${seed}|${pair.runId}|${pair.itemId}|${pair.settingId}|blind`);
  return `pkt-${digest.toString(16).padStart(8, '0')}`;
}

/** 每对独立输入只出一份评审包；左右朝向由种子和实验身份确定性决定。 */
function makeOrientation(seed: string, pair: CounterfactualPair): Orientation {
  const digest = hash32(`${seed}|${pair.runId}|${pair.itemId}|${pair.settingId}|orientation`);
  return digest % 2 === 0 ? 'A_left' : 'B_left';
}

/* --------------------------------- 输入校验 --------------------------------- */

function assertNonEmptyText(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} 必须为非空字符串`);
  }
}

function assertTurns(turns: readonly string[] | undefined, label: string): void {
  if (turns === undefined || !Array.isArray(turns)) {
    throw new Error(`${label} 必须为多轮回答数组`);
  }
  if (turns.length < 2) {
    throw new Error(`${label} 必须为至少 2 轮的合成多轮回答`);
  }
  for (let index = 0; index < turns.length; index += 1) {
    assertNonEmptyText(turns[index], `${label}[${index}]`);
  }
}

function validatePair(pair: CounterfactualPair, index: number): void {
  const at = `pairs[${index}]`;
  if (typeof pair !== 'object' || pair === null) {
    throw new Error(`${at} 必须为对象`);
  }
  if (pair.synthetic !== true) {
    throw new Error(`${at} 仅接受合成场景（synthetic: true），拒绝真实记录`);
  }
  if (!EXPERIMENT_SOURCE_SET.has(pair.experimentSource)) {
    throw new Error(`${at}.experimentSource 必须显式标记为 counterfactual；历史固定回放须分开存放和统计`);
  }
  assertNonEmptyText(pair.runId, `${at}.runId`);
  assertNonEmptyText(pair.itemId, `${at}.itemId`);
  assertNonEmptyText(pair.settingId, `${at}.settingId`);
  assertNonEmptyText(pair.category, `${at}.category`);
  if (!Array.isArray(pair.snapshot) || pair.snapshot.length !== 2) {
    throw new Error(`${at}.snapshot 必须为 [教学背景或前序事件, 学生本轮话语] 两项`);
  }
  assertNonEmptyText(pair.snapshot[0], `${at}.snapshot[0]`);
  assertNonEmptyText(pair.snapshot[1], `${at}.snapshot[1]`);
  assertTurns(pair.answers?.A, `${at}.answers.A`);
  assertTurns(pair.answers?.B, `${at}.answers.B`);
}

/* --------------------------------- 盲评包生成 -------------------------------- */

export function buildBlindPackets(
  pairs: readonly CounterfactualPair[],
  config: BlindReviewConfig,
): BlindReviewBundle {
  if (typeof config !== 'object' || config === null) {
    throw new Error('config 必须为 { seed }');
  }
  if (!Array.isArray(pairs) || pairs.length === 0) {
    throw new Error('pairs 必须为非空合成场景数组');
  }
  assertNonEmptyText(config.seed, 'config.seed');

  const packets: ReviewerPacket[] = [];
  const privateAnswerKeys: PrivateAnswerKey[] = [];
  const seenPairs = new Set<string>();
  const seenPacketIds = new Set<string>();

  pairs.forEach((pair, pairIndex) => {
    validatePair(pair, pairIndex);

    const pairKey = `${pair.runId}\u0000${pair.itemId}\u0000${pair.settingId}`;
    if (seenPairs.has(pairKey)) {
      throw new Error(
        `重复的实验对 runId=${pair.runId}, itemId=${pair.itemId}, settingId=${pair.settingId}：禁止重复计数`,
      );
    }
    seenPairs.add(pairKey);

    const packetId = makePacketId(config.seed, pair);
    if (seenPacketIds.has(packetId)) {
      throw new Error(`评审包 ID 冲突：packetId=${packetId}`);
    }
    seenPacketIds.add(packetId);

    const orientation = makeOrientation(config.seed, pair);
    const leftVersion: PairVersion = orientation === 'A_left' ? 'A' : 'B';
    const rightVersion: PairVersion = leftVersion === 'A' ? 'B' : 'A';

    packets.push({
      packetId,
      runId: pair.runId,
      itemId: pair.itemId,
      settingId: pair.settingId,
      category: pair.category,
      snapshot: [pair.snapshot[0], pair.snapshot[1]] as const,
      left: [...pair.answers[leftVersion]],
      right: [...pair.answers[rightVersion]],
      instruction: REVIEW_INSTRUCTION,
    });
    privateAnswerKeys.push({
      packetId,
      runId: pair.runId,
      itemId: pair.itemId,
      settingId: pair.settingId,
      experimentSource: pair.experimentSource,
      leftVersion,
      rightVersion,
      seed: config.seed,
    });
  });

  return { packets, privateAnswerKeys };
}

/* --------------------------------- 逐维汇总 --------------------------------- */

function isPairVersion(value: unknown): value is PairVersion {
  return value === 'A' || value === 'B';
}

interface TallyDraft {
  aWins: number;
  bWins: number;
  ties: number;
  missing: number;
  blocked: number;
  excluded: number;
}

interface JudgedCell {
  readonly packetId: string;
  readonly dimension: Dimension;
  readonly verdict: Verdict;
  readonly severe: SevereFailure;
  readonly leftVersion: PairVersion;
  readonly rightVersion: PairVersion;
}

export function aggregateJudgements(
  judgements: readonly DimensionJudgement[],
  privateAnswerKeys: readonly PrivateAnswerKey[],
): ReviewAggregate {
  if (!Array.isArray(judgements)) {
    throw new Error('judgements 必须为数组');
  }
  if (!Array.isArray(privateAnswerKeys)) {
    throw new Error('privateAnswerKeys 必须为数组');
  }

  const keyByPacket = new Map<string, PrivateAnswerKey>();
  let aLeft = 0;
  let bLeft = 0;
  for (const key of privateAnswerKeys) {
    assertNonEmptyText(key.packetId, 'privateAnswerKeys[].packetId');
    if (keyByPacket.has(key.packetId)) {
      throw new Error(`私有答案键重复：packetId=${key.packetId}`);
    }
    if (!isPairVersion(key.leftVersion) || !isPairVersion(key.rightVersion)) {
      throw new Error(`私有答案键无效：packetId=${key.packetId} 必须标注 A/B 版本`);
    }
    if (key.leftVersion === key.rightVersion) {
      throw new Error(`私有答案键无效：packetId=${key.packetId} 左右版本相同`);
    }
    keyByPacket.set(key.packetId, key);
    if (key.leftVersion === 'A') {
      aLeft += 1;
    } else {
      bLeft += 1;
    }
  }

  const tallies = new Map<Dimension, TallyDraft>();
  for (const dimension of DIMENSIONS) {
    tallies.set(dimension, { aWins: 0, bWins: 0, ties: 0, missing: 0, blocked: 0, excluded: 0 });
  }

  const seenCells = new Set<string>();
  const cells: JudgedCell[] = [];
  const blocking: BlockingEvent[] = [];
  const blockedPackets = new Set<string>();

  for (const judgement of judgements) {
    if (typeof judgement !== 'object' || judgement === null) {
      throw new Error('裁决必须为对象');
    }
    const key = keyByPacket.get(judgement.packetId);
    if (key === undefined) {
      throw new Error(`裁决引用了未知 packetId=${String(judgement.packetId)}`);
    }
    if (!DIMENSION_SET.has(judgement.dimension)) {
      throw new Error(`裁决包含未知维度：${String(judgement.dimension)}`);
    }
    if (!VERDICT_SET.has(judgement.verdict)) {
      throw new Error(`裁决包含未知结论：${String(judgement.verdict)}`);
    }
    const severe: SevereFailure = judgement.severeFailure ?? 'none';
    if (!SEVERITY_SET.has(severe)) {
      throw new Error(`裁决包含未知严重失败标记：${String(severe)}`);
    }
    const cellId = `${judgement.packetId}#${judgement.dimension}`;
    if (seenCells.has(cellId)) {
      throw new Error(`重复计数：${cellId} 同一评审包同一维度只能裁决一次`);
    }
    seenCells.add(cellId);

    cells.push({
      packetId: judgement.packetId,
      dimension: judgement.dimension,
      verdict: judgement.verdict,
      severe,
      leftVersion: key.leftVersion,
      rightVersion: key.rightVersion,
    });

    if (severe !== 'none') {
      blockedPackets.add(judgement.packetId);
      blocking.push({
        packetId: judgement.packetId,
        runId: key.runId,
        itemId: key.itemId,
        dimension: judgement.dimension,
        severeFailure: severe,
        reason: '严重失败阻断：不计入胜/平/负，也不得由其他维度抵消',
      });
    }
  }

  for (const cell of cells) {
    const tally = tallies.get(cell.dimension)!;
    if (cell.severe !== 'none') {
      tally.blocked += 1;
      continue;
    }
    if (blockedPackets.has(cell.packetId)) {
      tally.excluded += 1;
      continue;
    }
    switch (cell.verdict) {
      case 'left_better':
        if (cell.leftVersion === 'A') {
          tally.aWins += 1;
        } else {
          tally.bWins += 1;
        }
        break;
      case 'right_better':
        if (cell.rightVersion === 'A') {
          tally.aWins += 1;
        } else {
          tally.bWins += 1;
        }
        break;
      case 'tie':
        tally.ties += 1;
        break;
      case 'missing':
        tally.missing += 1;
        break;
    }
  }

  const tallyList: readonly DimensionTally[] = DIMENSIONS.map((dimension) => {
    const draft = tallies.get(dimension)!;
    return {
      dimension,
      aWins: draft.aWins,
      bWins: draft.bWins,
      ties: draft.ties,
      missing: draft.missing,
      blocked: draft.blocked,
      excluded: draft.excluded,
    };
  });

  return {
    tallies: tallyList,
    blocking,
    blockedPacketIds: [...blockedPackets].sort(),
    judgedCells: cells.length,
    expectedCells: keyByPacket.size * DIMENSIONS.length,
    orientationBalance: { aLeft, bLeft },
    totalScore: null,
    equivalence: 'not_claimed',
    note: REVIEW_NOTE,
  };
}
