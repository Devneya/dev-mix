// SPDX-License-Identifier: Apache-2.0
import { cleanText, optional } from './ui-model.js';

/** Pure projection; dropped live work never becomes current UI advice. */
export function statusContent(state, enabled, humanSeq = Math.max(state?.lastHumanSeq ?? -Infinity, state?.turnStartSeq ?? -Infinity)) {
  const quiet = { lines: [], field: enabled ? 'Mix: review on' : 'Mix: review off', tone: 'dim' };
  if (!enabled || !state || state.phase === 'disposed') return quiet;
  const live = state.lastLive?.disposition !== 'dropped' && (state.lastLive?.snapshotSeq ?? Infinity) >= humanSeq ? state.lastLive : undefined;
  const outcome = state.lastFinal ?? live;
  let line;
  let field = quiet.field;
  let tone = quiet.tone;
  if (state.phase === 'final') {
    line = `Answer provisional · final review running (cycle ${state.cycle}/2)…`;
    field = 'Mix: reviewing'; tone = 'accent';
  } else if (state.phase === 'awaiting-correction') {
    line = 'Reviewer · waiting for main response…';
    field = 'Mix: reviewing'; tone = 'accent';
  } else if (state.phase === 'live' || state.liveInFlight || state.pending) {
    line = 'Reviewer · observing…';
    field = 'Mix: reviewing'; tone = 'accent';
  } else if (state.lastDelivery === 'unresolved' && outcome?.outcome === 'findings') {
    line = 'Reviewer · unresolved disagreement (see above)';
    field = 'Mix: disputed'; tone = 'warning';
  } else if (['incomplete', 'unconfigured'].includes(outcome?.outcome)) {
    line = `Reviewer · incomplete (${cleanText(outcome.reason ?? 'unknown').replaceAll('_', ' ')})`;
    field = 'Mix: incomplete'; tone = 'warning';
  }
  const fallback = outcome?.notes?.find(note => /unsupported.*adapter default/i.test(note));
  const note = fallback ? `Reviewer · effort ${cleanText(fallback.match(/effort "([^"]+)"/)?.[1] ?? '')} unsupported; using adapter default` : undefined;
  return { lines: [line, note].filter(Boolean), field, tone };
}

export function registerStatus(ctx, reviewer, model) {
  const status = optional(ctx, 'tuiStatus');
  if (!status) return () => {};
  const listeners = new Set();
  let content = statusContent(undefined, model.config().enabled);
  let binding;
  let unsubscribeState;
  let disposeField;
  let fieldKey;
  let disposed = false;
  const refresh = () => {
    if (disposed) return;
    if (binding !== model.sessionId) {
      unsubscribeState?.();
      binding = model.sessionId;
      unsubscribeState = binding === undefined ? undefined : reviewer.subscribeState(binding, refresh);
    }
    const next = statusContent(binding === undefined ? undefined : reviewer.getSessionState(binding), model.config().enabled);
    if (model.switchError) {
      next.lines = [next.lines[0], model.switchError].filter(Boolean);
      next.tone = 'warning';
    }
    const key = `${next.field}:${next.tone}`;
    if (fieldKey !== key) {
      const previous = disposeField;
      disposeField = status.setField?.('devneya-reviewer', next.field, { maxCells: 16, tone: next.tone, slot: 'left-tail' }, ctx);
      // Replacing before releasing preserves the host's footer insertion order;
      // its token-aware old disposer cannot clear the new write.
      previous?.();
      fieldKey = key;
    }
    if (JSON.stringify(content) !== JSON.stringify(next)) {
      content = next;
      for (const listener of [...listeners]) listener();
    }
  };
  const View = ({ React, ui }) => {
    const value = React.useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, () => content);
    return value.lines.length ? React.createElement(ui.Box, { flexDirection: 'column' },
      value.lines.map((line, index) => React.createElement(ui.Text, { key: index, color: value.tone === 'warning' ? 'warning' : 'subtle', wrap: 'truncate-end' }, line))) : null;
  };
  const disposeView = status.registerView?.({ key: 'devneya-reviewer:status', maxRows: 2, component: View }, ctx);
  const unsubscribeModel = model.subscribe(refresh);
  refresh();
  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribeModel(); unsubscribeState?.(); disposeView?.(); disposeField?.();
    listeners.clear();
  };
}
