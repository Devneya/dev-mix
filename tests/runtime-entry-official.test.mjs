// Opt-in integration tests. Read official packages from an existing tree;
// all mutations are confined to disposable first-party fixture directories.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { bundles, versions } from '../runtime/entry.mjs';
import { Screen } from './terminal-screen.mjs';
import { TerminalReplies } from './terminal-replies.mjs';

const official = process.env.DEV_MIX_OFFICIAL_MODULES;
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const options = { skip: official ? false : 'Set DEV_MIX_OFFICIAL_MODULES to the existing official node_modules tree', timeout: 90000 };
const run = promisify(execFile);

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'dev-mix-release-entry-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const app = join(base, 'app');
  const modules = join(app, 'node_modules');
  await mkdir(modules, { recursive: true });
  for (const entry of await readdir(official, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.name.startsWith('@')) {
      await mkdir(join(modules, entry.name));
      for (const name of await readdir(join(official, entry.name))) {
        if (entry.name === '@devneya' && name === 'dsh-reviewer') continue;
        await symlink(join(official, entry.name, name), join(modules, entry.name, name), 'dir');
      }
    } else await symlink(join(official, entry.name), join(modules, entry.name), 'dir');
  }
  await mkdir(join(modules, '@devneya'), { recursive: true });
  const reviewer = join(modules, '@devneya/dsh-reviewer');
  await cp(join(repository, 'plugins/reviewer'), reviewer, { recursive: true, filter: path => !path.includes('/node_modules') && !path.includes('/test/') });
  assert.equal((await lstat(reviewer)).isSymbolicLink(), false);
  await cp(join(repository, 'runtime/entry.mjs'), join(app, 'entry.mjs'));
  await writeFile(join(app, 'package.json'), await readFile(join(repository, 'runtime/package.json'), 'utf8'));
  const root = join(base, 'owned');
  const home = join(base, 'real-home');
  const workspace = join(base, 'workspace');
  for (const path of ['data/profiles/devneya', 'data/sessions', 'cache/node', 'cache/tmp']) await mkdir(join(root, path), { recursive: true, mode: 0o700 });
  for (const path of [home, workspace]) await mkdir(path);
  const env = { ...process.env, HOME: home, USERPROFILE: home, DEVNEYA_HOME: root, DEVNEYA_RUNTIME: base, DEVNEYA_BUILD_ID: 'test-official', DSH_TUI_BACKEND: 'dsh', DSH_TUI_LANG: 'zh', TERM: 'xterm-256color' };
  for (const name of Object.keys(env)) if (/^DSH_TUI_/.test(name) && !['DSH_TUI_BACKEND', 'DSH_TUI_LANG'].includes(name)) delete env[name];
  delete env.NODE_OPTIONS; delete env.NODE_PATH;
  return { base, app, modules, root, home, workspace, reviewer, env,
    patch: text => writeFile(join(root, 'data/profiles/devneya/cordis.patch.yml'), text),
    launch: async (args = ['--devneya-doctor']) => {
      try { return { ...await run(process.execPath, [join(app, 'entry.mjs'), ...args], { env, cwd: workspace, timeout: 65000 }), code: 0 }; }
      catch (error) { return { stdout: error.stdout, stderr: error.stderr, code: error.code }; }
    },
  };
}

test('official doctor checks all pinned versions, ordinary reviewer, host peers, services and natives; migrates without changing user patch', options, async t => {
  const f = await fixture(t);
  const profile = join(f.root, 'data/profiles/devneya');
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'legacy', private: true, custom: 'keep', dsh: { profile: { bundles: bundles.slice(0, 2) } } }));
  const patch = '# exact user bytes\n- id: devneya-reviewer\n  config:\n    enabled: false\n';
  await f.patch(patch);
  await writeFile(join(f.root, 'data/sessions/sentinel'), 'keep');
  const result = await f.launch();
  assert.equal(result.code, 0, result.stderr);
  const checks = JSON.parse(result.stdout);
  assert(checks.every(check => check.ok), JSON.stringify(checks));
  for (const name of [...Object.keys(versions), 'host-react-ink', 'reviewer-host-peers', 'reviewer-package', 'managed-sdk-install-target', 'required-services-and-reviewer-readiness', 'node-pty', 'koffi', 'sharp']) assert(checks.some(check => check.name === name));
  assert.equal(await readFile(join(profile, 'cordis.patch.yml'), 'utf8'), patch);
  assert.equal(JSON.parse(await readFile(join(profile, 'package.json'))).custom, 'keep');
  assert.deepEqual(JSON.parse(await readFile(join(profile, 'package.json'))).dsh.profile.bundles, bundles);
  assert.equal(await readFile(join(f.root, 'data/sessions/sentinel'), 'utf8'), 'keep');
  assert.equal((await readdir(f.home)).includes('.dsh'), false);
});

for (const id of ['dsh-tui', 'devneya-reviewer', 'working-activity']) {
  test(`official process exits nonzero when mandatory ${id} is disabled`, options, async t => {
    const f = await fixture(t);
    const patch = `# keep this user patch\n- id: ${id}\n  disabled: true\n`;
    await f.patch(patch);
    const result = await f.launch();
    assert.equal(result.code, 1, JSON.stringify(result));
    assert.match(result.stderr, /Mandatory component.*disabled/);
    assert.equal(await readFile(join(f.root, 'data/profiles/devneya/cordis.patch.yml'), 'utf8'), patch);
  });
}

test('official process refuses a dynamic mandatory disable expression before diagnostic suppression', options, async t => {
  const f = await fixture(t);
  await f.patch('- id: dsh-tui\n  disabled: !!js "true"\n');
  const result = await f.launch();
  assert.equal(result.code, 1, JSON.stringify(result));
  assert.match(result.stderr, /Mandatory component dsh-tui/);
});

test('official process exits nonzero when ordinary reviewer cannot import and when its bundle cannot load', options, async t => {
  const f = await fixture(t);
  await rm(join(f.reviewer, 'src/index.js'));
  let result = await f.launch();
  assert.equal(result.code, 1, JSON.stringify(result));
  assert.match(result.stderr, /Cannot find module|ERR_MODULE_NOT_FOUND/);
  const normal = await f.launch([]);
  assert.equal(normal.code, 1, JSON.stringify(normal));
  assert.match(normal.stderr, /Mandatory component devneya-reviewer|Cannot find module|failed to import/i);
  await rm(join(f.reviewer, 'cordis.patch.yml'));
  result = await f.launch();
  assert.equal(result.code, 1, JSON.stringify(result));
  assert.match(result.stderr, /Mandatory bundle @devneya\/dsh-reviewer failed to load/);
});

test('official process audits required services instead of trusting package versions', options, async t => {
  const f = await fixture(t);
  await f.patch('- id: dsh-tui-scenes\n  disabled: true\n');
  const result = await f.launch();
  assert.equal(result.code, 1, JSON.stringify(result));
  assert.match(result.stderr, /Required service tuiScenes|Mandatory component|startup|waiting for service/i);
});

test('official doctor refuses an admitted reviewer lacking its mandatory foreground subscription', options, async t => {
  const f = await fixture(t);
  const manifestPath = join(f.reviewer, 'dsh-plugin.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.requires.contracts = [];
  await writeFile(manifestPath, JSON.stringify(manifest));
  const result = await f.launch();
  assert.equal(result.code, 1, JSON.stringify(result));
  assert.match(result.stderr, /mandatory reviewer foreground subscription/);
});

test('managed overlay keeps both plugin installers disabled despite user enable requests and supplies Windows permission defaults', options, async t => {
  const f = await fixture(t);
  await f.patch('- id: tool-plugin-manager\n  disabled: false\n- id: plugin-manager\n  disabled: false\n');
  const result = await f.launch();
  assert.equal(result.code, 0, result.stderr);
  assert(JSON.parse(result.stdout).every(check => check.ok));
  // Use the official composition projector; no source rewrite/platform monkey patch.
  const source = `
    process.env.DSH_HOME = ${JSON.stringify(join(f.root, 'data'))};
    const { loadProfileDirectory, loadOverlayPatches, readProfilePatches, composeEntries } = await import(${JSON.stringify(pathToFileURL(join(official, '@deepseek-ai/dsh-app-boot/lib/index.js')).href)});
    const profile = loadProfileDirectory('dev-mix', ${JSON.stringify(join(f.root, 'data/profiles/devneya'))}, ${JSON.stringify(join(f.app, 'package.json'))});
    const overlays = loadOverlayPatches('dev-mix', ${JSON.stringify(join(f.root, 'data/profiles/devneya/.dev-mix-managed-test-official.patch.yml'))});
    const rows = composeEntries([readProfilePatches('dev-mix', { dir: profile.dir, patchPath: profile.patchPath, installAnchor: ${JSON.stringify(join(f.app, 'package.json'))}, home: process.env.DSH_HOME, overlays }, profile)]);
    console.log(JSON.stringify(rows.filter(row => ['sandbox-policy','approval','plugin-manager','tool-plugin-manager'].includes(row.id))));`;
  const output = await run(process.execPath, ['--input-type=module', '--eval', source], { cwd: f.workspace, env: f.env });
  const rows = JSON.parse(output.stdout);
  assert.equal(rows.find(row => row.id === 'sandbox-policy').config.mode, 'workspace-write');
  assert.equal(rows.find(row => row.id === 'approval').config.policy, 'ask');
  assert(rows.filter(row => /plugin-manager/.test(row.id)).every(row => row.disabled === true));
});

test('official real PTY renders frontend and reviewer /mix; /update stays unavailable without profile argv', options, async t => {
  const f = await fixture(t);
  const { default: pty } = await import(pathToFileURL(join(official, 'node-pty/lib/index.js')).href);
  let screen = new Screen(140, 45);
  const replies = new TerminalReplies();
  let raw = '';
  let exited;
  const captures = {};
  const child = pty.spawn(process.execPath, [join(f.app, 'entry.mjs')], { cwd: f.workspace, env: f.env, cols: 140, rows: 45, name: 'xterm-256color' });
  child.onData(data => { raw += data; screen.feed(data); for (const reply of replies.feed(data)) child.write(reply); });
  const closed = new Promise(resolve => child.onExit(event => { exited = event; resolve(event); }));
  const failure = /dev-mix:|ERR_MODULE_NOT_FOUND|TypeError:|ReferenceError:|Session switch notifications unavailable/;
  async function until(predicate, label) {
    const end = Date.now() + 35000;
    while (!predicate(screen.text())) {
      assert.doesNotMatch(raw, failure);
      assert(!exited, `PTY exited: ${JSON.stringify(exited)}\n${screen.text()}`);
      assert(Date.now() < end, `Timed out: ${label}\n${screen.text()}`);
      await delay(50);
    }
    captures[label] = screen.text();
  }
  async function command(text) {
    // A replacement can paint its composer before its raw-input handoff is
    // finished. Submit once only after the actual input row echoes the text.
    const end = Date.now() + 35000;
    const echoed = () => screen.text().split('\n').some(line => /⌸\s+❯|│\s*⌘/.test(line) && line.includes(text));
    while (!echoed()) {
      assert.doesNotMatch(raw, failure);
      assert(!exited, `PTY exited before input: ${JSON.stringify(exited)}`);
      assert(Date.now() < end, `Composer did not accept ${text}\n${screen.text()}`);
      child.write('\x15' + text);
      await delay(250);
    }
    child.write('\r');
  }
  const composer = text => /Say something, or type \/|⌸\s+❯|│\s*⌘/.test(text);
  async function ready(label) {
    await until(text => /Welcome to dsh-TUI/.test(text) || composer(text), `${label} startup`);
    if (/Welcome to dsh-TUI/.test(screen.text())) { await delay(700); child.write('\x1b'); }
    await until(composer, label);
    await delay(700);
  }
  try {
    await ready('landing');
    await command('/mix');
    await until(text => /Mix \/ Reviewer/.test(text) && /Live reviewer/.test(text) && /Final reviewer/.test(text), 'mix');
    child.write('\x1b');
    await until(text => /Mix: review on/.test(text) && !/Working preferences:/.test(text), 'closed');
    await command('/update');
    await until(text => /Automatic update is unavailable in this launch mode/.test(text), 'update unavailable');
    await delay(300);
    child.write('\x15');
    await command('/restart');
    // Old composer pixels cannot establish replacement-process readiness.
    screen = new Screen(140, 45);
    const restartLog = join(f.home, '.dsh-tui/restart.log');
    const restartEnd = Date.now() + 35000;
    while (!(await readFile(restartLog, 'utf8').catch(() => '')).includes('boot: UI mounted')) {
      assert.doesNotMatch(raw, failure);
      assert(!exited, `PTY exited during restart: ${JSON.stringify(exited)}`);
      assert(Date.now() < restartEnd, 'Internal restart failed to re-enter the official frontend');
      await delay(50);
    }
    await ready('restarted');
    await command('/mix');
    await until(text => /Mix \/ Reviewer/.test(text) && /Live reviewer/.test(text) && /Final reviewer/.test(text), 'mix after restart');
    child.write('\x1b');
    await until(text => /Mix: review on/.test(text) && !/Working preferences:/.test(text), 'closed after restart');
    child.write('\x03'); await delay(250); if (!exited) child.write('\x03');
    const result = await Promise.race([closed, delay(10000, null, { ref: false }).then(() => { throw Error('PTY did not exit'); })]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.signal, 0);
    assert.doesNotMatch(raw, failure);
  } finally {
    if (!exited) { child.kill(); await closed; }
    if (process.env.DEV_MIX_RUNTIME_EVIDENCE) {
      await mkdir(process.env.DEV_MIX_RUNTIME_EVIDENCE, { recursive: true });
      await writeFile(join(process.env.DEV_MIX_RUNTIME_EVIDENCE, 'runtime-interactive.raw'), raw);
      await writeFile(join(process.env.DEV_MIX_RUNTIME_EVIDENCE, 'runtime-interactive-screens.json'), JSON.stringify({ captures, exited }, null, 2));
    }
  }
});


test('official process fails nonzero for a partially missing frontend installation without changing official files', options, async t => {
  const f = await fixture(t);
  const name = '@deepseek-harness-tui/dsh-tui';
  const target = join(f.modules, name);
  // Remove only the local link, then expose the unchanged upstream metadata
  // and bundle through individual links, leaving the frontend code absent.
  assert((await lstat(target)).isSymbolicLink());
  await rm(target);
  await mkdir(target);
  for (const file of ['package.json', 'cordis.patch.yml']) await symlink(join(official, name, file), join(target, file));
  const result = await f.launch([]);
  assert.equal(result.code, 1, JSON.stringify(result));
  assert.match(result.stderr, /Cannot find module|Mandatory bundle|ERR_MODULE_NOT_FOUND/);
});

test('doctor returns nonzero with a failed native check and preserves its JSON report', options, async t => {
  const f = await fixture(t);
  const target = join(f.modules, 'node-pty');
  assert((await lstat(target)).isSymbolicLink());
  await rm(target);
  const result = await f.launch();
  assert.equal(result.code, 1, JSON.stringify(result));
  const checks = JSON.parse(result.stdout);
  assert(checks.some(check => check.name === 'node-pty' && !check.ok));
});
