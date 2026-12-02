// SPDX-License-Identifier: Apache-2.0
import { errorText, optional, roleText, routeText, SCENE_ID } from './ui-model.js';

const roles = ['Reviewer', 'Working model', 'Live reviewer', 'Final reviewer'];
const busy = (channel, agent) => channel.working === true
  || (typeof channel.working !== 'boolean' && agent?.status !== undefined && agent.status !== 'idle');

/** Use channel persistence whenever offered. A refusal must never be bypassed. */
export async function applyWorking(model, channel, route, effort, isCurrent = () => true) {
  const sessionId = channel.sessionId;
  const agent = model.agent();
  const guard = () => {
    if (!isCurrent() || model.disposed || channel.sessionId !== sessionId) throw new Error('Session changed. Reopen the model picker.');
    if (busy(channel, agent)) throw new Error('Working model is busy. Wait for the current turn to finish.');
  };
  guard();
  if (typeof channel.switchModel === 'function') {
    if (!await channel.switchModel(route.provider, route.model)) throw new Error('Working model change refused. Check the current turn and provider.');
    try {
      guard();
      if (effort !== undefined) {
        if (typeof channel.setEffort === 'function') {
          if (!await channel.setEffort(effort)) throw new Error('thinking effort was refused. Reopen the picker to retry.');
        } else {
          if (!agent?.model?.select) throw new Error('thinking effort selection is unavailable.');
          agent.model.select({ ...route, reasoningEffort: effort });
        }
      }
    } catch (error) {
      throw new Error(`Working model ${route.provider}/${route.model} selected; thinking effort was not saved: ${errorText(error)}`);
    }
  } else {
    if (!agent?.model?.select) throw new Error('Working model selection is unavailable.');
    agent.model.select({ ...route, ...effort === undefined ? {} : { reasoningEffort: effort } });
  }
}

/** All hooks and elements use the injected host React. No JSX/runtime import. */
export function createMixScene(model) {
  return function MixScene({ React, ui, channel, close }) {
    const h = React.createElement;
    React.useSyncExternalStore(model.subscribe, model.getSnapshot);
    React.useSyncExternalStore(React.useCallback(listener => channel.subscribe(listener), [channel]), () => channel.version);
    const size = ui.useTerminalSize();
    const [role, setRole] = React.useState(0);
    const [page, setPage] = React.useState('roles');
    const [models, setModels] = React.useState([]);
    const [cursor, setCursor] = React.useState(0);
    const [effortCursor, setEffortCursor] = React.useState(0);
    const [preview, setPreview] = React.useState();
    const [retry, setRetry] = React.useState(0);
    const [notice, setNotice] = React.useState('');
    const [failed, setFailed] = React.useState(false);
    const mounted = React.useRef(true);
    const locked = React.useRef(false); // Writes alone lock Esc.
    const catalog = React.useRef({ id: 0, loading: false });
    const previewRequest = React.useRef(0);
    const config = model.config();
    const sessionId = channel.sessionId;
    const working = channel.provider && channel.model ? { provider: channel.provider, model: channel.model,
      reasoningEffort: channel.reasoningEffort } : model.agent()?.model.current();
    const override = role === 2 ? config.live : config.final;
    const choices = role > 1 ? [undefined, ...models] : models;
    const candidate = choices[cursor];
    const route = candidate && { provider: candidate.provider, model: candidate.id };
    const routeKey = route && JSON.stringify(route);
    const sameWorking = route?.provider === working?.provider && route?.model === working?.model;
    const effortOptions = preview && preview.key === routeKey && !preview.loading && !preview.error
      ? role === 1
        ? preview.efforts.length ? preview.efforts : [{ id: undefined, name: 'Use model (no thinking effort)' }]
        : [{ id: undefined, name: sameWorking ? 'Inherit working effort' : 'Adapter default' }, ...preview.efforts]
      : [];

    React.useEffect(() => {
      mounted.current = true;
      return () => { mounted.current = false; catalog.current.id++; previewRequest.current++; };
    }, []);
    React.useEffect(() => {
      catalog.current.id++; catalog.current.loading = false;
      model.activate(sessionId);
      setPage('roles'); setPreview(undefined); setNotice('');
    }, [sessionId]);

    // Per-route preview never mutates the working effort; a late response from
    // a previous highlighted model cannot replace the current preview.
    React.useEffect(() => {
      if (page === 'roles' || !routeKey) { setPreview(undefined); return; }
      const request = ++previewRequest.current;
      setPreview({ key: routeKey, loading: true });
      Promise.resolve().then(() => {
        if (typeof channel.listEfforts !== 'function') throw new Error('Thinking effort previews are unavailable.');
        return channel.listEfforts(JSON.parse(routeKey));
      }).then(value => {
        if (!mounted.current || request !== previewRequest.current) return;
        setPreview({ key: routeKey, ...value });
        setFailed(false); setNotice('');
      }, error => {
        if (!mounted.current || request !== previewRequest.current) return;
        setPreview({ key: routeKey, error: errorText(error) });
        setFailed(true); setNotice(errorText(error));
      });
      return () => { previewRequest.current++; };
    }, [routeKey, page === 'roles', retry, sessionId]);

    async function run(action, success) {
      if (locked.current) return;
      locked.current = true; setFailed(false); setNotice('Saving…');
      try {
        await action();
        if (mounted.current) { setPage('roles'); setNotice(success); }
      } catch (error) {
        if (mounted.current) { setFailed(true); setNotice(errorText(error)); }
      } finally {
        locked.current = false;
      }
    }

    async function openModels() {
      if (locked.current || catalog.current.loading) return;
      const request = ++catalog.current.id;
      catalog.current.loading = true; setFailed(false); setNotice('Loading models…');
      const captured = sessionId;
      try {
        if (typeof channel.listModels !== 'function') throw new Error('The model catalog is unavailable.');
        const available = await channel.listModels();
        if (!mounted.current || channel.sessionId !== captured || request !== catalog.current.id) return;
        setModels(available);
        const selected = role === 1 ? working : override;
        const index = available.findIndex(item => item.provider === selected?.provider && item.id === selected?.model);
        setCursor(role > 1 ? index + 1 : Math.max(0, index));
        setPage('models'); setPreview(undefined);
        setNotice(available.length ? '' : 'No configured models. Add a provider in /provider.');
      } catch (error) {
        if (mounted.current && request === catalog.current.id) { setFailed(true); setNotice(errorText(error)); }
      } finally {
        if (request === catalog.current.id) catalog.current.loading = false;
      }
    }

    ui.useInput((_input, key) => {
      if (locked.current) return;
      if (key.escape) {
        catalog.current.id++; catalog.current.loading = false;
        previewRequest.current++;
        if (page === 'roles') close();
        else { setPage(page === 'efforts' ? 'models' : 'roles'); setNotice(''); setFailed(false); }
        return;
      }
      if (catalog.current.loading) return;
      if (key.upArrow || key.downArrow) {
        const step = key.upArrow ? -1 : 1;
        const move = (value, count) => count ? (value + step + count) % count : 0;
        if (page === 'roles') setRole(value => move(value, roles.length));
        else if (page === 'models') setCursor(value => move(value, choices.length));
        else setEffortCursor(value => move(value, effortOptions.length));
        setNotice(''); setFailed(false);
        return;
      }
      if (!key.return) return;
      if (page === 'roles') {
        if (role === 0) void run(() => model.write({ enabled: !config.enabled }), `Reviewer ${config.enabled ? 'off' : 'on'}.`);
        else void openModels();
      } else if (page === 'models') {
        if (role > 1 && cursor === 0) {
          void run(() => model.write({ [role === 2 ? 'live' : 'final']: {} }), `${roles[role]} inherits working.`);
        } else if (candidate) {
          if (preview?.error) { setRetry(value => value + 1); return; }
          if (!preview || preview.key !== routeKey || preview.loading) { setNotice('Loading thinking efforts…'); return; }
          const preferred = role === 1 ? working?.reasoningEffort : override?.reasoningEffort;
          const index = effortOptions.findIndex(item => item.id === preferred);
          const fallback = effortOptions.findIndex(item => item.id === preview.defaultEffort);
          setEffortCursor(index >= 0 ? index : role === 1 ? Math.max(0, fallback) : 0);
          setPage('efforts'); setNotice('');
        }
      } else if (effortOptions.length) {
        const effort = effortOptions[effortCursor]?.id;
        void run(() => role === 1
          ? applyWorking(model, channel, route, effort, () => mounted.current)
          : model.write({ [role === 2 ? 'live' : 'final']: { ...route, ...effort === undefined ? {} : { reasoningEffort: effort } } }),
        `${roles[role]} saved.`);
      }
    });

    const summary = [config.enabled ? 'Enabled' : 'Disabled', routeText(working), roleText(config.live, working), roleText(config.final, working)];
    const rows = page === 'models' ? choices.map(item => item ? `${item.provider}/${item.id}` : 'Inherit working model')
      : effortOptions.map(item => `${item.name}${item.id && item.name !== item.id ? ` (${item.id})` : ''}`);
    const selected = page === 'models' ? cursor : effortCursor;
    const visible = Math.max(1, (size.rows ?? 24) - 13);
    const start = Math.max(0, Math.min(selected - Math.floor(visible / 2), rows.length - visible));
    const previewText = !route ? '' : preview?.loading || !preview ? 'Thinking efforts: loading…'
      : preview.error ? 'Thinking efforts unavailable · Enter to retry'
        : `Thinking efforts: ${preview.efforts.map(item => item.id).join(' · ') || 'none'}${preview.defaultEffort ? ` · default ${preview.defaultEffort}` : ''}${preview.levelsFallback ? ' (compatibility list)' : ''}`;

    return h(ui.Box, { flexDirection: 'column', flexGrow: 1, paddingX: 1 },
      h(ui.Text, { bold: true, color: 'accent' }, 'Mix / Reviewer'),
      h(ui.Text, { color: 'subtle' }, 'Working preferences: saved across launches · Reviewer settings: profile-wide'),
      ...roles.map((name, index) => h(ui.Text, { key: name, bold: page === 'roles' && role === index,
        color: page === 'roles' && role === index ? 'accent' : undefined, wrap: 'truncate-end' },
      `${page === 'roles' && role === index ? '›' : ' '} ${name}: ${summary[index]}`)),
      page === 'roles' ? null : h(ui.Box, { flexDirection: 'column', marginTop: 1 },
        h(ui.Text, { bold: true }, `${roles[role]} · ${page === 'models' ? 'choose model' : 'choose thinking effort'}`),
        h(ui.Text, { color: 'subtle', wrap: 'truncate-end' }, previewText),
        ...rows.slice(start, start + visible).map((text, index) => h(ui.Text, { key: start + index, color: start + index === selected ? 'accent' : undefined,
          wrap: 'truncate-end' }, `${start + index === selected ? '›' : ' '} ${text}`)),
        rows.length > visible ? h(ui.Text, { color: 'subtle' }, `${selected + 1}/${rows.length}`) : null),
      h(ui.Text, { color: failed ? 'error' : 'subtle', wrap: 'truncate-end' }, notice || ' '),
      h(ui.Text, { color: 'subtle' }, '↑/↓ Navigate · Enter Select · Esc Back / Close'));
  };
}

export function registerMixScene(ctx, model) {
  const scenes = optional(ctx, 'tuiScenes');
  if (!scenes?.register) return () => {};
  return scenes.register({ id: SCENE_ID, title: 'Mix / Reviewer', component: createMixScene(model) }, ctx);
}
