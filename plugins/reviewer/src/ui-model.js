// SPDX-License-Identifier: Apache-2.0
import { selectRoute } from './config.js';
import { AsyncResource } from 'node:async_hooks';
export const SETTINGS_ID = 'devneya-reviewer';
export const SCENE_ID = 'devneya-mix';

// Match the pinned Chimney 0.20.2 admission-loader.js retry policy. Its loader
// can admit from a timer without a public notification, so lifecycle events
// alone cannot observe every successful admission. These are host values,
// not reviewer inference budgets or limits on provider diagnostics.
// After this bounded probe, lifecycle/readiness events can still admit us.
const admissionInterval = 200;
const admissionWindow = admissionInterval * 100;

// Soft probes avoid both dependency waits and Cordis's undeclared-service warning.
export const optional = (ctx, name) => typeof ctx.get === 'function' ? ctx.get(name, false) : ctx[name];
export const cleanText = value => String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim();
export const errorText = error => cleanText(error?.message ?? error) || 'Action failed.';
export const routeText = route => route?.provider && route?.model
  ? `${cleanText(route.provider)}/${cleanText(route.model)} · effort ${cleanText(route.reasoningEffort ?? 'default')}`
  : 'unconfigured';

export function roleText(override, working) {
  if (!override || !Object.keys(override).length) return 'inherit working';
  if (!override.provider && !override.model) return `inherit working · effort ${cleanText(override.reasoningEffort ?? 'default')}`;
  return routeText(selectRoute(working, override));
}

/** Cordis filters service notifications to the caller's isolation scope. */
export function watchService(ctx, name, bind) {
  // Cordis notifications may execute inside a sibling activation. Preserve
  // this plugin's own activation for authenticated host registrations.
  const activation = new AsyncResource('devneya-reviewer-service');
  let value;
  let release;
  const refresh = () => {
    const next = activation.runInAsyncScope(() => optional(ctx, name));
    if (value === next) return;
    release?.();
    value = next;
    release = next ? activation.runInAsyncScope(bind) : undefined;
  };
  const off = ctx.on('internal/service', changed => { if (changed === name) refresh(); });
  refresh();
  return () => { off(); release?.(); activation.emitDestroy(); };
}

/** Shared volatile config + foreground binding for the status, command and scene. */
export function createUiModel(ctx, readConfig, { watchSwitches = false } = {}) {
  const activation = new AsyncResource('devneya-reviewer-ui');
  const listeners = new Set();
  const off = [];
  let version = 0;
  let sessionId;
  let disposed = false;
  let switchGeneration;
  let releaseSwitch;
  let switchError;
  let switchFailed = false;
  let switchScheduled = false;
  let admissionTimer;
  let admissionDeadline;
  const emit = () => {
    if (disposed) return;
    version++;
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* A UI observer cannot fail a Settings write. */ }
    }
  };
  const activate = id => {
    scheduleSwitch();
    const next = id === undefined ? undefined : String(id);
    if (sessionId === next || disposed) return;
    sessionId = next;
    emit();
  };
  const agent = () => ctx.agents.list().find(item => String(item.session.id) === sessionId);
  const foreground = item => item.session.header?.origin !== 'subagent';
  // Chimney emits no initial session-switched notification. Cover both a plugin
  // loaded before agent creation and one loaded after the initial agent exists.
  off.push(ctx.on('agent/created', ({ agent: item }) => {
    scheduleSwitch();
    if (sessionId === undefined && foreground(item)) activate(item.session.id);
  }));
  off.push(ctx.on('agent/disposed', ({ agent: item }) => {
    if (String(item.session.id) === sessionId) activate(undefined);
  }));
  off.push(ctx.on('loader/volatile-update', emit));
  off.push(ctx.on('settings/document-updated', ns => { if (ns === SETTINGS_ID) emit(); }));
  off.push(ctx.on('session/event', (session, event) => {
    if (String(session.id) === sessionId && ['model/selection', 'user/message'].includes(event.type)) emit();
  }));
  const initial = ctx.agents.list().find(foreground);
  if (initial) activate(initial.session.id);

  function scheduleSwitch() {
    if (!watchSwitches || typeof ctx.get !== 'function' || disposed || switchScheduled) return;
    switchScheduled = true;
    // Let synchronous loader admission finish before probing the public API.
    queueMicrotask(() => {
      switchScheduled = false;
      if (disposed) return;
      const { host, generation } = activation.runInAsyncScope(() => {
        const host = optional(ctx, 'tuiPluginHost');
        // Cordis returns fresh caller-bound proxies for this traceable service.
        // The public generation identifies its actual lifetime. Minimal hosts
        // without that contract retain their stable object-identity behavior.
        return { host, generation: host?.generationId ?? host };
      });
      if (generation !== switchGeneration) {
        clearTimeout(admissionTimer); admissionTimer = undefined; admissionDeadline = undefined;
        releaseSwitch?.(); releaseSwitch = undefined;
        switchGeneration = generation; switchFailed = false; switchError = undefined;
        emit();
      }
      if (!host?.subscribeDecision || releaseSwitch || switchFailed) return;
      try {
        releaseSwitch = activation.runInAsyncScope(() => host.subscribeDecision(ctx, 'tui/session-switched', event => {
          const item = ctx.agents.list().find(item => String(item.session.id) === String(event.sessionId));
          if (!item || foreground(item)) activate(event.sessionId);
        }));
        switchError = undefined;
        clearTimeout(admissionTimer); admissionTimer = undefined;
      } catch (error) {
        admissionDeadline ??= Date.now() + admissionWindow;
        const expired = Date.now() >= admissionDeadline;
        // A missing identity can become admitted on a later activation. Other
        // failures are permanent for this host generation and must surface.
        switchFailed = error?.code !== 'COMPONENT_NOT_ADMITTED';
        // Normal startup may publish the service before admitting this row.
        // Report a failure only once admission has actually failed or expired.
        if (switchFailed || expired) {
          const message = `Session switch notifications unavailable: ${expired ? 'Chimney admission window expired. ' : ''}${errorText(error)}`;
          if (switchError !== message) ctx.logger?.warn?.(message);
          switchError = message;
        }
        if (!switchFailed && !expired) {
          if (admissionTimer === undefined) {
            admissionTimer = setTimeout(() => { admissionTimer = undefined; scheduleSwitch(); }, admissionInterval);
            admissionTimer.unref?.();
          }
        } else {
          clearTimeout(admissionTimer); admissionTimer = undefined;
        }
      }
      emit();
    });
  }

  if (watchSwitches) {
    if (typeof ctx.get === 'function') {
      off.push(ctx.on('internal/service', name => {
        if (name === 'tuiPluginHost') scheduleSwitch();
      }));
      off.push(ctx.on('internal/status', scheduleSwitch, { global: true }));
      off.push(ctx.on('devneya/reviewer-ui-ready', scheduleSwitch));
      scheduleSwitch();
    } else {
      // Minimal embedders can supply the notification without the plugin host.
      off.push(ctx.on('tui/session-switched', event => activate(event.sessionId)));
    }
  }

  return {
    activate, agent, config: readConfig,
    get sessionId() { return sessionId; },
    get disposed() { return disposed; },
    get switchError() { return switchError; },
    getSnapshot: () => version,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async write(values) {
      if (disposed) throw new Error('Mix is closed.');
      const settings = optional(ctx, 'settings');
      if (!settings?.mutate || settings.writable === false) throw new Error('Reviewer settings are unavailable or read-only.');
      const revision = settings.describe().find(item => item.ns === SETTINGS_ID)?.revision;
      // A route is one volatile value. update() deep-merges and cannot clear an
      // old provider/model/effort; a path set replaces exactly that role.
      await settings.mutate(SETTINGS_ID, Object.entries(values).map(([key, value]) => ({ op: 'set', path: [key], value })), revision);
      emit();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(admissionTimer);
      releaseSwitch?.();
      for (const release of off.reverse()) release?.();
      activation.emitDestroy();
      listeners.clear();
    },
  };
}
