// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReviewer } from '../src/scheduler.js';
import { reviewerRelay } from '../src/delivery.js';
import { fakeContext, startUser, toolResult, candidate, findings, tick } from './helpers.js';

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
  await gate;
  calls[0].done.resolve({ text: findings });
  await tick();
  assert.equal(agent.steered.length, 0);
  assert.equal(calls.length, 2);
  assert.equal(state().pending, false);
  assert.equal(state().lastFinal.outcome, 'incomplete');
  assert.equal(state().lastFinal.reason, 'superseded');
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
