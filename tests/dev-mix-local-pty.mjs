// SPDX-License-Identifier: Apache-2.0
// Explicit opt-in integration check; dependencies and evidence stay outside the checkout.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { currentRuntime, launchSpec, localPaths, repository } from '../scripts/dev-mix-local.mjs';
import { Screen } from './terminal-screen.mjs';
import { TerminalReplies } from './terminal-replies.mjs';

test('real local PTY boots with Mix footer, opens /mix, closes on Esc and exits zero', { timeout: 90000 }, async t => {
  assert(process.env.DEV_MIX_HOME, 'Prepare a temporary isolated DEV_MIX_HOME before this explicit PTY test');
  const paths = localPaths();
  const generation = await currentRuntime(paths);
  assert.ok(generation);
  const { default: pty } = await import(pathToFileURL(join(generation, 'node_modules/node-pty/lib/index.js')).href);
  const evidence = process.env.DEV_MIX_PTY_EVIDENCE;
  const screen = new Screen(140, 45);
  const replies = new TerminalReplies();
  const captures = {};
  const runtimeError = /ERR_MODULE_NOT_FOUND|TypeError:|ReferenceError:|Unhandled|startup failed|entry did not activate|failed to (?:load|mount|import)|Session switch notifications unavailable/i;
  let raw = '';
  let exited;
  // Outside any containing worktree: Chimney normally selects its git root.
  const workspace = await mkdtemp(join(tmpdir(), 'dev-mix-pty-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const foreignSessions = await mkdtemp(join(tmpdir(), 'dev-mix-foreign-'));
  t.after(() => rm(foreignSessions, { recursive: true, force: true }));
  await writeFile(join(foreignSessions, 'sentinel'), 'foreign session data');
  const child = pty.spawn(process.execPath, [join(repository, 'scripts/dev-mix-local.mjs')], {
    cwd: workspace, env: { ...process.env, TERM: 'xterm-256color', DSH_TUI_SESSION_ROOT: foreignSessions,
      DSH_TUI_BACKEND: 'codex', DSH_TUI_BACKEND_HANDOFF: 'claude', DSH_TUI_RESTART_CHILD: '1', DSH_TUI_HOST_ENTRY_PATH: '/foreign/entry' },
    name: 'xterm-256color', cols: 140, rows: 45,
  });
  child.onData(data => {
    raw += data;
    screen.feed(data);
    for (const reply of replies.feed(data)) child.write(reply);
  });
  const closed = new Promise(resolve => child.onExit(event => { exited = event; resolve(event); }));
  async function until(predicate, label) {
    const start = Date.now();
    while (!predicate(screen.text())) {
      assert.doesNotMatch(raw, runtimeError);
      assert(!exited, `PTY exited early: ${JSON.stringify(exited)}\n${screen.text()}`);
      assert(Date.now() - start < 30000, `Timed out: ${label}\n${screen.text()}`);
      await delay(50);
    }
    captures[label] = screen.text();
  }
  try {
    await until(text => /Welcome to dsh-TUI|Say something, or type|Mix: review on/.test(text), 'startup');
    if (/Welcome to dsh-TUI/.test(screen.text())) {
      await delay(700); // Let the terminal capability handshake release input.
      child.write('\x1b'); // Skip first-run onboarding without adding credentials.
    }
    // The landing screen has no chat footer; a local command creates the
    // first session without making any provider request.
    await until(text => /Say something, or type|Mix: review on/.test(text), 'boot');
    await delay(700); // Wait for the final raw-input handoff after capability probes.
    child.write('/mix');
    await delay(200);
    child.write('\r');
    await until(text => /Mix \/ Reviewer/.test(text) && /Live reviewer/.test(text) && /Final reviewer/.test(text), 'mix');
    child.write('\r');
    await until(text => /Reviewer: Disabled/.test(text) && /Reviewer off\./.test(text), 'disabled');
    child.write('\r');
    await until(text => /Reviewer: Enabled/.test(text) && /Reviewer on\./.test(text), 'enabled');
    child.write('\x1b');
    await until(text => !/Working preferences:|Session switch notifications unavailable/.test(text) && /Mix: review on/.test(text), 'closed');
    assert(screen.text().includes(workspace), 'The session must retain the invoking workspace CWD');
    child.write('\x03');
    await delay(250);
    if (!exited) child.write('\x03');
    const result = await Promise.race([closed, delay(10000, undefined, { ref: false }).then(() => { throw Error('PTY failed to exit after Ctrl-C twice'); })]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.signal, 0);
    assert.doesNotMatch(raw, runtimeError);
    assert.deepEqual(await readdir(foreignSessions), ['sentinel']);
    assert.equal(await readFile(join(foreignSessions, 'sentinel'), 'utf8'), 'foreign session data');
    const probe = launchSpec(paths, { cwd: workspace, generation }, { ...process.env, DSH_TUI_SESSION_ROOT: foreignSessions });
    const source = `import { sessionsRoots } from ${JSON.stringify(pathToFileURL(join(generation, 'node_modules/@deepseek-harness-tui/dsh-tui/lib/types/dsh-adapter/compat/sessionLog.js')).href)};
      process.stdout.write(JSON.stringify(sessionsRoots()));`;
    const roots = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '--eval', source], { env: probe.env, encoding: 'utf8' }));
    assert.equal(roots[0], paths.sessions);
    assert.ok(roots.every(root => root.startsWith(paths.root + '/')));
    assert.ok(!roots.includes(foreignSessions));
  } finally {
    if (!exited) { child.kill(); await closed; }
    if (evidence) {
      await mkdir(evidence, { recursive: true });
      await writeFile(join(evidence, 'interactive.raw'), raw);
      await writeFile(join(evidence, 'interactive-screens.json'), JSON.stringify({ captures, exited }, null, 2));
    }
  }
});
