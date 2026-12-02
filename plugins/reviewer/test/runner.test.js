// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { runReview } from '../src/runner.js';
import { parseVerdict, reviewPrompt } from '../src/prompts.js';
import { text, human, findings, modelInfo } from './helpers.js';

for (const [label, output, outcome] of [
  ['explicit OK', 'VERDICT: OK', 'no_issue'],
  ['surrounding whitespace', '\n VERDICT: OK \n', 'no_issue'],
  ['supported findings', findings, 'findings'],
  ['CRLF findings', findings.replace('\n', '\r\n'), 'findings'],
  ['empty output', '', 'incomplete'],
  ['whitespace output', ' \n', 'incomplete'],
  ['unstructured approval', 'Looks fine.', 'incomplete'],
  ['missing findings', 'VERDICT: FINDINGS\n', 'incomplete'],
  ['conflicting verdicts', 'VERDICT: FINDINGS\nVERDICT: OK', 'incomplete'],
  ['fenced output', '```\nVERDICT: OK\n```', 'incomplete'],
  ['trailing approval commentary', 'VERDICT: OK\nBut maybe a bug.', 'incomplete'],
]) test(`parser: ${label}`, () => assert.equal(parseVerdict(output).outcome, outcome));

for (const body of [
  'The code quotes "VERDICT: OK" before checking the result.',
  'The `VERDICT: OK` string is accepted too early.',
  'VERDICT: OK is a quoted example in this sentence, not an approval.',
  'Example:\n```js\nVERDICT: OK\n```\nThe implementation accepts an invalid answer.',
  'Example:\n~~~~\nVERDICT: OK\n~~~\nVERDICT: FINDINGS\n~~~~\nThe parser must respect fence length.',
  '> VERDICT: OK\nThe quoted prior approval was unsupported.',
]) test(`parser accepts findings with quoted verdict evidence: ${JSON.stringify(body)}`, () => {
  assert.deepEqual(parseVerdict(`VERDICT: FINDINGS\n${body}`), { outcome: 'findings', text: body });
});

for (const line of ['VERDICT: OK', '  VERDICT: FINDINGS  ']) test(`parser rejects a standalone conflicting verdict outside code: ${line}`, () => {
  assert.equal(parseVerdict(`VERDICT: FINDINGS\nEvidence.\n\`\`\`\nVERDICT: OK\n\`\`\`\n${line}`).outcome, 'incomplete');
});

test('review prompt accurately qualifies adapter omission of developer messages without toolHistory', () => {
  assert.match(reviewPrompt('live'), /adapter may omit developer-role messages/);
  assert.match(reviewPrompt('final', 1), /no toolHistory/);
  assert.doesNotMatch(reviewPrompt('live'), /exact shared conversation/);
});

function fixture(chunks = [{ type: 'text-delta', index: 0, text: 'VERDICT: OK' }, { type: 'finish', reason: { kind: 'stop' } }]) {
  const evidence = [human('Actual original task'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call', name: 'read', arguments: '{"path":"x"}' }] },
    { role: 'tool', content: [text('Actual tool result: 42')] }];
  const options = [];
  const llm = {
    async resolveModelInfo() { return modelInfo; },
    async *stream(request) { options.push(request); yield* chunks; },
  };
  const input = { llm, agent: { model: { current: () => ({ provider: 'p', model: 'm', reasoningEffort: 'max' }) },
    session: { deriveMessages: () => evidence } }, config: { enabled: true }, kind: 'final', cycle: 1,
    signal: new AbortController().signal };
  return { input, options, evidence };
}

test('runner preserves the whole derived conversation and sends zero tools without toolHistory or plugin caps', async () => {
  const { input, options, evidence } = fixture();
  assert.equal((await runReview(input)).outcome, 'no_issue');
  assert.deepEqual(options[0].messages.slice(0, -1), evidence);
  assert.equal(options[0].messages[1], evidence[1]);
  assert.equal(options[0].messages[2], evidence[2]);
  assert.deepEqual(options[0].tools, []);
  assert.equal(Object.hasOwn(options[0], 'toolHistory'), false);
  assert.equal(Object.hasOwn(options[0], 'maxTokens'), false);
  assert.equal(options[0].reasoningEffort, 'max');
  const prompt = options[0].messages.at(-1).content[0].text;
  assert.match(prompt, /strictly read-only/);
  assert.match(prompt, /cannot edit files, run commands, execute tests/);
  assert.match(prompt, /Do not invent problems/);
  assert.match(prompt, /candidate final answer/);
  assert.match(reviewPrompt('final', 2), /fix or rebuttal/);
});

for (const [label, chunks, reason] of [
  ['empty stop', [{ type: 'finish', reason: { kind: 'stop' } }], 'empty_output'],
  ['thinking-only exhaustion', [{ type: 'reasoning-delta', text: 'Still thinking' }, { type: 'finish', reason: { kind: 'max-tokens' } }], 'output_exhausted'],
  ['truncated OK', [{ type: 'text-delta', index: 0, text: 'VERDICT: OK' }, { type: 'finish', reason: { kind: 'max-tokens' } }], 'output_exhausted'],
  ['missing finish', [{ type: 'text-delta', index: 0, text: 'VERDICT: OK' }], 'missing_finish'],
  ['normalized error', [{ type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_ERROR' } } }], 'error'],
  ['normalized abort', [{ type: 'finish', reason: { kind: 'aborted' } }], 'aborted'],
  ['tool delta', [{ type: 'tool-call-delta', index: 0, name: 'bash' }, { type: 'finish', reason: { kind: 'stop' } }], 'unexpected_tool_call'],
  ['tool start', [{ type: 'block-start', index: 0, blockType: 'tool-call' }, { type: 'finish', reason: { kind: 'stop' } }], 'unexpected_tool_call'],
  ['tool block', [{ type: 'block-end', index: 0, block: { type: 'tool-call', name: 'write' } }, { type: 'finish', reason: { kind: 'stop' } }], 'unexpected_tool_call'],
  ['tool finish', [{ type: 'finish', reason: { kind: 'tool-calls' } }], 'unexpected_tool_call'],
]) test(`runner incomplete: ${label}`, async () => {
  const { input } = fixture(chunks);
  const result = await runReview(input);
  assert.equal(result.outcome, 'incomplete');
  assert.equal(result.reason, reason);
});

test('normalized provider failures retain their machine-readable code', async () => {
  const { input } = fixture([{ type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_TOOL_BATCH' } } }]);
  assert.deepEqual(await runReview(input), { outcome: 'incomplete', reason: 'error', errorCode: 'INVALID_TOOL_BATCH', notes: [],
    route: { provider: 'p', model: 'm', reasoningEffort: 'max' } });
});

test('usable findings survive exhaustion with an explicit incomplete-coverage note', async () => {
  const { input } = fixture([{ type: 'text-delta', index: 0, text: findings }, { type: 'finish', reason: { kind: 'max-tokens' } }]);
  const result = await runReview(input);
  assert.equal(result.outcome, 'findings');
  assert.match(result.notes[0], /without claiming a complete review/);
});

test('complete text blocks are accepted without duplicating deltas', async () => {
  const { input } = fixture([
    { type: 'text-delta', index: 0, text: 'VERDICT: ' },
    { type: 'block-end', index: 0, block: text('VERDICT: OK') },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  assert.equal((await runReview(input)).outcome, 'no_issue');
});

test('interleaved text blocks are assembled in stream block order', async () => {
  const { input } = fixture([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: 'Tool evidence is 42, not the claimed 99.' },
    { type: 'text-delta', index: 0, text: 'VERDICT: FINDINGS' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  const result = await runReview(input);
  assert.equal(result.outcome, 'findings');
  assert.equal(result.text, 'Tool evidence is 42, not the claimed 99.');
});

test('provider and preparation exceptions are incomplete', async () => {
  for (const method of ['resolveModelInfo', 'stream']) {
    const { input } = fixture();
    input.llm[method] = () => { throw Object.assign(new Error('HTTP 500'), { code: 'HTTP_ERROR' }); };
    const result = await runReview(input);
    assert.equal(result.outcome, 'incomplete');
    assert.equal(result.reason, 'provider_error');
  }
});

test('disabled and unconfigured are explicit and make no stream calls', async () => {
  const { input, options } = fixture();
  input.config.enabled = false;
  assert.equal((await runReview(input)).outcome, 'disabled');
  input.config.enabled = true;
  input.agent.model.current = () => undefined;
  assert.equal((await runReview(input)).outcome, 'unconfigured');
  assert.equal(options.length, 0);
});

test('effort-only override is applied to the inherited route', async () => {
  const { input, options } = fixture();
  input.config.final = { reasoningEffort: 'low' };
  await runReview(input);
  assert.deepEqual({ ...options[0], messages: undefined, tools: undefined, signal: undefined },
    { provider: 'p', model: 'm', reasoningEffort: 'low', messages: undefined, tools: undefined, signal: undefined });
});

test('unsupported effort falls back to the adapter default with a clear status note', async () => {
  const { input, options } = fixture();
  input.config.final = { reasoningEffort: 'ultra' };
  const result = await runReview(input);
  assert.equal(result.outcome, 'no_issue');
  assert.match(result.notes[0], /"ultra" is unsupported by p\/m/);
  assert.equal(Object.hasOwn(options[0], 'reasoningEffort'), false);
});

test('a model with no reasoning controls falls back without imposing effort', async () => {
  const { input, options } = fixture();
  input.llm.resolveModelInfo = async () => ({});
  const result = await runReview(input);
  assert.equal(result.outcome, 'no_issue');
  assert.equal(result.notes.length, 1);
  assert.equal(Object.hasOwn(options[0], 'reasoningEffort'), false);
});

for (const phase of ['before', 'metadata', 'stream']) test(`abort is incomplete and cannot hang: ${phase}`, async () => {
  const { input, options } = fixture();
  const abort = new AbortController();
  const entered = Promise.withResolvers();
  input.signal = abort.signal;
  if (phase === 'before') abort.abort();
  if (phase === 'metadata') input.llm.resolveModelInfo = () => { entered.resolve(); return new Promise(() => {}); };
  if (phase === 'stream') input.llm.stream = () => ({ [Symbol.asyncIterator]: () => ({
    next() { entered.resolve(); return new Promise(() => {}); },
    return() { return new Promise(() => {}); },
  }) });
  const result = runReview(input);
  if (phase !== 'before') { await entered.promise; abort.abort(); }
  assert.equal((await result).outcome, 'incomplete');
  assert.equal((await result).reason, 'aborted');
  assert.equal(options.length, 0);
});


for (const span of ['```foo```', '```foo`bar', '````inline````']) test(`inline backticks do not hide a contradictory verdict: ${span}`, () => {
  assert.deepEqual(parseVerdict(`VERDICT: FINDINGS\n${span}\nVERDICT: OK`), { outcome: 'incomplete', reason: 'malformed_output' });
});
