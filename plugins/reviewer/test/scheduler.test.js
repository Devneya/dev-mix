// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReviewer } from '../src/scheduler.js';
import { reviewerRelay } from '../src/delivery.js';
import { fakeContext, startUser, toolResult, candidate, findings, tick, human, text } from './helpers.js';

function fixture(t) {
  const ctx = fakeContext();
  const config = { enabled: true };
  const reviewer = createReviewer(ctx, () => config);
  const agent = ctx.agent();
  const abort = new AbortController();
  const stop = () => ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: abort.signal });
  const state = () => reviewer.getSessionState(agent.id);
  t.after(() => reviewer.dispose());
  return { ctx, config, reviewer, agent, abort, stop, state, calls: ctx.llm.calls };
}

test('only completed nonempty tool evidence triggers live review, deferred outside append publication', async t => {
  const { agent, calls, state } = fixture(t);
  startUser(agent);
  candidate(agent);
  agent.session.append('step/end', { turn: 1, step: 1 });
  toolResult(agent, '');
  agent.session.append('user/message', reviewerRelay('Advice alone is not work'), { surfaceOp: 'append' });
  await tick();
  assert.equal(calls.length, 0);
  toolResult(agent);
  assert.equal(calls.length, 0);
  await tick();
  assert.equal(calls.length, 1);
  calls[0].done.resolve({ text: findings });
  await tick();
  assert.equal(agent.steered.length, 1);
  assert.equal(state().lastLive.disposition, 'delivered');
  assert.equal(state().lastLive.outcome, 'findings');
});

test('multiple tool results in one publication interval coalesce into one review', async t => {
  const { agent, calls } = fixture(t);
  startUser(agent);
  toolResult(agent, 'one');
  toolResult(agent, 'two');
  toolResult(agent, 'three');
  await tick();
  assert.equal(calls.length, 1);
  assert.match(JSON.stringify(calls[0].options.messages), /one/);
  assert.match(JSON.stringify(calls[0].options.messages), /three/);
  calls[0].done.resolve({ text: 'VERDICT: OK' });
  await tick();
  assert.equal(calls.length, 1);
});

test('one live review in flight; newer results mark pending and coalesce; stale output is dropped', async t => {
  const { agent, calls, state } = fixture(t);
  startUser(agent);
  toolResult(agent, 'first');
  await tick();
  toolResult(agent, 'second');
  toolResult(agent, 'third');
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(state().liveInFlight, true);
  assert.equal(state().pending, true);
  calls[0].done.resolve({ text: findings });
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(state().droppedLive, 1);
  assert.equal(agent.steered.length, 0);
  assert.match(JSON.stringify(calls[1].options.messages), /third/);
  calls[1].done.resolve({ text: findings });
  await tick();
  assert.equal(agent.steered.length, 1);
  assert.equal(calls.length, 2);
});

test('new assistant work invalidates live findings without scheduling an unnecessary new review', async t => {
  const { agent, calls, state } = fixture(t);
  startUser(agent);
  toolResult(agent);
  await tick();
  const snapshotSeq = state().snapshotSeq;
  candidate(agent, 'New evidence has superseded the old conclusion');
  calls[0].done.resolve({ text: findings });
  await tick();
  assert.equal(agent.steered.length, 0);
  assert.equal(state().lastLive.disposition, 'dropped');
  assert.equal(state().lastLive.snapshotSeq, snapshotSeq);
  assert.equal(calls.length, 1);
});

test('delivering and committing Reviewer advice never schedules another review or resets final cycles', async t => {
  const { agent, calls, stop, state } = fixture(t);
  startUser(agent);
  toolResult(agent);
  await tick();
  calls[0].done.resolve({ text: findings });
  await tick();
  agent.session.append('user/message', agent.steered[0], { surfaceOp: 'append' });
  agent.inbox.nextStep.length = 0;
  await tick();
  assert.equal(calls.length, 1);
  const gate = stop();
  await tick();
  calls[1].done.resolve({ text: findings });
  await gate;
  agent.session.append('user/message', agent.steered[1], { surfaceOp: 'append' });
  assert.equal(state().cycle, 1);
});

test('final stage immediately aborts live review, clears pending work, and rejects late live output', async t => {
  const { agent, calls, stop, state } = fixture(t);
  startUser(agent);
  toolResult(agent);
  await tick();
  toolResult(agent, 'pending');
  const gate = stop();
  assert.equal(calls[0].options.signal.aborted, true);
  await tick();
  assert.equal(calls.length, 2);
  toolResult(agent, 'correction tool during final stage');
  calls[1].done.resolve({ text: 'VERDICT: OK' });
  await tick();
  assert.equal(calls.length, 3); // Changed evidence retries while holding Final.
  calls[2].done.resolve({ text: 'VERDICT: OK' });
  await gate;
  calls[0].done.resolve({ text: findings });
  await tick();
  assert.equal(agent.steered.length, 0);
  assert.equal(calls.length, 3);
  assert.equal(state().pending, false);
  assert.equal(state().lastFinal.outcome, 'no_issue');
});

test('cycle 1 requests correction; cycle 2 directly publishes unresolved advice without waking a third response', async t => {
  const { agent, calls, stop, state } = fixture(t);
  startUser(agent);
  candidate(agent);
  const first = stop();
  await tick();
  calls[0].done.resolve({ text: findings });
  await first;
  assert.equal(agent.steered.length, 1);
  assert.equal(state().phase, 'awaiting-correction');
  agent.session.append('user/message', agent.inbox.nextStep.shift(), { surfaceOp: 'append' });
  candidate(agent, 'I rebut the reviewer; still 99.');
  const second = stop();
  await tick();
  assert.match(calls[1].options.messages.at(-1).content[0].text, /Final cycle 2 of 2/);
  assert.match(JSON.stringify(calls[1].options.messages), /I rebut/);
  calls[1].done.resolve({ text: findings });
  await second;
  assert.equal(agent.steered.length, 1);
  const terminal = agent.session.events.at(-1);
  assert.equal(terminal.type, 'user/message');
  assert.equal(terminal.surfaceOp, 'append');
  assert.match(terminal.data.content[1].text, /Unresolved reviewer disagreement/);
  assert.equal(agent.inbox.nextStep.length, 0);
  assert.equal(state().cycle, 2);
  assert.equal(state().lastDelivery, 'unresolved');
  await stop();
  assert.equal(calls.length, 2);
});

test('cycle 2 can approve a correction without publishing an unresolved bubble', async t => {
  const { agent, calls, stop, state } = fixture(t);
  startUser(agent);
  const first = stop();
  await tick();
  calls[0].done.resolve({ text: findings });
  await first;
  agent.inbox.nextStep.length = 0;
  candidate(agent, 'Corrected to 42 with evidence.');
  const second = stop();
  await tick();
  calls[1].done.resolve({ text: 'VERDICT: OK' });
  await second;
  assert.equal(state().lastFinal.outcome, 'no_issue');
  assert.equal(agent.session.events.filter(e => e.type === 'user/message').length, 1);
});

for (const [label, result, outcome] of [
  ['approval', { text: 'VERDICT: OK' }, 'no_issue'],
  ['empty output', { text: '' }, 'incomplete'],
  ['exhaustion', { chunks: [{ type: 'reasoning-delta', text: 'thinking' }, { type: 'finish', reason: { kind: 'max-tokens' } }] }, 'incomplete'],
  ['provider error', { throw: true }, 'incomplete'],
  ['malformed output', { text: 'maybe okay?' }, 'incomplete'],
]) test(`final ${label} releases the gate without an extra step or a retry`, async t => {
  const { agent, calls, stop, state } = fixture(t);
  startUser(agent);
  const gate = stop();
  await tick();
  calls[0].done.resolve(result);
  await gate;
  assert.equal(state().lastFinal.outcome, outcome);
  assert.equal(agent.steered.length, 0);
  await stop();
  assert.equal(calls.length, 1);
});

test('new human user/message resets the two-cycle cap cleanly for the next turn', async t => {
  const { agent, calls, stop, state } = fixture(t);
  startUser(agent);
  for (let cycle = 0; cycle < 2; cycle++) {
    const gate = stop();
    await tick();
    calls[cycle].done.resolve({ text: findings });
    await gate;
    agent.inbox.nextStep.length = 0;
  }
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  startUser(agent, 2);
  assert.equal(state().cycle, 0);
  const gate = stop();
  await tick();
  calls[2].done.resolve({ text: 'VERDICT: OK' });
  await gate;
  assert.equal(state().cycle, 1);
  assert.equal(calls.length, 3);
});

test('turn AbortSignal cancels a held final review immediately and releases turn-stopping', async t => {
  const { agent, calls, abort, stop, state } = fixture(t);
  startUser(agent);
  const gate = stop();
  await tick();
  abort.abort('user_cancelled');
  assert.equal(calls[0].options.signal.aborted, true);
  await gate;
  assert.equal(state().lastFinal.outcome, 'incomplete');
  assert.equal(agent.steered.length, 0);
});

for (const event of ['agent/error', 'turn/end', 'agent/disposed', 'session/disposed']) {
  test(`${event} immediately cancels live inference and prevents late delivery`, async t => {
    const { ctx, agent, calls, state } = fixture(t);
    startUser(agent);
    toolResult(agent);
    await tick();
    if (event === 'turn/end') agent.session.append(event, { turn: 1, reason: { kind: 'aborted' } });
    else if (event === 'session/disposed') ctx.emit(event, agent.session);
    else ctx.emit(event, { agent });
    assert.equal(calls[0].options.signal.aborted, true);
    calls[0].done.resolve({ text: findings });
    await tick();
    assert.equal(agent.steered.length, 0);
    if (event.endsWith('disposed')) assert.equal(state(), undefined);
    else assert.equal(state().lastFinal.outcome, 'incomplete');
  });
}

test('turn signal is bound before tools, so user cancellation immediately aborts live inference', async t => {
  const { ctx, agent, calls, abort } = fixture(t);
  await ctx.serial('agent/pre-step', { agent, signal: abort.signal }, async () => ({ kind: 'enter' }));
  startUser(agent);
  toolResult(agent);
  await tick();
  abort.abort('user_cancelled');
  assert.equal(calls[0].options.signal.aborted, true);
  await tick();
  assert.equal(agent.steered.length, 0);
});

test('volatile configuration changes cancel old-route output and preserve explicit disabled state', async t => {
  const { ctx, config, agent, calls, state, stop } = fixture(t);
  startUser(agent);
  toolResult(agent);
  await tick();
  config.enabled = false;
  ctx.emit('loader/volatile-update');
  assert.equal(calls[0].options.signal.aborted, true);
  await tick();
  await stop();
  assert.equal(state().lastFinal.outcome, 'disabled');
  assert.equal(calls.length, 1);
});

test('unconfigured final route is explicit and releases without inference', async t => {
  const { agent, stop, calls, state } = fixture(t);
  startUser(agent);
  agent.model.current = () => undefined;
  await stop();
  assert.equal(calls.length, 0);
  assert.equal(state().lastFinal.outcome, 'unconfigured');
});

test('sessions have independent live ownership, cap counters and state subscriptions', async t => {
  const { ctx, reviewer, agent, calls } = fixture(t);
  const other = ctx.agent('other-session');
  startUser(agent);
  startUser(other);
  toolResult(agent, 'first session');
  toolResult(other, 'second session');
  await tick();
  assert.equal(calls.length, 2);
  calls[0].done.resolve({ text: findings });
  calls[1].done.resolve({ text: 'VERDICT: OK' });
  await tick();
  assert.equal(agent.steered.length, 1);
  assert.equal(other.steered.length, 0);
  assert.equal(reviewer.getSessionState(other.id).lastLive.outcome, 'no_issue');
  ctx.emit('agent/disposed', { agent });
  assert.equal(reviewer.getSessionState(agent.id), undefined);
  assert.notEqual(reviewer.getSessionState(other.id), undefined);
});

test('plugin disposal removes listeners and aborts all owned reviews', async t => {
  const { reviewer, agent, calls, state } = fixture(t);
  startUser(agent);
  toolResult(agent);
  await tick();
  reviewer.dispose();
  assert.equal(calls[0].options.signal.aborted, true);
  assert.equal(state(), undefined);
  toolResult(agent, 'after disposal');
  await tick();
  assert.equal(calls.length, 1);
});

test('human next-step inbox insertion aborts live review before it is committed as a user message', async t => {
  const { agent, calls, state } = fixture(t);
  startUser(agent);
  toolResult(agent);
  await tick();
  agent.steer(human('Use the updated requirement.'));
  assert.equal(calls[0].options.signal.aborted, true);
  calls[0].done.resolve({ text: findings });
  await tick();
  assert.equal(agent.steered.length, 1); // only the human input
  assert.equal(state().lastLive.disposition, 'dropped');
});

for (const cycle of [1, 2]) test(`human next-step invalidates final cycle ${cycle} without spending it or delivering stale advice`, async t => {
  const { agent, calls, stop, state } = fixture(t);
  startUser(agent);
  if (cycle === 2) {
    const first = stop(); await tick();
    calls[0].done.resolve({ text: findings }); await first;
    agent.session.append('user/message', agent.inbox.nextStep.shift(), { surfaceOp: 'append' });
    candidate(agent, 'Correction');
  }
  const gate = stop(); await tick();
  const stale = calls.at(-1);
  agent.steer(human('New requirement while final review is running'));
  assert.equal(stale.options.signal.aborted, true);
  stale.done.resolve({ text: findings });
  await gate;
  assert.equal(state().cycle, cycle - 1);
  assert.equal(state().lastFinal.reason, 'superseded');
  assert.notEqual(state().lastDelivery, 'unresolved');
  const count = calls.length;
  await stop(); // queued human input must run before another final gate
  assert.equal(calls.length, count);
  agent.session.append('user/message', agent.inbox.nextStep.shift(), { surfaceOp: 'append' });
  candidate(agent, 'Updated candidate after human steer');
  const fresh = stop(); await tick();
  assert.match(calls.at(-1).options.messages.at(-1).content[0].text, new RegExp(`CYCLE: ${cycle}`));
  calls.at(-1).done.resolve({ text: 'VERDICT: OK' }); await fresh;
  assert.equal(state().cycle, cycle);
  assert.equal(state().lastFinal.outcome, 'no_issue');
  assert.equal(agent.session.events.filter(event => event.type === 'user/message' && /Unresolved/.test(JSON.stringify(event.data))).length, 0);
});

test('human steer queued just before delivery wins over an already resolved final result', async t => {
  const { agent, calls, stop, state } = fixture(t);
  startUser(agent);
  const gate = stop(); await tick();
  calls[0].done.resolve({ text: findings });
  agent.steer(human('Steer before the promise continuation delivers'));
  await gate;
  assert.equal(state().cycle, 0);
  assert.equal(agent.steered.length, 1);
});

test('next-turn follow-up does not invalidate this turn final review', async t => {
  const { agent, calls, stop, state } = fixture(t);
  startUser(agent);
  const gate = stop(); await tick();
  const message = human('Following turn');
  agent.inbox.nextTurn.push(message);
  agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] });
  assert.equal(calls[0].options.signal.aborted, false);
  calls[0].done.resolve({ text: findings }); await gate;
  assert.equal(state().cycle, 1);
  assert.equal(state().lastDelivery, 'correction');
});

test('root turn/start enables review for non-user origins and keeps the counter across correction steps', async t => {
  const { agent, calls, stop, state } = fixture(t);
  agent.session.append('turn/start', { turn: 1 });
  agent.session.append('user/message', { ...human('Goal round'), source: { kind: 'plugin', plugin: 'goal-round-driver' } }, { surfaceOp: 'append' });
  const first = stop(); await tick(); calls[0].done.resolve({ text: findings }); await first;
  agent.inbox.nextStep.length = 0;
  candidate(agent, 'Goal correction');
  const second = stop(); await tick(); calls[1].done.resolve({ text: 'VERDICT: OK' }); await second;
  assert.equal(state().cycle, 2);
  assert.equal(calls.length, 2);
});

test('subagent session.header excludes both existing and newly created children from every scheduler hook', async t => {
  const ctx = fakeContext();
  const existing = ctx.agent('existing-child', { origin: 'subagent' });
  const reviewer = createReviewer(ctx, () => ({ enabled: true }));
  t.after(() => reviewer.dispose());
  const created = ctx.agent('created-child', { origin: 'subagent' });
  for (const agent of [existing, created]) {
    startUser(agent); toolResult(agent);
    await ctx.serial('agent/pre-step', { agent, signal: new AbortController().signal }, () => {});
    await ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
    assert.equal(reviewer.getSessionState(agent.id), undefined);
  }
  await tick();
  assert.equal(ctx.llm.calls.length, 0);
});

for (const kind of ['live', 'final']) test(`volatile ${kind === 'live' ? 'final' : 'live'} path does not abort active ${kind} review`, async t => {
  const { ctx, agent, calls, stop } = fixture(t);
  startUser(agent);
  let gate;
  if (kind === 'live') toolResult(agent);
  else gate = stop();
  await tick();
  ctx.emit('loader/volatile-update', [[kind === 'live' ? 'final' : 'live']]);
  assert.equal(calls[0].options.signal.aborted, false);
  calls[0].done.resolve({ text: 'VERDICT: OK' });
  await gate; await tick();
  assert.equal(calls.length, 1);
});

for (const cycle of [1, 2]) test(`Final route edits rerun inside final cycle ${cycle} without releasing completion`, async t => {
  const { ctx, config, agent, calls, stop, state } = fixture(t);
  startUser(agent);
  if (cycle === 2) {
    const first = stop(); await tick(); calls[0].done.resolve({ text: findings }); await first;
    agent.inbox.nextStep.length = 0;
  }
  let released = false;
  const gate = stop().then(() => { released = true; }); await tick();
  const stale = calls.at(-1);
  config.final = { provider: 'new-final', model: 'new-model' };
  ctx.emit('loader/volatile-update', [['final']]);
  assert.equal(stale.options.signal.aborted, true);
  await tick();
  assert.equal(released, false);
  assert.equal(calls.at(-1).options.provider, 'new-final');
  assert.equal(state().cycle, cycle);
  calls.at(-1).done.resolve({ text: 'VERDICT: OK' }); await gate;
  stale.done.resolve({ text: findings }); await tick();
  assert.equal(state().lastFinal.outcome, 'no_issue');
});

test('volatile updates from another entry do not invalidate this plugin', async t => {
  const { ctx, agent, calls } = fixture(t);
  ctx.fiber = {};
  const on = ctx.on;
  // The fake emitter has no scopes; exercise Cordis receiver ownership directly.
  let handler;
  ctx.on = (name, fn) => { if (name === 'loader/volatile-update') handler = fn; return on(name, fn); };
  const isolated = createReviewer(ctx, () => ({ enabled: true }));
  t.after(() => isolated.dispose());
  startUser(agent); toolResult(agent); await tick();
  handler.call({ fiber: {} }, [['final'], ['live']]);
  assert.ok(calls.every(call => !call.options.signal.aborted));
  for (const call of calls) call.done.resolve({ text: 'VERDICT: OK' });
  await tick();
});

test('parallel assistant tool batch waits across event-loop turns for ALL results, including an empty last result', async t => {
  const { agent, calls } = fixture(t);
  startUser(agent);
  agent.session.append('assistant/message', { message: { role: 'assistant', content: ['a', 'b', 'c'].map(id => ({ type: 'tool-call', id, name: 'read', arguments: '{}' })) } }, { surfaceOp: 'append' });
  for (const id of ['a', 'b', 'c']) agent.session.append('tool/call', { callId: id });
  for (const [id, value] of [['b', 'evidence b'], ['a', 'evidence a'], ['c', '']]) {
    agent.session.append('tool/result', { message: { role: 'tool', source: { callId: id }, toolCallId: id, content: [text(value)] } }, { surfaceOp: 'append' });
    await tick();
    assert.equal(calls.length, id === 'c' ? 1 : 0);
  }
  assert.match(JSON.stringify(calls[0].options.messages), /evidence a/);
  assert.equal(calls[0].options.messages.filter(message => message.role === 'tool').length, 3);
  calls[0].done.resolve({ text: 'VERDICT: OK' }); await tick();
});

test('tool/call independently tracks pending IDs when the assistant event is unavailable', async t => {
  const { agent, calls } = fixture(t);
  startUser(agent);
  for (const callId of ['a', 'b']) agent.session.append('tool/call', { callId });
  for (const callId of ['a', 'b']) {
    agent.session.append('tool/result', { message: { role: 'tool', source: { callId }, content: [text('result')] } }, { surfaceOp: 'append' });
    await tick();
    assert.equal(calls.length, callId === 'b' ? 1 : 0);
  }
  calls[0].done.resolve({ text: 'VERDICT: OK' }); await tick();
});

test('turn reset clears live status and increments sequence fences without scanning session snapshots', async t => {
  const { agent, calls, state } = fixture(t);
  agent.session.snapshotEvents = () => { throw new Error('Quadratic snapshot scan'); };
  startUser(agent); toolResult(agent); await tick();
  calls[0].done.resolve({ text: 'malformed' }); await tick();
  assert.equal(state().lastLive.outcome, 'incomplete');
  const lastHumanSeq = state().lastHumanSeq;
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  startUser(agent, 2);
  assert.equal(state().lastLive, null);
  assert.ok(state().turnStartSeq > lastHumanSeq);
  assert.equal(state().lastHumanSeq, agent.session.events.at(-1).seq);
});

test('a new turn owns its Final gate before the aborted previous gate settles', async t => {
  const { ctx, agent, calls, stop, state } = fixture(t);
  startUser(agent);
  const previous = stop();
  await tick();
  const oldCall = calls[0];
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'aborted' } });
  startUser(agent, 2);
  const signal = new AbortController().signal;
  const stopNewTurn = () => ctx.serial('agent/turn-stopping', { agent, turn: 2, signal });
  const next = stopNewTurn();
  await previous;
  await tick();
  assert.equal(oldCall.options.signal.aborted, true);
  assert.equal(calls.length, 2);
  assert.equal(state().turn, 2);
  assert.equal(state().phase, 'final');
  assert.equal(state().lastFinal, null);
  const duplicate = stopNewTurn();
  await tick();
  assert.equal(calls.length, 2); // the old task's cleanup must not erase the new owner
  oldCall.done.resolve({ text: findings });
  calls[1].done.resolve({ text: 'VERDICT: OK' });
  await Promise.all([next, duplicate]);
  assert.equal(state().cycle, 1);
  assert.equal(state().lastFinal.outcome, 'no_issue');
  assert.equal(agent.steered.length, 0);
});

test('an aborted previous-turn Live result cannot repopulate the new turn status', async t => {
  const { agent, calls, state } = fixture(t);
  startUser(agent);
  toolResult(agent);
  await tick();
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  startUser(agent, 2);
  calls[0].done.resolve({ text: findings });
  await tick();
  assert.equal(state().lastLive, null);
  assert.equal(state().lastFinal, null);
  assert.equal(state().lastDelivery, null);
  assert.equal(state().phase, 'idle');
  assert.equal(state().liveInFlight, false);
  assert.equal(agent.steered.length, 0);
  toolResult(agent, 'New turn evidence');
  await tick();
  assert.equal(calls.length, 2);
  calls[1].done.resolve({ text: 'VERDICT: OK' });
  await tick();
  assert.equal(state().lastLive.outcome, 'no_issue');
});

test('historical surface replacements neither trigger Live nor create pending tool calls', async t => {
  const { agent, calls } = fixture(t);
  startUser(agent);
  const replacement = { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } };
  agent.session.append('assistant/message', { message: { role: 'assistant', content: [
    { type: 'tool-call', id: 'historical', name: 'read', arguments: '{}' },
  ] } }, replacement);
  agent.session.append('tool/result', { message: { role: 'tool', source: { callId: 'historical' }, content: [text('Pruned historical evidence')] } }, replacement);
  await tick();
  assert.equal(calls.length, 0);
  toolResult(agent, 'Fresh evidence');
  await tick();
  assert.equal(calls.length, 1);
  calls[0].done.resolve({ text: 'VERDICT: OK' });
  await tick();
});

test('a replacement cannot settle a pending tool batch or supply its only Live evidence', async t => {
  const { agent, calls } = fixture(t);
  startUser(agent);
  agent.session.append('tool/call', { callId: 'a' });
  const message = { role: 'tool', source: { callId: 'a' }, content: [text('Historical evidence')] };
  agent.session.append('tool/result', { message }, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } });
  await tick();
  assert.equal(calls.length, 0);
  agent.session.append('tool/result', { message: { ...message, content: [] } }, { surfaceOp: 'append' });
  await tick();
  assert.equal(calls.length, 0);
});

test('human steering during a Final route retry invalidates that same cycle', async t => {
  const { ctx, config, agent, calls, stop, state } = fixture(t);
  startUser(agent);
  const gate = stop();
  await tick();
  config.final = { provider: 'new-final', model: 'new-model' };
  ctx.emit('loader/volatile-update', [['final', 'model']]);
  await tick();
  assert.equal(calls.length, 2);
  agent.steer(human('Use the changed requirement'));
  await gate;
  assert.equal(calls[1].options.signal.aborted, true);
  assert.equal(state().cycle, 0);
  assert.equal(state().lastFinal.reason, 'superseded');
  for (const call of calls) call.done.resolve({ text: findings });
  await tick();
  assert.equal(agent.steered.length, 1);
  assert.equal(state().lastDelivery, null);
});

test('disabling during a Final retry releases its gate without another provider request', async t => {
  const { ctx, config, agent, calls, stop, state } = fixture(t);
  startUser(agent);
  const gate = stop();
  await tick();
  ctx.emit('loader/volatile-update', [['final']]);
  await tick();
  assert.equal(calls.length, 2);
  config.enabled = false;
  ctx.emit('loader/volatile-update', [['enabled']]);
  await gate;
  assert.ok(calls.every(call => call.options.signal.aborted));
  assert.equal(state().lastFinal.outcome, 'disabled');
  assert.equal(state().cycle, 1);
  assert.equal(calls.length, 2);
  for (const call of calls) call.done.resolve({ text: findings });
  await tick();
  assert.equal(agent.steered.length, 0);
});


test('Live wire snapshot remains a complete batch when metadata stalls across a new tool call', async t => {
  const { ctx, agent, calls, state } = fixture(t);
  startUser(agent);
  const metadata = Promise.withResolvers();
  ctx.llm.resolveModelInfo = () => metadata.promise;
  toolResult(agent, 'completed old evidence');
  await tick();
  const seq = state().snapshotSeq;
  agent.session.append('assistant/message', { message: { role: 'assistant', content: [
    { type: 'tool-call', id: 'later', name: 'read', arguments: '{}' },
  ] } }, { surfaceOp: 'append' });
  agent.session.append('tool/call', { callId: 'later' });
  metadata.resolve({});
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(state().snapshotSeq, seq);
  assert.doesNotMatch(JSON.stringify(calls[0].options.messages), /"id":"later"/);
  calls[0].done.resolve({ text: findings }); await tick();
  assert.equal(state().lastLive.disposition, 'dropped');
  assert.equal(calls.length, 1);
  agent.session.append('tool/result', { message: { role: 'tool', source: { callId: 'later' }, content: [text('new result')] } }, { surfaceOp: 'append' });
  await tick();
  assert.equal(calls.length, 2);
  assert.match(JSON.stringify(calls[1].options.messages), /new result/);
  calls[1].done.resolve({ text: 'VERDICT: OK' }); await tick();
});

for (const cycle of [1, 2]) test(`withdrawn steer retries Final cycle ${cycle} without releasing the stop gate`, async t => {
  const { agent, calls, stop, state } = fixture(t);
  startUser(agent); candidate(agent);
  if (cycle === 2) {
    const first = stop(); await tick(); calls[0].done.resolve({ text: findings }); await first;
    agent.inbox.nextStep.length = 0;
    candidate(agent, 'Correction');
  }
  let released = false;
  const gate = stop().then(() => { released = true; }); await tick();
  const stale = calls.at(-1);
  agent.steer(human('withdrawn requirement'));
  agent.inbox.nextStep.length = 0;
  agent.session.append('agent/inbox/spliced', { target: 'next-step', start: 0, deleteCount: 1, inserted: [] });
  toolResult(agent, 'evidence after withdrawn steer');
  await tick();
  assert.equal(stale.options.signal.aborted, true);
  assert.equal(released, false);
  assert.equal(calls.length, cycle + 1);
  assert.equal(state().cycle, cycle);
  assert.match(JSON.stringify(calls.at(-1).options.messages), new RegExp(`CYCLE: ${cycle}`));
  assert.ok(calls.every(call => /REVIEW_STAGE: final/.test(JSON.stringify(call.options.messages.at(-1)))));
  calls.at(-1).done.resolve({ text: 'VERDICT: OK' }); await gate;
  assert.equal(state().lastFinal.outcome, 'no_issue');
  assert.equal(state().cycle, cycle);
});

test('runtime-context invalidates evidence without reopening Live during correction', async t => {
  const { agent, calls, stop, state } = fixture(t);
  startUser(agent); candidate(agent);
  const first = stop(); await tick(); calls[0].done.resolve({ text: findings }); await first;
  agent.inbox.nextStep.length = 0;
  const humanSeq = state().lastHumanSeq;
  const context = { ...human('Clock reminder'), source: { kind: 'runtime-context' } };
  agent.session.append('agent/inbox/spliced', { target: 'next-step', inserted: [context] });
  agent.session.append('user/message', context, { surfaceOp: 'append' });
  toolResult(agent, 'correction evidence'); await tick();
  assert.equal(calls.length, 1);
  assert.equal(state().cycle, 1);
  assert.equal(state().lastHumanSeq, humanSeq);
  candidate(agent, 'Corrected final');
  const second = stop(); await tick();
  assert.match(JSON.stringify(calls[1].options.messages), /Clock reminder/);
  assert.match(JSON.stringify(calls[1].options.messages), /CYCLE: 2/);
  calls[1].done.resolve({ text: 'VERDICT: OK' }); await second;
});

for (const correction of [false, true]) test(`late attachment recovers an open ${correction ? 'correction' : 'initial'} turn`, async t => {
  const ctx = fakeContext();
  const agent = ctx.agent();
  startUser(agent, 7);
  candidate(agent);
  if (correction) {
    agent.steer(reviewerRelay('Final review · cycle 1 of 2:\nFix the evidence.'));
    agent.session.append('user/message', agent.inbox.nextStep[0], { surfaceOp: 'append' });
    agent.inbox.nextStep.length = 0;
    agent.session.append('user/message', { ...human('Clock'), source: { kind: 'runtime-context' } }, { surfaceOp: 'append' });
    candidate(agent, 'Correction answer');
  }
  let snapshots = 0;
  agent.session.snapshotEvents = () => { snapshots++; return [...agent.session.events]; };
  const reviewer = createReviewer(ctx, () => ({ enabled: true })); t.after(() => reviewer.dispose());
  assert.equal(snapshots, 1);
  const gate = ctx.serial('agent/turn-stopping', { agent, turn: 7, signal: new AbortController().signal });
  await tick();
  assert.equal(ctx.llm.calls.length, 1);
  const cycle = correction ? 2 : 1;
  assert.match(JSON.stringify(ctx.llm.calls[0].options.messages), new RegExp(`CYCLE: ${cycle}`));
  ctx.llm.calls[0].done.resolve({ text: findings }); await gate;
  assert.equal(reviewer.getSessionState(agent.id).cycle, cycle);
  assert.equal(reviewer.getSessionState(agent.id).lastDelivery, correction ? 'unresolved' : 'correction');
  assert.equal(snapshots, 1);
});

test('late attachment to a closed turn does not replay Final', async t => {
  const ctx = fakeContext(); const agent = ctx.agent();
  startUser(agent); candidate(agent);
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  const reviewer = createReviewer(ctx, () => ({ enabled: true })); t.after(() => reviewer.dispose());
  await ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
  assert.equal(ctx.llm.calls.length, 0);
});
