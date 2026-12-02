// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { startUi } from './fixtures/ui-harness.js';
import { expectedVersions } from './fixtures/profile.js';
import { parse as parseYaml } from 'yaml';

const down = '\x1b[B';
const up = '\x1b[A';
const enter = '\r';
const esc = '\x1b';
const config = value => value.namespaces[0]?.value;
const field = value => value.fields.find(item => item.key === 'devneya-reviewer');
const selected = value => value.screen.match(/^\s*› (.+)$/m)?.[1];
const settled = app => app.waitFor(value => !/Saving…|Loading models…|Thinking efforts: loading…/.test(value.screen));

async function select(app, text) {
  let value = await settled(app);
  for (let count = 0; count < 30; count++) {
    if (text.test(selected(value))) return value;
    value = await app.key(down);
    value = await settled(app);
  }
  assert.fail(`Option ${text} not found:\n${value.screen}`);
}

async function openRole(app, role) {
  await select(app, new RegExp(`^${role}:`));
  await app.key(enter);
  return app.waitFor(value => value.screen.includes(`${role} · choose model`) && !value.screen.includes('Thinking efforts: loading…'));
}

async function pickOverride(app, role, route, effort) {
  await openRole(app, role);
  await select(app, new RegExp(`^${route}$`));
  let value = await settled(app);
  assert.match(value.screen, /Thinking efforts: off · low · max/);
  await app.key(enter);
  await app.waitFor(value => value.screen.includes(`${role} · choose thinking effort`));
  await select(app, new RegExp(`^${effort}(?: \\(|$)`, 'i'));
  await app.key(enter);
  return app.waitFor(value => value.screen.includes(`${role} saved.`));
}

test('real Chimney registers the scene, command, Settings section and bounded inline status without a panel', async t => {
  const app = await startUi(t);
  const initial = await app.snapshot();
  assert.deepEqual(initial.versions, expectedVersions);
  assert.equal(initial.commands[0].name, 'mix');
  assert.equal(initial.sections[0].title, 'Mix / Reviewer');
  assert.equal(initial.sections[0].fields.length, 7);
  assert.equal(initial.views[0].maxRows, 2);
  assert.equal(field(initial).text, 'Mix: review on');
  assert.equal(field(initial).maxCells, 16);
  const opened = await app.command('/mix');
  assert.deepEqual(opened.result.result, { kind: 'success' });
  assert.equal(opened.scene, 'devneya-mix');
  for (const role of ['Reviewer: Enabled', 'Working model: fixture-working/review-main', 'Live reviewer: inherit working', 'Final reviewer: inherit working']) assert.ok(opened.screen.includes(role));
  assert.equal(opened.renderErrors, '');
  assert.doesNotMatch(opened.screen, /ERROR|Prime|swarm/);
});

test('real /mix on, off and status persist through DSH Settings without inference or duplicated credentials', async t => {
  const app = await startUi(t);
  let value = await app.command('/mix off');
  assert.deepEqual(value.result.result, { kind: 'success', text: 'Reviewer off.' });
  assert.equal(config(value).enabled, false);
  assert.equal(field(value).text, 'Mix: review off');
  const offPatch = parseYaml(await app.request({ action: 'patch' }));
  assert.equal(offPatch.find(entry => entry.id === 'devneya-reviewer').config.enabled, false);
  value = await app.command('/mix on');
  assert.deepEqual(value.result.result, { kind: 'success', text: 'Reviewer on.' });
  assert.equal(config(value).enabled, true);
  value = await app.command('/mix status');
  assert.match(value.result.result.text, /Reviewer: enabled\nWorking: fixture-working\/review-main · effort max\nLive reviewer: inherit working\nFinal reviewer: inherit working/);
  const patch = await app.request({ action: 'patch' });
  assert.doesNotMatch(patch, /local-loopback-placeholder/);
  const section = parseYaml(patch).find(entry => entry.id === 'devneya-reviewer');
  // Settings elides values equal to the composition base (enabled=true).
  assert.ok(!section || section.config.enabled === true);
});

test('native Settings field paths update enabled, live and final volatile values in the running plugin', async t => {
  const app = await startUi(t);
  const before = await app.snapshot();
  const value = await app.request({ action: 'settings', ops: [
    { op: 'set', path: ['enabled'], value: false },
    ...['live', 'final'].flatMap(role => [
      { op: 'set', path: [role, 'provider'], value: `fixture-${role}` },
      { op: 'set', path: [role, 'model'], value: `review-${role}` },
      { op: 'set', path: [role, 'reasoningEffort'], value: role === 'live' ? 'low' : 'max' },
    ]),
  ] });
  assert.deepEqual(config(value), { enabled: false,
    live: { provider: 'fixture-live', model: 'review-live', reasoningEffort: 'low' },
    final: { provider: 'fixture-final', model: 'review-final', reasoningEffort: 'max' } });
  assert.ok(value.namespaces[0].revision > before.namespaces[0].revision);
  assert.deepEqual(value.reviewerState, before.reviewerState); // Plugin and session state retained.
  assert.equal(field(value).text, 'Mix: review off');
  const status = await app.command('/mix status');
  assert.match(status.result.result.text, /Live reviewer: fixture-live\/review-live · effort low/);
  assert.match(status.result.result.text, /Final reviewer: fixture-final\/review-final · effort max/);
  const patch = parseYaml(await app.request({ action: 'patch' }));
  assert.deepEqual(patch.find(entry => entry.id === 'devneya-reviewer').config, config(value));
});

test('host React/Ink keyboard flow toggles reviewer both ways and closes back to conversation', async t => {
  const app = await startUi(t);
  await app.command('/mix');
  await app.key(enter);
  let value = await app.waitFor(value => value.screen.includes('Reviewer off.'));
  assert.equal(config(value).enabled, false);
  assert.equal(field(value).text, 'Mix: review off');
  await app.key(enter);
  value = await app.waitFor(value => value.screen.includes('Reviewer on.'));
  assert.equal(config(value).enabled, true);
  await app.key(esc);
  value = await app.waitFor(value => !value.scene);
  assert.equal(value.screen, 'Conversation');
  assert.equal(value.renderErrors, '');
});

test('Working model picker previews a route, selects the model and effort, and persists the actual agent choice', async t => {
  const app = await startUi(t);
  await app.command('/mix');
  const value = await pickOverride(app, 'Working model', 'fixture-live/review-live', 'low');
  assert.deepEqual(value.selection, { provider: 'fixture-live', model: 'review-live', reasoningEffort: 'low' });
  assert.match(value.screen, /Working model: fixture-live\/review-live · effort low/);
  assert.deepEqual(config(value), { enabled: true, live: {}, final: {} });
  assert.equal(value.renderErrors, '');
});

test('Live and Final pickers save independent routes/efforts and reset the whole override to Inherit working', async t => {
  const app = await startUi(t);
  await app.command('/mix');
  let value = await pickOverride(app, 'Live reviewer', 'fixture-live/review-live', 'low');
  assert.deepEqual(config(value).live, { provider: 'fixture-live', model: 'review-live', reasoningEffort: 'low' });
  value = await pickOverride(app, 'Final reviewer', 'fixture-final/review-final', 'max');
  assert.deepEqual(config(value).final, { provider: 'fixture-final', model: 'review-final', reasoningEffort: 'max' });
  for (const role of ['Live reviewer', 'Final reviewer']) {
    await openRole(app, role);
    await select(app, /^Inherit working model$/);
    await app.key(enter);
    value = await app.waitFor(value => value.screen.includes(`${role} inherits working.`));
    assert.deepEqual(config(value)[role === 'Live reviewer' ? 'live' : 'final'], {});
  }
  assert.match(value.screen, /Live reviewer: inherit working/);
  assert.match(value.screen, /Final reviewer: inherit working/);
  const patch = parseYaml(await app.request({ action: 'patch' }));
  const saved = patch.find(entry => entry.id === 'devneya-reviewer').config;
  assert.deepEqual(saved.live, {});
  assert.deepEqual(saved.final, {});
  assert.equal(value.renderErrors, '');
});

test('Esc backs out of effort and model options without applying a draft; Up navigation wraps cleanly', async t => {
  const app = await startUi(t);
  await app.command('/mix');
  let value = await app.key(up);
  assert.match(selected(value), /^Final reviewer:/);
  await openRole(app, 'Final reviewer');
  await select(app, /^fixture-final\/review-final$/);
  await app.key(enter);
  value = await app.waitFor(value => value.screen.includes('choose thinking effort'));
  await app.key(esc);
  value = await app.waitFor(value => value.screen.includes('choose model'));
  await app.key(esc);
  value = await app.waitFor(value => !value.screen.includes('choose model'));
  assert.deepEqual(config(value).final, {});
  assert.deepEqual(value.selection, { provider: 'fixture-working', model: 'review-main', reasoningEffort: 'max' });
  await app.key(esc);
  assert.equal((await app.waitFor(value => !value.scene)).screen, 'Conversation');
});

test('models without thinking efforts remain selectable and show an honest none preview', async t => {
  const app = await startUi(t);
  await app.command('/mix');
  await openRole(app, 'Working model');
  let value = await select(app, /^fixture-working\/review-plain$/);
  assert.match(value.screen, /Thinking efforts: none/);
  await app.key(enter);
  value = await app.waitFor(value => value.screen.includes('Use model (no thinking effort)'));
  await app.key(enter);
  value = await app.waitFor(value => value.screen.includes('Working model saved.'));
  assert.deepEqual(value.selection, { provider: 'fixture-working', model: 'review-plain' });
});

test('per-route effort previews use the selected provider/model and never mutate Working while browsing', async t => {
  const app = await startUi(t, { distinctEfforts: true });
  const before = await app.snapshot();
  await app.command('/mix');
  await openRole(app, 'Live reviewer');
  let value = await select(app, /^fixture-live\/review-live$/);
  assert.match(value.screen, /Thinking efforts: off · low/);
  assert.doesNotMatch(value.screen, /Thinking efforts: off · low · max/);
  assert.deepEqual(value.previews.at(-1), { provider: 'fixture-live', model: 'review-live' });
  assert.deepEqual(value.selection, before.selection);
  assert.deepEqual(config(value), config(before));
  await app.key(esc);
  await openRole(app, 'Final reviewer');
  value = await select(app, /^fixture-final\/review-final$/);
  assert.match(value.screen, /Thinking efforts: max/);
  assert.deepEqual(value.previews.at(-1), { provider: 'fixture-final', model: 'review-final' });
  assert.deepEqual(value.selection, before.selection);
  assert.ok(value.previews.every(route => route?.provider && route.model));
});

test('a late effort preview cannot overwrite the next highlighted route', async t => {
  const app = await startUi(t, { distinctEfforts: true });
  const route = { provider: 'fixture-live', model: 'review-live' };
  await app.request({ action: 'hold-preview', route });
  await app.command('/mix');
  await openRole(app, 'Working model');
  let value = await app.snapshot();
  for (let count = 0; count < 20 && selected(value) !== 'fixture-live/review-live'; count++) value = await app.key(down);
  assert.equal(selected(value), 'fixture-live/review-live');
  assert.match(value.screen, /Thinking efforts: loading…/);
  await app.key(down);
  value = await settled(app);
  assert.equal(selected(value), 'fixture-live/review-final');
  assert.match(value.screen, /Thinking efforts: off · low · max/);
  value = await app.request({ action: 'release-preview', route });
  assert.equal(selected(value), 'fixture-live/review-final');
  assert.match(value.screen, /Thinking efforts: off · low · max/);
  assert.equal(value.selection.model, 'review-main');
});

test('volatile UI changes survive a fresh process loading the saved profile', async t => {
  const app = await startUi(t);
  await app.command('/mix off');
  await app.command('/mix');
  const saved = await pickOverride(app, 'Final reviewer', 'fixture-final/review-final', 'max');
  await app.stop();
  const cold = await startUi(t, { root: app.root, reopen: true });
  const loaded = await cold.snapshot();
  assert.deepEqual(config(loaded), config(saved));
  assert.equal(field(loaded).text, 'Mix: review off');
  const status = await cold.command('/mix status');
  assert.match(status.result.result.text, /Final reviewer: fixture-final\/review-final · effort max/);
  await cold.stop();
});

test('unloading the actual plugin closes its scene and removes every owned UI registration and switch listener', async t => {
  const app = await startUi(t);
  await app.command('/mix');
  const unloaded = await app.request({ action: 'unload-plugin' });
  assert.equal(unloaded.scene, undefined);
  assert.equal(unloaded.screen, 'Conversation');
  assert.deepEqual(unloaded.commands, []); assert.deepEqual(unloaded.sections, []);
  assert.deepEqual(unloaded.fields, []); assert.deepEqual(unloaded.views, []);
  assert.equal(unloaded.switchListeners, 0);
});

for (const mode of ['busy', 'switch-refused', 'effort-refused', 'catalog-error', 'preview-error']) {
  test(`real scene handles ${mode} with a clear error line and remains navigable`, async t => {
    const app = await startUi(t);
    await app.command('/mix');
    if (mode === 'catalog-error') await app.request({ action: 'failure', method: 'listModels', text: 'Model catalog unavailable' });
    if (mode === 'preview-error') await app.request({ action: 'failure', method: 'listEfforts', text: 'Effort preview unavailable' });
    await select(app, /^Working model:/);
    await app.key(enter);
    if (mode === 'catalog-error') {
      const value = await app.waitFor(value => value.screen.includes('Model catalog unavailable'));
      assert.equal(value.selection.model, 'review-main');
      await app.key(esc);
    } else if (mode === 'preview-error') {
      const value = await app.waitFor(value => value.screen.includes('Effort preview unavailable'));
      assert.equal(value.selection.model, 'review-main');
      assert.match(value.screen, /Enter to retry/);
      await app.key(esc); await app.key(esc);
    } else {
      await app.waitFor(value => value.screen.includes('choose model') && !value.screen.includes('Thinking efforts: loading…'));
      await app.key(enter);
      await app.waitFor(value => value.screen.includes('choose thinking effort'));
      if (mode === 'busy') await app.request({ action: 'busy', value: true });
      if (mode === 'switch-refused') await app.request({ action: 'failure', method: 'switchModel', result: false });
      if (mode === 'effort-refused') await app.request({ action: 'failure', method: 'setEffort', result: false });
      await app.key(enter);
      const value = await app.waitFor(value => /busy|refused/.test(value.screen));
      assert.equal(value.renderErrors, '');
      assert.doesNotMatch(value.screen, /ERROR/);
      await app.key(esc); await app.key(esc); await app.key(esc);
    }
    const closed = await app.waitFor(value => !value.scene);
    assert.equal(closed.screen, 'Conversation');
  });
}

test('real initial session status and mediated subsequent session switch track the foreground agent', async t => {
  const app = await startUi(t);
  const initial = await app.snapshot();
  assert.equal(initial.reviewerState.phase, 'idle');
  assert.equal(field(initial).text, 'Mix: review on');
  const failed = await app.request({ action: 'mark-error' });
  assert.equal(field(failed).text, 'Mix: incomplete');
  const next = await app.request({ action: 'new-session' });
  assert.notEqual(next.sessionId, initial.sessionId);
  assert.equal(field(next).text, 'Mix: review on');
  const stale = await app.request({ action: 'mark-error' });
  assert.equal(field(stale).text, 'Mix: review on');
});

test('actual status components and footer service render every phase, fallback, disabled state and session rebind', async t => {
  const app = await startUi(t, { statusProbe: true });
  const cases = [
    [{ phase: 'idle' }, undefined, 'Mix: review on'],
    [{ phase: 'live' }, 'Reviewer · observing…', 'Mix: reviewing'],
    ...[1, 2].map(cycle => [{ phase: 'final', cycle }, `Answer provisional · final review running (cycle ${cycle}/2)…`, 'Mix: reviewing']),
    [{ phase: 'awaiting-correction' }, 'Reviewer · waiting for main response…', 'Mix: reviewing'],
    [{ phase: 'settled', lastDelivery: 'unresolved', lastFinal: { outcome: 'findings' } }, 'Reviewer · unresolved disagreement (see above)', 'Mix: disputed'],
    [{ phase: 'settled', lastFinal: { outcome: 'incomplete', reason: 'output_exhausted' } }, 'Reviewer · incomplete (output exhausted)', 'Mix: incomplete'],
    [{ phase: 'settled', lastFinal: { outcome: 'no_issue', notes: ['Reasoning effort "vendor" is unsupported by p/m; using the adapter default.'] } }, 'Reviewer · effort vendor unsupported; using adapter default', 'Mix: review on'],
    [{ phase: 'settled', lastFinal: { outcome: 'no_issue' } }, undefined, 'Mix: review on'],
  ];
  for (const [state, line, footer] of cases) {
    const value = await app.request({ action: 'publish', state });
    assert.equal(field(value).text, footer);
    assert.equal(field(value).maxCells, 16);
    if (line) assert.ok(value.screen.includes(line), value.screen);
    else assert.equal(value.screen, 'Status host');
    assert.equal(value.renderErrors, '');
  }
  let value = await app.request({ action: 'publish', state: { phase: 'final', cycle: 2 }, enabled: false });
  assert.equal(value.screen, 'Status host');
  assert.equal(field(value).text, 'Mix: review off');
  await app.request({ action: 'publish', sessionId: 'other', state: { phase: 'live' }, enabled: true });
  value = await app.request({ action: 'probe-switch', sessionId: 'other' });
  assert.ok(value.screen.includes('Reviewer · observing…'));
  const disposed = await app.request({ action: 'dispose' });
  assert.equal(disposed.fields, 0); assert.equal(disposed.views, 0);
});

test('a real DSH-only profile loads the plugin with every Chimney TUI service absent', async t => {
  const app = await startUi(t, { headless: true });
  const initial = await app.snapshot();
  assert.equal(initial.fields, undefined); assert.equal(initial.views, undefined); assert.equal(initial.sections, undefined);
  assert.equal(initial.reviewerState.phase, 'idle');
  const off = await app.command('/mix off');
  assert.equal(config(off).enabled, false);
  const on = await app.command('/mix on');
  assert.equal(config(on).enabled, true);
  const bare = await app.command('/mix');
  assert.deepEqual(bare.result.result, { kind: 'error', text: 'The Mix screen requires Chimney.' });
  const status = await app.command('/mix status');
  assert.match(status.result.result.text, /Reviewer: enabled/);
});

test('real child header cannot capture initial UI binding before the root agent', async t => {
  const app = await startUi(t, { initialChild: true });
  const initial = await app.snapshot();
  assert.equal(initial.childReviewerState, null);
  const failed = await app.request({ action: 'mark-error' });
  assert.equal(field(failed).text, 'Mix: incomplete');
});

test('Esc cannot close the real scene during either accepted Working model or effort save', async t => {
  const app = await startUi(t);
  await app.command('/mix');
  assert.match((await app.snapshot()).screen, /Reviewer settings: profile-wide/);
  await openRole(app, 'Working model');
  await select(app, /^fixture-live\/review-live$/);
  await app.key(enter);
  await app.waitFor(value => value.screen.includes('choose thinking effort'));
  await select(app, /^low(?: \(|$)/i);
  await app.request({ action: 'hold-action', method: 'switchModel' });
  await app.request({ action: 'hold-action', method: 'setEffort' });
  await app.key(enter);
  await app.waitFor(value => value.heldActions.switchModel.applied === true);
  let value = await app.key(esc);
  assert.equal(value.scene, 'devneya-mix');
  assert.match(value.screen, /Saving…/);
  await app.request({ action: 'release-action', method: 'switchModel' });
  await app.waitFor(value => value.heldActions.setEffort.applied === true);
  value = await app.key(esc);
  assert.equal(value.scene, 'devneya-mix');
  await app.request({ action: 'release-action', method: 'setEffort' });
  value = await app.waitFor(value => value.screen.includes('Working model saved.'));
  assert.deepEqual(value.selection, { provider: 'fixture-live', model: 'review-live', reasoningEffort: 'low' });
  await app.key(esc);
  assert.equal((await app.waitFor(value => !value.scene)).screen, 'Conversation');
});

test('real effort persistence exception reports the selected Working route after Esc during save', async t => {
  const app = await startUi(t);
  await app.command('/mix');
  await openRole(app, 'Working model');
  await select(app, /^fixture-live\/review-live$/);
  await app.key(enter);
  await app.waitFor(value => value.screen.includes('choose thinking effort'));
  await select(app, /^low(?: \(|$)/i);
  await app.request({ action: 'hold-action', method: 'switchModel' });
  await app.request({ action: 'failure', method: 'setEffort', text: 'Effort storage disconnected' });
  await app.key(enter);
  await app.waitFor(value => value.heldActions.switchModel.applied === true);
  await app.key(esc);
  await app.request({ action: 'release-action', method: 'switchModel' });
  const value = await app.waitFor(value => value.screen.includes('thinking effort was not saved'));
  assert.equal(value.scene, 'devneya-mix');
  assert.equal(value.selection.provider, 'fixture-live');
  assert.equal(value.selection.model, 'review-live');
  assert.match(value.screen, /Working model fixture-live\/review-live selected/);
  assert.match(value.screen, /Effort storage disconnected/);
});

test('real status projection refreshes across all events without copying the session snapshot', async t => {
  const app = await startUi(t, { statusProbe: true });
  await app.request({ action: 'forbid-snapshots' });
  for (const phase of ['live', 'final', 'awaiting-correction', 'settled', 'idle']) {
    const value = await app.request({ action: 'publish', state: { phase, cycle: 1 } });
    assert.equal(value.snapshotReads, 0);
    assert.equal(value.renderErrors, '');
  }
});

test('real native scene retains a long error and lets the host layout choose visible text', async t => {
  const app = await startUi(t, { columns: 500 });
  await app.command('/mix');
  const message = 'Provider detail '.repeat(16) + 'ACTIONABLE_TAIL';
  await app.request({ action: 'failure', method: 'listModels', text: message });
  await select(app, /^Working model:/);
  await app.key(enter);
  const value = await app.waitFor(value => value.screen.includes('ACTIONABLE_TAIL'));
  assert.ok(value.screen.includes(message));
});


test('Working label describes preferences persisted across launches', async t => {
  const app = await startUi(t); const value = await app.command('/mix');
  assert.match(value.screen, /Working preferences: saved across launches/);
  assert.doesNotMatch(value.screen, /Working: this session/);
});

test('Esc closes during a slow model catalog read and ignores its late success after reopen', async t => {
  const app = await startUi(t); await app.command('/mix');
  await select(app, /^Working model:/);
  await app.request({ action: 'hold-action', method: 'listModels' });
  await app.key(enter);
  await app.waitFor(value => value.heldActions.listModels.called && /Loading models/.test(value.screen));
  await app.key(esc);
  assert.equal((await app.waitFor(value => !value.scene)).screen, 'Conversation');
  await app.command('/mix');
  await app.request({ action: 'release-action', method: 'listModels' });
  const value = await app.snapshot();
  assert.equal(value.scene, 'devneya-mix');
  assert.doesNotMatch(value.screen, /choose model|Loading models/);
  assert.equal(value.selection.model, 'review-main');
});

test('Esc backs out of a slow effort read and discards its late preview', async t => {
  const app = await startUi(t); await app.command('/mix');
  await app.request({ action: 'hold-preview', route: { provider: 'fixture-working', model: 'review-main' } });
  await select(app, /^Working model:/); await app.key(enter);
  await app.waitFor(value => /choose model/.test(value.screen) && /Thinking efforts: loading/.test(value.screen));
  await app.key(esc);
  await app.request({ action: 'release-preview', route: { provider: 'fixture-working', model: 'review-main' } });
  const value = await app.snapshot();
  assert.doesNotMatch(value.screen, /choose model|Thinking efforts:/);
  await app.key(esc);
  assert.equal((await app.waitFor(value => !value.scene)).screen, 'Conversation');
});


test('Esc stays locked until a reviewer Settings save finishes', async t => {
  const app = await startUi(t); await app.command('/mix');
  await app.request({ action: 'hold-settings' });
  await app.key(enter);
  await app.waitFor(value => value.heldActions.settings.applied === true);
  const held = await app.key(esc);
  assert.equal(held.scene, 'devneya-mix'); assert.match(held.screen, /Saving…/);
  await app.request({ action: 'release-action', method: 'settings' });
  await app.waitFor(value => value.screen.includes('Reviewer off.'));
  await app.key(esc); await app.waitFor(value => !value.scene);
});
