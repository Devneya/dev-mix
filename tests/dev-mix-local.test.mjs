// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, copyFile, cp, lstat, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { acquireLock, bundles, currentRuntime, launchSpec, localPaths, migrateProfile, parseArgs, pluginRoot, prepare, repository, runtimeFiles, runtimeReady, versions } from '../scripts/dev-mix-local.mjs';

test('parses local preparation, refresh, workspace and explicit resume', () => {
  assert.deepEqual(parseArgs(['--prepare', '--refresh', '--cwd', '../project', '--resume', 'saved'], '/work/invoke'),
    { prepare: true, refresh: true, cwd: '/work/project', resume: 'saved' });
  assert.equal(parseArgs([], '/work/invoke').cwd, '/work/invoke');
});

test('rejects unknown options and missing values', () => {
  for (const args of [['--profile', 'default'], ['--cwd'], ['--resume', '--refresh'], ['--cwd=elsewhere']]) {
    assert.throws(() => parseArgs(args));
  }
});

test('help needs no runtime, npm, or valid home override', () => {
  const output = execFileSync(process.execPath, [join(repository, 'scripts/dev-mix-local.mjs'), '--help'],
    { env: { ...process.env, DEV_MIX_HOME: 'relative', PATH: '' }, encoding: 'utf8' });
  assert.match(output, /--prepare/);
  assert.match(output, /--refresh/);
});

test('defaults use a distinct XDG data directory or home fallback', () => {
  assert.equal(localPaths({}, '/example/home').root, '/example/home/.local/share/dev-mix-local');
  assert.equal(localPaths({ XDG_DATA_HOME: '/example/data' }, '/example/home').root, '/example/data/dev-mix-local');
  assert.equal(localPaths({ XDG_DATA_HOME: 'relative' }, '/example/home').root, '/example/home/.local/share/dev-mix-local');
});

test('rejects relative, root, home, source, DSH and release data roots', () => {
  for (const path of ['', 'relative', '/', '/example/home', '/example/home/.dsh', '/example/home/.dsh/profiles',
    '/example/home/.dsh-tui', '/example/home/.local/share/devneya/runtime', repository, join(repository, 'local')]) {
    assert.throws(() => localPaths({ DEV_MIX_HOME: path }, '/example/home'), path);
  }
  for (const env of [{ DSH_HOME: '/custom/dsh' }, { DEVNEYA_HOME: '/custom/release' }]) {
    assert.throws(() => localPaths({ ...env, DEV_MIX_HOME: Object.values(env)[0] + '/child' }, '/example/home'));
  }
});

test('canonical ancestors prevent symlink aliases into excluded data', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'mix-path-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  await symlink(repository, join(temp, 'source'), 'dir');
  assert.throws(() => localPaths({ DEV_MIX_HOME: join(temp, 'source/child') }));
});

test('fresh profile contains the ordered official base, Chimney and reviewer bundles', () => {
  assert.deepEqual(migrateProfile().dsh.profile.bundles, bundles);
});

test('profile migration preserves custom metadata, settings, dependencies and bundles', () => {
  const current = { name: 'mine', private: true, dependencies: { custom: '1.0.0' },
    dsh: { custom: { keep: true }, profile: { settings: { lang: 'zh' },
      bundles: ['custom', bundles[2], bundles[0], bundles[2]] } } };
  const before = structuredClone(current);
  const next = migrateProfile(current);
  assert.deepEqual(current, before);
  assert.deepEqual(next.dsh.profile.bundles, [...bundles, 'custom']);
  assert.deepEqual(next.dependencies, current.dependencies);
  assert.deepEqual(next.dsh.profile.settings, current.dsh.profile.settings);
  assert.deepEqual(next.dsh.custom, current.dsh.custom);
  assert.equal(next.name, 'mine');
  assert.deepEqual(migrateProfile(next), next);
});

test('invalid profile structures fail without discarding user fields', () => {
  for (const value of [null, [], { dsh: [] }, { dsh: { profile: 'bad' } }, { dsh: { profile: { bundles: {} } } }]) {
    assert.throws(() => migrateProfile(value));
  }
});

const generationName = 'g-123456789abc-00000000-0000-4000-8000-000000000000';
const generationPath = paths => join(paths.runtime, generationName);

test('boot uses released runProfile, isolated environment and explicit runtime anchor', () => {
  const paths = localPaths({ DEV_MIX_HOME: '/example/mix' }, '/example/home');
  const spec = launchSpec(paths, { cwd: '/invoking/project', resume: 'session', generation: generationPath(paths) },
    { KEEP: 'value', DSH_HOME: '/foreign', DSH_TUI_RESUME_BACKEND: 'codex', DSH_TUI_WORKSPACE_TARGET: '/wrong' });
  assert.equal(spec.cwd, '/invoking/project');
  assert.equal(spec.env.KEEP, 'value');
  assert.equal(spec.env.HOME, paths.home);
  assert.equal(spec.env.DSH_HOME, paths.dshHome);
  assert.equal(spec.env.DSH_TUI_LANG, 'en');
  assert.equal(spec.env.DSH_TUI_RESUME_SESSION, 'session');
  assert.equal(spec.env.DSH_TUI_RESUME_BACKEND, undefined);
  assert.equal(spec.env.DSH_TUI_WORKSPACE_TARGET, undefined);
  assert.match(spec.args.at(-1), /runProfile/);
  assert.match(spec.args.at(-1), /installAnchor: "\/example\/mix\/runtime\/g-[^/]+\/node_modules\/@deepseek-ai\/dsh\/package.json"/);
});

test('cold launch clears inherited resume targets', () => {
  const paths = localPaths({ DEV_MIX_HOME: '/example/mix' }, '/example/home');
  const spec = launchSpec(paths, { cwd: '/project', generation: generationPath(paths) }, { DSH_TUI_RESUME_SESSION: 'foreign' });
  assert.equal(spec.env.DSH_TUI_RESUME_SESSION, undefined);
});

test('preparation refuses a nonempty directory it does not own', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'mix-owned-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const paths = localPaths({ DEV_MIX_HOME: temp });
  await writeFile(join(temp, 'keep'), 'user data');
  await assert.rejects(prepare(paths), /unowned directory/);
  assert.deepEqual(await readdir(temp), ['keep']);
  assert.equal(await readFile(join(temp, 'keep'), 'utf8'), 'user data');
});

// A minimal resolvable host tree. Version strings alone are insufficient.
async function privateMkdir(path) { await mkdir(path, { recursive: true, mode: 0o700 }); }
async function privateWrite(path, content) { await privateMkdir(dirname(path)); await writeFile(path, content, { mode: 0o600 }); }
async function makeRuntime(runtime) {
  await privateMkdir(runtime);
  await privateWrite(join(runtime, 'package.json'), JSON.stringify({
    name: 'dev-mix-local-runtime', private: true, type: 'module',
    dependencies: { ...versions, '@devneya/dsh-reviewer': `file:${pluginRoot}` },
  }));
  const packages = { ...versions, '@deepseek-ai/dsh-app-boot': versions['@deepseek-ai/dsh'], '@deepseek-ai/cordis': '4' };
  for (const [name, version] of Object.entries(packages)) {
    await privateWrite(join(runtime, 'node_modules', name, 'package.json'), JSON.stringify({
      name, version, type: 'module', exports: name === '@deepseek-ai/dsh' ? { './profile-boot': './lib/profile-boot.js' } : './lib/index.js',
    }));
    await privateWrite(join(runtime, 'node_modules', name, 'lib/index.js'), 'export const fixture = true;');
  }
  for (const file of runtimeFiles) await privateWrite(join(runtime, 'node_modules', file), 'export const fixture = true;');
  await privateMkdir(join(runtime, 'node_modules/@devneya'));
  await symlink(pluginRoot, join(runtime, 'node_modules/@devneya/dsh-reviewer'), 'dir');
}
async function preparedFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'mix-prepare-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = localPaths({ DEV_MIX_HOME: root });
  await privateWrite(join(root, '.dev-mix-local-v1'), 'dev-mix local runtime v1\n');
  const generation = generationPath(paths);
  await makeRuntime(generation);
  await privateWrite(join(paths.runtime, 'current.json'), JSON.stringify({ schemaVersion: 1, generation: generationName }));
  return paths;
}

test('preparation reuses a complete runtime and migrates a profile without touching Settings', async t => {
  const paths = await preparedFixture(t);
  await privateMkdir(paths.profile);
  const manifest = { name: 'custom', dsh: { profile: { bundles: ['custom'] } }, custom: { keep: true } };
  await privateWrite(join(paths.profile, 'package.json'), JSON.stringify(manifest));
  const patch = '# user settings\n- id: devneya-reviewer\n  config:\n    enabled: false\n';
  await privateWrite(join(paths.profile, 'cordis.patch.yml'), patch);
  assert.equal(await runtimeReady(generationPath(paths)), true);
  assert.equal(await prepare(paths), generationPath(paths));
  await prepare(paths);
  assert.deepEqual(JSON.parse(await readFile(join(paths.profile, 'package.json'), 'utf8')), migrateProfile(manifest));
  assert.equal(await readFile(join(paths.profile, 'cordis.patch.yml'), 'utf8'), patch);
  assert.equal((await lstat(paths.sessions)).mode & 0o777, 0o700);
  assert.equal((await lstat(join(paths.root, '.prepare-lock'))).isFile(), true);
});

test('runtime validation rejects a wrong pin or an unrelated reviewer link', async t => {
  const paths = await preparedFixture(t); const runtime = generationPath(paths);
  const manifest = join(runtime, 'node_modules/@deepseek-ai/dsh/package.json');
  const original = await readFile(manifest);
  await privateWrite(manifest, JSON.stringify({ version: '0.2.0-rc.2' }));
  assert.equal(await runtimeReady(runtime), false);
  await privateWrite(manifest, original);
  const link = join(runtime, 'node_modules/@devneya/dsh-reviewer');
  await rm(link); await symlink(repository, link, 'dir');
  assert.equal(await runtimeReady(runtime), false);
});

test('four pinned package manifests alone cannot establish runtime readiness', async t => {
  const paths = await preparedFixture(t); const runtime = generationPath(paths);
  for (const file of runtimeFiles) await rm(join(runtime, 'node_modules', file));
  assert.equal(await runtimeReady(runtime), false);
});

for (const file of runtimeFiles) test(`runtime readiness requires entrypoint ${file}`, async t => {
  const paths = await preparedFixture(t); const runtime = generationPath(paths);
  await rm(join(runtime, 'node_modules', file));
  assert.equal(await runtimeReady(runtime), false);
});

for (const name of ['@deepseek-ai/schemastery', '@deepseek-ai/cordis']) test(`runtime readiness resolves host peer ${name}`, async t => {
  const paths = await preparedFixture(t); const runtime = generationPath(paths);
  await rm(join(runtime, 'node_modules', name, 'lib/index.js'));
  assert.equal(await runtimeReady(runtime), false);
});

test('preparation refuses unrelated profile modules before altering a manifest or installing', async t => {
  const paths = await preparedFixture(t);
  await privateMkdir(join(paths.profile, 'node_modules'));
  await privateWrite(join(paths.profile, 'node_modules/keep'), 'user dependency');
  await privateWrite(join(paths.profile, 'package.json'), '{"custom":true}');
  await assert.rejects(prepare(paths, true), /unrelated profile node_modules/);
  assert.equal(await readFile(join(paths.profile, 'package.json'), 'utf8'), '{"custom":true}');
  assert.equal(await readFile(join(paths.profile, 'node_modules/keep'), 'utf8'), 'user dependency');
  assert.equal((await readdir(paths.root)).includes('.prepare-lock'), false);
});

test('live kernel lock excludes concurrent preparation and leaves a reusable lock file', { timeout: 5000 }, async t => {
  const paths = await preparedFixture(t);
  const release = await acquireLock(paths);
  t.after(release);
  try { await assert.rejects(prepare(paths), /holds the lock/); }
  finally { await release(); }
  await prepare(paths);
});

test('a SIGKILLed lock owner cannot wedge later preparation on Linux', { timeout: 10000 }, async t => {
  const paths = await preparedFixture(t);
  const source = `import { acquireLock } from ${JSON.stringify(pathToFileURL(join(repository, 'scripts/dev-mix-local.mjs')).href)};
    await acquireLock(${JSON.stringify(paths)}); process.stdout.write('ready'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', source], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  const closed = new Promise(resolve => child.once('close', resolve));
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
  await assert.rejects(acquireLock(paths), /holds the lock/);
  child.kill('SIGKILL'); await closed;
  let release;
  for (let count = 0; count < 100; count++) {
    try { release = await acquireLock(paths); break; } catch { await delay(10); }
  }
  assert.ok(release, 'kernel lock was crash released'); await release();
  await prepare(paths);
});

for (const content of ['', 'foreign owner\n', '{"product":"other"}']) test(`rejects invalid ownership marker ${JSON.stringify(content)} without mutation`, async t => {
  const paths = await preparedFixture(t);
  await privateWrite(join(paths.root, '.dev-mix-local-v1'), content);
  const before = await readdir(paths.root);
  await assert.rejects(prepare(paths), /ownership marker/);
  assert.deepEqual(await readdir(paths.root), before);
  assert.equal(await readFile(join(paths.root, '.dev-mix-local-v1'), 'utf8'), content);
});

for (const rel of ['', 'runtime', 'data', 'data/profiles', 'data/profiles/dev-mix-local', 'data/sessions', 'home', 'cache', 'cache/npm', 'cache/tmp', 'logs']) {
  test(`rejects a symlink at managed directory ${rel || 'root'} before mutation`, async t => {
    const base = await mkdtemp(join(tmpdir(), 'mix-link-')); t.after(() => rm(base, { recursive: true, force: true }));
    const root = join(base, 'owned'); const outside = join(base, 'outside');
    await privateMkdir(root); await privateMkdir(outside); await privateWrite(join(outside, 'sentinel'), 'untouched');
    await privateWrite(join(root, '.dev-mix-local-v1'), 'dev-mix local runtime v1\n');
    if (!rel) { await rm(root, { recursive: true }); await symlink(outside, root, 'dir'); assert.throws(() => localPaths({ DEV_MIX_HOME: root }), /symlink/); }
    else {
      const paths = localPaths({ DEV_MIX_HOME: root });
      await privateMkdir(dirname(join(root, rel))); await symlink(outside, join(root, rel), 'dir');
      await assert.rejects(prepare(paths), /symlink/);
      assert.equal((await readdir(root)).includes('.prepare-lock'), false);
    }
    assert.deepEqual(await readdir(outside), ['sentinel']);
    assert.equal(await readFile(join(outside, 'sentinel'), 'utf8'), 'untouched');
  });
}

for (const rel of ['.dev-mix-local-v1', 'data/profiles/dev-mix-local/package.json', 'data/profiles/dev-mix-local/cordis.patch.yml', 'runtime/current.json', '.prepare-lock']) {
  test(`rejects managed file symlink ${rel}`, async t => {
    const paths = await preparedFixture(t);
    const target = join(paths.root, 'sentinel'); await privateWrite(target, 'untouched');
    await privateMkdir(dirname(join(paths.root, rel))); await rm(join(paths.root, rel), { force: true });
    await symlink(target, join(paths.root, rel));
    await assert.rejects(prepare(paths), /not a symlink/);
    assert.equal(await readFile(target, 'utf8'), 'untouched');
  });
}

for (const rel of ['', 'runtime', 'cache']) test(`rejects non-private directory permissions at ${rel || 'root'}`, async t => {
  const paths = await preparedFixture(t); const path = join(paths.root, rel);
  await privateMkdir(path); await chmod(path, 0o755);
  await assert.rejects(prepare(paths), /0700/);
  assert.equal((await lstat(path)).mode & 0o777, 0o755);
});

test('rejects directories belonging to another effective identity before writing', async t => {
  const paths = await preparedFixture(t);
  const source = `process.getuid = () => ${process.getuid() + 1};
    const { prepare } = await import(${JSON.stringify(pathToFileURL(join(repository, 'scripts/dev-mix-local.mjs')).href)});
    try { await prepare(${JSON.stringify(paths)}); process.exitCode = 2; } catch (error) { if (!/owned/.test(error.message)) throw error; }`;
  execFileSync(process.execPath, ['--input-type=module', '--eval', source]);
  assert.equal((await readdir(paths.root)).includes('.prepare-lock'), false);
});

test('protected overlap is rejected in both directions, including session roots and aliases', () => {
  for (const protectedPath of [repository, '/custom/dsh', '/custom/release', '/custom/sessions']) {
    const key = protectedPath === repository ? 'DSH_HOME' : protectedPath.endsWith('release') ? 'DEVNEYA_HOME' : protectedPath.endsWith('sessions') ? 'DSH_TUI_SESSION_ROOT' : 'DSH_HOME';
    for (const root of [protectedPath, join(protectedPath, 'child'), dirname(protectedPath)]) {
      assert.throws(() => localPaths({ DEV_MIX_HOME: root, [key]: protectedPath }, '/example/home'));
    }
  }
});

test('profile writes bypass a planted fixed .tmp symlink and preserve its external target', async t => {
  const paths = await preparedFixture(t);
  await privateMkdir(paths.profile);
  const target = join(paths.root, 'sentinel'); await privateWrite(target, 'untouched');
  await symlink(target, join(paths.profile, 'package.json.tmp'));
  await prepare(paths);
  assert.equal(await readFile(target, 'utf8'), 'untouched');
  assert.deepEqual(JSON.parse(await readFile(join(paths.profile, 'package.json'), 'utf8')), migrateProfile());
  assert.equal((await readdir(paths.profile)).some(name => name.startsWith('.publish-')), false);
});

test('a foreign profile module symlink is rejected before profile migration', async t => {
  const paths = await preparedFixture(t); await privateMkdir(paths.profile);
  await privateWrite(join(paths.profile, 'package.json'), '{"custom":true}');
  await symlink(pluginRoot, join(paths.profile, 'node_modules'), 'dir');
  await assert.rejects(prepare(paths, true), /unrelated profile/);
  assert.equal(await readFile(join(paths.profile, 'package.json'), 'utf8'), '{"custom":true}');
});

test('owned session root overrides an existing unrelated caller session directory and clears foreign selectors', async t => {
  const paths = await preparedFixture(t);
  const foreign = await mkdtemp(join(tmpdir(), 'mix-foreign-sessions-')); t.after(() => rm(foreign, { recursive: true, force: true }));
  await privateWrite(join(foreign, 'keep'), 'foreign session');
  await prepare(paths);
  const inherited = { DSH_TUI_SESSION_ROOT: foreign, DSH_TUI_BACKEND: 'codex', DSH_TUI_BACKEND_HANDOFF: 'claude',
    DSH_TUI_RESTART_CHILD: '1', DSH_TUI_HOST_ENTRY: '1', DSH_TUI_HOST_ENTRY_PATH: '/foreign/entry',
    DSH_TUI_HOST_DELEGATED: '1', DSH_TUI_HOST_NOTICE: 'foreign', DSH_TUI_RESUME_RETRY: '1', DSH_TUI_STANDALONE_BINARY: '/foreign/bin' };
  const spec = launchSpec(paths, { cwd: '/project', generation: generationPath(paths) }, inherited);
  assert.equal(spec.env.DSH_TUI_SESSION_ROOT, paths.sessions);
  for (const key of Object.keys(inherited).filter(key => key !== 'DSH_TUI_SESSION_ROOT')) assert.equal(spec.env[key], undefined, key);
  assert.match(spec.args.at(-1), /reviewer-ui-ready/);
  assert.deepEqual(await readdir(foreign), ['keep']);
});

test('--cwd rejects a missing path or file before claiming a root or invoking npm', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'mix-cwd-')); t.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, 'file'); await privateWrite(file, 'data');
  for (const cwd of [join(temp, 'absent'), file]) {
    const root = join(temp, 'never-created');
    assert.throws(() => execFileSync(process.execPath, [join(repository, 'scripts/dev-mix-local.mjs'), '--cwd', cwd, '--prepare'],
      { env: { ...process.env, DEV_MIX_HOME: root, PATH: '' }, stdio: 'pipe' }), error => /Invalid --cwd/.test(error.stderr.toString()));
    await assert.rejects(lstat(root), { code: 'ENOENT' });
  }
});

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129], ['SIGKILL', 137]]) {
  test(`child termination ${signal} propagates exit ${code}`, async () => {
    const script = `import { run } from ${JSON.stringify(pathToFileURL(join(repository, 'scripts/dev-mix-local.mjs')).href)};
      process.exitCode = await run(process.execPath, ['-e', ${JSON.stringify(`process.kill(process.pid, '${signal}')`)}]);`;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], { stdio: 'pipe' });
    const exit = await new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    assert.deepEqual(exit, { code, signal: null });
  });
}

test('launcher forwards termination to its child, waits for cleanup and removes handlers', { timeout: 10000 }, async t => {
  const script = `import { run } from ${JSON.stringify(pathToFileURL(join(repository, 'scripts/dev-mix-local.mjs')).href)};
    const code = await run(process.execPath, ['-e', 'console.log(process.pid); setInterval(() => {}, 1000)']);
    if (process.listenerCount('SIGTERM') !== 0) throw Error('signal handler leaked'); process.exitCode = code;`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  const closed = new Promise(resolve => child.once('close', resolve));
  const pid = Number(await new Promise(resolve => child.stdout.once('data', data => resolve(data.toString().trim()))));
  child.kill('SIGTERM'); assert.equal(await closed, 143);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

async function fakeInstaller(t, paths, fail = false) {
  const bin = join(paths.root, 'test-bin'); await privateMkdir(bin);
  const template = generationPath(paths);
  const source = `#!/usr/bin/env node
import { cpSync } from 'node:fs';
${fail ? 'process.exit(19);' : `cpSync(${JSON.stringify(template)}, process.cwd(), { recursive: true, verbatimSymlinks: true });`}
`;
  await privateWrite(join(bin, 'npm'), source); await chmod(join(bin, 'npm'), 0o700);
  const originalPath = process.env.PATH;
  process.env.PATH = bin + ':' + originalPath;
  t.after(() => { process.env.PATH = originalPath; });
}

test('refresh atomically selects a new generation and preserves imports by an already running child', { timeout: 15000 }, async t => {
  const paths = await preparedFixture(t); const original = await prepare(paths);
  await fakeInstaller(t, paths);
  const asset = join(original, 'late-import.mjs'); await privateWrite(asset, 'export const value = 42;');
  const code = `process.stdout.write('ready'); process.stdin.once('data', async () => {
    const module = await import(${JSON.stringify(pathToFileURL(asset).href)}); process.stdout.write(String(module.value)); });`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', code], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const closed = new Promise(resolve => child.once('close', resolve));
  await new Promise(resolve => child.stdout.once('data', resolve));
  let finished = false;
  const refresh = prepare(paths, true).finally(() => { finished = true; });
  let observations = 0;
  while (!finished) {
    const selected = await currentRuntime(paths);
    assert.ok(selected); assert.equal(await runtimeReady(selected), true); observations++; await delay(1);
  }
  const next = await refresh;
  assert.notEqual(next, original); assert.equal(await currentRuntime(paths), next); assert.ok(observations > 0);
  assert.equal(await runtimeReady(original), true);
  assert.ok((await readdir(paths.runtime)).includes(relative(paths.runtime, original)));
  const imported = new Promise(resolve => child.stdout.once('data', data => resolve(data.toString())));
  child.stdin.end('load'); assert.equal(await imported, '42'); assert.equal(await closed, 0);
  for (const generation of [original, next]) {
    const spec = launchSpec(paths, { cwd: '/project', generation });
    assert.ok(spec.args.at(-1).includes(join(generation, 'node_modules')));
  }
  assert.equal((await readdir(paths.runtime)).some(name => name.startsWith('.stage-')), false);
});

test('failed refresh leaves the previous generation ready and removes its staging tree', async t => {
  const paths = await preparedFixture(t); const original = await prepare(paths);
  await fakeInstaller(t, paths, true);
  await assert.rejects(prepare(paths, true), /npm install exited 19/);
  assert.equal(await currentRuntime(paths), original); assert.equal(await runtimeReady(original), true);
  assert.equal((await readdir(paths.runtime)).some(name => name.startsWith('.stage-')), false);
  await prepare(paths);
});


test('a dangling profile modules link is rejected before profile mutation', async t => {
  const paths = await preparedFixture(t); await privateMkdir(paths.profile);
  await privateWrite(join(paths.profile, 'package.json'), '{"custom":true}');
  await symlink(join(paths.runtime, 'g-123456789abc-11111111-1111-4111-8111-111111111111/node_modules'), join(paths.profile, 'node_modules'), 'dir');
  await assert.rejects(prepare(paths), /real managed directory/);
  assert.equal(await readFile(join(paths.profile, 'package.json'), 'utf8'), '{"custom":true}');
});


test('signal forwarding cleans up an entire child process group', { timeout: 10000 }, async t => {
  const worker = `const { spawn } = require('node:child_process');
    const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    process.on('SIGTERM', () => { descendant.once('exit', () => process.exit(143)); });
    console.log(JSON.stringify({ parent: process.pid, descendant: descendant.pid })); setInterval(() => {}, 1000);`;
  const script = `import { run } from ${JSON.stringify(pathToFileURL(join(repository, 'scripts/dev-mix-local.mjs')).href)};
    process.exitCode = await run(process.execPath, ['-e', ${JSON.stringify(worker)}]);`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  const closed = new Promise(resolve => child.once('close', resolve));
  const pids = JSON.parse(await new Promise(resolve => child.stdout.once('data', data => resolve(data.toString()))));
  child.kill('SIGTERM'); assert.equal(await closed, 143);
  for (const pid of Object.values(pids)) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});


test('rapid lock refusals settle even when the helper exits before filesystem callbacks', { timeout: 5000 }, async t => {
  const paths = await preparedFixture(t); const release = await acquireLock(paths); t.after(release);
  for (let count = 0; count < 20; count++) await assert.rejects(acquireLock(paths), /holds the lock/);
  await release(); await prepare(paths);
});


test('runtime readiness verifies every required reviewer entry file', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'mix-plugin-validation-')); t.after(() => rm(temp, { recursive: true, force: true }));
  const script = join(temp, 'scripts/dev-mix-local.mjs'); await privateMkdir(dirname(script));
  await copyFile(join(repository, 'scripts/dev-mix-local.mjs'), script);
  const copy = join(temp, 'plugins/reviewer'); await cp(pluginRoot, copy, { recursive: true });
  const runtime = join(temp, 'runtime'); await makeRuntime(runtime);
  const manifestPath = join(runtime, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.dependencies['@devneya/dsh-reviewer'] = `file:${copy}`;
  await privateWrite(manifestPath, JSON.stringify(manifest));
  const link = join(runtime, 'node_modules/@devneya/dsh-reviewer'); await rm(link); await symlink(copy, link, 'dir');
  const isolated = await import(pathToFileURL(script).href);
  assert.equal(await isolated.runtimeReady(runtime), true);
  for (const file of ['src/index.js', 'src/config.js', 'src/scheduler.js', 'src/runner.js', 'cordis.patch.yml', 'dsh-plugin.json']) {
    await rm(join(copy, file)); assert.equal(await isolated.runtimeReady(runtime), false, file);
    await copyFile(join(pluginRoot, file), join(copy, file));
  }
});
