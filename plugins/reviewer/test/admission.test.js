// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { createUiModel, watchService } from '../src/ui-model.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

test('real host accepts reviewer effects from its own activation across foreign events and host replacement', async t => {
  const home = await mkdtemp(join(tmpdir(), 'reviewer-admission-'));
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, DSH_HOME: process.env.DSH_HOME };
  Object.assign(process.env, { HOME: home, USERPROFILE: home, DSH_HOME: join(home, 'dsh') });
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  const require = createRequire(import.meta.url);
  const directory = join(dirname(require.resolve('@deepseek-harness-tui/dsh-tui/package.json')), 'lib/types/dsh-adapter');
  const { TuiPluginHostRuntime, getHostAdmission } = await import(pathToFileURL(join(directory, 'plugin-host.js')));
  const { decisionHandlersOf } = await import(pathToFileURL(join(directory, 'decision-guard.js')));
  const manifest = await readFile(new URL('../dsh-plugin.json', import.meta.url), 'utf8');
  const root = new Context();
  t.after(() => root.fiber.dispose());
  root.provide('agents', { list: () => ['main-a', 'main-b'].map(id => ({ session: { id, header: {} } })) });
  const event = 'tui/session-switched';
  const handlers = () => decisionHandlersOf(root, event);
  let foreign, churn, owner, model, installWatcher, staleBind;
  await root.plugin({ name: 'foreign-admission-emitter', apply(ctx) {
    const resource = new AsyncResource('foreign-emitter');
    foreign = callback => resource.runInAsyncScope(callback);
    churn = () => resource.runInAsyncScope(() => ctx.plugin({ name: 'sibling-nested-row', apply() {} }));
    ctx.effect(() => () => resource.emitDestroy());
  } });
  const host = root.plugin(TuiPluginHostRuntime);
  await host;
  const consumer = root.plugin({ name: 'reviewer-admission-probe', inject: ['agents'], apply(ctx) {
    owner = ctx;
    const resource = new AsyncResource('owned-reviewer-probe');
    model = createUiModel(ctx, () => ({ enabled: true }), { watchSwitches: true });
    let releaseWatcher;
    installWatcher = () => resource.runInAsyncScope(() => {
      releaseWatcher = watchService(ctx, 'tuiPluginHost', () => ctx.get('tuiPluginHost', false)
        .subscribeDecision(ctx, event, () => {}, { order: 'service-rebind-probe' }));
    });
    staleBind = () => resource.runInAsyncScope(() => ctx.get('tuiPluginHost', false)
      .subscribeDecision(ctx, event, () => {}, { order: 'retained-probe' }));
    ctx.effect(() => () => { releaseWatcher?.(); model.dispose(); resource.emitDestroy(); });
  } });
  await consumer;
  await tick();
  assert.equal(model.switchError, undefined);
  assert.equal(handlers().length, 0);
  getHostAdmission(root.get('tuiPluginHost', false)).admit(owner, manifest);
  foreign(() => owner.emit('devneya/reviewer-ui-ready'));
  await tick();
  assert.equal(model.switchError, undefined);
  assert.equal(handlers().length, 1);
  assert.equal(handlers()[0].componentId, 'devneya.reviewer');
  const binding = handlers()[0];
  assert.notEqual(owner.get('tuiPluginHost', false), owner.get('tuiPluginHost', false));
  for (let count = 0; count < 5; count++) { await churn(); await tick(); }
  assert.equal(handlers()[0], binding, 'Stable service generation must retain the actual registration across foreign status events');
  handlers()[0].listener({ sessionId: 'main-b' });
  assert.equal(model.sessionId, 'main-b');
  installWatcher();
  assert.equal(handlers().length, 2);
  await host.restart();
  await tick();
  assert.equal(model.switchError, undefined);
  assert.equal(handlers().length, 2, 'Host replacement must restore exactly the two owned registrations');
  const oldBind = staleBind;
  await consumer.restart();
  await tick();
  assert.throws(oldBind, /activation context/, 'Retained async scope must not authorize a new activation');
  getHostAdmission(root.get('tuiPluginHost', false)).admit(owner, manifest);
  foreign(() => owner.emit('devneya/reviewer-ui-ready'));
  await tick();
  assert.equal(model.switchError, undefined);
  assert.equal(handlers().length, 1);
  await consumer.dispose();
  assert.equal(handlers().length, 0);
  assert.throws(staleBind, /activation context/);
});
