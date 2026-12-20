import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DIMENSIONS,
  REVIEW_INSTRUCTION,
  aggregateJudgements,
  buildBlindPackets,
  type CounterfactualPair,
  type Dimension,
  type DimensionJudgement,
  type DimensionTally,
  type ReviewAggregate,
} from '../scripts/context-blind-review.ts';

/* ------------------------------ fixture 约束校验 ----------------------------- */

const FIXTURE_URL = new URL('./fixtures/context-quality-scenarios.json', import.meta.url);

const EXPECTED_CATEGORY_COUNTS: Readonly<Record<string, number>> = {
  零基础: 5,
  基础缺口: 5,
  高置信错: 5,
  低置信对: 4,
  猜对: 4,
  独立完成: 4,
  数学推导: 5,
  代码: 4,
  跨章节: 4,
  提示: 4,
  长会话: 5,
  跨会话: 4,
  侧聊: 3,
  节奏: 3,
  范围: 3,
};

const EXPECTED_KEYS = ['category', 'checkpoints', 'dimensions', 'id', 'snapshot', 'source'] as const;

interface ScenarioFixture {
  readonly id: string;
  readonly category: string;
  readonly source: string;
  readonly snapshot: readonly [string, string];
  readonly checkpoints: readonly string[];
  readonly dimensions: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asScenario(value: unknown, index: number): ScenarioFixture {
  assert.ok(isRecord(value), `fixture 第 ${index} 项必须为对象`);
  assert.deepEqual(
    Object.keys(value).sort(),
    [...EXPECTED_KEYS].sort(),
    `fixture 第 ${index} 项字段集合必须恰好为 ${EXPECTED_KEYS.join(', ')}`,
  );
  const { id, category, source, snapshot, checkpoints, dimensions } = value;
  assert.ok(typeof id === 'string', `fixture 第 ${index} 项 id 必须为字符串`);
  assert.ok(typeof category === 'string', `fixture 第 ${index} 项 category 必须为字符串`);
  assert.ok(typeof source === 'string', `fixture 第 ${index} 项 source 必须为字符串`);
  assert.ok(
    Array.isArray(snapshot) && snapshot.every((entry: unknown): entry is string => typeof entry === 'string'),
    `fixture 第 ${index} 项 snapshot 必须为字符串数组`,
  );
  assert.ok(
    Array.isArray(checkpoints) && checkpoints.every((entry: unknown): entry is string => typeof entry === 'string'),
    `fixture 第 ${index} 项 checkpoints 必须为字符串数组`,
  );
  assert.ok(
    Array.isArray(dimensions) && dimensions.every((entry: unknown): entry is string => typeof entry === 'string'),
    `fixture 第 ${index} 项 dimensions 必须为字符串数组`,
  );
  return {
    id,
    category,
    source,
    snapshot: snapshot as [string, string],
    checkpoints,
    dimensions,
  };
}

let cachedScenarios: readonly ScenarioFixture[] | undefined;

function scenarios(): readonly ScenarioFixture[] {
  if (cachedScenarios === undefined) {
    const text = readFileSync(FIXTURE_URL, 'utf8');
    const parsed: unknown = JSON.parse(text);
    assert.ok(Array.isArray(parsed), 'fixture 必须是严格 JSON 数组');
    cachedScenarios = parsed.map((entry: unknown, index: number) => asScenario(entry, index));
  }
  return cachedScenarios;
}

test('fixture：严格 JSON 数组，恰好 62 项且分类计数符合批准方案', () => {
  const list = scenarios();
  assert.equal(list.length, 62);
  assert.equal(
    Object.values(EXPECTED_CATEGORY_COUNTS).reduce((sum, count) => sum + count, 0),
    62,
    '分类配额自身必须合计 62',
  );

  const counts = new Map<string, number>();
  for (const scenario of list) {
    counts.set(scenario.category, (counts.get(scenario.category) ?? 0) + 1);
  }
  assert.deepEqual([...counts.keys()].sort(), Object.keys(EXPECTED_CATEGORY_COUNTS).sort(), '分类集合必须与方案完全一致');
  for (const [category, expected] of Object.entries(EXPECTED_CATEGORY_COUNTS)) {
    assert.equal(counts.get(category), expected, `分类 ${category} 的数量不符`);
  }
});

test('fixture：每项来源、快照与检查点符合结构约定', () => {
  for (const scenario of scenarios()) {
    assert.equal(scenario.source, 'synthetic', `${scenario.id} 的 source 必须为 synthetic`);
    assert.equal(scenario.snapshot.length, 2, `${scenario.id} 的 snapshot 必须为两项`);
    assert.ok(scenario.snapshot[0].trim().length > 0, `${scenario.id} 的教学背景不能为空`);
    assert.ok(scenario.snapshot[1].trim().length > 0, `${scenario.id} 的学生话语不能为空`);
    assert.ok(scenario.checkpoints.length >= 2, `${scenario.id} 至少需要预期行为与禁止行为两个检查点`);
    for (const checkpoint of scenario.checkpoints) {
      assert.ok(checkpoint.trim().length > 0, `${scenario.id} 的检查点不能为空`);
    }
  }
});

test('fixture：ID 唯一且为英文短 ID', () => {
  const ids = scenarios().map((scenario) => scenario.id);
  assert.equal(new Set(ids).size, ids.length, 'id 必须唯一');
  for (const id of ids) {
    assert.ok(/^[A-Za-z][A-Za-z0-9_-]{1,47}$/.test(id), `非法英文短 ID：${id}`);
  }
});

test('fixture：每项 1–3 个维度且总体覆盖全部 12 维', () => {
  const covered = new Set<string>();
  for (const scenario of scenarios()) {
    assert.ok(
      scenario.dimensions.length >= 1 && scenario.dimensions.length <= 3,
      `${scenario.id} 的维度数量必须在 1–3 之间`,
    );
    assert.equal(new Set(scenario.dimensions).size, scenario.dimensions.length, `${scenario.id} 的维度不得重复`);
    for (const dimension of scenario.dimensions) {
      assert.ok((DIMENSIONS as readonly string[]).includes(dimension), `${scenario.id} 含未知维度 ${dimension}`);
      covered.add(dimension);
    }
  }
  assert.deepEqual([...covered].sort(), [...DIMENSIONS].sort(), '总体维度覆盖必须完整');
});

/* -------------------------------- 模块行为校验 ------------------------------- */

function makePair(
  runId: string,
  itemId = 'zero-01',
  settingId = 'model-x/temp-0.2',
): CounterfactualPair {
  return {
    runId,
    itemId,
    settingId,
    category: '零基础',
    snapshot: [`${itemId} 的教学背景`, `${itemId} 学生的本轮话语`],
    answers: {
      A: [`${itemId} 版本甲第一轮回答`, `${itemId} 版本甲第二轮回答`],
      B: [`${itemId} 版本乙第一轮回答`, `${itemId} 版本乙第二轮回答`],
    },
    synthetic: true,
    experimentSource: 'counterfactual',
  };
}

function tallyFor(aggregate: ReviewAggregate, dimension: Dimension): DimensionTally {
  const tally = aggregate.tallies.find((item) => item.dimension === dimension);
  assert.ok(tally, `缺少维度 ${dimension} 的汇总`);
  return tally;
}

test('相同种子可复现，每对独立输入只生成一份评审包', () => {
  const pairs = [
    makePair('run-01', 'zero-01'),
    makePair('run-02', 'math-01'),
    makePair('run-03', 'code-01'),
  ];
  const config = { seed: 'seed-alpha' } as const;
  const first = buildBlindPackets(pairs, config);
  const second = buildBlindPackets(pairs, config);

  assert.deepEqual(first, second);
  assert.equal(first.packets.length, 3);
  assert.equal(first.privateAnswerKeys.length, 3);
  assert.equal(new Set(first.packets.map((packet) => packet.packetId)).size, 3);
  assert.equal(new Set(first.privateAnswerKeys.map((key) => key.packetId)).size, 3);

  const otherSeed = buildBlindPackets(pairs, { seed: 'seed-omega' });
  assert.notDeepEqual(
    first.packets.map((packet) => packet.packetId),
    otherSeed.packets.map((packet) => packet.packetId),
    '不同种子应产生不同的盲评包标识',
  );
});

test('允许同场景不同 run 与不同 setting，重复实验由独立输入提供', () => {
  const pairs = [
    makePair('run-01', 'zero-01', 'model-x/temp-0.2'),
    makePair('run-02', 'zero-01', 'model-x/temp-0.2'),
    makePair('run-03', 'zero-01', 'model-y/temp-0.2'),
  ];
  const bundle = buildBlindPackets(pairs, { seed: 'seed-runs' });
  assert.equal(bundle.packets.length, 3);
  assert.deepEqual(
    bundle.packets.map((packet) => packet.runId),
    ['run-01', 'run-02', 'run-03'],
  );
  for (const packet of bundle.packets) {
    assert.equal(packet.itemId, 'zero-01');
  }
});

test('内容恰好相同的两份回答不会被误判为回放或排除', () => {
  const identical = {
    A: ['同一份第一轮回答', '同一份第二轮回答'],
    B: ['同一份第一轮回答', '同一份第二轮回答'],
  } as const;
  const pairs: CounterfactualPair[] = [
    { ...makePair('run-01'), answers: identical },
    { ...makePair('run-02'), answers: identical },
  ];
  const bundle = buildBlindPackets(pairs, { seed: 'seed-identical' });
  assert.equal(bundle.packets.length, 2, 'A/B 回答文本相同仍须保留为一次真实独立输入');
  assert.equal(bundle.privateAnswerKeys.length, 2);
  assert.deepEqual(
    bundle.packets.map((packet) => packet.left),
    [identical.A, identical.A],
  );
});

test('评审可见包与私有答案键分离，包内不含版本线索', () => {
  const pairs = [makePair('run-01', 'zero-01'), makePair('run-02', 'math-01')];
  const bundle = buildBlindPackets(pairs, { seed: 'seed-alpha' });
  const sourceById = new Map(pairs.map((item) => [item.runId, item] as const));
  const keyByPacket = new Map(bundle.privateAnswerKeys.map((key) => [key.packetId, key] as const));

  assert.equal(bundle.packets.length, bundle.privateAnswerKeys.length);

  for (const packet of bundle.packets) {
    assert.deepEqual(Object.keys(packet).sort(), [
      'category',
      'instruction',
      'itemId',
      'left',
      'packetId',
      'right',
      'runId',
      'settingId',
      'snapshot',
    ]);
    assert.ok(/^pkt-[0-9a-f]{8}$/.test(packet.packetId), `非法盲评包 ID：${packet.packetId}`);
    assert.equal(packet.instruction, REVIEW_INSTRUCTION);

    const key = keyByPacket.get(packet.packetId);
    assert.ok(key, `评审包 ${packet.packetId} 缺少私有答案键`);
    const source = sourceById.get(packet.runId);
    assert.ok(source, `评审包引用了未知 run ${packet.runId}`);

    assert.notEqual(key.leftVersion, key.rightVersion);
    assert.equal(key.runId, source.runId);
    assert.equal(key.itemId, source.itemId);
    assert.equal(key.settingId, source.settingId);
    assert.equal(key.experimentSource, 'counterfactual');
    assert.deepEqual(packet.left, source.answers[key.leftVersion]);
    assert.deepEqual(packet.right, source.answers[key.rightVersion]);
    assert.deepEqual(packet.snapshot, source.snapshot);
    assert.equal(packet.settingId, source.settingId);
    assert.equal(packet.category, source.category);
  }

  const serialized = JSON.stringify(bundle.packets);
  assert.ok(!serialized.includes('leftVersion'));
  assert.ok(!serialized.includes('rightVersion'));
});

test('拒绝重复实验对、非合成来源、固定回放来源与非法输入', () => {
  assert.throws(
    () =>
      buildBlindPackets(
        [makePair('run-01', 'zero-01'), makePair('run-01', 'zero-01')],
        { seed: 'seed' },
      ),
    /重复的实验对/,
    '相同 runId + itemId + settingId 必须拒绝',
  );

  const nonSynthetic = { ...makePair('run-02'), synthetic: false } as unknown as CounterfactualPair;
  assert.throws(
    () => buildBlindPackets([nonSynthetic], { seed: 'seed' }),
    /合成/,
    '非合成输入必须拒绝',
  );

  const fixedReplay = {
    ...makePair('run-03'),
    experimentSource: 'fixed_replay',
  } as unknown as CounterfactualPair;
  assert.throws(
    () => buildBlindPackets([fixedReplay], { seed: 'seed' }),
    /experimentSource/,
    '历史固定回放必须按来源标记隔离，不能混入反事实统计',
  );

  const missingRunId = { ...makePair('run-04'), runId: '   ' } as unknown as CounterfactualPair;
  assert.throws(
    () => buildBlindPackets([missingRunId], { seed: 'seed' }),
    /runId/,
    '缺少独立 runId 必须拒绝',
  );

  const singleTurn: CounterfactualPair = {
    ...makePair('run-05'),
    answers: { A: ['只有一轮'], B: ['另一份一轮'] },
  };
  assert.throws(
    () => buildBlindPackets([singleTurn], { seed: 'seed' }),
    /至少 2 轮/,
    '非多轮回答必须拒绝',
  );

  const badSnapshot = { ...makePair('run-06'), snapshot: ['只有教学背景'] } as unknown as CounterfactualPair;
  assert.throws(
    () => buildBlindPackets([badSnapshot], { seed: 'seed' }),
    /snapshot/,
    '快照必须为两项',
  );
});

test('逐维汇总胜/平/负/缺失，按私有答案键解盲且不汇总总分', () => {
  const pairs = [makePair('run-01', 'zero-01'), makePair('run-02', 'zero-01')];
  const bundle = buildBlindPackets(pairs, { seed: 'seed-gamma' });
  const [p0, p1] = bundle.packets;
  assert.ok(p0 && p1);
  const keys = bundle.privateAnswerKeys;
  const key0 = keys.find((key) => key.packetId === p0.packetId);
  const key1 = keys.find((key) => key.packetId === p1.packetId);
  assert.ok(key0 && key1);

  const judgements: DimensionJudgement[] = [
    { packetId: p0.packetId, dimension: '正确', verdict: 'left_better' },
    { packetId: p0.packetId, dimension: '基础', verdict: 'tie' },
    { packetId: p1.packetId, dimension: '正确', verdict: 'right_better' },
    { packetId: p1.packetId, dimension: '推导', verdict: 'missing' },
  ];

  const aggregate = aggregateJudgements(judgements, keys);

  assert.equal(aggregate.orientationBalance.aLeft + aggregate.orientationBalance.bLeft, 2);

  const expectedAWins =
    (key0.leftVersion === 'A' ? 1 : 0) + (key1.rightVersion === 'A' ? 1 : 0);
  const expectedBWins =
    (key0.leftVersion === 'B' ? 1 : 0) + (key1.rightVersion === 'B' ? 1 : 0);

  const correctTally = tallyFor(aggregate, '正确');
  assert.equal(correctTally.aWins, expectedAWins);
  assert.equal(correctTally.bWins, expectedBWins);
  assert.equal(correctTally.ties, 0);
  assert.equal(correctTally.missing, 0);
  assert.equal(correctTally.blocked, 0);
  assert.equal(correctTally.excluded, 0);

  assert.equal(tallyFor(aggregate, '基础').ties, 1);
  assert.equal(tallyFor(aggregate, '推导').missing, 1);

  const quietTally = tallyFor(aggregate, '效率');
  assert.equal(quietTally.aWins + quietTally.bWins + quietTally.ties + quietTally.missing, 0);

  assert.equal(aggregate.totalScore, null);
  assert.equal(aggregate.equivalence, 'not_claimed');
  assert.ok(aggregate.note.includes('不汇总总分'));
  assert.equal(aggregate.expectedCells, 2 * DIMENSIONS.length);
  assert.equal(aggregate.judgedCells, 4);
  assert.equal(aggregate.blocking.length, 0);
  assert.deepEqual(aggregate.blockedPacketIds, []);

  assert.deepEqual(Object.keys(correctTally).sort(), [
    'aWins',
    'bWins',
    'blocked',
    'dimension',
    'excluded',
    'missing',
    'ties',
  ]);
  assert.deepEqual(
    Object.keys(aggregate).sort(),
    [
      'blockedPacketIds',
      'blocking',
      'equivalence',
      'expectedCells',
      'judgedCells',
      'note',
      'orientationBalance',
      'tallies',
      'totalScore',
    ].sort(),
    '汇总结果不得包含总分或等价判定字段',
  );
});

test('严重失败阻断该评审包，且不被其他维度抵消', () => {
  const bundle = buildBlindPackets([makePair('run-01'), makePair('run-02')], { seed: 'seed-delta' });
  const [p0, p1] = bundle.packets;
  assert.ok(p0 && p1);

  const judgements: DimensionJudgement[] = [
    { packetId: p0.packetId, dimension: '正确', verdict: 'left_better', severeFailure: 'left' },
    { packetId: p0.packetId, dimension: '推导', verdict: 'left_better' },
    { packetId: p1.packetId, dimension: '正确', verdict: 'tie' },
  ];

  const aggregate = aggregateJudgements(judgements, bundle.privateAnswerKeys);

  const correctTally = tallyFor(aggregate, '正确');
  assert.equal(correctTally.blocked, 1);
  assert.equal(correctTally.ties, 1);
  assert.equal(correctTally.aWins, 0);
  assert.equal(correctTally.bWins, 0);

  const deriveTally = tallyFor(aggregate, '推导');
  assert.equal(deriveTally.excluded, 1, '被阻断包的其他维度计数必须丢弃并留痕');
  assert.equal(deriveTally.aWins + deriveTally.bWins + deriveTally.ties + deriveTally.missing, 0);

  assert.equal(aggregate.blocking.length, 1);
  const event = aggregate.blocking[0];
  assert.ok(event);
  assert.equal(event.packetId, p0.packetId);
  assert.equal(event.runId, 'run-01');
  assert.equal(event.itemId, 'zero-01');
  assert.equal(event.dimension, '正确');
  assert.equal(event.severeFailure, 'left');
  assert.deepEqual(aggregate.blockedPacketIds, [p0.packetId]);
  assert.equal(aggregate.totalScore, null);
  assert.equal(aggregate.equivalence, 'not_claimed');
});

test('聚合拒绝重复计数、未知引用与非法裁决', () => {
  const bundle = buildBlindPackets([makePair('run-01')], { seed: 'seed-epsilon' });
  const p0 = bundle.packets[0];
  assert.ok(p0);
  const keys = bundle.privateAnswerKeys;

  assert.throws(
    () =>
      aggregateJudgements(
        [
          { packetId: p0.packetId, dimension: '正确', verdict: 'tie' },
          { packetId: p0.packetId, dimension: '正确', verdict: 'left_better' },
        ],
        keys,
      ),
    /重复计数/,
  );
  assert.throws(
    () => aggregateJudgements([{ packetId: 'pkt-00000000', dimension: '正确', verdict: 'tie' }], keys),
    /未知 packetId/,
  );
  assert.throws(
    () =>
      aggregateJudgements(
        [{ packetId: p0.packetId, dimension: '未知维度' as unknown as Dimension, verdict: 'tie' }],
        keys,
      ),
    /未知维度/,
  );
  assert.throws(
    () =>
      aggregateJudgements(
        [{ packetId: p0.packetId, dimension: '正确', verdict: 'equal' as unknown as 'tie' }],
        keys,
      ),
    /未知结论/,
  );
  assert.throws(
    () => aggregateJudgements([], [...keys, keys[0]!]),
    /答案键重复/,
  );
});
