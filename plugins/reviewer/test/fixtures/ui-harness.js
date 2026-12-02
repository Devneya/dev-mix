// SPDX-License-Identifier: Apache-2.0
import { fork } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';

export async function startUi(t, options = {}) {
  const root = options.root ?? await mkdtemp(join(tmpdir(), 'dsh-reviewer-ui-'));
  await mkdir(join(root, 'home'), { recursive: true });
  let stderr = '';
  let stdout = '';
  let seq = 0;
  const pending = new Map();
  const ready = Promise.withResolvers();
  let started = false;
  const child = fork(fileURLToPath(new URL('./ui-worker.js', import.meta.url)), [JSON.stringify({ ...options, root })], {
    cwd: root, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { PATH: process.env.PATH, HOME: join(root, 'home'),
      XDG_CONFIG_HOME: join(root, 'home/.config'), XDG_DATA_HOME: join(root, 'home/.local/share'), XDG_CACHE_HOME: join(root, 'home/.cache'),
      DSH_HOME: join(root, 'dsh'), DSH_AGENTS_HOME: join(root, 'agents'), DSH_TELEMETRY_DISABLED: '1',
      DSH_TUI_DEBUG: options.debug ? '1' : '',
      DSH_TUI_LANG: 'en', DSH_TUI_THEME: 'dark', REVIEWER_FIXTURE_KEY: 'local-loopback-placeholder' },
  });
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('message', message => {
    if (message.ready) { started = true; ready.resolve(message.value); }
    else {
      const target = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) target?.reject(new Error(message.error));
      else target?.resolve(message.value);
    }
  });
  const exited = new Promise(resolve => child.on('exit', (code, signal) => {
    const error = new Error(`UI worker exited (${signal ?? code}): ${stderr}\n${stdout}`);
    ready.reject(error);
    for (const target of pending.values()) target.reject(error);
    pending.clear(); resolve();
  }));
  const request = action => {
    const target = Promise.withResolvers();
    const id = ++seq;
    pending.set(id, target);
    child.send({ id, ...action });
    return target.promise;
  };
  const stop = async () => {
    if (!started) child.kill();
    else if (child.connected) {
      await request({ action: 'dispose' }).catch(() => {});
      child.disconnect();
    }
    await exited;
  };
  t.after(async () => {
    await stop();
    if (!options.root) await rm(root, { recursive: true, force: true });
  });
  const timer = globalThis.setTimeout(() => { ready.reject(new Error(`UI worker startup timed out: ${stderr}\n${stdout}`)); child.kill(); }, 10000);
  try { await ready.promise; } finally { globalThis.clearTimeout(timer); }
  return {
    root, request, stop,
    key: bytes => request({ action: 'key', bytes }),
    command: line => request({ action: 'command', line }),
    snapshot: () => request({ action: 'snapshot' }),
    async waitFor(predicate) {
      const end = Date.now() + 5000;
      let value;
      while (Date.now() < end) {
        value = await request({ action: 'snapshot' });
        if (predicate(value)) return value;
        await setTimeout(10);
      }
      throw new Error(`UI did not converge: ${JSON.stringify(value)}`);
    },
  };
}
