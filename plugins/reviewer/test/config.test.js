// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { Config, readConfig, selectRoute } from '../src/config.js';
import { createStateStore } from '../src/state.js';
import { reviewerRelay, isReviewerMessage } from '../src/delivery.js';

test('Config defaults to enabled with both roles inheriting the working model', () => {
  const config = readConfig(Config({}));
  assert.equal(config.enabled, true);
  const working = { provider: 'one', model: 'single', reasoningEffort: 'custom-effort' };
  assert.deepEqual(selectRoute(working, config.live), working);
  assert.deepEqual(selectRoute(working, config.final), working);
  assert.equal(Config.dict.enabled.meta.volatile, true);
  assert.equal(Config.dict.live.meta.volatile, true);
  assert.equal(Config.dict.final.meta.volatile, true);
});

test('Config accepts provider-owned effort IDs and optional role fields', () => {
  assert.deepEqual(readConfig(Config({ live: { reasoningEffort: 'adaptive-vendor-effort' }, final: { model: 'other' } })),
    { enabled: true, live: { reasoningEffort: 'adaptive-vendor-effort' }, final: { model: 'other' } });
  assert.throws(() => Config({ enabled: 'true' }));
});

test('effort-only override inherits the provider and model', () => {
  assert.deepEqual(selectRoute({ provider: 'p', model: 'm', reasoningEffort: 'max' }, { reasoningEffort: 'low' }),
    { provider: 'p', model: 'm', reasoningEffort: 'low' });
});

test('a different role route follows its adapter effort default', () => {
  assert.deepEqual(selectRoute({ provider: 'p', model: 'm', reasoningEffort: 'max' }, { model: 'other' }), { provider: 'p', model: 'other' });
  assert.deepEqual(selectRoute({ provider: 'p', model: 'm' }, { provider: 'q', model: 'n', reasoningEffort: 'low' }),
    { provider: 'q', model: 'n', reasoningEffort: 'low' });
});

test('no active working route is explicit unless a complete role route is configured', () => {
  assert.equal(selectRoute(undefined), undefined);
  assert.equal(selectRoute(undefined, { reasoningEffort: 'low' }), undefined);
  assert.deepEqual(selectRoute(undefined, { provider: 'p', model: 'm' }), { provider: 'p', model: 'm' });
});

test('relay framing has two text blocks, a recognized source and unique IDs', () => {
  const first = reviewerRelay('Evidence-backed finding');
  const second = reviewerRelay('Evidence-backed finding');
  assert.notEqual(first.id, second.id);
  assert.deepEqual(first.content, [{ type: 'text', text: 'Team message from Reviewer:' }, { type: 'text', text: 'Evidence-backed finding' }]);
  assert.deepEqual(first.source, { kind: 'agent-message', form: 'relay', senderSessionId: 'devneya-reviewer' });
  assert.equal(isReviewerMessage(first), true);
  assert.equal(isReviewerMessage({ source: { kind: 'user' } }), false);
});

test('state snapshots are immutable, observers are isolated, and disposal removes state and subscriptions', () => {
  const store = createStateStore();
  const seen = [];
  store.subscribeState('s', value => seen.push(value));
  store.subscribeState('s', () => { throw new Error('UI failed'); });
  const value = { phase: 'final', lastFinal: { outcome: 'incomplete', notes: [] } };
  store.publish('s', value);
  value.lastFinal.outcome = 'no_issue';
  assert.equal(store.getSessionState('s').lastFinal.outcome, 'incomplete');
  assert.throws(() => { store.getSessionState('s').lastFinal.notes.push('mutate'); });
  store.remove('s');
  assert.equal(seen.at(-1).phase, 'disposed');
  assert.equal(store.getSessionState('s'), undefined);
  const count = seen.length;
  store.publish('s', { phase: 'idle' });
  assert.equal(seen.length, count);
  store.clear();
});
