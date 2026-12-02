// SPDX-License-Identifier: Apache-2.0
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Immutable process-local UI state; it never replaces the durable transcript. */
export function createStateStore() {
  const states = new Map();
  const subscribers = new Map();
  const notify = (fn, value) => {
    try { fn(value); } catch { /* UI consumers cannot break the agent loop. */ }
  };
  function publish(sessionId, value) {
    const id = String(sessionId);
    const snapshot = freeze(structuredClone(value));
    states.set(id, snapshot);
    for (const fn of subscribers.get(id) ?? []) notify(fn, snapshot);
  }
  function remove(sessionId) {
    const id = String(sessionId);
    const previous = states.get(id);
    if (previous) publish(id, { ...previous, phase: 'disposed', pending: false, liveInFlight: false });
    states.delete(id);
    subscribers.delete(id);
  }
  return {
    publish, remove,
    getSessionState: sessionId => states.get(String(sessionId)),
    subscribeState(sessionId, fn) {
      const id = String(sessionId);
      let listeners = subscribers.get(id);
      if (!listeners) subscribers.set(id, listeners = new Set());
      listeners.add(fn);
      notify(fn, states.get(id));
      return () => {
        listeners.delete(fn);
        if (!listeners.size && subscribers.get(id) === listeners) subscribers.delete(id);
      };
    },
    clear() {
      for (const id of states.keys()) remove(id);
      subscribers.clear();
    },
  };
}
