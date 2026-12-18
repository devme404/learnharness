'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { activate } = require('../src/backend.cjs');

const node = (id) => ({ id, name: `Fact ${id}`, statement: `Statement ${id}`, provenance: [{ chatId: 'source' }] });
const graph = (...ids) => ({ propositions: ids.map(node), chains: [], sessions: { source: 'Source lesson' }, fileSources: {} });

function harness(t, initialGraph = graph('n1', 'n2', 'n3')) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flashcards-candidates-'));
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
      inference: { catalog: async () => { throw new Error('candidate/today paths must not resolve models'); } },
      events: { emit() {} },
      handle: (name, handler) => handlers.set(name, handler),
      cleanup: (fn) => cleanups.push(fn),
    });
  };
  h.call = async (name, input = {}) => { assert.ok(handlers.has(name), name); return handlers.get(name)(input); };
  h.state = () => handlers.get('get-state')({});
  h.disk = () => JSON.parse(fs.readFileSync(path.join(directory, 'flashcards.json'), 'utf8'));
  t.after(() => { h.dispose(); fs.rmSync(directory, { recursive: true, force: true }); });
  h.activate();
  return h;
}

const missed = {
  requestId: 'miss-1',
  sourceKey: 'missed_question:chat:msg:call',
  kind: 'missed_question',
  question: 'Which planet is closest to the Sun?',
  answer: '- Mercury\n\nInnermost.',
  name: 'Closest planet',
};

test('candidate creation is editable, source-deduped, idempotent across restarts, and plugin-owned', async t => {
  const h = harness(t);
  const first = await h.call('create-candidate', missed);
  assert.equal(first.sourceKey, missed.sourceKey);
  assert.equal(first.deduplicated, false);
  const saved = h.disk();
  const proposition = saved.propositions[first.propositionId];
  assert.equal(proposition.origin, 'manual');
  assert.equal(proposition.cues[0].question, missed.question);
  assert.equal(proposition.cues[0].answer, missed.answer);
  assert.equal(proposition.cues[0].sourceKey, missed.sourceKey);
  const deck = saved.decks.find(d => d.propositionIds.includes(first.propositionId));
  assert.equal(deck.name, 'Session review');
  assert.deepEqual(h.graph, graph('n1', 'n2', 'n3'));

  const retry = await h.call('create-candidate', missed);
  assert.equal(retry.propositionId, first.propositionId);
  assert.equal(retry.cueId, first.cueId);
  assert.equal(retry.deduplicated, true);
  assert.deepEqual(h.disk(), saved, 'same request/source never writes again');

  const dedup = await h.call('create-candidate', { ...missed, requestId: 'miss-2', answer: '- Mercury' });
  assert.equal(dedup.propositionId, first.propositionId);
  assert.equal(dedup.cueId, first.cueId);
  assert.equal(dedup.deduplicated, true);
  assert.deepEqual(h.disk(), saved, 'different request still dedups by source key');

  await assert.rejects(h.call('create-candidate', { ...missed, answer: 'Changed' }), /different work/);
  const status = await h.call('candidate-status', { sourceKeys: [missed.sourceKey, 'missing'] });
  assert.deepEqual(status.saved[missed.sourceKey], { propositionId: first.propositionId, cueId: first.cueId });
  assert.equal(status.saved.missing, undefined);

  h.activate();
  const afterRestart = await h.call('create-candidate', { ...missed, requestId: 'miss-3' });
  assert.equal(afterRestart.propositionId, first.propositionId);
  assert.equal(afterRestart.deduplicated, true);
  assert.deepEqual(h.disk(), saved);

  await h.call('delete-content', { revision: h.state().revision, cueIds: [first.cueId], deleteEmptyDecks: true, requestId: 'delete-candidate' });
  assert.equal(h.disk().candidateSources, undefined);
  const fresh = await h.call('create-candidate', { ...missed, requestId: 'miss-4' });
  assert.notEqual(fresh.propositionId, first.propositionId, 'deleting the card releases the source key');
});

test('key-condition candidates attach to an existing graph target without resetting its FSRS schedule or memberships', async t => {
  const h = harness(t);
  const first = await h.call('create-candidate', {
    requestId: 'cond-1',
    sourceKey: 'key_condition:n1:0',
    kind: 'key_condition',
    nodeId: 'n1',
    nodeName: 'Fact n1',
    condition: 'Only when x > 0',
    name: 'Fact n1 condition',
  });
  assert.equal(first.propositionId, 'n1');
  const p = h.state().propositions.find(p => p.id === 'n1');
  assert.equal(p.cues.length, 1);
  assert.equal(p.cues[0].question, 'When does Fact n1 apply?');
  assert.equal(p.cues[0].answer, 'Only when x > 0');
  const memberships = p.memberships;
  const { ticket } = await h.call('next-review', { propositionIds: ['n1'] });
  await h.call('reveal-review', { ticketId: ticket.id });
  await h.call('rate-review', { ticketId: ticket.id, rating: 3, requestId: 'rate-cond' });
  const before = structuredClone(h.state().propositions.find(p => p.id === 'n1'));

  const second = await h.call('create-candidate', {
    requestId: 'cond-2',
    sourceKey: 'key_condition:n1:1',
    kind: 'key_condition',
    nodeId: 'n1',
    nodeName: 'Fact n1',
    question: 'What breaks the assumption?',
    answer: 'x = 0 boundary',
    name: 'Fact n1 boundary',
  });
  assert.equal(second.propositionId, 'n1');
  const after = h.state().propositions.find(p => p.id === 'n1');
  assert.equal(after.cues.length, 2);
  assert.deepEqual(after.schedule, before.schedule);
  assert.deepEqual(after.memberships, memberships);
  assert.equal(after.learningCueId, before.learningCueId);
});

test('today review computes ready count and bounded FSRS plan while excluding scheduled micro-repair nodes', async t => {
  const h = harness(t, graph('n1', 'n2', 'n3'));
  for (const [index, id] of ['n1', 'n2', 'n3'].entries()) {
    await h.call('create-candidate', {
      requestId: `today-${id}`,
      sourceKey: `key_condition:${id}`,
      kind: 'key_condition',
      nodeId: id,
      condition: `Condition ${id}`,
    });
  }
  const all = await h.call('today-review', { maxCards: 3 });
  assert.equal(all.ready, 3);
  assert.equal(all.due, 0);
  assert.equal(all.new, 3);
  assert.equal(all.propositionIds.length, 3);

  const excluded = await h.call('today-review', { maxCards: 3, excludeNodeIds: ['n2'] });
  assert.equal(excluded.ready, 2);
  assert.equal(excluded.propositionIds.includes('n2'), false);
  assert.deepEqual(excluded.excludedNodeIds, ['n2']);

  const bounded = await h.call('today-review', { maxCards: 1, excludeNodeIds: ['n2'] });
  assert.equal(bounded.ready, 2);
  assert.equal(bounded.boundedCount, 1);
  assert.equal(bounded.estimatedMinutes, 1);
  assert.equal(bounded.propositionIds.length, 1);

  // The bounded plan feeds the existing plugin review protocol/FSRS/store.
  const { ticket } = await h.call('next-review', { propositionIds: bounded.propositionIds });
  assert.equal(ticket.propositionId, bounded.propositionIds[0]);
  await h.call('reveal-review', { ticketId: ticket.id });
  await h.call('rate-review', { ticketId: ticket.id, rating: 4, requestId: 'today-review-bounded-rate' });
  assert.equal((await h.call('today-review', { maxCards: 1 })).boundedCount, 0);
  assert.equal((await h.call('today-review', { maxCards: 1, nowMs: Date.now() + 86400000 })).boundedCount, 1);
  assert.equal(h.disk().reviews.length, 1);
  assert.equal(h.disk().reviews[0].propositionId, bounded.propositionIds[0]);

  // A local candidate linked to a node is excluded by that node as well.
  const local = await h.call('create-candidate', {
    requestId: 'local-node',
    sourceKey: 'missed_question:local',
    kind: 'missed_question',
    question: 'Local question',
    answer: 'Local answer',
    nodeId: 'ghost-node',
  });
  assert.equal(local.propositionId.startsWith('manual:'), true);
  const withLocal = await h.call('today-review', { excludeNodeIds: ['ghost-node'] });
  assert.equal(withLocal.propositionIds.includes(local.propositionId), false);
});

test('today review marks overdue FSRS reviews due and validates bound/exclusion inputs', async t => {
  const h = harness(t, graph('n1'));
  const created = await h.call('create-candidate', {
    requestId: 'due-1', sourceKey: 'key_condition:n1', kind: 'key_condition', nodeId: 'n1', condition: 'Due',
  });
  const stored = h.disk();
  const p = stored.propositions[created.propositionId];
  p.schedule = { ...p.schedule, state: 2, due: Date.now() - 86_400_000, dueDay: '2020-01-01', stability: 2, difficulty: 5, reps: 1 };
  h.dispose();
  fs.writeFileSync(path.join(h.directory, 'flashcards.json'), JSON.stringify(stored));
  h.activate();
  const due = await h.call('today-review', { maxCards: 5 });
  assert.equal(due.due, 1);
  assert.equal(due.ready, 1);
  assert.deepEqual(due.propositionIds, [created.propositionId]);
  await assert.rejects(h.call('today-review', { maxCards: -1 }), /maxCards/);
  await assert.rejects(h.call('today-review', { excludeNodeIds: [42] }), /excludeNodeIds/);
});
