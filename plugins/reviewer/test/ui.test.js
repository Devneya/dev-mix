// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStateStore } from '../src/state.js';
import { statusContent, registerStatus } from '../src/ui-status.js';
import { createUiModel, roleText, errorText } from '../src/ui-model.js';
import { registerSettings } from '../src/ui-settings.js';
import { registerMixCommand } from '../src/mix-command.js';
import { applyWorking, registerMixScene } from '../src/mix-scene.js';
import { apply, inject } from '../src/index.js';
import { Config } from '../src/config.js';
import { fakeContext, tick } from './helpers.js';

const phases = [
  ['idle', { phase: 'idle' }, [], 'Mix: review on'],
  ['live', { phase: 'live', liveInFlight: true }, ['Reviewer · observing…'], 'Mix: reviewing'],
  ['pending', { phase: 'idle', pending: true }, ['Reviewer · observing…'], 'Mix: reviewing'],
  ...[1, 2].map(cycle => [`final cycle ${cycle}/2`, { phase: 'final', cycle }, [`Answer provisional · final review running (cycle ${cycle}/2)…`], 'Mix: reviewing']),
  ['awaiting correction', { phase: 'awaiting-correction' }, ['Reviewer · waiting for main response…'], 'Mix: reviewing'],
  ['unresolved', { phase: 'settled', lastDelivery: 'unresolved', lastFinal: { outcome: 'findings' } }, ['Reviewer · unresolved disagreement (see above)'], 'Mix: disputed'],
  ['incomplete', { phase: 'settled', lastFinal: { outcome: 'incomplete', reason: 'output_exhausted' } }, ['Reviewer · incomplete (output exhausted)'], 'Mix: incomplete'],
  ['unconfigured', { phase: 'settled', lastFinal: { outcome: 'unconfigured', reason: 'no_active_route' } }, ['Reviewer · incomplete (no active route)'], 'Mix: incomplete'],
  ['clean', { phase: 'settled', lastFinal: { outcome: 'no_issue' } }, [], 'Mix: review on'],
  ['disposed', { phase: 'disposed', lastFinal: { outcome: 'incomplete' } }, [], 'Mix: review on'],
];

for (const [phase, state, lines, field] of phases) {
  test(`inline status: ${phase} uses concise lines and a <=16-cell footer`, () => {
    const result = statusContent(state, true);
    assert.deepEqual(result.lines, lines);
    assert.equal(result.field, field);
    assert.ok(result.lines.length <= 2);
    assert.ok(result.field.length <= 16);
  });
}

test('disabled reviewer hides every phase and always shows review off', () => {
  for (const [, state] of phases) assert.deepEqual(statusContent(state, false), { lines: [], field: 'Mix: review off', tone: 'dim' });
});

test('unsupported effort remains visible after a clean review and fits a second line during correction', () => {
  const lastFinal = { outcome: 'no_issue', notes: ['Reasoning effort "vendor-max" is unsupported by p/m; using the adapter default.'] };
  assert.deepEqual(statusContent({ phase: 'settled', lastFinal }, true).lines, ['Reviewer · effort vendor-max unsupported; using adapter default']);
  const correction = statusContent({ phase: 'awaiting-correction', lastFinal }, true);
  assert.equal(correction.lines.length, 2);
});

test('live incomplete is visible, while dropped or previous-human-turn live outcomes stay hidden', () => {
  const lastLive = { outcome: 'incomplete', reason: 'provider_error', notes: [], snapshotSeq: 5 };
  assert.match(statusContent({ phase: 'idle', lastLive }, true).lines[0], /incomplete \(provider error\)/);
  assert.deepEqual(statusContent({ phase: 'idle', lastLive: { ...lastLive, disposition: 'dropped' } }, true).lines, []);
  assert.deepEqual(statusContent({ phase: 'idle', lastLive }, true, 6).lines, []);
  assert.deepEqual(statusContent({ phase: 'idle', lastLive, turnStartSeq: 6 }, true).lines, []);
});

function fixture() {
  const ctx = fakeContext();
  let config = { enabled: true };
  let view;
  let field;
  let releasedViews = 0;
  let releasedFields = 0;
  let token = 0;
  ctx.tuiStatus = {
    registerView(descriptor) { view = descriptor; return () => { view = undefined; releasedViews++; }; },
    setField(_key, text, options) {
      assert.equal(options.maxCells, 16);
      const current = ++token;
      field = text;
      return () => { if (token === current) field = undefined; releasedFields++; };
    },
  };
  const states = createStateStore();
  const model = createUiModel(ctx, () => config, { watchSwitches: true });
  const dispose = registerStatus(ctx, states, model);
  return { ctx, states, model, dispose, get view() { return view; }, get field() { return field; },
    get releasedViews() { return releasedViews; }, get releasedFields() { return releasedFields; },
    config(value) { config = value; ctx.emit('loader/volatile-update'); } };
}

test('initial boot binds agent/created without a switch event; switching never shows a background session', () => {
  const f = fixture();
  const first = f.ctx.agent('first');
  f.states.publish(first.id, { phase: 'live' });
  assert.equal(f.model.sessionId, 'first');
  assert.equal(f.field, 'Mix: reviewing');
  const second = f.ctx.agent('second');
  f.states.publish(second.id, { phase: 'settled', lastDelivery: 'unresolved', lastFinal: { outcome: 'findings' } });
  assert.equal(f.field, 'Mix: reviewing');
  f.ctx.emit('tui/session-switched', { sessionId: second.id });
  assert.equal(f.field, 'Mix: disputed');
  f.states.publish(first.id, { phase: 'settled', lastFinal: { outcome: 'incomplete' } });
  assert.equal(f.field, 'Mix: disputed');
  f.config({ enabled: false });
  assert.equal(f.field, 'Mix: review off');
  f.dispose(); f.dispose(); f.model.dispose(); f.model.dispose();
  assert.equal(f.field, undefined);
  assert.equal(f.view, undefined);
  assert.equal(f.releasedViews, 1);
  const releases = f.releasedFields;
  f.ctx.emit('tui/session-switched', { sessionId: first.id });
  f.states.publish(second.id, { phase: 'live' });
  assert.equal(f.field, undefined);
  assert.equal(f.releasedFields, releases);
});

test('late plugin activation binds an existing initial agent and ignores a subagent at boot', () => {
  const ctx = fakeContext();
  ctx.agent('child', { origin: 'subagent' });
  ctx.agent('main');
  const model = createUiModel(ctx, () => ({ enabled: true }));
  assert.equal(model.sessionId, 'main');
  ctx.emit('agent/disposed', { agent: model.agent() });
  assert.equal(model.sessionId, undefined);
  model.dispose();
});

test('optional UI registries cleanly return disposers when absent or a view is refused', () => {
  const ctx = fakeContext();
  const model = createUiModel(ctx, () => ({ enabled: true }));
  registerSettings(ctx)(); registerMixScene(ctx, model)(); registerMixCommand(ctx, model)(); registerStatus(ctx, createStateStore(), model)();
  ctx.tuiStatus = { registerView: () => undefined };
  registerStatus(ctx, createStateStore(), model)();
  model.dispose();
});

test('Settings section has precisely the volatile enabled and live/final route paths, with no credential fields', () => {
  let section;
  let removed = false;
  registerSettings({ tuiSettingsSections: { register(value) { section = value; return () => { removed = true; }; } } })();
  assert.equal(section.ns, 'devneya-reviewer');
  assert.equal(section.title, 'Mix / Reviewer');
  assert.deepEqual(section.fields.map(field => field.path.join('.')), ['enabled', 'live.provider', 'live.model', 'live.reasoningEffort', 'final.provider', 'final.model', 'final.reasoningEffort']);
  assert.equal(section.fields[0].kind, 'boolean');
  assert.ok(section.fields.every(field => !field.secret && !field.optionsSource)); // 'effort' source is the working route only.
  assert.equal(removed, true);
});

test('model writes replace a whole role via revision-fenced DSH Settings path ops', async () => {
  const ctx = fakeContext();
  const calls = [];
  ctx.settings = { writable: true, describe: () => [{ ns: 'devneya-reviewer', revision: 4 }], async mutate(...args) { calls.push(args); } };
  const model = createUiModel(ctx, () => ({ enabled: true }));
  await model.write({ live: {} });
  assert.deepEqual(calls, [['devneya-reviewer', [{ op: 'set', path: ['live'], value: {} }], 4]]);
  model.dispose();
  await assert.rejects(() => model.write({ enabled: false }), /closed/);
});

test('settings failures and read-only profiles are explicit and leave values unchanged', async () => {
  const ctx = fakeContext();
  const model = createUiModel(ctx, () => ({ enabled: true }));
  await assert.rejects(() => model.write({ enabled: false }), /unavailable or read-only/);
  ctx.settings = { writable: false, mutate() {} };
  await assert.rejects(() => model.write({ enabled: false }), /unavailable or read-only/);
  ctx.settings = { describe: () => [], async mutate() { throw new Error('disk write failed'); } };
  await assert.rejects(() => model.write({ enabled: false }), /disk write failed/);
  assert.equal(model.config().enabled, true);
  model.dispose();
});

test('/mix command handles on, off, status, bare scene, usage and persistence errors', async () => {
  const ctx = fakeContext();
  const agent = ctx.agent();
  let config = { enabled: true };
  let command;
  const opened = [];
  const model = { activate: id => assert.equal(id, agent.id), config: () => config,
    async write(patch) { config = { ...config, ...patch }; } };
  ctx.commands = { register(value) { command = value; return () => {}; } };
  ctx.tuiScenes = { open(id) { opened.push(id); return true; } };
  registerMixCommand(ctx, model);
  assert.equal(command.name, 'mix');
  const invoke = rawInput => command.handler({ agent, rawInput });
  assert.deepEqual(await invoke(' off '), { kind: 'success', text: 'Reviewer off.' });
  assert.equal(config.enabled, false);
  assert.deepEqual(await invoke(' on'), { kind: 'success', text: 'Reviewer on.' });
  const result = await invoke(' status');
  assert.equal(result.kind, 'success');
  assert.equal(result.text, 'Reviewer: enabled\nWorking: working/main · effort max\nLive reviewer: inherit working\nFinal reviewer: inherit working');
  assert.deepEqual(await invoke(''), { kind: 'success' });
  assert.deepEqual(opened, ['devneya-mix']);
  assert.equal((await invoke('not-a-command')).kind, 'error');
  ctx.tuiScenes.open = () => false;
  assert.match((await invoke('')).text, /requires Chimney/);
  model.write = async () => { throw new Error('Settings conflict'); };
  assert.deepEqual(await invoke('off'), { kind: 'error', text: 'Settings conflict' });
});

function workingFixture() {
  const calls = [];
  const agent = { status: 'idle', model: { select: route => calls.push(['select', route]) } };
  const model = { agent: () => agent };
  const channel = { sessionId: 's', working: false,
    async switchModel(...args) { calls.push(['switch', ...args]); return true; },
    async setEffort(...args) { calls.push(['effort', ...args]); return true; } };
  return { calls, agent, model, channel };
}

test('Working model applies the exact channel switchModel/provider/model and setEffort/id signatures', async () => {
  const f = workingFixture();
  await applyWorking(f.model, f.channel, { provider: 'p', model: 'm' }, 'custom');
  assert.deepEqual(f.calls, [['switch', 'p', 'm'], ['effort', 'custom']]);
});

test('Working fallback uses complete agent.model.select only when channel mutation methods are absent', async () => {
  const f = workingFixture();
  delete f.channel.switchModel;
  await applyWorking(f.model, f.channel, { provider: 'p', model: 'm' }, 'custom');
  assert.deepEqual(f.calls, [['select', { provider: 'p', model: 'm', reasoningEffort: 'custom' }]]);
  f.calls.length = 0;
  delete f.channel.setEffort;
  f.channel.switchModel = async () => true;
  await applyWorking(f.model, f.channel, { provider: 'p', model: 'm' }, 'low');
  assert.deepEqual(f.calls, [['select', { provider: 'p', model: 'm', reasoningEffort: 'low' }]]);
});

test('Working busy guard refuses before every mutation including fallback', async () => {
  const f = workingFixture();
  f.channel.working = true;
  await assert.rejects(() => applyWorking(f.model, f.channel, { provider: 'p', model: 'm' }, 'low'), /busy/);
  delete f.channel.switchModel;
  await assert.rejects(() => applyWorking(f.model, f.channel, { provider: 'p', model: 'm' }, 'low'), /busy/);
  assert.deepEqual(f.calls, []);
});

test('channel refusal, effort refusal and thrown errors never bypass the host guard', async () => {
  const f = workingFixture();
  f.channel.switchModel = async () => false;
  await assert.rejects(() => applyWorking(f.model, f.channel, { provider: 'p', model: 'm' }, 'low'), /change refused/);
  assert.deepEqual(f.calls, []);
  f.channel.switchModel = async () => true;
  f.channel.setEffort = async () => false;
  await assert.rejects(() => applyWorking(f.model, f.channel, { provider: 'p', model: 'm' }, 'low'), /thinking effort was refused/);
  f.channel.switchModel = async () => { throw new Error('provider disconnected'); };
  await assert.rejects(() => applyWorking(f.model, f.channel, { provider: 'p', model: 'm' }), /provider disconnected/);
});

test('session replacement or a turn starting during the route switch prevents a late effort write', async () => {
  for (const change of [channel => { channel.sessionId = 'other'; }, channel => { channel.working = true; }]) {
    const f = workingFixture();
    f.channel.switchModel = async () => { change(f.channel); return true; };
    await assert.rejects(() => applyWorking(f.model, f.channel, { provider: 'p', model: 'm' }, 'low'), /Session changed|busy/);
    assert.deepEqual(f.calls, []);
  }
});

test('headless apply requires only agents + llm and acquires no TUI resource', () => {
  assert.deepEqual(inject, ['agents', 'llm']);
  const ctx = fakeContext();
  const effects = [];
  ctx.provide = (name, value) => { ctx[name] = value; };
  ctx.effect = factory => { effects.push(factory()); };
  apply(ctx, Config({}));
  assert.equal(typeof ctx.reviewer.subscribeState, 'function');
  assert.equal(effects.length, 1);
  for (const release of effects.reverse()) release();
});

test('role labels preserve effort-only overrides and omit provider secrets', () => {
  assert.equal(roleText({ reasoningEffort: 'low' }), 'inherit working · effort low');
  assert.equal(roleText({ provider: 'p', model: 'm', reasoningEffort: 'x' }), 'p/m · effort x');
});

test('new child agents cannot take the initial foreground binding from a future root session', () => {
  const ctx = fakeContext();
  const model = createUiModel(ctx, () => ({ enabled: true }));
  ctx.agent('child', { origin: 'subagent' });
  assert.equal(model.sessionId, undefined);
  ctx.agent('root');
  assert.equal(model.sessionId, 'root');
  model.dispose();
});

test('all four optional UI services bind on late mount, release on removal, and rebind on replacement', () => {
  const ctx = fakeContext();
  const effects = [];
  ctx.provide = (key, value) => { ctx[key] = value; };
  ctx.effect = factory => { effects.push(factory()); };
  apply(ctx, Config({}));
  const bindings = { commands: 0, tuiScenes: 0, tuiSettingsSections: 0, tuiStatus: 0 };
  const released = { ...bindings };
  for (const name of Object.keys(bindings)) {
    const make = () => ({ [name === 'tuiStatus' ? 'registerView' : 'register']() {
      bindings[name]++;
      return () => { released[name]++; };
    } });
    ctx[name] = make(); ctx.emit('internal/service', name, ctx[name]);
    assert.equal(bindings[name], 1);
    ctx.emit('internal/service', name, ctx[name]);
    assert.equal(bindings[name], 1);
    ctx[name] = make(); ctx.emit('internal/service', name, ctx[name]);
    assert.equal(bindings[name], 2);
    assert.equal(released[name], 1);
    delete ctx[name]; ctx.emit('internal/service', name, undefined);
    assert.equal(released[name], 2);
    ctx[name] = make(); ctx.emit('internal/service', name, ctx[name]);
  }
  for (const release of effects.reverse()) release();
  for (const name of Object.keys(bindings)) {
    assert.equal(bindings[name], 3);
    assert.equal(released[name], 3);
    ctx.emit('internal/service', name, ctx[name]);
    assert.equal(bindings[name], 3);
  }
});

test('DecisionEvents admission catches up on lifecycle events and rebinds a replaced host without polling', async () => {
  const ctx = fakeContext();
  ctx.get = name => ctx[name];
  let admitted = false;
  let attempts = 0;
  let releases = 0;
  ctx.tuiPluginHost = { subscribeDecision() {
    attempts++;
    if (!admitted) throw Object.assign(new Error('Waiting for admission'), { code: 'COMPONENT_NOT_ADMITTED' });
    return () => { releases++; };
  } };
  const model = createUiModel(ctx, () => ({ enabled: true }), { watchSwitches: true });
  await tick();
  assert.equal(attempts, 1);
  assert.equal(model.switchError, undefined);
  await tick(); await tick();
  assert.equal(attempts, 1); // no timer retries
  admitted = true;
  ctx.emit('internal/status', { state: 2 }); await tick();
  assert.equal(attempts, 2);
  assert.equal(model.switchError, undefined);
  ctx.tuiPluginHost = { subscribeDecision() { attempts++; return () => { releases++; }; } };
  ctx.emit('internal/service', 'tuiPluginHost', ctx.tuiPluginHost); await tick();
  assert.equal(attempts, 3);
  assert.equal(releases, 1);
  ctx.emit('internal/status', { state: 2 }); await tick();
  assert.equal(attempts, 3);
  model.dispose();
  assert.equal(releases, 2);
});

test('fresh caller proxies preserve permanent-denial latching until the public host generation changes', async () => {
  const ctx = fakeContext();
  let generation = 'host-one';
  let attempts = 0;
  const warnings = [];
  ctx.logger = { warn: message => warnings.push(message) };
  ctx.get = name => name === 'tuiPluginHost' ? {
    generationId: generation,
    subscribeDecision() { attempts++; throw new Error('DecisionEvents contract refused'); },
  } : ctx[name];
  const model = createUiModel(ctx, () => ({ enabled: true }), { watchSwitches: true });
  await tick();
  for (let count = 0; count < 10; count++) { ctx.emit('internal/status', {}); await tick(); }
  assert.equal(attempts, 1);
  assert.equal(warnings.length, 1);
  assert.match(model.switchError, /DecisionEvents contract refused/);
  generation = 'host-two';
  ctx.emit('internal/service', 'tuiPluginHost'); await tick();
  assert.equal(attempts, 2);
  assert.equal(warnings.length, 2);
  model.dispose();
});

test('timer admission during normal startup never flashes or logs an unavailable warning', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const ctx = fakeContext();
  ctx.get = name => ctx[name];
  const warnings = [];
  ctx.logger = { warn: message => warnings.push(message) };
  let admitted = false;
  let attempts = 0;
  ctx.tuiPluginHost = { subscribeDecision() {
    attempts++;
    if (!admitted) throw Object.assign(new Error('Waiting for admission'), { code: 'COMPONENT_NOT_ADMITTED' });
    return () => {};
  } };
  const model = createUiModel(ctx, () => ({ enabled: true }), { watchSwitches: true });
  t.after(() => model.dispose());
  await tick();
  assert.equal(model.switchError, undefined);
  admitted = true;
  t.mock.timers.tick(200); await tick();
  assert.equal(attempts, 2);
  assert.equal(model.switchError, undefined);
  assert.deepEqual(warnings, []);
  t.mock.timers.tick(20000); await tick();
  assert.equal(attempts, 2);
});

test('permanent DecisionEvents admission failure surfaces once and stops retrying until host replacement', async () => {
  const ctx = fakeContext();
  ctx.get = name => ctx[name];
  let attempts = 0;
  const warnings = [];
  ctx.logger = { warn: message => warnings.push(message) };
  ctx.tuiPluginHost = { subscribeDecision() { attempts++; throw new Error('DecisionEvents contract refused'); } };
  const model = createUiModel(ctx, () => ({ enabled: true }), { watchSwitches: true });
  await tick();
  for (let count = 0; count < 10; count++) { ctx.emit('internal/status', {}); await tick(); }
  assert.equal(attempts, 1);
  assert.equal(warnings.length, 1);
  assert.match(model.switchError, /contract refused/);
  model.dispose();
  ctx.emit('internal/status', {}); await tick();
  assert.equal(attempts, 1);
});

test('disposing while a service admission check is queued prevents any late subscription', async () => {
  const ctx = fakeContext();
  ctx.get = name => ctx[name];
  let attempts = 0;
  ctx.tuiPluginHost = { subscribeDecision() { attempts++; return () => {}; } };
  const model = createUiModel(ctx, () => ({ enabled: true }), { watchSwitches: true });
  model.dispose(); await tick();
  assert.equal(attempts, 0);
});

test('missing DecisionEvents identity bounds timer retries and recovers after delayed root admission', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const ctx = fakeContext();
  ctx.get = name => name === 'tuiPluginHost' ? { ...ctx[name], generationId: 'late-host' } : ctx[name];
  let attempts = 0;
  let admitted = false;
  let switched;
  ctx.tuiPluginHost = { subscribeDecision(_ctx, _name, handler) {
    attempts++;
    if (admitted) { switched = handler; return () => {}; }
    throw Object.assign(new Error('Host did not admit the component'), { code: 'COMPONENT_NOT_ADMITTED' });
  } };
  const model = createUiModel(ctx, () => ({ enabled: true }), { watchSwitches: true });
  t.after(() => model.dispose());
  await tick();
  for (let count = 0; count < 100; count++) { t.mock.timers.tick(200); await tick(); }
  const settled = attempts;
  assert.equal(settled, 101); // initial attempt plus the host's 100 retry ticks
  assert.match(model.switchError, /Chimney admission window expired.*Host did not admit/);
  t.mock.timers.tick(20000); await tick();
  assert.equal(attempts, settled);
  admitted = true;
  ctx.emit('devneya/reviewer-ui-ready'); await tick();
  assert.equal(attempts, settled + 1);
  assert.equal(model.switchError, undefined);
  const next = ctx.agent('late-foreground');
  switched({ sessionId: next.id });
  assert.equal(model.sessionId, next.id);
});

test('status refresh never reads or copies session event history and uses the scheduler sequence fence', () => {
  const f = fixture();
  const agent = f.ctx.agent();
  agent.session.snapshotEvents = () => { throw new Error('Session history must not be scanned'); };
  for (let seq = 0; seq < 100; seq++) {
    f.states.publish(agent.id, { phase: 'idle', lastHumanSeq: seq,
      lastLive: { outcome: 'incomplete', reason: 'provider_error', snapshotSeq: seq - 1 } });
    assert.equal(f.field, 'Mix: review on');
  }
  f.states.publish(agent.id, { phase: 'live' });
  assert.equal(f.field, 'Mix: reviewing');
  f.dispose(); f.model.dispose();
});

test('Working save keeps accepted model success in the error when effort persistence throws', async () => {
  const f = workingFixture();
  f.channel.setEffort = async () => { throw new Error('effort storage disconnected'); };
  await assert.rejects(() => applyWorking(f.model, f.channel, { provider: 'new-provider', model: 'new-model' }, 'max'),
    /Working model new-provider\/new-model selected; thinking effort was not saved: effort storage disconnected/);
  assert.deepEqual(f.calls, [['switch', 'new-provider', 'new-model']]);
});

test('UI errors retain complete long provider diagnostics for native wrapping or truncation', () => {
  const message = 'provider diagnostic '.repeat(20) + 'specific actionable cause';
  assert.equal(errorText(new Error(message)), message);
  assert.equal(errorText(new Error('bad\ncontrol\u001btext')), 'bad control text');
});


test('a Live warning at the human next-event boundary is immediately superseded', () => {
  const state = { phase: 'idle', lastHumanSeq: 9, lastLive: { outcome: 'incomplete', reason: 'provider_error', snapshotSeq: 9 } };
  assert.equal(statusContent(state, true).field, 'Mix: review on');
  assert.equal(statusContent({ ...state, lastLive: { ...state.lastLive, snapshotSeq: 10 } }, true).field, 'Mix: incomplete');
});
