// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { runCase } from './fixtures/harness.js';
import { expectedVersions } from './fixtures/profile.js';

function assertHost(result) {
  assert.deepEqual(result.versions, expectedVersions);
  assert.deepEqual(result.profileBundles, ['@deepseek-ai/dsh-base', '@deepseek-harness-tui/dsh-tui', '@devneya/dsh-reviewer']);
  assert.deepEqual(result.errors, []);
  assert.equal(result.status, 'idle');
  assert.deepEqual(result.pending, { nextStep: [], nextTurn: [] });
  assert.equal(result.stateAfterDispose, null);
}

test('real profile loads the bundle; clean approval uses one final call and no correction step', async t => {
  const run = await runCase(t, 'approve');
  assertHost(run.live);
  assert.equal(run.live.state.lastFinal.outcome, 'no_issue');
  assert.equal(run.stats().finalCalls, 1);
  assert.equal(run.stats().mainCalls, 2);
  assert.equal(run.live.rows.length, 0);
  assert.equal(run.live.settings.applies, 'live');
  assert.equal(run.live.settings.value.enabled, true);
});

test('read-only wire requests have zero tools while main has its tool; full shared evidence survives', async t => {
  const run = await runCase(t, 'approve');
  const reviewer = run.records.filter(record => record.kind !== 'main');
  assert.ok(reviewer.length >= 1);
  for (const record of reviewer) {
    assert.equal((record.body.tools ?? []).length, 0);
    const messages = JSON.stringify(record.body.messages);
    assert.match(messages, /USER_TASK: read the actual evidence/);
    assert.match(messages, /review_fixture_read/);
    assert.match(messages, /TOOL_EVIDENCE:shared:42/);
    assert.ok(record.body.messages.some(message => message.role === 'assistant' && message.tool_calls?.length));
    assert.ok(record.body.messages.some(message => message.role === 'tool'));
  }
  for (const record of run.records.filter(record => record.kind === 'main')) {
    assert.deepEqual(record.body.tools.map(tool => tool.function.name), ['review_fixture_read']);
  }
});

test('real two-cycle gate asks for a fix/rebuttal, appends unresolved disagreement, and makes zero third main response', async t => {
  const run = await runCase(t, 'unresolved');
  assertHost(run.live);
  assert.equal(run.stats().finalCalls, 2);
  assert.equal(run.stats().mainCalls, 3); // one tool step, exactly two text responses
  const responses = run.live.messages.filter(message => message.role === 'assistant'
    && message.content.some(block => block.type === 'text' && block.text.startsWith('MAIN_')));
  assert.equal(responses.length, 2);
  assert.equal(run.live.state.cycle, 2);
  assert.equal(run.live.state.lastFinal.outcome, 'findings');
  assert.equal(run.live.state.lastDelivery, 'unresolved');
  assert.equal(run.live.rows.length, 2);
  assert.ok(run.live.rows.every(row => row.sender === 'Reviewer'));
  assert.match(run.live.rows[0].text, /cycle 1 of 2/);
  assert.match(run.live.rows[1].text, /Unresolved reviewer disagreement/);
  const terminal = run.live.events.findLast(event => event.type === 'user/message');
  assert.equal(terminal.surfaceOp, 'append');
  assert.equal(terminal.data.source.senderSessionId, 'devneya-reviewer');
  const recheck = run.records.find(record => record.kind === 'final' && record.cycle === 2);
  assert.match(JSON.stringify(recheck.body.messages), /MAIN_FIX_OR_REBUTTAL/);
  assert.match(JSON.stringify(recheck.body.messages), /Final cycle 2 of 2/);
});

test('real cycle 2 accepts a resolved concern without an unresolved bubble', async t => {
  const run = await runCase(t, 'resolved');
  assertHost(run.live);
  assert.equal(run.stats().finalCalls, 2);
  assert.equal(run.stats().mainCalls, 3);
  assert.equal(run.live.state.lastFinal.outcome, 'no_issue');
  assert.equal(run.live.rows.length, 1);
});

for (const mode of ['empty', 'exhaustion', 'error', 'malformed', 'unexpected-tool', 'cancel-final']) {
  test(`real ${mode} review is incomplete and releases completion without hanging`, async t => {
    const run = await runCase(t, mode);
    assertHost(run.live);
    assert.equal(run.live.state.lastFinal.outcome, 'incomplete');
    assert.equal(run.stats().finalCalls, 1);
    assert.equal(run.stats().mainCalls, 2);
    assert.equal(run.live.rows.length, 0);
    assert.equal(run.live.events.filter(event => event.type === 'tool/result').length, 1);
    if (mode === 'cancel-final') assert.equal(run.live.events.at(-1).data.reason.kind, 'aborted');
  });
}

test('single-model default inherits both working route and effort on real wire requests', async t => {
  const run = await runCase(t, 'approve');
  for (const record of run.records) {
    assert.equal(record.provider, 'fixture-working');
    assert.equal(record.body.model, 'review-main');
    assert.equal(record.body.reasoning_effort, 'high'); // configured max -> provider high
  }
});

test('live/final role routes and effort-only overrides persist through real Settings without remounting', async t => {
  const settings = { live: { provider: 'fixture-live', model: 'review-live', reasoningEffort: 'low' },
    final: { provider: 'fixture-final', model: 'review-final', reasoningEffort: 'max' } };
  const run = await runCase(t, 'approve', { settings });
  assert.equal(run.live.retainedService, true);
  assert.deepEqual(run.live.settings.value.live, settings.live);
  assert.deepEqual(run.live.settings.value.final, settings.final);
  assert.match(run.live.profilePatch, /fixture-final/);
  const live = run.records.filter(record => record.kind === 'live');
  assert.ok(live.length > 0);
  assert.ok(live.every(record => record.provider === 'fixture-live' && record.body.model === 'review-live' && record.body.reasoning_effort === 'low'));
  const final = run.records.filter(record => record.kind === 'final');
  assert.ok(final.every(record => record.provider === 'fixture-final' && record.body.model === 'review-final' && record.body.reasoning_effort === 'high'));
  const before = run.records.length;
  const cold = await run.cold();
  assertHost(cold);
  assert.equal(run.records.length, before);
  assert.deepEqual(cold.settings.value, run.live.settings.value);
});

test('effort-only role override inherits provider/model and maps effort on the real adapter', async t => {
  const run = await runCase(t, 'approve', { config: { enabled: true,
    live: { reasoningEffort: 'low' }, final: { reasoningEffort: 'low' } } });
  for (const record of run.records.filter(record => record.kind !== 'main')) {
    assert.equal(record.provider, 'fixture-working');
    assert.equal(record.body.model, 'review-main');
    assert.equal(record.body.reasoning_effort, 'low');
  }
});

test('unsupported effort gracefully falls back with an honest state note on the real adapter', async t => {
  const run = await runCase(t, 'approve', { config: { enabled: true, final: { reasoningEffort: 'not-offered' } } });
  assert.equal(run.live.state.lastFinal.outcome, 'no_issue');
  assert.match(run.live.state.lastFinal.notes[0], /not-offered.*unsupported/);
  const final = run.records.find(record => record.kind === 'final');
  assert.equal(final.body.reasoning_effort, undefined);
});

test('disabled reviewer makes zero auxiliary inference calls and records disabled', async t => {
  const run = await runCase(t, 'approve', { config: { enabled: false } });
  assertHost(run.live);
  assert.equal(run.stats().liveCalls, 0);
  assert.equal(run.stats().finalCalls, 0);
  assert.equal(run.live.state.lastFinal.outcome, 'disabled');
});

test('cold V4 disk resume and actual TeamMessageBubble preserve every final relay without inference', async t => {
  const run = await runCase(t, 'unresolved');
  assert.ok(run.live.sessionFiles.some(path => path.endsWith('session.v4.jsonl.zstd')));
  const count = run.records.length;
  const cold = await run.cold();
  assertHost(cold);
  assert.equal(run.records.length, count);
  assert.deepEqual(run.live.rows, run.live.replayRows);
  assert.deepEqual(cold.rows, run.live.rows);
  assert.equal(run.live.rendered.errors, '');
  assert.equal(cold.rendered.errors, '');
  assert.match(cold.rendered.text, /Reviewer/);
  assert.match(cold.rendered.text, /Unresolved reviewer disagreement/);
  assert.equal(cold.rendered.text, run.live.rendered.text);
});

test('real separate completed tool batches coalesce, stale findings drop, and live advice does not self-trigger', async t => {
  const run = await runCase(t, 'coalesce');
  assertHost(run.live);
  assert.equal(run.stats().liveCalls, 2);
  assert.equal(run.stats().maxActiveLive, 1);
  assert.equal(run.stats().finalCalls, 1);
  assert.equal(run.live.state.droppedLive, 1);
  assert.equal(run.live.rows.length, 1);
  assert.match(run.live.rows[0].text, /Live review:/);
  assert.ok(run.states.some(state => state?.liveInFlight && state.pending));
  const count = run.records.length;
  const cold = await run.cold();
  assertHost(cold);
  assert.equal(run.records.length, count);
  assert.deepEqual(cold.rows, run.live.rows);
  assert.equal(cold.rendered.text, run.live.rendered.text);
});

test('strict provider accepts live review only after every parallel tool result has settled', async t => {
  const run = await runCase(t, 'parallel');
  assertHost(run.live);
  assert.equal(run.stats().partialBatchLiveCalls, 0);
  assert.equal(run.stats().liveCalls, 1);
  assert.ok(run.records.every(record => !record.invalidBatch));
  const live = run.records.find(record => record.kind === 'live');
  assert.equal(live.body.messages.filter(message => message.role === 'tool').length, 2);
  assert.match(JSON.stringify(live.body.messages), /TOOL_EVIDENCE:newer:42/);
});

for (const cycle of [1, 2]) test(`real human next-step steer supersedes final cycle ${cycle} and reruns the same cycle after the main response`, async t => {
  const run = await runCase(t, `steer-final-${cycle}`);
  assertHost(run.live);
  const finals = run.records.filter(record => record.kind === 'final');
  assert.deepEqual(finals.map(record => record.cycle), cycle === 1 ? [1, 1] : [1, 2, 2]);
  assert.match(JSON.stringify(finals.at(-1).body.messages), /HUMAN_STEER/);
  assert.ok(run.stats().aborts >= 1);
  if (cycle === 1) assert.equal(run.live.rows.length, 0);
  else {
    assert.equal(run.live.rows.length, 2);
    assert.match(run.live.rows.at(-1).text, /VALID_AFTER_HUMAN/);
  }
});

test('real next-turn follow-up waits for the following turn and does not invalidate current final review', async t => {
  const run = await runCase(t, 'next-turn-final');
  assertHost(run.live);
  assert.equal(run.live.events.filter(event => event.type === 'turn/start').length, 2);
  assert.deepEqual(run.records.filter(record => record.kind === 'final').map(record => record.cycle), [1, 1]);
  assert.equal(run.live.rows.length, 0);
});

test('real root goal-origin turn is reviewed through both correction cycles', async t => {
  const run = await runCase(t, 'unresolved', { goal: true });
  assertHost(run.live);
  assert.equal(run.stats().finalCalls, 2);
  assert.equal(run.live.state.cycle, 2);
  assert.equal(run.live.messages.find(message => message.source?.kind === 'goal').source.goalId, 'fixture-goal');
});

test('real subagent header excludes child inference from reviewer attachment and final gates', async t => {
  const run = await runCase(t, 'approve', { origin: 'subagent' });
  assertHost(run.live);
  assert.equal(run.live.state, undefined);
  assert.equal(run.stats().liveCalls, 0);
  assert.equal(run.stats().finalCalls, 0);
  assert.equal(run.stats().mainCalls, 2);
});

for (const mode of ['edit-live-final', 'edit-final-final', 'edit-final-live']) test(`real Settings path-scoped update: ${mode}`, async t => {
  const run = await runCase(t, mode);
  assertHost(run.live);
  const finals = run.records.filter(record => record.kind === 'final');
  assert.equal(run.live.state.lastFinal.outcome, 'no_issue');
  if (mode === 'edit-final-final') {
    assert.deepEqual(finals.map(record => record.cycle), [1, 1]);
    assert.equal(finals.at(-1).provider, 'fixture-final');
    assert.equal(finals.at(-1).body.model, 'review-final');
  } else {
    assert.equal(finals.length, 1);
    assert.equal(run.stats().liveCalls, 1);
    if (mode === 'edit-final-live') assert.equal(finals[0].provider, 'fixture-final');
  }
});

test('real adapter preserves findings quoting standalone verdict examples inside fences and in prose', async t => {
  const run = await runCase(t, 'quoted-verdict');
  assertHost(run.live);
  assert.equal(run.live.state.lastFinal.outcome, 'findings');
  assert.equal(run.live.rows.length, 2);
  assert.match(run.live.rows.at(-1).text, /VERDICT: OK/);
});

test('real normalized provider error preserves the adapter failure code in reviewer state', async t => {
  const run = await runCase(t, 'error');
  assertHost(run.live);
  assert.equal(run.live.state.lastFinal.outcome, 'incomplete');
  assert.equal(typeof run.live.state.lastFinal.errorCode, 'string');
  assert.ok(run.live.state.lastFinal.errorCode.length > 0);
});

test('user cancellation during a live stream aborts it and produces no late relay', async t => {
  const run = await runCase(t, 'cancel-live');
  assertHost(run.live);
  assert.equal(run.stats().finalCalls, 0);
  assert.equal(run.live.rows.length, 0);
  assert.equal(run.live.state.lastFinal.outcome, 'incomplete');
  assert.equal(run.live.events.at(-1).data.reason.kind, 'aborted');
});

test('real turn-stopping cancels a held live request and completes the final review independently', async t => {
  const run = await runCase(t, 'final-cancels-live');
  assertHost(run.live);
  assert.equal(run.stats().liveCalls, 1);
  assert.equal(run.stats().finalCalls, 1);
  assert.equal(run.stats().aborts, 1);
  assert.equal(run.live.state.lastLive.outcome, 'incomplete');
  assert.equal(run.live.state.lastLive.disposition, 'dropped');
  assert.equal(run.live.state.lastFinal.outcome, 'no_issue');
  assert.equal(run.live.rows.length, 0);
});

test('real agent-handle disposal aborts live inference and removes reviewer state', async t => {
  const run = await runCase(t, 'dispose-live');
  assertHost(run.live);
  assert.equal(run.stats().liveCalls, 1);
  assert.equal(run.stats().finalCalls, 0);
  assert.equal(run.stats().aborts, 1);
  assert.equal(run.live.rows.length, 0);
  assert.ok(run.live.states.some(state => state?.phase === 'disposed'));
});

test('the real final-cycle cap resets on each new committed human turn', async t => {
  const run = await runCase(t, 'unresolved', { turns: 2 });
  assertHost(run.live);
  assert.equal(run.stats().finalCalls, 4);
  assert.equal(run.stats().mainCalls, 5); // one tool step plus two text responses per human turn
  assert.equal(run.live.state.turn, 2);
  assert.equal(run.live.state.cycle, 2);
  assert.equal(run.live.rows.length, 4);
  assert.equal(run.live.events.filter(event => event.type === 'turn/start').length, 2);
  assert.deepEqual(run.records.filter(record => record.kind === 'final').map(record => record.cycle), [1, 2, 1, 2]);
});

test('reviewer inherits a changed working model through the supported agent.model.select API', async t => {
  const run = await runCase(t, 'approve', { selection: { provider: 'fixture-working', model: 'review-plain' } });
  assertHost(run.live);
  for (const record of run.records) {
    assert.equal(record.provider, 'fixture-working');
    assert.equal(record.body.model, 'review-plain');
    assert.equal(record.body.reasoning_effort, undefined);
  }
});


test('real wire remains batch-complete across slow Live model metadata and a new assistant tool call', { timeout: 15000 }, async t => {
  const run = await runCase(t, 'metadata-batch-race', { config: { enabled: true,
    live: { provider: 'fixture-live', model: 'review-live' } } });
  assertHost(run.live);
  const live = run.records.filter(record => record.kind === 'live');
  assert.ok(live.length >= 1);
  assert.equal(live[0].invalidBatch, false);
  assert.match(JSON.stringify(live[0].body.messages), /TOOL_EVIDENCE:shared:42/);
  assert.doesNotMatch(JSON.stringify(live[0].body.messages), /"label":"newer"/);
  for (const record of run.records) assert.equal(record.invalidBatch, false);
  assert.equal(run.live.events.filter(event => event.type === 'tool/result').length, 2);
});
