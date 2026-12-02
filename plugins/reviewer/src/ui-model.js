// SPDX-License-Identifier: Apache-2.0
import { selectRoute } from './config.js';
export const SETTINGS_ID = 'devneya-reviewer';
export const SCENE_ID = 'devneya-mix';

// Soft probes avoid both dependency waits and Cordis's undeclared-service warning.
export const optional = (ctx, name) => typeof ctx.get === 'function' ? ctx.get(name, false) : ctx[name];
export const cleanText = value => String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim();
export const errorText = error => cleanText(error?.message ?? error).slice(0, 180) || 'Action failed.';
export const routeText = route => route?.provider && route?.model
  ? `${cleanText(route.provider)}/${cleanText(route.model)} · effort ${cleanText(route.reasoningEffort ?? 'default')}`
  : 'unconfigured';

export function roleText(override, working) {
  if (!override || !Object.keys(override).length) return 'inherit working';
  if (!override.provider && !override.model) return `inherit working · effort ${cleanText(override.reasoningEffort ?? 'default')}`;
  return routeText(selectRoute(working, override));
}

/** Shared volatile config + foreground binding for the status, command and scene. */
export function createUiModel(ctx, readConfig, { watchSwitches = false } = {}) {
  const listeners = new Set();
  const off = [];
  let version = 0;
  let sessionId;
  let disposed = false;
  let retry;
  const emit = () => {
    if (disposed) return;
    version++;
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* A UI observer cannot fail a Settings write. */ }
    }
  };
  const activate = id => {
    const next = id === undefined ? undefined : String(id);
    if (sessionId === next || disposed) return;
    sessionId = next;
    emit();
  };
  const agent = () => ctx.agents.list().find(item => String(item.session.id) === sessionId);
  const foreground = item => item.session.meta?.origin !== 'subagent';
  // Chimney emits no initial session-switched notification. Cover both a plugin
  // loaded before agent creation and one loaded after the initial agent exists.
  off.push(ctx.on('agent/created', ({ agent: item }) => {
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

  if (watchSwitches) {
    if (typeof ctx.get === 'function') {
      // The host admits package-root dsh-plugin.json asynchronously on profiles
      // where this row starts before the TUI row. Retry only until admitted;
      // never self-admit or use host-internal channel/identity APIs.
      const subscribe = () => {
        if (disposed) return false;
        const host = optional(ctx, 'tuiPluginHost');
        if (!host?.subscribeDecision) return false;
        try {
          const release = host.subscribeDecision(ctx, 'tui/session-switched', event => activate(event.sessionId));
          off.push(release);
          clearInterval(retry);
          retry = undefined;
          return true;
        } catch { return false; }
      };
      if (!subscribe()) {
        retry = setInterval(subscribe, 100);
        retry.unref?.();
      }
    } else {
      // Minimal embedders can supply the notification without the plugin host.
      off.push(ctx.on('tui/session-switched', event => activate(event.sessionId)));
    }
  }

  return {
    activate, agent, config: readConfig,
    get sessionId() { return sessionId; },
    get disposed() { return disposed; },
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
      clearInterval(retry);
      for (const release of off.reverse()) release?.();
      listeners.clear();
    },
  };
}
