// SPDX-License-Identifier: Apache-2.0
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PassThrough, Writable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';

const require = createRequire(import.meta.url);
export const chimneyRoot = dirname(require.resolve('@deepseek-harness-tui/dsh-tui/package.json'));
export const upstream = relative => import(pathToFileURL(join(chimneyRoot, 'lib/types', relative)));
export const React = createRequire(join(chimneyRoot, 'package.json'))('react');
export const ui = await upstream('ui.js');
const { default: instances } = await upstream('ink/instances.js');
const { charInCellAt } = await upstream('ink/screen.js');

export async function until(read, predicate, label = 'host state') {
  const end = Date.now() + 5000;
  let value;
  while (Date.now() < end) {
    value = await read();
    if (predicate(value)) return value;
    await setTimeout(10);
  }
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(value)}`);
}

/** Real host reconciler, themed UI, input decoder and screen buffer. */
export async function mountHost(component, props = {}, { columns = 130, rows = 30 } = {}) {
  let errors = '';
  const writes = [];
  const stdout = new Writable({ write(chunk, _encoding, done) { writes.push(chunk.toString()); done(); } });
  const stderr = new Writable({ write(chunk, _encoding, done) { errors += chunk; done(); } });
  Object.assign(stdout, { columns, rows, isTTY: true });
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let decodedKeys = 0;
  const KeyboardHost = () => {
    ui.useInput(() => { decodedKeys++; });
    return React.createElement(component, { React, ui, ...props });
  };
  const instance = ui.renderSync(React.createElement(ui.Box, { flexDirection: 'column', width: columns, height: rows },
    React.createElement(KeyboardHost)),
  { stdout, stderr, stdin, exitOnCtrlC: false, patchConsole: false, terminalImages: false });
  const frame = () => {
    const screen = instances.get(stdout)?.frontFrame?.screen;
    if (!screen) return (writes.at(-1) ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
    return Array.from({ length: screen.height }, (_, y) => Array.from({ length: screen.width }, (_, x) => charInCellAt(screen, x, y) ?? ' ').join('').trimEnd()).join('\n').trimEnd();
  };
  try { await until(frame, text => Boolean(text), 'first React/Ink frame'); }
  catch (error) {
    const active = instances.get(stdout);
    instance.unmount(); stdin.destroy();
    throw new Error(`${error.message}; render errors: ${errors}; instance ${Boolean(active)}; screen ${active?.frontFrame?.screen?.width}x${active?.frontFrame?.screen?.height}; keys ${instances.size}; writes ${JSON.stringify(writes.slice(-4))}`);
  }
  await setTimeout(20); // Let useInput's real effect subscribe before the first byte.
  return {
    frame, get errors() { return errors; },
    async key(bytes) {
      const before = decodedKeys;
      stdin.write(bytes);
      // Bare Esc is withheld by the real decoder's 50ms prefix timeout. Wait
      // for actual delivery before a test releases an in-flight save.
      await until(() => decodedKeys, count => count > before, 'decoded keyboard input');
      await setTimeout(30);
    },
    async close() {
      const exited = instance.waitUntilExit();
      instance.unmount(); await exited; stdin.destroy();
    },
  };
}
