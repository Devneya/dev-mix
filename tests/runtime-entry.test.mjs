import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, symlinkSync, lstatSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertActivation, assertBundles, assertComposition, bundles, configureEnvironment, managedPatches, mandatoryEntries, managedPresetConfig, migrateProfile, prepareStorage } from '../runtime/entry.mjs';

function storage(t) {
  const root = mkdtempSync(join(tmpdir(), 'dev-mix-entry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of ['data/profiles', 'data/sessions', 'cache/tmp', 'cache/node']) mkdirSync(join(root, path), { recursive: true, mode: 0o700 });
  return root;
}

test('migrates the legacy manifest preserving custom fields and ordered custom bundles', () => {
  const current = { name: 'dsh-profile-devneya', private: true, dependencies: { custom: '1.2.3' }, dsh: { profile: { bundles: [bundles[0], 'custom', bundles[1], bundles[0]], custom: true }, custom: 1 } };
  const before = structuredClone(current);
  const next = migrateProfile(current);
  assert.deepEqual(next.dsh.profile.bundles, [...bundles, 'custom']);
  assert.equal(next.dsh.profile.custom, true);
  assert.equal(next.dsh.custom, 1);
  assert.deepEqual(next.dependencies, { ...current.dependencies, ...Object.fromEntries(bundles.map(name => [name, name === '@deepseek-ai/dsh-base' ? '0.2.2-rc.5' : name === '@devneya/dsh-reviewer' ? '0.1.0' : '0.20.2'])) });
  assert.deepEqual(current, before);
  assert.deepEqual(migrateProfile(next), next);
});
for (const current of [null, [], { dsh: [] }, { dsh: { profile: [] } }, { dsh: { profile: { bundles: 'bad' } } }, { dsh: { profile: { bundles: [12] } } }]) {
  test(`rejects invalid manifest ${JSON.stringify(current)}`, () => assert.throws(() => migrateProfile(current), /Invalid/));
}

test('storage migration preserves exact user patch bytes, settings and sessions across repeated starts', t => {
  const root = storage(t);
  const dir = join(root, 'data/profiles/devneya');
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ custom: 'keep', dsh: { profile: { bundles: bundles.slice(0, 2) } } }));
  const patch = '# user comments stay byte-for-byte\n- id: devneya-reviewer\n  config:\n    enabled: false\n';
  writeFileSync(join(dir, 'cordis.patch.yml'), patch);
  writeFileSync(join(root, 'data/sessions/sentinel'), 'keep session');
  writeFileSync(join(root, 'data/credentials.json'), 'keep credential fixture');
  prepareStorage(root);
  prepareStorage(root);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'package.json'))).dsh.profile.bundles, bundles);
  assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'))).custom, 'keep');
  assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), patch);
  assert.equal(readFileSync(join(root, 'data/sessions/sentinel'), 'utf8'), 'keep session');
  assert.equal(readFileSync(join(root, 'data/credentials.json'), 'utf8'), 'keep credential fixture');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, '.dev-mix-managed.patch.yml'))), managedPatches);
  assert.equal(readdirSync(dir).some(name => name.includes('.init-')), false);
});

for (const name of ['package.json', 'cordis.patch.yml', 'cordis.yml', '.dev-mix-managed.patch.yml']) {
  test(`rejects symlinked ${name} before migration without touching its target`, t => {
    const root = storage(t);
    const dir = join(root, 'data/profiles/devneya');
    mkdirSync(dir);
    const sentinel = join(root, 'sentinel');
    writeFileSync(sentinel, 'keep bytes');
    symlinkSync(sentinel, join(dir, name));
    assert.throws(() => prepareStorage(root), /regular file/);
    assert.equal(readFileSync(sentinel, 'utf8'), 'keep bytes');
    assert(lstatSync(join(dir, name)).isSymbolicLink());
    assert.deepEqual(readdirSync(dir), [name]);
  });
}

test('refuses symlinked profile directory and corrupt manifests before writing', t => {
  const root = storage(t);
  const dir = join(root, 'data/profiles/devneya');
  mkdirSync(join(root, 'foreign'));
  symlinkSync(join(root, 'foreign'), dir, 'dir');
  assert.throws(() => prepareStorage(root), /real directory/);
  assert.deepEqual(readdirSync(join(root, 'foreign')), []);
  rmSync(dir);
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), '{invalid');
  assert.throws(() => prepareStorage(root), SyntaxError);
  assert.deepEqual(readdirSync(dir), ['package.json']);
});

test('pins DSH storage/language, preserves real HOME/USERPROFILE and internal restart handoffs', () => {
  const env = { DEVNEYA_HOME: '/owned', DEVNEYA_RUNTIME: '/runtime', DEVNEYA_BUILD_ID: 'test', HOME: '/real', USERPROFILE: 'C:/real', SSH_AUTH_SOCK: '/ssh', DSH_HOME: '/foreign', DSH_TUI_LANG: 'zh', DSH_TUI_SESSION_ROOT: '/foreign', DSH_TUI_HOST_ENTRY_PATH: '/foreign/entry', NODE_OPTIONS: '--bad', NODE_PATH: '/bad', DEVNEYA_TUI_HOME: '/legacy', DSH_TUI_RESUME_SESSION: 'internal-session', DSH_TUI_RESTART_CHILD: '1', DSH_TUI_HANDOFF_ACK_FD: '3', DSH_TUI_LAUNCH_PROMPT_SENT: '1' };
  configureEnvironment(env);
  assert.equal(env.HOME, '/real'); assert.equal(env.USERPROFILE, 'C:/real'); assert.equal(env.SSH_AUTH_SOCK, '/ssh');
  assert.equal(env.DSH_HOME, '/owned/data'); assert.equal(env.DSH_TUI_SESSION_ROOT, '/owned/data/sessions'); assert.equal(env.DSH_TUI_LANG, 'en');
  assert.equal(env.DSH_TUI_STANDALONE, '1');
  assert.notEqual(env.DSH_TUI_HOST_ENTRY_PATH, '/foreign/entry');
  assert.equal(env.DSH_TUI_RESUME_SESSION, 'internal-session'); assert.equal(env.DSH_TUI_HANDOFF_ACK_FD, '3'); assert.equal(env.DSH_TUI_RESTART_CHILD, '1'); assert.equal(env.DSH_TUI_LAUNCH_PROMPT_SENT, '1');
  for (const name of ['NODE_OPTIONS', 'NODE_PATH', 'DEVNEYA_TUI_HOME']) assert.equal(env[name], undefined);
});

test('fails on skipped/missing mandatory bundles even if other layers exist', () => {
  const profile = { skippedBundles: [], layers: bundles.map(packageName => ({ packageName })) };
  assertBundles(profile);
  for (const name of bundles) {
    assert.throws(() => assertBundles({ ...profile, skippedBundles: [{ packageName: name, reason: 'load failure' }] }), /Mandatory bundle.*load failure/);
    assert.throws(() => assertBundles({ ...profile, layers: profile.layers.filter(layer => layer.packageName !== name) }), /Mandatory bundle/);
  }
});

const rows = () => Object.entries(mandatoryEntries).map(([id, name]) => ({ id, name }));
test('composition rejects disabled, missing, replaced and duplicate mandatory frontend/reviewer', () => {
  assertComposition(rows());
  for (const id of Object.keys(mandatoryEntries)) {
    assert.throws(() => assertComposition(rows().filter(row => row.id !== id)), /Mandatory component/);
    assert.throws(() => assertComposition(rows().map(row => row.id === id ? { ...row, disabled: true } : row)), /Mandatory component/);
    assert.throws(() => assertComposition(rows().map(row => row.id === id ? { ...row, name: 'foreign' } : row)), /Mandatory component/);
    assert.throws(() => assertComposition([...rows(), rows().find(row => row.id === id)]), /Mandatory component/);
  }
});

test('activation refuses actual disabled expressions, failed/pending fibers and missing services', () => {
  const services = { agents: { list() {} }, llm: { listModels() {} }, commands: { list() {}, find() {} }, settings: { mutate() {} }, agentPresets: { list() {}, inspectCompositions() {} }, sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/workspace' }) }, approval: { effectivePolicy() {}, config: { policy: 'ask' } }, credentials: {}, reviewer: { getSessionState() {}, subscribeState() {} }, tuiPluginHost: {}, tuiScenes: { register() {} }, tuiSettingsSections: { register() {} }, tuiStatus: { setField() {}, registerView() {} } };
  const entries = rows().map(options => ({ options, disabled: false, fiber: { state: 2 } }));
  const ctx = { fiber: { state: 2 }, get(name) { return name === 'loader' ? { entries: () => entries } : services[name]; } };
  assertActivation(ctx);
  for (const entry of entries) {
    for (const state of [undefined, 0, 1, 3, 4, 5]) { entry.fiber.state = state; assert.throws(() => assertActivation(ctx), /did not activate/); }
    entry.fiber.state = 2;
    entry.disabled = true; assert.throws(() => assertActivation(ctx), /did not activate/); entry.disabled = false;
  }
  entries.push({ options: { id: 'plugin-manager' }, disabled: false });
  assert.throws(() => assertActivation(ctx), /installer/); entries.pop();
  const reviewer = services.reviewer; delete services.reviewer;
  assert.throws(() => assertActivation(ctx), /Required service reviewer/); services.reviewer = reviewer;
  services.approval.config.policy = 'never';
  assert.throws(() => assertActivation(ctx), /initial permissions/);
});


test('shipped preset config disables nested installers without changing the baseline or other tool configuration', () => {
  const config = { id: 'standard', plugins: [{ id: 'ordinary', name: '@deepseek-ai/dsh-tool-bash', disabled: { __jsExpr: "process.platform === 'win32'" } }, { id: 'nested', group: true, config: [{ id: 'tool-plugin-manager', name: '@deepseek-ai/dsh-plugin-manager/tools', disabled: { __jsExpr: "!ctx.get('profileContext')" } }, { id: 'tool-plugin-market', name: '@deepseek-ai/dsh-plugin-market/tools' }] }] };
  const before = structuredClone(config);
  const managed = managedPresetConfig(config);
  assert.deepEqual(config, before);
  assert.deepEqual(managed.plugins[0], before.plugins[0]);
  assert(managed.plugins[1].config.every(row => row.disabled === true));
  assert.throws(() => managedPresetConfig({ plugins: { __jsExpr: 'dynamic' } }), /declarative plugin list/);
});


test('separate embedded builds retain separate managed overlays', t => {
  const root = storage(t);
  const first = prepareStorage(root, 'first-build');
  const second = prepareStorage(root, 'second-build');
  assert.notEqual(first.managedPath, second.managedPath);
  assert.deepEqual(JSON.parse(readFileSync(first.managedPath)), managedPatches);
  assert.throws(() => prepareStorage(root, '../escape'), /Invalid dev-mix build identity/);
});
