// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bundles, launchSpec, localPaths, migrateProfile, parseArgs, pluginRoot, prepare, repository, runtimeReady, versions } from '../scripts/dev-mix-local.mjs';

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

test('boot uses released runProfile, isolated environment and explicit runtime anchor', () => {
  const paths = localPaths({ DEV_MIX_HOME: '/example/mix' }, '/example/home');
  const spec = launchSpec(paths, { cwd: '/invoking/project', resume: 'session' },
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
  assert.match(spec.args.at(-1), /installAnchor: "\/example\/mix\/runtime\/node_modules\/@deepseek-ai\/dsh\/package.json"/);
});

test('cold launch clears inherited resume targets', () => {
  const paths = localPaths({ DEV_MIX_HOME: '/example/mix' }, '/example/home');
  const spec = launchSpec(paths, { cwd: '/project' }, { DSH_TUI_RESUME_SESSION: 'foreign' });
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

// Reuse a miniature installed tree: these tests must never invoke npm/network.
async function preparedFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'mix-prepare-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = localPaths({ DEV_MIX_HOME: root });
  await writeFile(join(root, '.dev-mix-local-v1'), 'dev-mix local runtime v1\n');
  await mkdir(paths.runtime);
  await writeFile(join(paths.runtime, 'package.json'), JSON.stringify({
    name: 'dev-mix-local-runtime', private: true, type: 'module',
    dependencies: { ...versions, '@devneya/dsh-reviewer': `file:${pluginRoot}` },
  }));
  for (const [name, version] of Object.entries(versions)) {
    const dir = join(paths.runtime, 'node_modules', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ version }));
  }
  await mkdir(join(paths.runtime, 'node_modules/@devneya'));
  await symlink(pluginRoot, join(paths.runtime, 'node_modules/@devneya/dsh-reviewer'), 'dir');
  return paths;
}

test('preparation reuses the runtime and migrates a profile without touching Settings', async t => {
  const paths = await preparedFixture(t);
  await mkdir(paths.profile, { recursive: true });
  const manifest = { name: 'custom', dsh: { profile: { bundles: ['custom'] } }, custom: { keep: true } };
  await writeFile(join(paths.profile, 'package.json'), JSON.stringify(manifest));
  const patch = '# user settings\n- id: devneya-reviewer\n  config:\n    enabled: false\n';
  await writeFile(join(paths.profile, 'cordis.patch.yml'), patch);
  assert.equal(await runtimeReady(paths.runtime), true);
  await prepare(paths);
  await prepare(paths);
  assert.deepEqual(JSON.parse(await readFile(join(paths.profile, 'package.json'), 'utf8')), migrateProfile(manifest));
  assert.equal(await readFile(join(paths.profile, 'cordis.patch.yml'), 'utf8'), patch);
  assert.deepEqual((await readdir(paths.root)).sort(), ['.dev-mix-local-v1', 'data', 'home', 'runtime']);
});

test('runtime validation rejects a wrong pin or an unrelated reviewer link', async t => {
  const paths = await preparedFixture(t);
  const manifest = join(paths.runtime, 'node_modules/@deepseek-ai/dsh/package.json');
  await writeFile(manifest, JSON.stringify({ version: '0.2.0-rc.2' }));
  assert.equal(await runtimeReady(paths.runtime), false);
  await writeFile(manifest, JSON.stringify({ version: versions['@deepseek-ai/dsh'] }));
  const link = join(paths.runtime, 'node_modules/@devneya/dsh-reviewer');
  await rm(link);
  await symlink(repository, link, 'dir');
  assert.equal(await runtimeReady(paths.runtime), false);
});

test('preparation preserves unrelated profile dependencies and releases its lock on failure', async t => {
  const paths = await preparedFixture(t);
  await mkdir(join(paths.profile, 'node_modules'), { recursive: true });
  await writeFile(join(paths.profile, 'node_modules/keep'), 'user dependency');
  await assert.rejects(prepare(paths), /unrelated profile node_modules/);
  assert.equal(await readFile(join(paths.profile, 'node_modules/keep'), 'utf8'), 'user dependency');
  assert.equal((await readdir(paths.root)).includes('.prepare-lock'), false);
});

test('concurrent preparation refuses the existing lock without removing it', async t => {
  const paths = await preparedFixture(t);
  await mkdir(join(paths.root, '.prepare-lock'));
  await assert.rejects(prepare(paths), { code: 'EEXIST' });
  assert.equal((await readdir(paths.root)).includes('.prepare-lock'), true);
});
