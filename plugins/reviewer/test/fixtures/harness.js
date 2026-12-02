// SPDX-License-Identifier: Apache-2.0
import http from 'node:http';
import { fork } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const workerPath = fileURLToPath(new URL('./worker.js', import.meta.url));
const finding = 'VERDICT: FINDINGS\nTOOL_EVIDENCE:shared:42 does not support the working agent\'s claimed answer of 99.';

function respond(record, reply = {}) {
  const res = record.res;
  if (res.destroyed || res.writableEnded) return;
  if (reply.error) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Fixture HTTP 500', type: 'server_error' } }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
    id: `chatcmpl-fixture-${record.index}`, object: 'chat.completion.chunk', created: 0,
    model: record.body.model, choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`);
  emit({ role: 'assistant' });
  if (reply.thinking) emit({ reasoning_content: reply.thinking });
  if (reply.text) emit({ content: reply.text });
  if (reply.tools) {
    emit({ tool_calls: reply.tools.map((args, index) => ({ index, id: `fixture-call-${record.index}-${index}`,
      type: 'function', function: { name: 'review_fixture_read', arguments: JSON.stringify(args) } })) });
  }
  emit({}, reply.finish ?? (reply.tools ? 'tool_calls' : 'stop'));
  res.end('data: [DONE]\n\n');
}

/** Local SSE provider plus a real host in an isolated child process. */
export async function runCase(t, mode, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-reviewer-test-'));
  await mkdir(join(root, 'home'));
  const records = [];
  const states = [];
  let child;
  let mainCalls = 0;
  let liveCalls = 0;
  let finalCalls = 0;
  let activeLive = 0;
  let maxActiveLive = 0;
  let delayedMain;
  let delayedLive;
  let heldFinal;
  let steeredFinal = false;
  let changedConfig = false;
  let completedTools = 0;
  let partialBatchLiveCalls;
  let aborts = 0;
  let failed;
  const server = http.createServer(async (req, res) => {
    try {
      const buffers = [];
      for await (const buffer of req) buffers.push(buffer);
      const body = JSON.parse(Buffer.concat(buffers).toString());
      const marker = /REVIEW_STAGE: (live|final)(?:; CYCLE: (\d))?/.exec(JSON.stringify(body.messages.at(-1)));
      const kind = marker?.[1] ?? 'main';
      const record = { index: records.length, kind, cycle: marker?.[2] ? Number(marker[2]) : null,
        provider: req.headers['x-reviewer-fixture-route'], body, res };
      records.push(record);
      // Strict providers require a result for every assistant tool call before
      // accepting the next request, even when several tools execute in parallel.
      const pendingTools = new Set();
      for (const message of body.messages) {
        for (const call of message.tool_calls ?? []) pendingTools.add(call.id);
        if (message.role === 'tool') pendingTools.delete(message.tool_call_id);
      }
      record.invalidBatch = pendingTools.size > 0;
      if (kind !== 'main' && record.invalidBatch) {
        if (mode === 'metadata-batch-race') child.send({ type: 'release-tool' });
        respond(record, { error: true }); return;
      }
      if (kind === 'live') {
        liveCalls++;
        activeLive++;
        maxActiveLive = Math.max(maxActiveLive, activeLive);
        let closed = false;
        const close = () => { if (!closed) { activeLive--; closed = true; } };
        res.on('finish', close);
        res.on('close', () => { if (!res.writableEnded) aborts++; close(); });
        if (mode === 'metadata-batch-race' && liveCalls === 1) {
          respond(record, { text: 'VERDICT: OK' }); child.send({ type: 'release-tool' });
        } else if (mode === 'coalesce' && liveCalls === 1) {
          delayedLive = record;
          child.send({ type: 'release-tool' });
        } else if (mode === 'edit-final-live' && !changedConfig) {
          delayedLive = record;
          changedConfig = true;
          child.send({ type: 'settings', values: { final: { provider: 'fixture-final', model: 'review-final' } } });
        } else if (mode === 'coalesce' && liveCalls === 2) respond(record, { text: finding });
        else if (mode === 'live' && liveCalls === 1) respond(record, { text: finding });
        else if (['cancel-live', 'final-cancels-live', 'dispose-live'].includes(mode)) {
          // Leave the stream open until the user cancels or final review starts.
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.flushHeaders();
          releaseLifecycleBoundary();
        } else respond(record, { text: 'VERDICT: OK' });
      } else if (kind === 'final') {
        finalCalls++;
        const steerCycle = mode === 'steer-final-1' ? 1 : mode === 'steer-final-2' ? 2 : undefined;
        if (steerCycle === record.cycle && !steeredFinal) {
          steeredFinal = true;
          res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders();
          res.on('close', () => { if (!res.writableEnded) aborts++; });
          child.send({ type: 'human-steer' });
        } else if (['edit-live-final', 'edit-final-final', 'next-turn-final'].includes(mode) && !changedConfig) {
          changedConfig = true;
          heldFinal = record;
          if (mode === 'next-turn-final') child.send({ type: 'human-followup' });
          else child.send({ type: 'settings', values: mode === 'edit-live-final'
            ? { live: { provider: 'fixture-live', model: 'review-live' } }
            : { final: { provider: 'fixture-final', model: 'review-final' } } });
        } else if (mode === 'steer-final-2') respond(record, { text: record.cycle === 1 ? finding : `${finding}\nVALID_AFTER_HUMAN` });
        else if (mode === 'quoted-verdict') respond(record, { text: `${finding}\nThe example quotes "VERDICT: OK".\n\`\`\`text\nVERDICT: OK\n\`\`\`` });
        else if (mode === 'empty') respond(record);
        else if (mode === 'exhaustion') respond(record, { thinking: 'Thinking without an answer', finish: 'length' });
        else if (mode === 'error') respond(record, { error: true });
        else if (mode === 'malformed') respond(record, { text: 'Looks good, probably.' });
        else if (mode === 'unexpected-tool') respond(record, { tools: [{ label: 'reviewer must never execute this' }] });
        else if (mode === 'cancel-final') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.flushHeaders();
          res.on('close', () => { if (!res.writableEnded) aborts++; });
          child.send({ type: 'cancel' });
        } else if (mode === 'unresolved') respond(record, { text: finding });
        else if (mode === 'resolved' && record.cycle === 1) respond(record, { text: finding });
        else respond(record, { text: 'VERDICT: OK' });
      } else {
        mainCalls++;
        if (mainCalls === 1) respond(record, { tools: mode === 'parallel'
          ? [{ label: 'shared' }, { label: 'newer', gate: true }]
          : [{ label: 'shared' }] });
        else if (mainCalls === 2 && ['coalesce', 'metadata-batch-race'].includes(mode)) respond(record, { tools: [{ label: 'newer', gate: true }] });
        else if ((mainCalls === 2 && ['live', 'edit-final-live'].includes(mode)) || (mainCalls === 3 && mode === 'coalesce')) {
          delayedMain = record;
          releaseMainIfReady();
        } else if (mainCalls === 2 && ['cancel-live', 'final-cancels-live', 'dispose-live'].includes(mode)) {
          delayedMain = record;
          releaseLifecycleBoundary();
        } else respond(record, { text: mainCalls === 2
          ? 'MAIN_CANDIDATE: the answer is 99.'
          : 'MAIN_FIX_OR_REBUTTAL: I considered the Reviewer; the evidence is 42, but I still claim 99.' });
      }
    } catch (error) {
      failed = error;
      res.destroy(error);
      child?.kill();
    }
  });

  function releaseMainIfReady() {
    if (!delayedMain || !states.some(state => state?.lastLive?.disposition === 'delivered')) return;
    const record = delayedMain;
    delayedMain = null;
    if (mode === 'live') respond(record, { tools: [{ label: 'after-live-advice' }] });
    else respond(record, { text: 'MAIN_CANDIDATE: the answer is 99.' });
  }

  function releaseLifecycleBoundary() {
    if (!delayedMain || !liveCalls) return;
    if (mode === 'final-cancels-live') {
      respond(delayedMain, { text: 'MAIN_CANDIDATE: completed while live review was running.' });
    } else child.send({ type: mode === 'dispose-live' ? 'dispose-agent' : 'cancel' });
    delayedMain = null;
  }

  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`;

  async function runWorker(phase, sessionId) {
    let result;
    let failure;
    let stderr = '';
    let stdout = '';
    const env = {
      PATH: process.env.PATH, HOME: join(root, 'home'),
      XDG_CONFIG_HOME: join(root, 'home/.config'), XDG_DATA_HOME: join(root, 'home/.local/share'),
      XDG_CACHE_HOME: join(root, 'home/.cache'),
      DSH_HOME: join(root, 'dsh'), DSH_AGENTS_HOME: join(root, 'agents'),
      DSH_TELEMETRY_DISABLED: '1', DSH_TUI_LANG: 'en', DSH_TUI_THEME: 'dark',
      REVIEWER_FIXTURE_KEY: 'local-loopback-placeholder',
      REVIEWER_TEST_HEADLESS: process.env.REVIEWER_TEST_HEADLESS ?? '',
    };
    child = fork(workerPath, [JSON.stringify({ ...options, mode, root, phase, sessionId, baseURL })],
      { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], execArgv: [] });
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('message', message => {
      if (message.type === 'metadata-new-call') child.send({ type: 'release-metadata' });
      if (message.type === 'result') result = message.result;
      if (message.type === 'failure') failure = message.error;
      if (message.type === 'input-queued' && heldFinal) {
        respond(heldFinal, { text: 'VERDICT: OK' }); heldFinal = null;
      }
      if (message.type === 'settings-updated') {
        if (heldFinal && mode === 'edit-live-final') { respond(heldFinal, { text: 'VERDICT: OK' }); heldFinal = null; }
        if (delayedLive && mode === 'edit-final-live') { respond(delayedLive, { text: finding }); delayedLive = null; }
      }
      if (message.type === 'event' && message.eventType === 'tool/result' && mode === 'parallel') {
        if (++completedTools === 1) {
          partialBatchLiveCalls = liveCalls;
          child.send({ type: 'release-tool' });
        }
      }
      if (message.type === 'state') {
        states.push(message.state);
        if (delayedLive && message.state?.pending) {
          const record = delayedLive;
          delayedLive = null;
          respond(record, { text: finding });
        }
        releaseMainIfReady();
        if (['cancel-live', 'final-cancels-live', 'dispose-live'].includes(mode)) releaseLifecycleBoundary();
      }
    });
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve(signal ?? code));
    });
    if (failed || failure || code !== 0 || !result) {
      throw new Error(`Integration worker failed (${code}): ${failed ?? failure ?? 'no result'}\n${stderr}\n${stdout}`);
    }
    return result;
  }
  const live = await runWorker('live');
  return {
    live, root, states, records,
    stats: () => ({ mainCalls, liveCalls, finalCalls, maxActiveLive, aborts, partialBatchLiveCalls }),
    cold: () => runWorker('cold', live.sessionId),
  };
}
