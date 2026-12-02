// SPDX-License-Identifier: Apache-2.0
import { runReview, captureReviewSnapshot } from './runner.js';
import { deliverLive, deliverCorrection, deliverUnresolved, isReviewerMessage } from './delivery.js';
import { createStateStore } from './state.js';

const workEvents = new Set([
  'assistant/message', 'assistant/attempt', 'tool/call', 'tool/result',
  'system/message', 'developer/message', 'model/selection',
]);

const isHuman = message => message.source?.kind === 'user';

/** One scheduler per plugin, with isolated ownership for each attached session. */
export function createReviewer(ctx, readConfig) {
  const sessions = new Map();
  const states = createStateStore();
  const off = [];
  let disposed = false;

  function publish(r) {
    states.publish(r.agent.session.id, {
      sessionId: String(r.agent.session.id), turn: r.turn, phase: r.phase,
      cycle: r.cycle, pending: r.pending, liveInFlight: r.live !== null,
      snapshotSeq: r.snapshotSeq, lastLive: r.lastLive, lastFinal: r.lastFinal,
      lastDelivery: r.lastDelivery, droppedLive: r.droppedLive,
      lastHumanSeq: r.lastHumanSeq, turnStartSeq: r.turnStartSeq,
    });
  }

  function attach(agent) {
    if (disposed || agent.session.header?.origin === 'subagent') return undefined;
    const id = String(agent.session.id);
    const current = sessions.get(id);
    if (current?.agent === agent) return current;
    if (current) detach(current.agent);
    const r = {
      agent, turn: null, phase: 'idle', cycle: 0, epoch: 0,
      workSeq: -1, snapshotSeq: null, closed: true,
      pending: false, scheduled: false, finalStage: false, finalDone: false,
      live: null, final: null, finalTask: null, unbindTurn: null, turnSignal: null,
      lastLive: null, lastFinal: null, lastDelivery: null, droppedLive: 0,
      lastHumanSeq: -1, turnStartSeq: -1, toolCalls: new Set(), finalRevision: 0,
    };
    recover(r);
    sessions.set(id, r);
    publish(r);
    return r;
  }

  // One history scan on attachment, never on a UI refresh or ordinary event.
  // Reviewer relays are durable in both inbox splices and the shared surface.
  function recover(r) {
    const events = r.agent.session.snapshotEvents?.() ?? r.agent.session.events ?? [];
    for (const event of events) {
      if (event.type === 'turn/start') resetTurn(r, event.data.turn, event.seq);
      else if (event.type === 'turn/end') { r.closed = true; r.phase = 'settled'; }
      if (r.closed) continue;
      const messages = event.type === 'user/message' ? [event.data]
        : event.type === 'agent/inbox/spliced' && event.data.target === 'next-step' ? event.data.inserted : [];
      for (const message of messages) {
        if (isHuman(message)) r.lastHumanSeq = event.seq;
        if (!isReviewerMessage(message)) continue;
        const body = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
        if (body.startsWith('Team message from Reviewer:\nFinal review · cycle 1 of 2:\n')) {
          r.cycle = Math.max(r.cycle, 1); r.finalStage = true; r.phase = 'awaiting-correction';
        }
        if (body.startsWith('Team message from Reviewer:\nUnresolved reviewer disagreement · final cycle 2 of 2:\n')) {
          r.cycle = 2; r.finalStage = true; r.finalDone = true; r.phase = 'settled';
        }
      }
      if (workEvents.has(event.type) || messages.some(message => !isReviewerMessage(message))) r.workSeq = event.seq;
      trackTools(r, event);
    }
  }

  function trackTools(r, event) {
    if (event.type === 'assistant/message' && event.surfaceOp === 'append') {
      for (const block of event.data.message.content) if (block.type === 'tool-call') r.toolCalls.add(block.id);
    } else if (event.type === 'tool/call') r.toolCalls.add(event.data.callId);
    else if (event.type === 'tool/result' && event.surfaceOp === 'append') {
      const message = event.data.message;
      r.toolCalls.delete(message.source?.callId ?? message.toolCallId);
    }
  }

  const current = r => !disposed && sessions.get(String(r.agent.session.id)) === r;
  const hasSteer = r => r.agent.inbox.nextStep.some(message => !isReviewerMessage(message));

  function resetTurn(r, turn, seq) {
    abortReviews(r, 'new_turn');
    r.epoch++;
    r.finalTask = null;
    r.turn = turn;
    r.turnStartSeq = seq;
    r.workSeq = seq;
    r.cycle = 0;
    r.finalStage = false;
    r.finalDone = false;
    r.closed = false;
    r.phase = 'idle';
    r.snapshotSeq = null;
    r.lastLive = null;
    r.lastFinal = null;
    r.lastDelivery = null;
    r.toolCalls.clear();
  }

  function supersede(r, seq) {
    r.workSeq = seq;
    r.lastHumanSeq = seq;
    abortReviews(r, 'human_steer');
    r.finalDone = false;
    // The held Final gate decides whether pending input actually remains.
    if (!r.final && !r.finalTask) r.finalStage = false;
  }
  function abortReviews(r, reason) {
    r.pending = false;
    r.live?.abort(reason);
    r.final?.abort(reason);
  }

  function detach(agent) {
    const id = String(agent.session.id);
    const r = sessions.get(id);
    if (!r || r.agent !== agent) return;
    abortReviews(r, 'agent_disposed');
    r.unbindTurn?.();
    sessions.delete(id);
    states.remove(id);
  }

  function bindTurn(r, signal) {
    if (r.turnSignal === signal) return;
    r.unbindTurn?.();
    r.turnSignal = signal;
    const onAbort = () => {
      abortReviews(r, 'turn_aborted');
      r.closed = true;
      r.lastFinal = { outcome: 'incomplete', reason: 'turn_aborted', notes: [] };
      r.phase = 'settled';
      publish(r);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    r.unbindTurn = () => {
      signal.removeEventListener('abort', onAbort);
      r.turnSignal = null;
      r.unbindTurn = null;
    };
    if (signal.aborted) onAbort();
  }

  function scheduleLive(r) {
    if (r.scheduled || r.live || !r.pending || r.toolCalls.size || hasSteer(r) || r.finalStage || r.closed || !current(r)) return;
    r.scheduled = true;
    // Session.append publishes synchronously and forbids reentrant writes.
    // A microtask also combines all results committed in the same batch.
    queueMicrotask(() => {
      r.scheduled = false;
      if (!current(r) || !r.pending || r.live || r.toolCalls.size || hasSteer(r) || r.finalStage || r.closed) return;
      void reviewLive(r);
    });
  }

  async function reviewLive(r) {
    const controller = new AbortController();
    r.live = controller;
    r.pending = false;
    r.phase = 'live';
    const epoch = r.epoch;
    const snapshot = captureReviewSnapshot(r.agent);
    const snapshotSeq = snapshot.seq;
    r.snapshotSeq = snapshotSeq;
    publish(r);
    const outcome = await runReview({ llm: ctx.llm, agent: r.agent,
      config: readConfig(), kind: 'live', signal: controller.signal, snapshot });
    if (!current(r)) return;
    // An old turn must never repopulate the new turn's cleared status.
    if (epoch !== r.epoch) {
      if (r.live === controller) r.live = null;
      publish(r);
      scheduleLive(r);
      return;
    }
    const stale = controller.signal.aborted || r.workSeq >= snapshotSeq || hasSteer(r) || r.finalStage || r.closed;
    r.lastLive = { ...outcome, snapshotSeq, disposition: stale ? 'dropped' : 'recorded' };
    if (stale) r.droppedLive++;
    if (!stale && !controller.signal.aborted && outcome.outcome === 'findings' && readConfig().enabled) {
      try {
        deliverLive(r.agent, outcome.text);
        r.lastDelivery = 'live';
        r.lastLive.disposition = 'delivered';
      } catch {
        r.lastLive = { outcome: 'incomplete', reason: 'delivery_failed', notes: [], snapshotSeq };
      }
    }
    r.live = null;
    if (r.phase === 'live') r.phase = 'idle';
    publish(r);
    scheduleLive(r);
  }

  async function finalReview(r, signal) {
    const epoch = r.epoch;
    const previousCycle = r.cycle;
    const cycle = previousCycle + 1;
    r.cycle = cycle;
    // A volatile Final route edit retries the same gate and the same cycle.
    while (current(r) && epoch === r.epoch) {
      const controller = new AbortController();
      r.final = controller;
      const onAbort = () => controller.abort(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
      const revision = r.finalRevision;
      const snapshot = captureReviewSnapshot(r.agent);
      const snapshotSeq = snapshot.seq;
      r.finalStage = true;
      r.snapshotSeq = snapshotSeq;
      r.phase = 'final';
      publish(r);
      try {
        let outcome = await runReview({ llm: ctx.llm, agent: r.agent,
          config: readConfig(), kind: 'final', cycle, signal: controller.signal, snapshot });
        if (!current(r) || epoch !== r.epoch) return;
        if (!r.closed && !signal.aborted && (r.workSeq >= snapshotSeq || hasSteer(r))) {
          r.lastFinal = { outcome: 'incomplete', reason: 'superseded', notes: [], cycle, snapshotSeq };
          // DSH closes immediately on an empty inbox after this gate returns.
          // Withdrawn input and runtime evidence must be reviewed while held.
          if (!hasSteer(r)) { r.finalDone = false; continue; }
          r.cycle = previousCycle;
          r.finalDone = false;
          r.finalStage = false;
          r.phase = 'idle';
          publish(r);
          return;
        }
        if (!r.closed && !signal.aborted && revision !== r.finalRevision && readConfig().enabled) continue;

        if (!readConfig().enabled) outcome = { outcome: 'disabled', notes: [] };
        else if (r.closed) outcome = { outcome: 'incomplete', reason: 'aborted', notes: [] };
        r.lastFinal = { ...outcome, cycle, snapshotSeq };
        r.finalDone = true;
        r.phase = 'settled';
        if (!controller.signal.aborted && outcome.outcome === 'findings' && readConfig().enabled) {
          try {
            if (cycle === 1) {
              deliverCorrection(r.agent, outcome.text);
              r.finalDone = false;
              r.phase = 'awaiting-correction';
              r.lastDelivery = 'correction';
            } else {
              deliverUnresolved(r.agent, outcome.text);
              r.lastDelivery = 'unresolved';
            }
          } catch {
            r.lastFinal = { outcome: 'incomplete', reason: 'delivery_failed', notes: [], cycle, snapshotSeq };
          }
        }
        publish(r);
        return;
      } finally {
        signal.removeEventListener('abort', onAbort);
        if (r.final === controller) r.final = null;
      }
    }
  }

  function stop({ agent, turn, signal }) {
    const r = attach(agent);
    if (!r) return;
    bindTurn(r, signal);
    r.turn = turn;
    r.finalStage = true;
    r.pending = false;
    r.live?.abort('turn_stopping');
    if (r.finalTask) return r.finalTask;
    if (hasSteer(r)) { r.finalStage = false; r.finalDone = false; publish(r); return; }
    if (r.finalDone || r.cycle >= 2 || r.closed) { publish(r); return; }
    const task = finalReview(r, signal).finally(() => {
      if (r.finalTask === task) r.finalTask = null;
    });
    r.finalTask = task;
    return r.finalTask;
  }

  off.push(ctx.on('agent/created', ({ agent }) => { attach(agent); }));
  off.push(ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const r = attach(agent);
    if (r) bindTurn(r, signal);
    return await next();
  }));
  off.push(ctx.on('session/event', (session, event) => {
    const r = sessions.get(String(session.id));
    if (!r || r.agent.session !== session) return;
    if (event.type === 'user/message') {
      if (isReviewerMessage(event.data)) return;
      if (isHuman(event.data)) supersede(r, event.seq);
      else r.workSeq = event.seq;
    } else if (event.type === 'agent/inbox/spliced') {
      if (event.data.target === 'next-step' && event.data.inserted.some(message => !isReviewerMessage(message))) {
        if (event.data.inserted.some(isHuman)) supersede(r, event.seq);
        else r.workSeq = event.seq;
      }
    } else if (workEvents.has(event.type)) {
      r.workSeq = event.seq;
    }
    trackTools(r, event);
    if (event.type === 'turn/start') {
      resetTurn(r, event.data.turn, event.seq);
    } else if (event.type === 'turn/end') {
      abortReviews(r, 'turn_ended');
      r.closed = true;
      r.unbindTurn?.();
      if (['error', 'aborted'].includes(event.data.reason.kind)) {
        r.lastFinal = { outcome: 'incomplete', reason: `turn_${event.data.reason.kind}`, notes: [] };
      }
      r.phase = 'settled';
    } else if (event.type === 'tool/result' && event.surfaceOp === 'append') {
      const message = event.data.message;
      const hasEvidence = message.isError || message.content.some(block => block.type !== 'text' || block.text.trim());
      if (hasEvidence && !r.finalStage && !r.closed) {
        r.pending = true;
      }
      scheduleLive(r);
    }
    publish(r);
  }));
  off.push(ctx.on('agent/turn-stopping', stop));
  off.push(ctx.on('agent/error', ({ agent }) => {
    const r = sessions.get(String(agent.session.id));
    if (!r || r.agent !== agent) return;
    abortReviews(r, 'turn_error');
    r.closed = true;
    r.phase = 'settled';
    r.lastFinal = { outcome: 'incomplete', reason: 'turn_error', notes: [] };
    publish(r);
  }));
  off.push(ctx.on('agent/disposed', ({ agent }) => { detach(agent); }));
  off.push(ctx.on('session/disposed', session => {
    const r = sessions.get(String(session.id));
    if (r?.agent.session === session) detach(r.agent);
  }));
  off.push(ctx.on('loader/volatile-update', function (paths) {
    // Cordis emits paths on a context filtered to the owning entry's fiber.
    if (this?.fiber && ctx.fiber && this.fiber !== ctx.fiber) return;
    const changed = key => !paths || paths.some(path => !path.length || path[0] === key || path[0] === 'enabled');
    for (const r of sessions.values()) {
      if (changed('live')) {
        r.pending = false;
        r.live?.abort('configuration_changed');
      }
      if (changed('final')) {
        r.finalRevision++;
        r.final?.abort('configuration_changed');
      }
      publish(r);
    }
  }));
  for (const agent of ctx.agents.list()) attach(agent);

  return {
    getSessionState: states.getSessionState,
    subscribeState: states.subscribeState,
    dispose() {
      if (disposed) return;
      for (const r of [...sessions.values()]) detach(r.agent);
      disposed = true;
      for (const dispose of off) dispose();
      states.clear();
    },
  };
}
