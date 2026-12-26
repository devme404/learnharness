'use strict';

const { randomUUID } = require('node:crypto');
const scheduler = require('./scheduler.cjs');
const { canonicalQuestion } = require('./content-identity.cjs');

const isLocal = p => p.origin === 'file' || p.origin === 'manual';

function liveCueTarget(s, entry) {
  const p = s.propositions[entry.propositionId];
  const c = p?.cues.find(cue => cue.id === entry.cueId && !cue.deleted);
  return p && c ? { propositionId: p.id, cueId: c.id } : null;
}

function propositionNodeIds(p) {
  return new Set([p.id, p.sourceNodeId, p.nodeId, p.snapshot?.id].filter(key => typeof key === 'string' && key));
}

function compatibleNode(p, nodeId) {
  if (!nodeId) return true;
  if (propositionNodeIds(p).has(nodeId)) return true;
  return isLocal(p) && !p.sourceNodeId && !p.nodeId && !p.snapshot?.id;
}

function findContentMatch(s, canonical, nodeId) {
  for (const p of Object.values(s.propositions)) {
    if (!compatibleNode(p, nodeId)) continue;
    for (const cue of p.cues) if (!cue.deleted && canonicalQuestion(cue.question) === canonical) return { propositionId: p.id, cueId: cue.id };
  }
  return null;
}

function candidateIndex(s) {
  const sourceMap = new Map(), contentMap = new Map(), ignoredSources = new Set(), ignoredQuestions = new Map();
  for (const p of Object.values(s.propositions)) for (const cue of p.cues) {
    if (cue.deleted) continue;
    const target = { propositionId: p.id, cueId: cue.id };
    if (typeof cue.sourceKey === 'string' && cue.sourceKey.trim() && !sourceMap.has(cue.sourceKey.trim())) sourceMap.set(cue.sourceKey.trim(), target);
    const canonical = canonicalQuestion(cue.question);
    if (canonical) {
      const matches = contentMap.get(canonical) ?? [];
      matches.push({ ...target, nodeIds: propositionNodeIds(p), unbound: isLocal(p) && !p.sourceNodeId && !p.nodeId && !p.snapshot?.id });
      contentMap.set(canonical, matches);
    }
  }
  for (const entry of s.candidateSources ?? []) {
    if (!entry || typeof entry.sourceKey !== 'string' || !entry.sourceKey.trim()) continue;
    const target = liveCueTarget(s, entry);
    if (target) sourceMap.set(entry.sourceKey.trim(), target);
  }
  for (const entry of s.ignoredCandidates ?? []) {
    if (!entry || typeof entry.sourceKey !== 'string' || !entry.sourceKey.trim()) continue;
    ignoredSources.add(entry.sourceKey.trim());
    if (typeof entry.questionKey === 'string' && entry.questionKey) {
      const nodes = ignoredQuestions.get(entry.questionKey) ?? [];
      nodes.push(entry.nodeId);
      ignoredQuestions.set(entry.questionKey, nodes);
    }
  }
  return { sourceMap, contentMap, ignoredSources, ignoredQuestions };
}

function compatibleIgnoredNode(entryNodeId, nodeId) {
  return !entryNodeId || !nodeId || entryNodeId === nodeId;
}

function ignoredCandidate(s, sourceKey, questionKey, nodeId) {
  return (s.ignoredCandidates ?? []).some(entry => entry && (entry.sourceKey === sourceKey ||
    (entry.questionKey === questionKey && compatibleIgnoredNode(entry.nodeId, nodeId))));
}

function pruneCandidateSources(s) {
  if (!Array.isArray(s.candidateSources)) return;
  const liveCues = new Set(Object.values(s.propositions).flatMap(p => p.cues.filter(c => !c.deleted).map(c => c.id)));
  const remaining = s.candidateSources.filter(entry => liveCues.has(entry.cueId));
  if (remaining.length) s.candidateSources = remaining; else delete s.candidateSources;
}

function installCandidates({ store, change, view, graphNow, deck, register, fail, requiredText, fingerprint }) {
  const candidateQuestionKey = question => fingerprint(canonicalQuestion(question));
  function candidateInput(input) {
    const kind = String(input.kind ?? 'missed_question').trim().replace(/-/g, '_');
    if (!['missed_question', 'key_condition'].includes(kind)) fail('Unsupported candidate source kind.');
    const nodeId = typeof input.nodeId === 'string' && input.nodeId.trim() ? input.nodeId.trim() : undefined;
    const nodeName = typeof input.nodeName === 'string' ? input.nodeName.trim() : '';
    const condition = typeof input.condition === 'string' ? input.condition.trim() : '';
    let question = typeof input.question === 'string' ? input.question : '';
    let answer = typeof input.answer === 'string' ? input.answer : '';
    if (kind === 'key_condition') {
      if (!answer && condition) answer = condition;
      if (!question && condition) question = nodeName ? `When does ${nodeName} apply?` : 'When does this condition apply?';
    }
    requiredText(question, 'Question'); requiredText(answer, 'Answer');
    const sourceKey = typeof input.sourceKey === 'string' && input.sourceKey.trim()
      ? input.sourceKey.trim()
      : `${kind}:${fingerprint({ kind, nodeId: nodeId ?? null, condition, question, answer }).slice(0, 24)}`;
    const requestedName = typeof input.name === 'string' ? input.name.trim() : '';
    const deckId = typeof input.deckId === 'string' && input.deckId.trim() ? input.deckId.trim() : undefined;
    const deckName = typeof input.deckName === 'string' && input.deckName.trim()
      ? input.deckName.trim()
      : (kind === 'key_condition' ? 'Key conditions' : 'Session review');
    return { kind, nodeId, condition, question, answer, sourceKey, requestedName, deckId, deckName };
  }
  function createCandidate(input) {
    const requestId = requiredText(input.requestId, 'Request ID');
    const data = candidateInput(input);
    const graph = data.nodeId ? graphNow() : null;
    const graphNode = graph ? graph.propositions.find(n => n.id === data.nodeId) ?? null : null;
    const name = data.requestedName || graphNode?.name || data.question.replace(/\s+/g, ' ').trim().slice(0, 80) || 'Flashcard';
    const hash = fingerprint({ kind: data.kind, sourceKey: data.sourceKey, deckId: data.deckId ?? null, deckName: data.deckName, nodeId: data.nodeId ?? null, name, question: data.question, answer: data.answer });
    const prior = store.get().creationReceipts?.find(r => r.requestId === requestId);
    if (prior) {
      if (prior.hash !== hash) fail('This request ID was already used for different work.');
      return { state: view(), propositionId: prior.propositionId, cueId: prior.cueId, sourceKey: data.sourceKey, deduplicated: true };
    }
    const canonical = canonicalQuestion(data.question), questionKey = fingerprint(canonical);
    const savedSource = (store.get().candidateSources ?? []).find(entry => entry.sourceKey === data.sourceKey);
    if (savedSource) {
      const target = liveCueTarget(store.get(), savedSource);
      if (target) return { state: view(), propositionId: target.propositionId, cueId: target.cueId, sourceKey: data.sourceKey, deduplicated: true };
    }
    const existingContent = findContentMatch(store.get(), canonical, data.nodeId);
    if (existingContent) return { state: view(), propositionId: existingContent.propositionId, cueId: existingContent.cueId, sourceKey: data.sourceKey, deduplicated: true };
    if (ignoredCandidate(store.get(), data.sourceKey, questionKey, data.nodeId)) fail('This candidate was ignored.');
    const created = change(s => {
      const existingSource = (s.candidateSources ?? []).find(entry => entry.sourceKey === data.sourceKey);
      if (existingSource) {
        const target = liveCueTarget(s, existingSource);
        if (target) return { propositionId: target.propositionId, cueId: target.cueId, deduplicated: true };
      }
      const contentMatch = findContentMatch(s, canonical, data.nodeId);
      if (contentMatch) return { propositionId: contentMatch.propositionId, cueId: contentMatch.cueId, deduplicated: true };
      if (ignoredCandidate(s, data.sourceKey, questionKey, data.nodeId)) fail('This candidate was ignored.');
      const destinationDeck = () => {
        if (data.deckId) return deck(s, data.deckId);
        let d = s.decks.find(candidate => candidate.name === data.deckName);
        if (!d) { d = { id: randomUUID(), name: data.deckName, newLimit: 20, propositionIds: [] }; s.decks.push(d); }
        return d;
      };
      let p;
      if (data.nodeId && graphNode) {
        p = s.propositions[data.nodeId];
        if (!p) {
          const d = destinationDeck();
          p = { id: data.nodeId, origin: 'graph', name, statement: graphNode.statement ?? '', snapshot: graphNode, cues: [], schedule: scheduler.createSchedule(), firstReviewedAt: null, learningCueId: null, version: 0 };
          s.propositions[p.id] = p; d.propositionIds.push(p.id);
        }
      } else {
        const d = destinationDeck();
        p = { id: `manual:${randomUUID()}`, origin: 'manual', name, statement: '', cues: [], schedule: scheduler.createSchedule(), firstReviewedAt: null, learningCueId: null, version: 0, ...(data.nodeId ? { sourceNodeId: data.nodeId } : {}) };
        s.propositions[p.id] = p; d.propositionIds.push(p.id);
      }
      if (!isLocal(p) && !graphNode) fail('The target is no longer in the graph.');
      const cue = { id: randomUUID(), question: data.question, answer: data.answer, latestRating: null, sourceKey: data.sourceKey };
      p.cues.push(cue); p.version++;
      s.creationReceipts ??= [];
      s.creationReceipts.push({ requestId, hash, propositionId: p.id, cueId: cue.id, sourceKey: data.sourceKey });
      s.candidateSources ??= [];
      s.candidateSources = s.candidateSources.filter(entry => entry.sourceKey !== data.sourceKey);
      s.candidateSources.push({ sourceKey: data.sourceKey, propositionId: p.id, cueId: cue.id });
      return { propositionId: p.id, cueId: cue.id, deduplicated: false };
    }, 'changed');
    return { state: view(), ...created, sourceKey: data.sourceKey };
  }
  for (const name of ['create-candidate', 'save-candidate', 'confirm-candidate']) register(name, createCandidate);
  function candidateStatus(input) {
    const keys = input.sourceKeys === undefined ? undefined : input.sourceKeys;
    if (keys !== undefined && (!Array.isArray(keys) || keys.some(key => typeof key !== 'string' || !key.trim()))) fail('Invalid source keys.');
    const candidatesInput = input.candidates === undefined ? [] : input.candidates;
    if (!Array.isArray(candidatesInput)) fail('Invalid candidates.');
    const candidates = candidatesInput.map(candidate => {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) fail('Invalid candidate.');
      const sourceKey = requiredText(candidate.sourceKey, 'Source key').trim();
      const question = requiredText(candidate.question, 'Question');
      if (candidate.answer !== undefined && typeof candidate.answer !== 'string') fail('Candidate answer must be a string.');
      if (candidate.nodeId !== undefined && candidate.nodeId !== null && typeof candidate.nodeId !== 'string') fail('Invalid candidate node ID.');
      const nodeId = typeof candidate.nodeId === 'string' && candidate.nodeId.trim() ? candidate.nodeId.trim() : undefined;
      const canonical = canonicalQuestion(question);
      return { sourceKey, canonical, questionKey: fingerprint(canonical), nodeId };
    });
    const wanted = keys ? new Set(keys.map(key => key.trim())) : null;
    const s = store.get(), saved = {}, sources = [], index = candidateIndex(s);
    for (const entry of s.candidateSources ?? []) {
      if (wanted && !wanted.has(entry.sourceKey)) continue;
      const target = liveCueTarget(s, entry);
      if (!target) continue;
      saved[entry.sourceKey] = target;
      sources.push({ sourceKey: entry.sourceKey, ...target });
    }
    const order = [], suppressed = new Set();
    const suppress = key => { if (key && !suppressed.has(key)) { suppressed.add(key); order.push(key); } };
    if (wanted) for (const key of keys.map(value => value.trim())) {
      if (index.sourceMap.has(key) || index.ignoredSources.has(key)) suppress(key);
    }
    for (const candidate of candidates) {
      const contentMatch = (index.contentMap.get(candidate.canonical) ?? []).some(target => !candidate.nodeId || target.nodeIds.has(candidate.nodeId) || target.unbound);
      const ignoredContent = (index.ignoredQuestions.get(candidate.questionKey) ?? []).some(nodeId => compatibleIgnoredNode(nodeId, candidate.nodeId));
      if (index.sourceMap.has(candidate.sourceKey) || index.ignoredSources.has(candidate.sourceKey) ||
        contentMatch || ignoredContent) suppress(candidate.sourceKey);
    }
    return { saved, sources, suppressedSourceKeys: order };
  }
  register('candidate-status', candidateStatus);
  register('get-candidate-status', candidateStatus);
  register('ignore-candidate', input => {
    requiredText(input.sourceKey, 'Source key');
    const data = candidateInput(input);
    const questionKey = candidateQuestionKey(data.question);
    const sameIgnore = entry => entry && entry.sourceKey === data.sourceKey && entry.questionKey === questionKey && (entry.nodeId ?? undefined) === (data.nodeId ?? undefined);
    const existing = (store.get().ignoredCandidates ?? []).some(sameIgnore);
    if (!existing) change(s => {
      s.ignoredCandidates ??= [];
      if (!s.ignoredCandidates.some(sameIgnore)) {
        s.ignoredCandidates.push({ sourceKey: data.sourceKey, questionKey, ...(data.nodeId ? { nodeId: data.nodeId } : {}) });
      }
    }, 'changed');
    return { state: view(), sourceKey: data.sourceKey, ignored: true, ok: true };
  });
}

function installTodayReview({ store, liveIds, counts, scopeIds, reviewCues, memberships, register, fail }) {
  function todayReview(input) {
    let maxCards = Infinity;
    if (input.maxCards !== undefined) {
      if (!Number.isSafeInteger(input.maxCards) || input.maxCards < 0) fail('maxCards must be a nonnegative safe whole number.');
      maxCards = input.maxCards;
    }
    const excludeNodeIds = input.excludeNodeIds === undefined ? [] : input.excludeNodeIds;
    if (!Array.isArray(excludeNodeIds) || excludeNodeIds.some(id => typeof id !== 'string')) fail('excludeNodeIds must be an array of node IDs.');
    const now = input.nowMs === undefined ? Date.now() : input.nowMs;
    if (!Number.isFinite(now)) fail('nowMs must be a finite timestamp.');
    const exclude = new Set(excludeNodeIds.filter(id => id.trim()));
    const scope = input.scope && typeof input.scope === 'object' && !Array.isArray(input.scope) ? input.scope : {};
    const s = store.get(), live = liveIds(s);
    const selection = scopeIds(s, scope), used = counts(s, now);
    const all = selection.ids.map(id => s.propositions[id]).filter(p => p && live.has(p.id) && reviewCues(p, scope).length);
    const nodeKeys = p => [p.id, p.sourceNodeId, p.nodeId, p.snapshot?.id].filter(key => typeof key === 'string' && key);
    const excluded = all.filter(p => nodeKeys(p).some(key => exclude.has(key)));
    const candidates = all.filter(p => !nodeKeys(p).some(key => exclude.has(key)));
    const ready = candidates.filter(p => p.schedule.state !== 0 && scheduler.isDue(p.schedule, now, s.settings.dayStart));
    ready.sort((a, b) => ((a.schedule.state === 1 || a.schedule.state === 3) ? 0 : 1) - ((b.schedule.state === 1 || b.schedule.state === 3) ? 0 : 1) || a.schedule.due - b.schedule.due);
    const simulated = { ...used }, introduced = new Set(), newIds = [];
    for (;;) {
      let picked = null;
      for (const d of selection.decks) {
        if (simulated[d.id] >= d.newLimit) continue;
        picked = candidates.find(p => p.schedule.state === 0 && !introduced.has(p.id) && d.propositionIds.includes(p.id));
        if (picked) { for (const id of memberships(s, picked.id)) simulated[id] = (simulated[id] ?? 0) + 1; break; }
      }
      if (!picked) break;
      introduced.add(picked.id); newIds.push(picked.id);
    }
    const allIds = [...ready.map(p => p.id), ...newIds];
    // Count ratings in the Today panel across reloads. Manual plugin sessions
    // have their own limits and never consume the automatic scheduling share.
    const today = Math.floor((now + 8 * 3600000) / 86400000);
    const spent = s.reviews.filter(r => r.requestId?.startsWith('today-review-') &&
      Math.floor((r.at + 8 * 3600000) / 86400000) === today).length;
    const propositionIds = Number.isFinite(maxCards) ? allIds.slice(0, Math.max(0, maxCards - spent)) : allIds;
    const excludedNodeIdsFound = [...new Set(excluded.flatMap(p => nodeKeys(p).filter(key => exclude.has(key))))];
    return {
      ready: allIds.length,
      due: ready.length,
      new: newIds.length,
      maxCards: Number.isFinite(maxCards) ? maxCards : allIds.length,
      boundedCount: propositionIds.length,
      estimatedMinutes: propositionIds.length,
      propositionIds,
      excludedNodeIds: excludedNodeIdsFound,
      skippedDuplicateNodeIds: [...new Set(excluded.map(p => p.id))],
    };
  }
  for (const name of ['today-review', 'today-review-summary', 'get-today-review']) register(name, todayReview);
}

module.exports = { installCandidates, installTodayReview, pruneCandidateSources };
