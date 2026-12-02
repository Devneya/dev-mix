import { mkdirSync, readFileSync, writeFileSync, lstatSync, linkSync, unlinkSync, renameSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const versions = Object.freeze({
  '@deepseek-ai/dsh': '0.2.2-rc.5',
  '@deepseek-ai/dsh-base': '0.2.2-rc.5',
  '@deepseek-harness-tui/dsh-tui': '0.20.2',
  '@devneya/dsh-reviewer': '0.1.0',
});
export const bundles = Object.freeze(Object.keys(versions).slice(1));
const profileName = 'devneya';
const appDir = dirname(fileURLToPath(import.meta.url));
// A supported, launcher-owned overlay, retained by DSH's config reload path.
// This is configuration, never a transformation of published package bytes.
export const managedPatches = Object.freeze([
  { id: 'tool-plugin-manager', disabled: true },
  { id: 'plugin-manager', disabled: true },
  { id: 'sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: { __jsExpr: 'process.cwd()' } } },
  { id: 'approval', config: { policy: 'ask' } },
]);
export const mandatoryEntries = Object.freeze({
  'dsh-tui': '@deepseek-harness-tui/dsh-tui',
  'working-activity': '@deepseek-harness-tui/dsh-tui/working-activity',
  'devneya-reviewer': '@devneya/dsh-reviewer',
});
const requiredServices = {
  agents: ['list'], llm: ['listModels'], commands: ['list', 'find'], settings: ['mutate'],
  agentPresets: ['list', 'inspectCompositions'],
  sandboxPolicy: ['resolve'], approval: ['effectivePolicy'], credentials: [],
  reviewer: ['getSessionState', 'subscribeState'], tuiPluginHost: [],
  tuiScenes: ['register'], tuiSettingsSections: ['register'], tuiStatus: ['setField', 'registerView'],
};

function regularFile(path) {
  const st = lstatSync(path);
  if (!st.isFile() || st.isSymbolicLink()) throw Error(`Managed configuration must be a regular file: ${path}`);
}
function privateDirectory(path) {
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error(`Managed directory must be a real directory: ${path}`);
}
function optionalRead(path) {
  try { regularFile(path); return readFileSync(path, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
function publish(path, contents, absentOnly = false) {
  const temporary = `${path}.init-${process.pid}-${randomUUID()}`;
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, contents); fsyncSync(fd); } finally { closeSync(fd); }
    if (absentOnly) {
      try { linkSync(temporary, path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    } else renameSync(temporary, path);
  } finally { try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  regularFile(path);
}

export function migrateProfile(current = {}) {
  const copy = structuredClone(current);
  for (const [label, object] of [['package', copy], ['dsh', copy?.dsh ?? {}], ['profile', copy?.dsh?.profile ?? {}]]) {
    if (!object || typeof object !== 'object' || Array.isArray(object)) throw Error(`Invalid ${label} manifest`);
  }
  const previous = copy.dsh?.profile?.bundles ?? [];
  if (!Array.isArray(previous) || previous.some(name => typeof name !== 'string')) throw Error('Invalid profile bundles');
  copy.name ??= 'dsh-profile-devneya';
  copy.private ??= true;
  copy.dependencies ??= {};
  if (typeof copy.dependencies !== 'object' || Array.isArray(copy.dependencies)) throw Error('Invalid profile dependencies');
  Object.assign(copy.dependencies, Object.fromEntries(bundles.map(name => [name, versions[name]])));
  copy.dsh ??= {};
  copy.dsh.profile ??= {};
  copy.dsh.profile.bundles = [...bundles, ...previous.filter(name => !bundles.includes(name))];
  return copy;
}

export function prepareStorage(root, buildId = '') {
  // The Go launcher validates ownership and creates these ancestors. Reject
  // redirected paths before any writes, including legacy profile migrations.
  for (const rel of ['', 'data', 'data/profiles', 'data/sessions', 'cache', 'cache/tmp', 'cache/node']) privateDirectory(join(root, rel));
  const dir = join(root, 'data/profiles', profileName);
  try { privateDirectory(dir); }
  catch (error) { if (error.code !== 'ENOENT') throw error; mkdirSync(dir, { mode: 0o700 }); }
  const manifestPath = join(dir, 'package.json');
  const patchPath = join(dir, 'cordis.patch.yml');
  const configPath = join(dir, 'cordis.yml');
  if (buildId && !/^[a-zA-Z0-9-]{1,128}$/.test(buildId)) throw Error('Invalid dev-mix build identity');
  const managedPath = join(dir, `.dev-mix-managed${buildId ? '-' + buildId : ''}.patch.yml`);
  // Validate every file before changing any of them. Never follow planted links.
  const current = optionalRead(manifestPath);
  for (const path of [patchPath, configPath, managedPath]) optionalRead(path);
  const next = JSON.stringify(migrateProfile(current === undefined ? {} : JSON.parse(current)), null, 2) + '\n';
  if (current === undefined) publish(manifestPath, next, true);
  else if (current !== next) publish(manifestPath, next);
  // Exclusive creation preserves every byte of the user's existing patch.
  publish(patchPath, '[]\n', true);
  publish(configPath, '[]\n', true); // runProfile owns the empty include root.
  const managed = JSON.stringify(managedPatches, null, 2) + '\n';
  if (optionalRead(managedPath) !== managed) publish(managedPath, managed);
  return { dir, managedPath };
}

export function configureEnvironment(env = process.env) {
  for (const name of ['DEVNEYA_HOME', 'DEVNEYA_RUNTIME']) {
    if (!env[name] || !isAbsolute(env[name])) throw Error(`${name} must be an absolute launcher-provided path`);
  }
  if (!env.DEVNEYA_BUILD_ID) throw Error('Missing dev-mix build identity');
  const root = env.DEVNEYA_HOME;
  Object.assign(env, {
    NODE_ENV: 'production', DEVNEYA_MANAGED_BUILD: '1', DSH_HOME: join(root, 'data'),
    DSH_TUI_LANG: 'en', DSH_TUI_PROFILE: profileName,
    // The supported upstream install executor refuses standalone targets
    // before preflight or filesystem writes. /update also remains unavailable
    // because this carrier never supplies profile argv or a runtime profile.
    DSH_TUI_STANDALONE: '1',
    DSH_TUI_SESSION_ROOT: join(root, 'data/sessions'),
    DSH_TUI_HOST_ENTRY_PATH: fileURLToPath(import.meta.url),
    DSH_TUI_UPDATE_ENGINE: '0', DSH_TUI_UPDATE_LAUNCHER: '0',
    NODE_COMPILE_CACHE: join(root, 'cache/node', env.DEVNEYA_BUILD_ID),
    TMPDIR: join(root, 'cache/tmp'), TMP: join(root, 'cache/tmp'), TEMP: join(root, 'cache/tmp'),
  });
  env.DSH_TUI_BACKEND ??= 'dsh';
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.DEVNEYA_TUI_HOME; // Unmodified Chimney stores preferences in real ~/.dsh-tui.
  // Initial inherited bootstrap selectors are cleared by Go Environment(),
  // before Node starts. Do not clear them here: /restart re-enters this script
  // directly and requires its resume, terminal ACK and prompt-sent handoffs.
  return root;
}

export function assertBundles(profile) {
  for (const name of bundles) {
    const skipped = profile.skippedBundles.find(item => item.packageName === name);
    if (skipped || !profile.layers.some(item => item.packageName === name)) {
      throw Error(`Mandatory bundle ${name} failed to load: ${skipped?.reason ?? 'missing from profile'}`);
    }
  }
}
export function assertComposition(rows) {
  for (const [id, name] of Object.entries(mandatoryEntries)) {
    const matches = rows.filter(row => row.id === id);
    // Fail closed on a dynamic disable expression too: doctor deliberately
    // suppresses the screen and cannot prove that expression kept it enabled.
    if (matches.length !== 1 || matches[0].name !== name || matches[0].disabled != null && matches[0].disabled !== false) {
      throw Error(`Mandatory component ${id} is missing, replaced, duplicated or disabled`);
    }
  }
}

export function managedPresetConfig(config) {
  const copy = structuredClone(config);
  const protect = rows => {
    if (!Array.isArray(rows)) throw Error('Managed preset requires a declarative plugin list');
    for (const row of rows) {
      if (['@deepseek-ai/dsh-plugin-manager', '@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-plugin-market/tools'].includes(row.name)) row.disabled = true;
      if (row.group === true) protect(row.config);
    }
  };
  protect(copy?.plugins);
  return copy;
}

function presetPatches(boot, rows, require) {
  // Declare the shipped presets through the public dsh-agent-preset profile
  // configuration seam. Chimney yields to declared seats. Their published
  // child configuration supplies the baseline; our own config disables only
  // package installation tools, including those outside the Host Loader tree.
  // This changes no upstream files, plugin implementations or service methods.
  return ['standard', 'ptc', 'minimal', 'cordis'].map(id => {
    const rowId = `preset-${id}`;
    const existing = rows.filter(row => row.id === rowId);
    if (existing.length > 1) throw Error(`Duplicate managed preset ${id}`);
    const original = existing[0] ?? boot.composeEntries([boot.loadOverlayPatches('dev-mix', require.resolve(`@deepseek-ai/dsh-web-app/presets/${id}.patch.yml`))])[0];
    if (original.name !== '@deepseek-ai/dsh-agent-preset' || original.config?.id !== id) throw Error(`Invalid managed preset ${id}`);
    const config = managedPresetConfig(original.config);
    return existing.length ? { id: rowId, config } : { insert: [{ ...original, config }] };
  });
}
export function assertActivation(ctx, { headless = false } = {}) {
  const loader = ctx.get('loader', false);
  if (ctx.fiber.state !== 2 || !loader) throw Error('Application root did not activate');
  const entries = [...loader.entries()];
  for (const [id, name] of Object.entries(mandatoryEntries)) {
    if (headless && id === 'dsh-tui') continue;
    const matches = entries.filter(entry => entry.options.id === id);
    const row = matches[0];
    if (matches.length !== 1 || row.options.name !== name || row.disabled || row.fiber?.state !== 2) {
      throw Error(`Mandatory component ${id} did not activate`);
    }
  }
  for (const id of ['tool-plugin-manager', 'plugin-manager']) {
    if (entries.some(entry => entry.options.id === id && !entry.disabled)) throw Error(`Managed installer ${id} must be disabled`);
  }
  for (const [name, methods] of Object.entries(requiredServices)) {
    const service = ctx.get(name, false);
    if (!service || methods.some(method => typeof service[method] !== 'function')) throw Error(`Required service ${name} is unavailable`);
  }
  const policy = ctx.get('sandboxPolicy', false).resolve();
  if (policy.mode !== 'workspace-write' || !isAbsolute(policy.workspaceRoot) || ctx.get('approval', false).config?.policy !== 'ask') {
    throw Error('Managed initial permissions must be workspace-write/ask');
  }
  return entries.find(entry => entry.options.id === 'devneya-reviewer');
}

async function hostModules() {
  const manifest = fileURLToPath(import.meta.resolve('@deepseek-harness-tui/dsh-tui/package.json'));
  const root = join(dirname(manifest), 'lib/types');
  const load = path => import(pathToFileURL(join(root, path)).href);
  return {
    React: createRequire(manifest)('react'), ui: await load('ui.js'),
    instances: (await load('ink/instances.js')).default,
    ...await load('dsh-adapter/admission-loader.js'),
    ...await load('dsh-adapter/component-identity.js'),
    ...await load('dsh-adapter/decision-guard.js'),
    ...await load('dsh-adapter/scenes.js'),
    ...await load('dsh-adapter/settings-sections.js'),
  };
}

async function verifyHostPeers(host) {
  // Exercise Chimney's own renderer and its actual React, rather than resolving
  // an unrelated root-level Ink/React package or trusting version strings.
  const { PassThrough, Writable } = await import('node:stream');
  const stdout = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const stderr = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const stdin = new PassThrough();
  Object.assign(stdout, { columns: 40, rows: 4, isTTY: true });
  Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let instance;
  try {
    instance = host.ui.renderSync(host.React.createElement(host.ui.Text, null, 'dev-mix doctor'), {
      stdout, stderr, stdin, exitOnCtrlC: false, patchConsole: false, terminalImages: false,
    });
    await waitUntil(() => Boolean(host.instances.get(stdout)?.frontFrame?.screen), 'host React/Ink frame', 5000);
  } finally { instance?.unmount(); stdin.destroy(); stdout.destroy(); stderr.destroy(); }
}

export async function probeHostPeers() {
  await verifyHostPeers(await hostModules());
}

async function waitUntil(check, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (true) {
    if (check()) return;
    if (Date.now() >= end) throw Error(`Timed out waiting for ${label}`);
    await delay(50);
  }
}

async function readiness(ctx, host, headless) {
  const reviewer = assertActivation(ctx, { headless });
  host.armAdmissionLoader(ctx);
  ctx.emit('devneya/reviewer-ui-ready');
  const identity = host.componentIdentityOf(reviewer.fiber.ctx);
  if (identity?.componentId !== 'devneya.reviewer' || identity.version !== versions['@devneya/dsh-reviewer']) {
    throw Error('Mandatory reviewer was not admitted by the Chimney host');
  }
  await waitUntil(() => host.decisionHandlersOf(ctx, 'tui/session-switched')
    .filter(row => row.componentId === identity.componentId && row.activationId === identity.activationId).length === 1,
  'mandatory reviewer foreground subscription');
  if (!host.getHostSceneRuntime(ctx.get('tuiScenes', false))?.list().some(scene => scene.id === 'devneya-mix')
    || !host.getHostSettingsSections(ctx.get('tuiSettingsSections', false))?.list().some(section => section.ns === 'devneya-reviewer')
    || !ctx.get('commands', false).find(undefined, 'mix')) {
    throw Error('Mandatory reviewer UI registrations are unavailable');
  }
  // The front-door row schedules an asynchronous runtime after Loader settles.
  // Require its first flushed Ink frame, not just row state. The first-run
  // launchpad need not create an agent until the user enters a command.
  if (!headless) await waitUntil(() => {
    assertActivation(ctx);
    return Boolean(host.instances.get(process.stdout)?.frontFrame?.screen);
  }, 'mandatory frontend frame');
}

export async function main(args = process.argv.slice(2)) {
  const root = configureEnvironment();
  process.report.excludeNetwork = true;
  if (process.platform !== 'win32') process.umask(0o077);
  const { dir, managedPath } = prepareStorage(root, process.env.DEVNEYA_BUILD_ID);
  const boot = await import('@deepseek-ai/dsh-app-boot');
  // The carrier declares reviewer + official bundles. Its installation scope
  // supplies the ordinary reviewer package and all peers, never user packages.
  const anchor = join(appDir, 'package.json');
  const profile = boot.loadProfileDirectory('dev-mix', dir, anchor);
  assertBundles(profile);
  const context = { dir, patchPath: profile.patchPath, installAnchor: anchor, home: process.env.DSH_HOME, overlays: [] };
  const rows = boot.composeEntries([boot.readProfilePatches('dev-mix', context, profile)]);
  assertComposition(rows);
  const shippedPatches = [...managedPatches, ...presetPatches(boot, rows, createRequire(import.meta.url))];
  publish(managedPath, JSON.stringify(shippedPatches, null, 2) + '\n');
  const doctor = args.length === 1 && args[0] === '--devneya-doctor';
  // User arguments never become DSH launcher flags. In particular argv contains
  // NO --profile; Chimney therefore leaves /update unavailable in this carrier.
  if (args.some(arg => arg === '--profile' || arg.startsWith('--profile='))) throw Error('dev-mix owns its embedded profile');
  const checks = [];
  const check = (name, ok, detail) => { checks.push({ name, ok, ...(detail ? { detail } : {}) }); };
  for (const [name, expected] of Object.entries(versions)) {
    const manifest = JSON.parse(readFileSync(fileURLToPath(import.meta.resolve(name + '/package.json')), 'utf8'));
    if (manifest.name !== name || manifest.version !== expected) throw Error(`Bundled ${name} must be exactly ${expected}`);
    check(name, true);
  }
  const host = await hostModules();
  if (doctor) {
    const resolution = await boot.createRuntimeResolution({ profile, installAnchor: anchor, home: process.env.DSH_HOME });
    check('profile', true);
    check('application-resolution', Object.entries(versions).every(([name, version]) => resolution.entries.some(item => item.name === name && item.version === version && item.scope === 'installation')));
    const tuiManifest = fileURLToPath(import.meta.resolve('@deepseek-harness-tui/dsh-tui/package.json'));
    const { pnpmProfileAdd } = await import(pathToFileURL(join(dirname(tuiManifest), 'lib/types/dsh-adapter/install/pnpm-profile-add.js')).href);
    check('managed-sdk-install-target', pnpmProfileAdd.resolveTarget().kind === 'standalone');
    const req = createRequire(import.meta.url);
    const bootRequire = createRequire(req.resolve('@deepseek-ai/dsh-app-boot'));
    const resolver = await import(pathToFileURL(bootRequire.resolve('resolve.exports')).href);
    check('resolve.exports/imports', typeof resolver.imports === 'function');
    // Import both real plugin factories before boot; headless doctor does not
    // claim that it opened the interactive frontend.
    await import('@deepseek-harness-tui/dsh-tui');
    const reviewer = await import('@devneya/dsh-reviewer');
    check('reviewer-package', typeof reviewer.apply === 'function' && Boolean(reviewer.Config));
    const reviewerRequire = createRequire(fileURLToPath(import.meta.resolve('@devneya/dsh-reviewer/package.json')));
    check('reviewer-host-peers', Object.entries({ '@deepseek-ai/dsh': versions['@deepseek-ai/dsh'], '@deepseek-ai/schemastery': '3.19.0' })
      .every(([name, version]) => JSON.parse(readFileSync(reviewerRequire.resolve(name + '/package.json'), 'utf8')).version === version));
    try {
      // Renderer cleanup writes terminal reset bytes to the process streams.
      // Keep that exercise in a child so doctor stdout remains JSON.
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      await promisify(execFile)(process.execPath, ['--input-type=module', '--eval',
        `const { probeHostPeers } = await import(${JSON.stringify(import.meta.url)}); await probeHostPeers();`], { timeout: 10000 });
      check('host-react-ink', true);
    }
    catch { check('host-react-ink', false, 'Host React/Ink render failed'); }
    for (const name of ['node-pty', 'koffi', 'sharp']) {
      try {
        const mod = req(name);
        if (name === 'sharp') await mod({ create: { width: 1, height: 1, channels: 3, background: 'black' } }).png().toBuffer();
        if (name === 'koffi' && typeof mod.load !== 'function' || name === 'node-pty' && typeof mod.spawn !== 'function') throw Error('Missing native entrypoint');
        check(name, true);
      } catch { check(name, false, 'Required native module failed to load'); }
    }
    check('bundled-node', process.versions.node === '24.22.0');
    // Supported configuration disables only the screen for diagnostic boot.
    // The original composition was audited above, so a user-disabled front door
    // cannot be hidden by this diagnostic-only override.
  }
  // Different embedded builds must never race over a shared overlay's preset
  // configuration during an update or a restart of a still-running old build.
  const bootPatch = doctor ? join(dir, `.dev-mix-doctor-${process.env.DEVNEYA_BUILD_ID}.patch.yml`) : managedPath;
  if (doctor) {
    optionalRead(bootPatch);
    publish(bootPatch, JSON.stringify([...shippedPatches, { id: 'dsh-tui', disabled: true }]) + '\n');
  }
  const { runProfile } = await import('@deepseek-ai/dsh/profile-boot');
  let application;
  try {
    application = await runProfile({ environment: boot.loadLayeredEnv('dsh'), profile: profileName,
      patchFiles: [bootPatch], args: doctor ? [] : args,
      resolvedProfile: { profile, installAnchor: anchor } });
    await readiness(application.ctx, host, doctor);
    if (doctor) {
      check('required-services-and-reviewer-readiness', true);
      await application.shutdown.shutdown(checks.every(item => item.ok) ? 0 : 1);
      process.stdout.write(JSON.stringify(checks) + '\n');
      return checks.every(item => item.ok) ? 0 : 1;
    }
    return 0;
  } catch (error) {
    // DSH/Chimney can otherwise leave a mounted screen, timers or subprocesses
    // after an optional/disabled-row failure. Dispose through bounded shutdown.
    await application?.shutdown.shutdown(1);
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(); }
  catch (error) {
    process.stderr.write(`dev-mix: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
