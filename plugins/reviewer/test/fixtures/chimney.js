// SPDX-License-Identifier: Apache-2.0
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Writable, PassThrough } from 'node:stream';

const require = createRequire(import.meta.url);
const base = dirname(require.resolve('@deepseek-harness-tui/dsh-tui/package.json'));
const upstream = relative => import(pathToFileURL(join(base, 'lib/types', relative)));
const { createDshTranslator } = await upstream('dsh-adapter/backend/translate.js');
const { createChannelProjection } = await upstream('channel/projection.js');
const { emptyTokenUsage } = await upstream('channel/usage.js');

export function translator() {
  return createDshTranslator({ tools: () => undefined, scope: () => undefined, attachments: () => undefined });
}

export function projector() {
  const state = {
    rows: [], todos: [], tpsSamples: [], thinkingFold: 'collapsed', activeToolCount: 0,
    spinnerMode: 'thinking', contextSegments: { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0 },
    tokens: emptyTokenUsage(), responseChars: 0, working: false, contextWindow: 0, mainCost: {},
  };
  const deps = {
    rowIds: { value: 0 }, resetContextWarning() {}, checkContextWarning() {}, notify() {},
    jobs: { onOutputSeen() {}, onStarted() {} }, inputConvergence: { cancelInFlight: false }, selectionAttached() {},
  };
  return { state, ...createChannelProjection(state, deps) };
}

export const reviewerRows = rows => rows.filter(row => row.label === 'team-message').map(({ sender, text }) => ({ sender, text }));

/** Use the actual released React/Ink bubble, not a test renderer substitute. */
export async function renderBubbles(rows) {
  const hostRequire = createRequire(join(base, 'package.json'));
  const React = hostRequire('react');
  const { renderSync, Box } = await upstream('ui.js');
  const { TeamMessageBubble } = await upstream('components/messages/TeamMessageBubble.js');
  let output = '';
  let errors = '';
  const wrote = Promise.withResolvers();
  const stdout = new Writable({ write(chunk, _encoding, callback) { output += chunk.toString(); wrote.resolve(); callback(); } });
  const stderr = new Writable({ write(chunk, _encoding, callback) { errors += chunk.toString(); callback(); } });
  Object.assign(stdout, { columns: 140, rows: 40, isTTY: false });
  Object.assign(stderr, { columns: 140, rows: 40, isTTY: false });
  const stdin = new PassThrough();
  stdin.isTTY = false;
  const instance = renderSync(React.createElement(Box, { flexDirection: 'column' },
    rows.map((row, i) => React.createElement(TeamMessageBubble, { key: i, ...row, marginTopOnTurn: false }))),
  { stdout, stderr, stdin, exitOnCtrlC: false, patchConsole: false, terminalImages: false });
  await wrote.promise;
  const exited = instance.waitUntilExit();
  instance.unmount();
  await exited;
  stdin.destroy();
  return { errors, text: output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '') };
}
