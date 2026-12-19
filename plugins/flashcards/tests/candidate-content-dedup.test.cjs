'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { activate } = require('../src/backend.cjs');
const { canonicalQuestion } = require('../src/content-identity.cjs');

const node = id => ({ id, name: `Fact ${id}`, statement: `Statement ${id}`, provenance: [{ chatId: 'source' }] });
const graph = (...ids) => ({ propositions: ids.map(node), chains: [], sessions: { source: 'Source lesson' }, fileSources: {} });

function harness(t, initialGraph = graph('n1', 'n2')) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flashcards-content-dedup-'));
  const h = { graph: initialGraph, directory };
  let handlers, controller, cleanups = [];
  h.dispose = () => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); controller?.abort(); };
  h.activate = () => {
    h.dispose(); handlers = new Map(); controller = new AbortController();
    activate({
      dataDirectory: directory,
      signal: controller.signal,
      workers: { register: () => () => {}, list: () => [], subscribe: () => () => {}, wait: async () => {}, get: () => { throw new Error('no worker'); } },
      learning: { graph: () => structuredClone(h.graph) },
      inference: { catalog: async () => { throw new Error('candidate paths must not resolve models'); } },
      events: { emit() {} },
      handle: (name, handler) => handlers.set(name, handler),
      cleanup: fn => cleanups.push(fn),
    });
  };
  h.call = async (name, input = {}) => { assert.ok(handlers.has(name), name); return handlers.get(name)(input); };
  h.state = () => handlers.get('get-state')({});
  h.disk = () => JSON.parse(fs.readFileSync(path.join(directory, 'flashcards.json'), 'utf8'));
  h.writeDisk = state => fs.writeFileSync(path.join(directory, 'flashcards.json'), JSON.stringify(state));
  t.after(() => { h.dispose(); fs.rmSync(directory, { recursive: true, force: true }); });
  h.activate();
  return h;
}

const candidate = (sourceKey, question = 'Which planet is closest to the Sun?', answer = '- Mercury') => ({
  requestId: `req-${sourceKey}`,
  sourceKey,
  kind: 'missed_question',
  question,
  answer,
  name: 'Closest planet',
});

test('canonical questions normalize typography, whitespace, Markdown/LaTeX formatting and safe math signs without merging distinct questions', () => {
  const same = [
    ['  Which   planet is closest to the Sun?  ', 'Which planet is closest to the Sun'],
    ['What is **2 + 2**?', 'What is 2+2'],
    ['Solve x − 1 = 0?', 'Solve x - 1 = 0'],
    ['Solve x – 1 = 0', 'Solve x−1=0'],
    ['What is 3 × 4?', 'What is 3 * 4'],
    ['What is 8 ÷ 2?', 'What is 8 / 2'],
    ['What is x ≤ 5?', 'What is x <= 5'],
    ['What is x ≠ y?', 'What is x != y'],
    ['What is $x^{2}$?', 'What is `x^2`'],
    ['What is x² + 1?', 'What is x^2 + 1?'],
    ['Use $\\frac{1}{2}$', 'Use \\dfrac{1}{2}'],
    ['Use $x \\leq 2$', 'Use x ≤ 2'],
    ['Use `a·b`', 'Use a * b'],
    ['What is $x$?', 'What is x'],
    ['Cost is \\$20?', 'Cost is $20'],
    ['What is f(x, y)?', 'What is f(x,y)'],
  ];
  for (const [left, right] of same) {
    assert.equal(canonicalQuestion(left), canonicalQuestion(right), `${left} == ${right}`);
  }
  const distinct = [
    ['Is x < 0?', 'Is x > 0?'],
    ['What is 1 + 1?', 'What is 1 - 1?'],
    ['What is 2 * 3?', 'What is 2 / 3?'],
    ['What is x^2?', 'What is x_2?'],
    ['What is 2x?', 'What is 2 x?'],
    ['What is x²?', 'What is x2?'],
    ['What is A?', 'What is a?'],
    ['What is 1,000?', 'What is 1000?'],
    ["What is f'(x)?", 'What is f(x)?'],
    ['What is 3 ≤ x?', 'What is 3 < x?'],
  ];
  for (const [left, right] of distinct) {
    assert.notEqual(canonicalQuestion(left), canonicalQuestion(right), `${left} != ${right}`);
  }
});

test('create-candidate deduplicates canonical question content across source keys, including existing legacy manual and graph cards, without extra writes', async t => {
  const h = harness(t, graph('n1'));
  const first = await h.call('create-candidate', candidate('src-a', 'What is **$x^{2}$ + 1**?', 'x squared plus one'));
  assert.equal(first.deduplicated, false);
  const saved = h.disk();

  const variant = await h.call('create-candidate', candidate('src-b', 'What is x² + 1', 'a different edited answer'));
  assert.equal(variant.propositionId, first.propositionId);
  assert.equal(variant.cueId, first.cueId);
  assert.equal(variant.sourceKey, 'src-b');
  assert.equal(variant.deduplicated, true);
  assert.deepEqual(h.disk(), saved, 'canonical content dedup returns the saved card without writing');

  const opposite = await h.call('create-candidate', candidate('src-c', 'What is x² - 1?', 'x squared minus one'));
  assert.equal(opposite.deduplicated, false);
  assert.notEqual(opposite.cueId, first.cueId);

  // Existing manual and graph cards written before candidateSources existed still dedup and suppress.
  const manual = await h.call('create-card', {
    deckId: h.state().decks[0].id, name: 'Manual legacy', question: 'What is 2 − 2?', answer: '0', requestId: 'manual-legacy',
  });
  const graphCreated = await h.call('create-candidate', {
    requestId: 'graph-legacy-create', sourceKey: 'graph-legacy-source', kind: 'key_condition', nodeId: 'n1',
    question: 'Which graph fact is remembered?', answer: 'Statement n1',
  });
  assert.equal(graphCreated.deduplicated, false);

  const legacy = h.disk();
  delete legacy.candidateSources;
  for (const cue of Object.values(legacy.propositions).flatMap(p => p.cues)) delete cue.sourceKey;
  h.dispose(); h.writeDisk(legacy); h.activate();
  const beforeLegacy = h.disk();

  const manualDedup = await h.call('create-candidate', candidate('manual-match-source', 'What is 2-2?', 'zero'));
  assert.equal(manualDedup.propositionId, manual.propositionId);
  assert.equal(manualDedup.cueId, manual.cueId);
  assert.equal(manualDedup.deduplicated, true);
  assert.deepEqual(h.disk(), beforeLegacy);

  const graphDedup = await h.call('create-candidate', candidate('graph-match-source', 'Which   graph fact is remembered', 'edited'));
  assert.equal(graphDedup.propositionId, graphCreated.propositionId);
  assert.equal(graphDedup.cueId, graphCreated.cueId);
  assert.equal(graphDedup.deduplicated, true);
  assert.deepEqual(h.disk(), beforeLegacy);

  const status = await h.call('candidate-status', {
    sourceKeys: [],
    candidates: [
      { sourceKey: 'manual-status-source', question: 'What is 2 - 2?', answer: '0' },
      { sourceKey: 'manual-status-with-node', question: 'What is 2-2', answer: 'zero', nodeId: 'n1' },
      { sourceKey: 'graph-status-source', question: 'Which graph fact is remembered?', answer: 'edited' },
      { sourceKey: 'graph-status-wrong-node', question: 'Which graph fact is remembered?', answer: 'edited', nodeId: 'n2' },
      { sourceKey: 'unrelated-status-source', question: 'Which graph fact is forgotten?', answer: 'Other' },
    ],
  });
  assert.deepEqual(status.suppressedSourceKeys, ['manual-status-source', 'manual-status-with-node', 'graph-status-source']);
});

test('candidate-status preserves legacy same-source saved responses and suppresses legacy saved sources, while matching content is node-scoped for graph targets', async t => {
  const h = harness(t, graph('n1', 'n2'));
  const saved = await h.call('create-candidate', candidate('legacy-source', 'Which planet is closest to the Sun?', '- Mercury'));
  const n1 = await h.call('create-candidate', {
    requestId: 'cond-n1', sourceKey: 'key_condition:n1', kind: 'key_condition', nodeId: 'n1', condition: 'Only when x > 0',
  });
  assert.equal(n1.deduplicated, false);
  const cond = {
    requestId: 'cond-n2', sourceKey: 'key_condition:n2', kind: 'key_condition', nodeId: 'n2', condition: 'Only when x > 0',
  };
  // Same generated question for another graph node remains a distinct candidate/card.
  const n2 = await h.call('create-candidate', cond);
  assert.equal(n2.deduplicated, false);
  assert.equal(n2.propositionId, 'n2');

  const status = await h.call('candidate-status', {
    sourceKeys: ['legacy-source', 'missing'],
    candidates: [
      { sourceKey: 'legacy-source', question: 'Completely edited wording', answer: 'x' },
      { sourceKey: 'content-match', question: 'Which planet is closest to the Sun', answer: '- Mercury' },
      { sourceKey: 'same-node-condition', question: 'When does this condition apply?', answer: 'Only when x > 0', nodeId: 'n1' },
      { sourceKey: 'other-node-condition', question: 'When does this condition apply?', answer: 'Only when x > 0', nodeId: 'n3' },
    ],
  });
  assert.deepEqual(status.saved['legacy-source'], { propositionId: saved.propositionId, cueId: saved.cueId });
  assert.deepEqual(status.saved.missing, undefined);
  assert.ok(status.sources.some(entry => entry.sourceKey === 'legacy-source'));
  assert.deepEqual(status.suppressedSourceKeys, ['legacy-source', 'content-match', 'same-node-condition']);
});

test('persistent ignore suppresses same source and canonical question across sessions without creating or deleting cards, and rejects ignored candidate creation', async t => {
  const h = harness(t, graph());
  await h.call('create-deck', { name: 'Keep' });
  const ignoreInput = { sourceKey: 'ignored-source', question: 'What is 2 **+** 2?', answer: '4' };
  const ignored = await h.call('ignore-candidate', ignoreInput);
  assert.equal(ignored.ignored, true);
  assert.equal(ignored.sourceKey, 'ignored-source');
  const stored = h.disk();
  assert.equal(stored.ignoredCandidates.length, 1);
  assert.equal(JSON.stringify(stored).includes('What is 2'), false, 'ignore records store canonical hashes, not card text');

  await h.call('ignore-candidate', ignoreInput);
  assert.deepEqual(h.disk(), stored, 'repeated ignore is idempotent');

  const beforeCreate = h.disk();
  await assert.rejects(h.call('create-candidate', candidate('new-source-same-question', 'What is 2+2', '4')), /ignored/);
  await assert.rejects(h.call('create-candidate', candidate('ignored-source', 'A different question', 'answer')), /ignored/);
  assert.deepEqual(h.disk(), beforeCreate);

  await h.call('ignore-candidate', { sourceKey: 'ignored-node-source', question: 'When does this condition apply?', answer: 'Only when x > 0', nodeId: 'n1' });
  const status = await h.call('candidate-status', {
    sourceKeys: ['ignored-source', 'not-ignored'],
    candidates: [
      { sourceKey: 'ignored-source', question: 'Edited wording', answer: 'x' },
      { sourceKey: 'canonical-question-alias', question: 'What is 2 + 2', answer: '4' },
      { sourceKey: 'ignored-node-same', question: 'When does this condition apply?', answer: 'Only when x > 0', nodeId: 'n1' },
      { sourceKey: 'ignored-node-other', question: 'When does this condition apply?', answer: 'Only when x > 0', nodeId: 'n2' },
      { sourceKey: 'unrelated-source', question: 'What is 2 - 2?', answer: '0' },
    ],
  });
  assert.deepEqual(status.suppressedSourceKeys, ['ignored-source', 'canonical-question-alias', 'ignored-node-same']);

  // A saved card and its review history survive an unrelated ignore and restart.
  const saved = await h.call('create-candidate', candidate('saved-source', 'Which planet is closest to the Sun?'));
  const { ticket } = await h.call('next-review', { propositionIds: [saved.propositionId] });
  await h.call('reveal-review', { ticketId: ticket.id });
  await h.call('rate-review', { ticketId: ticket.id, rating: 4, requestId: 'ignore-preserve-review' });
  await h.call('ignore-candidate', { sourceKey: 'saved-ignore-source', question: 'Save this question ignored?', answer: 'Yes' });
  const reviews = h.disk().reviews;
  h.activate();
  const afterRestart = await h.call('candidate-status', {
    candidates: [
      { sourceKey: 'alias-after-restart', question: 'What is 2+2', answer: '4' },
      { sourceKey: 'saved-ignore-source', question: 'Different wording', answer: 'Yes' },
    ],
  });
  assert.deepEqual(afterRestart.suppressedSourceKeys, ['alias-after-restart', 'saved-ignore-source']);
  assert.deepEqual(h.disk().reviews, reviews);
  assert.equal(h.state().propositions.length, 1);
  assert.equal(h.state().propositions[0].cues.length, 1);
});
