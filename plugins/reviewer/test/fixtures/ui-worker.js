// SPDX-License-Identifier: Apache-2.0
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { runProfile } from '@deepseek-ai/dsh/profile-boot';
import { loadProfileDirectory } from '@deepseek-ai/dsh-app-boot';
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment';
import { makeProfile, pluginRoot, installedVersions } from './profile.js';
import { mountHost, React, ui, until, upstream } from './ui-host.js';
import { createUiModel } from '../../src/ui-model.js';
import { createStateStore } from '../../src/state.js';
import { registerStatus } from '../../src/ui-status.js';

const options = JSON.parse(process.argv[2]);
let ctx;
let host;
let channel;
let handle;
let probe;
let probeConfig = { enabled: true };
const handles = [];
const route = { provider: 'fixture-working', model: 'review-main', reasoningEffort: 'max' };
let disposed = false;
const previews = [];
const heldPreviews = new Map();
const heldActions = new Map();
let snapshotReads = 0;
const send = message => process.send?.(message);
try {
  const dir = options.reopen ? join(options.root, 'dsh/profiles/reviewer-test')
    : await makeProfile(options.root, 'http://127.0.0.1:1/v1', options.config);
  if (options.distinctEfforts) {
    const file = join(dir, 'cordis.patch.yml');
    const patch = JSON.parse(await readFile(file, 'utf8'));
    const providers = patch.find(item => item.id === 'llm-pi-ai').config.providers;
    providers['fixture-live'].models.find(item => item.id === 'review-live').reasoningEfforts = { off: null, low: 'low' };
    providers['fixture-final'].models.find(item => item.id === 'review-final').reasoningEfforts = { max: 'high' };
    await writeFile(file, JSON.stringify(patch));
  }
  if (options.headless) {
    const file = join(dir, 'package.json');
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(name => !name.includes('dsh-tui'));
    delete manifest.dependencies['@deepseek-harness-tui/dsh-tui'];
    await writeFile(file, JSON.stringify(manifest));
    const patch = JSON.parse(await readFile(join(dir, 'cordis.patch.yml'), 'utf8'));
    await writeFile(join(dir, 'cordis.patch.yml'), JSON.stringify(patch.filter(entry => !entry.id.startsWith('dsh-tui') && entry.id !== 'working-activity')));
  }
  const profile = loadProfileDirectory('reviewer-test', dir, join(pluginRoot, 'package.json'));
  const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]);
  ({ ctx } = await runProfile({ environment, profile: 'reviewer-test', patchFiles: [], args: [],
    resolvedProfile: { profile, installAnchor: join(pluginRoot, 'package.json') } }));
  if (options.initialChild) {
    handles.push(await ctx.agents.create({ sessionId: `reviewer-child-${randomUUID()}`, meta: { cwd: options.root, origin: 'subagent' }, agentOptions: route }));
  }
  handle = await ctx.agents.create({ sessionId: `reviewer-ui-${randomUUID()}`, meta: { cwd: options.root }, agentOptions: route });
  handles.push(handle);

  const statusRuntime = ctx.get('tuiStatus', false);
  const { getHostSceneRuntime } = await upstream('dsh-adapter/scenes.js');
  const scenes = getHostSceneRuntime(ctx.get('tuiScenes', false));
  const { getHostSettingsSections } = await upstream('dsh-adapter/settings-sections.js');
  const sections = getHostSettingsSections(ctx.get('tuiSettingsSections', false));
  const { getHostStatusStore } = await upstream('dsh-adapter/status.js');
  const status = getHostStatusStore(statusRuntime);
  if (!options.headless) {
    const { createChannel } = await upstream('dsh-adapter/channel.js');
    channel = createChannel(ctx, handle.agent, { ...route, cwd: options.root, effort: 'max', handle, upstreamRetry: false });
    const listEfforts = channel.listEfforts;
    channel.listEfforts = async request => {
      previews.push(request);
      const value = await listEfforts(request);
      await heldPreviews.get(JSON.stringify(request))?.promise;
      return value;
    };
    const { armAdmissionLoader } = await upstream('dsh-adapter/admission-loader.js');
    // Same production loader and admission path used by the TUI row. Keep the
    // terminal app itself disabled so tests own isolated input/output streams.
    armAdmissionLoader(ctx);
    const { decisionHandlersOf } = await upstream('dsh-adapter/decision-guard.js');
    await until(() => decisionHandlersOf(ctx, 'tui/session-switched').length, count => count === 1, 'real admitted session notification');

    if (options.statusProbe) {
      if (options.debug) process.stderr.write('status probe: disposing original plugin\n');
      const entry = [...ctx.get('loader').entries()].find(item => item.options.name === '@devneya/dsh-reviewer');
      await entry.fiber.dispose();
      if (options.debug) process.stderr.write('status probe: registering probe\n');
      const ready = Promise.withResolvers();
      const fiber = ctx.plugin({ name: 'reviewer-status-render-probe', inject: ['agents'], apply(child) {
        const model = createUiModel(child, () => probeConfig);
        const states = createStateStore();
        const release = registerStatus(child, states, model);
        probe = { model, states };
        child.effect(() => () => { release(); model.dispose(); states.clear(); });
        ready.resolve();
      } });
      await fiber;
      await ready.promise;
      // The standalone probe has no package manifest. Its switch feed is
      // driven explicitly below; the normal plugin feed above was admitted by
      // the actual Loader and is separately exercised through the channel.
    }
    const Outlet = () => {
      React.useSyncExternalStore(listener => scenes.subscribe(listener), () => scenes.active);
      const active = scenes.active;
      return active ? React.createElement(active.component, { React, ui, channel, close: () => scenes.close() })
        : React.createElement(ui.Text, null, 'Conversation');
    };
    const StatusOutlet = () => {
      const views = React.useSyncExternalStore(listener => status.subscribe(listener), () => status.getViewSnapshot());
      return React.createElement(ui.Box, { flexDirection: 'column' }, React.createElement(ui.Text, null, 'Status host'),
        views.map(view => React.createElement(view.component, { key: view.key, React, ui })));
    };
    host = await mountHost(options.statusProbe ? StatusOutlet : Outlet, {}, { columns: options.columns ?? 130, rows: options.rows ?? 30 });
  }

  const snapshot = () => ({
    screen: host?.frame(), renderErrors: host?.errors ?? '', scene: scenes?.active?.id,
    fields: status?.getFieldSnapshot(), views: status?.getViewSnapshot().map(({ component: _component, ...view }) => view),
    namespaces: ctx.settings.describe().filter(entry => entry.ns === 'devneya-reviewer'),
    sections: sections?.list().filter(section => section.ns === 'devneya-reviewer'),
    commands: ctx.commands.list(handle.agent).filter(command => command.name === 'mix'),
    selection: handle.agent.model.current(), working: channel?.working, sessionId: channel?.sessionId,
    reviewerState: ctx.get('reviewer', false)?.getSessionState(handle.agent.id),
    versions: installedVersions(), previews,
    heldActions: Object.fromEntries([...heldActions].map(([key, value]) => [key, { called: value.called, applied: value.applied }])),
    snapshotReads,
    childReviewerState: options.initialChild ? ctx.get('reviewer', false)?.getSessionState(handles[0].agent.id) ?? null : undefined,
  });
  const dispose = async () => {
    if (disposed) return {};
    disposed = true;
    await host?.close();
    for (const item of handles.reverse()) await item.dispose();
    await ctx.fiber.dispose();
    return { views: status?.getViewSnapshot().length ?? 0, fields: status?.getFieldSnapshot().length ?? 0,
      scene: scenes?.active?.id, renderErrors: host?.errors ?? '' };
  };
  let chain = Promise.resolve();
  process.on('message', message => {
    chain = chain.then(async () => {
      try {
        let value;
        switch (message.action) {
          case 'snapshot': value = snapshot(); break;
          case 'command': {
            const result = await ctx.commands.execute(handle.agent, message.line, [], new AbortController().signal);
            await setTimeout(30);
            value = { result, ...snapshot() }; break;
          }
          case 'key': await host.key(message.bytes); value = snapshot(); break;
          case 'settings': {
            const revision = ctx.settings.describe().find(entry => entry.ns === 'devneya-reviewer').revision;
            await channel.settingsHost().write('devneya-reviewer', message.ops, revision);
            await setTimeout(30); value = snapshot(); break;
          }
          case 'patch': value = await readFile(join(dir, 'cordis.patch.yml'), 'utf8'); break;
          case 'publish':
            if (message.enabled !== undefined) { probeConfig = { enabled: message.enabled }; ctx.emit('loader/volatile-update'); }
            probe.states.publish(message.sessionId ?? handle.agent.id, message.state);
            await setTimeout(30); value = snapshot(); break;
          case 'probe-switch': probe.model.activate(message.sessionId); await setTimeout(30); value = snapshot(); break;
          case 'new-session': await channel.newSession(); await setTimeout(30); value = snapshot(); break;
          case 'mark-error': ctx.emit('agent/error', { agent: handle.agent, error: new Error('Fixture agent failure') }); await setTimeout(30); value = snapshot(); break;
          case 'hold-preview': heldPreviews.set(JSON.stringify(message.route), Promise.withResolvers()); value = snapshot(); break;
          case 'release-preview': heldPreviews.get(JSON.stringify(message.route))?.resolve(); await setTimeout(30); value = snapshot(); break;
          case 'hold-settings': {
            const original = ctx.settings.mutate.bind(ctx.settings);
            const held = { gate: Promise.withResolvers(), called: false, applied: false };
            heldActions.set('settings', held);
            ctx.settings.mutate = async (...args) => {
              held.called = true;
              const result = await original(...args);
              held.applied = true; await held.gate.promise; return result;
            };
            value = snapshot(); break;
          }
          case 'hold-action': {
            const original = channel[message.method];
            const held = { gate: Promise.withResolvers(), called: false, applied: false };
            heldActions.set(message.method, held);
            channel[message.method] = async (...args) => {
              held.called = true;
              const result = await original(...args);
              held.applied = result;
              await held.gate.promise;
              return result;
            };
            value = snapshot(); break;
          }
          case 'release-action': heldActions.get(message.method)?.gate.resolve(); await setTimeout(30); value = snapshot(); break;
          case 'forbid-snapshots':
            handle.agent.session.snapshotEvents = () => { snapshotReads++; throw new Error('Status must not scan session history'); };
            value = snapshot(); break;
          case 'unload-plugin': {
            const entry = [...ctx.get('loader').entries()].find(item => item.options.name === '@devneya/dsh-reviewer');
            await entry.fiber.dispose();
            await setTimeout(30);
            const { decisionHandlersOf } = await upstream('dsh-adapter/decision-guard.js');
            value = { ...snapshot(), switchListeners: decisionHandlersOf(ctx, 'tui/session-switched').length };
            break;
          }
          case 'busy': channel.working = message.value; channel.emit(); value = snapshot(); break;
          case 'failure': {
            const original = channel[message.method];
            channel[message.method] = () => {
              if (message.result === false) return Promise.resolve(false);
              return Promise.reject(new Error(message.text ?? 'Fixture action failed'));
            };
            value = snapshot();
            if (message.reset) channel[message.method] = original;
            break;
          }
          case 'dispose': value = await dispose(); break;
          default: throw new Error(`Unknown UI action ${message.action}`);
        }
        send({ id: message.id, value });
      } catch (error) { send({ id: message.id, error: String(error.stack ?? error) }); }
    });
  });
  process.on('disconnect', () => { void dispose().then(() => process.exit()); });
  send({ ready: true, value: snapshot() });
} catch (error) {
  process.stderr.write(String(error.stack ?? error));
  await host?.close(); await ctx?.fiber.dispose();
  process.exitCode = 1; process.disconnect?.();
}
