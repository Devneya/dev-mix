// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import * as plugin from '../src/index.js';
import { createUiModel } from '../src/ui-model.js';
import { registerStatus } from '../src/ui-status.js';
import { createStateStore } from '../src/state.js';
import { controlledLlm, tick } from './helpers.js';

function registries() {
  const active = { commands: new Set(), scenes: new Set(), sections: new Set(), views: new Set(), fields: new Set() };
  const register = name => value => { active[name].add(value); return () => active[name].delete(value); };
  return { active, services: {
    commands: { register: register('commands') },
    tuiScenes: { register: register('scenes') },
    tuiSettingsSections: { register: register('sections') },
    tuiStatus: { registerView: register('views'), setField(_key, text) { return register('fields')(text); } },
  } };
}

async function composition(t) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin({ name: 'reviewer-test-core-services', apply(child) {
    child.provide('agents', { list: () => [] });
    child.provide('llm', controlledLlm());
  } });
  return ctx;
}

test('real Cordis late optional services mount, disappear, replace and dispose independently of the reviewer', async t => {
  const ctx = await composition(t);
  const reviewerFiber = ctx.plugin(plugin, {});
  await reviewerFiber;
  const reviewer = ctx.get('reviewer');
  assert.ok(reviewer);
  for (const _generation of [1, 2]) {
    const registry = registries();
    const mounted = ctx.plugin({ name: 'reviewer-test-late-ui', apply(child) {
      for (const [name, service] of Object.entries(registry.services)) child.provide(name, service);
    } });
    await mounted; await tick();
    for (const resources of Object.values(registry.active)) assert.equal(resources.size, 1);
    assert.equal(ctx.get('reviewer'), reviewer);
    await mounted.dispose(); await tick();
    for (const resources of Object.values(registry.active)) assert.equal(resources.size, 0);
  }
  const registry = registries();
  await ctx.plugin({ name: 'reviewer-test-last-ui', apply(child) {
    for (const [name, service] of Object.entries(registry.services)) child.provide(name, service);
  } });
  await tick();
  await reviewerFiber.dispose();
  for (const resources of Object.values(registry.active)) assert.equal(resources.size, 0);
});

test('real Cordis optional DecisionEvents host replacement releases old subscriptions and reports permanent refusal', async t => {
  const ctx = await composition(t);
  let model;
  const registry = registries();
  await ctx.plugin({ name: 'reviewer-test-ui-status', apply(child) { child.provide('tuiStatus', registry.services.tuiStatus); } });
  const consumer = ctx.plugin({ name: 'reviewer-test-notification-consumer', inject: ['agents'], apply(child) {
    model = createUiModel(child, () => ({ enabled: true }), { watchSwitches: true });
    const release = registerStatus(child, createStateStore(), model);
    child.effect(() => () => { release(); model.dispose(); });
  } });
  await consumer;
  let attempts = 0;
  const refused = ctx.plugin({ name: 'reviewer-test-refused-host', apply(child) {
    child.provide('tuiPluginHost', { subscribeDecision() { attempts++; throw new Error('DecisionEvents contract permanently refused'); } });
  } });
  await refused; await tick();
  assert.equal(attempts, 1);
  assert.match(model.switchError, /permanently refused/);
  for (let count = 0; count < 10; count++) { ctx.emit('internal/status', consumer, 2); await tick(); }
  assert.equal(attempts, 1);
  await refused.dispose();
  let releases = 0;
  const admitted = ctx.plugin({ name: 'reviewer-test-admitted-host', apply(child) {
    child.provide('tuiPluginHost', { subscribeDecision(_owner, event) {
      assert.equal(event, 'tui/session-switched');
      attempts++;
      return () => { releases++; };
    } });
  } });
  await admitted; await tick();
  assert.equal(attempts, 2);
  assert.equal(model.switchError, undefined);
  await admitted.dispose(); await tick();
  assert.equal(releases, 1);
  await consumer.dispose();
  assert.equal(releases, 1);
});
