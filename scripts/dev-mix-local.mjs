#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { constants, existsSync, lstatSync, realpathSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { link, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, stat, symlink } from 'node:fs/promises';
import { constants as osConstants, homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const pluginRoot = join(repository, 'plugins/reviewer');
export const versions = Object.freeze({
  '@deepseek-ai/dsh': '0.2.2-rc.5',
  '@deepseek-ai/dsh-base': '0.2.2-rc.5',
  '@deepseek-harness-tui/dsh-tui': '0.20.2',
  '@deepseek-ai/schemastery': '3.19.0',
});
export const bundles = Object.freeze([
  '@deepseek-ai/dsh-base', '@deepseek-harness-tui/dsh-tui', '@devneya/dsh-reviewer',
]);
const marker = '.dev-mix-local-v1';
const markerContent = 'dev-mix local runtime v1\n';
const profileName = 'dev-mix-local';
const help = `Usage: dev-mix-local.mjs [--prepare] [--refresh] [--cwd DIR] [--resume ID]
       dev-mix-local.mjs --help

--prepare    Install/migrate the local runtime and profile, then exit.
--refresh    Reinstall the pinned official packages before preparing/launching.
--cwd DIR    Use DIR as workspace (default: invoking directory).
--resume ID  Resume a saved Chimney session.
DEV_MIX_HOME must be absolute, private, and separate from DSH/release data.
Default: $XDG_DATA_HOME/dev-mix-local or ~/.local/share/dev-mix-local.
Requires Node >=24.9, npm and POSIX flock; first preparation needs registry access.
Chimney selects the containing Git worktree root as its workspace when present.
Refresh publishes a new generation; old generations are retained for running sessions.
`;

export function parseArgs(args, cwd = process.cwd()) {
  const result = { cwd, prepare: false, refresh: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') result.help = true;
    else if (arg === '--prepare') result.prepare = true;
    else if (arg === '--refresh') result.refresh = true;
    else if (arg === '--cwd' || arg === '--resume') {
      const value = args[++i];
      if (!value || value.startsWith('-')) throw Error(`${arg} requires a value`);
      if (arg === '--cwd') result.cwd = resolve(cwd, value);
      else result.resume = value;
    } else throw Error(`Unknown argument: ${arg}`);
  }
  return result;
}

const within = (path, parent) => path === parent || path.startsWith(parent + sep);
// Resolve existing ancestors too: aliases must not bypass the data boundaries.
function canonical(path) {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(canonical(parent), relative(parent, path));
}

export function localPaths(env = process.env, userHome = homedir()) {
  const value = env.DEV_MIX_HOME;
  if (value !== undefined && (!value || !isAbsolute(value))) throw Error('DEV_MIX_HOME must be absolute');
  const data = isAbsolute(env.XDG_DATA_HOME ?? '') ? env.XDG_DATA_HOME : join(userHome, '.local/share');
  const requested = resolve(value ?? join(data, 'dev-mix-local'));
  try { if (lstatSync(requested).isSymbolicLink()) throw Error('DEV_MIX_HOME cannot be a symlink'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const root = canonical(requested);
  const home = canonical(resolve(userHome));
  const forbidden = [join(home, '.dsh'), join(home, '.dsh-tui'), join(home, '.local/share/devneya'),
    join(home, 'Library/Application Support/devneya'), join(data, 'devneya'), repository,
    ...[env.DSH_HOME, env.DSH_TUI_SESSION_ROOT, env.DEVNEYA_HOME, env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'devneya')]
      .filter(path => path && isAbsolute(path))];
  if (root === dirname(root) || root === home || forbidden.some(path => { const protectedPath = canonical(resolve(path)); return within(root, protectedPath) || within(protectedPath, root); })) {
    throw Error('DEV_MIX_HOME must be separate from home, DSH, release data and the source checkout');
  }
  return { root, runtime: join(root, 'runtime'), dshHome: join(root, 'data'),
    home: join(root, 'home'), sessions: join(root, 'data/sessions'), profile: join(root, 'data/profiles', profileName) };
}

export function migrateProfile(current = {}) {
  const copy = structuredClone(current);
  for (const [label, object] of [['package', copy], ['dsh', copy.dsh ?? {}], ['profile', copy.dsh?.profile ?? {}]]) {
    if (!object || typeof object !== 'object' || Array.isArray(object)) throw Error(`Invalid ${label} manifest`);
  }
  const existing = copy.dsh?.profile?.bundles ?? [];
  if (!Array.isArray(existing) || existing.some(name => typeof name !== 'string')) throw Error('Invalid profile bundles');
  copy.name ??= 'dev-mix-local-profile';
  copy.private ??= true;
  copy.dsh ??= {};
  copy.dsh.profile ??= {};
  // Keep custom bundles in order; ensure our required stack is ordered once.
  copy.dsh.profile.bundles = [...bundles, ...existing.filter(name => !bundles.includes(name))];
  return copy;
}

const dependencies = { ...versions, '@devneya/dsh-reviewer': `file:${pluginRoot}` };
const runtimeManifest = { name: 'dev-mix-local-runtime', private: true, type: 'module', dependencies };
const uid = process.getuid?.();
const missing = error => error.code === 'ENOENT';
async function maybeStat(path) { try { return await lstat(path); } catch (error) { if (!missing(error)) throw error; } }
async function privateDir(path, create = false) {
  let info = await maybeStat(path);
  if (!info && create) { await mkdir(path, { mode: 0o700 }); info = await lstat(path); }
  if (!info) return;
  if (!info.isDirectory() || info.isSymbolicLink() || uid !== undefined && info.uid !== uid || (info.mode & 0o777) !== 0o700) {
    throw Error(`Managed directory must be owned, private (0700), and not a symlink: ${path}`);
  }
}
async function regularFile(path, { optional = false, privateMode = true } = {}) {
  const info = await maybeStat(path);
  if (!info && optional) return false;
  if (!info?.isFile() || uid !== undefined && info.uid !== uid || privateMode && (info.mode & 0o077)) {
    throw Error(`Managed file must be owned, private, and not a symlink: ${path}`);
  }
  return true;
}
async function readOwned(path) {
  await regularFile(path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return await file.readFile('utf8'); } finally { await file.close(); }
}
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));

// Unique exclusive files prevent following a pre-planted fixed .tmp symlink.
export async function publishFile(path, content) {
  await regularFile(path, { optional: true });
  const temporary = join(dirname(path), `.publish-${randomUUID()}`);
  const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(content); await file.sync(); await file.close();
    await rename(temporary, path);
    const directory = await open(dirname(path), constants.O_RDONLY);
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await file.close(); await rm(temporary, { force: true }); }
}

// flock operates on an inherited descriptor. The holder reads our pipe, so
// SIGKILL/OOM closes it and releases the kernel lock without stale PID races.
export async function acquireLock(paths) {
  const path = join(paths.root, '.prepare-lock');
  await regularFile(path, { optional: true });
  const file = await open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  const child = spawn('sh', ['-c', "command -v flock >/dev/null || exit 69\nflock -n 3 || exit 73\nprintf 'locked\\n'\ncat >/dev/null"],
    { stdio: ['pipe', 'pipe', 'pipe', file.fd] });
  let output = '';
  let errors = '';
  const ready = Promise.withResolvers();
  const closed = Promise.withResolvers();
  child.stdout.on('data', data => { output += data; if (output.includes('locked\n')) ready.resolve(); });
  child.stderr.on('data', data => { errors += data; });
  child.once('error', error => { ready.reject(error); closed.resolve(); });
  child.once('close', code => {
    ready.reject(Error(code === 73 ? 'Another local runtime preparation holds the lock' : `flock helper exited ${code}: ${errors.trim()}`));
    closed.resolve();
  });
  // Install listeners before yielding: a refused helper may exit immediately.
  // Observe refusal immediately, before close() can yield to an already-exited
  // helper. Otherwise Node reports an unhandled rejection before the await.
  try { await Promise.all([file.close(), ready.promise]); }
  catch (error) { child.stdin.destroy(); await closed.promise; throw error; }
  let released = false;
  return async () => { if (!released) { released = true; child.stdin.end(); } await closed.promise; };
}

export const runtimeFiles = Object.freeze([
  '@deepseek-ai/dsh/lib/profile-boot.js', '@deepseek-ai/dsh-app-boot/lib/index.js',
  '@deepseek-ai/dsh-base/cordis.patch.yml',
  '@deepseek-harness-tui/dsh-tui/cordis.patch.yml',
  '@deepseek-harness-tui/dsh-tui/lib/types/dsh-adapter/admission-loader.js',
  '@deepseek-harness-tui/dsh-tui/lib/types/dsh-adapter/plugin.js',
]);
export const hostPeers = Object.freeze(['@deepseek-ai/dsh/profile-boot', '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/schemastery', '@deepseek-ai/cordis']);
export async function runtimeReady(runtime) {
  try {
    await privateDir(runtime);
    const modules = join(runtime, 'node_modules');
    if (!(await lstat(modules)).isDirectory() || (await lstat(modules)).isSymbolicLink()) return false;
    await regularFile(join(runtime, 'package.json'));
    if (!isDeepStrictEqual(await readJson(join(runtime, 'package.json')), runtimeManifest)) return false;
    for (const [name, version] of Object.entries(versions)) {
      const manifest = join(modules, name, 'package.json');
      if (!(await lstat(manifest)).isFile() || !within(realpathSync(manifest), realpathSync(runtime))) return false;
      if ((await readJson(join(modules, name, 'package.json'))).version !== version) return false;
    }
    for (const file of runtimeFiles) {
      const path = join(modules, file);
      if (!(await lstat(path)).isFile() || !within(realpathSync(path), realpathSync(runtime))) return false;
    }
    const require = createRequire(join(modules, '@deepseek-ai/dsh/package.json'));
    for (const peer of hostPeers) {
      const entry = require.resolve(peer);
      if (!(await lstat(entry)).isFile() || !within(realpathSync(entry), realpathSync(modules))) return false;
    }
    if (realpathSync(join(modules, '@devneya/dsh-reviewer')) !== realpathSync(pluginRoot)) return false;
    const plugin = await readJson(join(pluginRoot, 'package.json'));
    for (const file of [plugin.exports['.'], plugin.dsh.bundle.patch, 'dsh-plugin.json', 'src/config.js', 'src/scheduler.js', 'src/runner.js']) {
      if (!(await lstat(join(pluginRoot, file))).isFile()) return false;
    }
    return true;
  } catch { return false; }
}

export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== 'win32' && options.detached !== false;
    const child = spawn(command, args, { stdio: 'inherit', detached: grouped, ...options });
    let receivedSignal;
    const terminate = signal => {
      try {
        if (grouped && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    const handlers = new Map(['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => {
      const handler = () => { receivedSignal = signal; terminate(signal); };
      process.on(signal, handler);
      return [signal, handler];
    }));
    const cleanup = () => { for (const [name, handler] of handlers) process.off(name, handler); };
    child.once('error', error => { cleanup(); reject(error); });
    child.once('close', (code, signal) => {
      // An interrupted process group must not leave tool/install children alive.
      if (receivedSignal || signal) terminate('SIGKILL');
      cleanup(); resolve(code ?? (128 + (osConstants.signals[signal] ?? 0)));
    });
  });
}

const generationPattern = /^g-[a-f0-9]{12}-[a-f0-9-]{36}$/;
export async function currentRuntime(paths) {
  const pointer = join(paths.runtime, 'current.json');
  if (!await regularFile(pointer, { optional: true })) return undefined;
  const current = JSON.parse(await readOwned(pointer));
  if (current.schemaVersion !== 1 || !generationPattern.test(current.generation)) throw Error('Invalid runtime generation pointer');
  const generation = join(paths.runtime, current.generation);
  await privateDir(generation);
  return generation;
}

const managedDirs = paths => [paths.runtime, paths.dshHome, join(paths.dshHome, 'profiles'), paths.profile,
  paths.sessions, paths.home, join(paths.root, 'cache'), join(paths.root, 'cache/npm'), join(paths.root, 'cache/tmp'), join(paths.root, 'logs')];

async function validateProfileLink(paths) {
  const modules = join(paths.profile, 'node_modules');
  const info = await maybeStat(modules);
  if (!info) return;
  if (!info.isSymbolicLink()) throw Error(`Refusing unrelated profile node_modules: ${modules}`);
  const target = resolve(dirname(modules), await readlink(modules));
  // Only a launcher-owned generation (or the old v1 layout) is migratable.
  const legacy = join(paths.runtime, 'node_modules');
  const generation = dirname(target);
  if (target !== legacy && (dirname(generation) !== paths.runtime || !generationPattern.test(relative(paths.runtime, generation)) || relative(generation, target) !== 'node_modules')) {
    throw Error(`Refusing unrelated profile node_modules: ${modules}`);
  }
  await privateDir(dirname(target));
  const targetInfo = await maybeStat(target);
  if (!targetInfo?.isDirectory() || targetInfo.isSymbolicLink()) throw Error('Profile modules target must be a real managed directory');
}

export async function prepare(paths, refresh = false) {
  // Validate all existing storage before writing a marker, lock or manifest.
  await privateDir(paths.root);
  for (const dir of managedDirs(paths)) await privateDir(dir);
  for (const path of [join(paths.root, marker), join(paths.profile, 'package.json'), join(paths.profile, 'cordis.patch.yml'),
    join(paths.runtime, 'current.json'), join(paths.root, '.prepare-lock')]) await regularFile(path, { optional: true });
  await validateProfileLink(paths);
  const existing = await maybeStat(paths.root);
  if (existing) {
    const entries = await readdir(paths.root);
    if (!entries.includes(marker) && entries.length) throw Error(`Refusing nonempty unowned directory: ${paths.root}`);
    if (entries.includes(marker) && ((await lstat(join(paths.root, marker))).size > 1024 || await readOwned(join(paths.root, marker)) !== markerContent)) throw Error('Unrecognized local runtime ownership marker');
  }
  await mkdir(dirname(paths.root), { recursive: true, mode: 0o700 });
  if (!existing) await mkdir(paths.root, { mode: 0o700 });
  await privateDir(paths.root);
  if (!await maybeStat(join(paths.root, marker))) {
    const temporary = join(dirname(paths.root), `.ownership-${randomUUID()}`);
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(markerContent); await file.sync(); await file.close();
      try { await link(temporary, join(paths.root, marker)); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally { await file.close(); await rm(temporary, { force: true }); }
    if (await readOwned(join(paths.root, marker)) !== markerContent) throw Error('Unrecognized local runtime ownership marker');
  }
  const release = await acquireLock(paths);
  try {
    for (const dir of managedDirs(paths)) await privateDir(dir, true);
    await validateProfileLink(paths);
    const manifestPath = join(paths.profile, 'package.json');
    const current = await maybeStat(manifestPath) ? JSON.parse(await readOwned(manifestPath)) : {};
    const next = migrateProfile(current); // Reject malformed user data before installation.
    let generation = await currentRuntime(paths);
    if (refresh || !generation || !await runtimeReady(generation)) {
      const name = `g-${createHash('sha256').update(JSON.stringify(runtimeManifest)).digest('hex').slice(0, 12)}-${randomUUID()}`;
      const stage = join(paths.runtime, `.stage-${randomUUID()}`);
      await mkdir(stage, { mode: 0o700 });
      try {
        await publishFile(join(stage, 'package.json'), JSON.stringify(runtimeManifest, null, 2) + '\n');
        const code = await run('npm', ['install', '--save-exact', '--install-links=false', '--prefer-offline', '--no-audit', '--no-fund',
          '--cache', join(paths.root, 'cache/npm')], { cwd: stage });
        if (code !== 0) throw Object.assign(Error(`npm install exited ${code}`), { exitCode: code });
        if (!await runtimeReady(stage)) throw Error('Installed runtime failed entrypoint, host-peer or plugin validation');
        generation = join(paths.runtime, name);
        await rename(stage, generation);
        await publishFile(join(paths.runtime, 'current.json'), JSON.stringify({ schemaVersion: 1, generation: name }) + '\n');
      } finally { await rm(stage, { recursive: true, force: true }); }
    }
    if (!isDeepStrictEqual(current, next)) await publishFile(manifestPath, JSON.stringify(next, null, 2) + '\n');
    const modules = join(paths.profile, 'node_modules');
    const target = join(generation, 'node_modules');
    if (!await maybeStat(modules) || resolve(dirname(modules), await readlink(modules)) !== target) {
      const temporary = join(paths.profile, `.modules-${randomUUID()}`);
      try { await symlink(target, temporary, 'dir'); await rename(temporary, modules); }
      finally { await rm(temporary, { force: true }); }
    }
    // No automatic generation deletion: even orphaned/restarted TUIs may still
    // import assets. Retention gives a conservative, crash-safe lifetime bound.
    // cordis.patch.yml is deliberately never written: Settings owns its values.
    return generation;
  } finally { await release(); }
}

export function launchSpec(paths, options, env = process.env) {
  const generation = options.generation;
  if (!generation || dirname(generation) !== paths.runtime || !generationPattern.test(relative(paths.runtime, generation))) throw Error('Launch requires a prepared runtime generation');
  const modules = join(generation, 'node_modules');
  const url = name => pathToFileURL(join(modules, name)).href;
  // Use DSH's own installation scope. The linked reviewer is a profile bundle,
  // so DSH supplies its host peers while preserving canonical manifest identity.
  const anchor = join(modules, '@deepseek-ai/dsh/package.json');
  const source = `
    import { runProfile } from ${JSON.stringify(url('@deepseek-ai/dsh/lib/profile-boot.js'))};
    import { loadProfileDirectory, loadLayeredEnv } from ${JSON.stringify(url('@deepseek-ai/dsh-app-boot/lib/index.js'))};
    import { armAdmissionLoader } from ${JSON.stringify(url('@deepseek-harness-tui/dsh-tui/lib/types/dsh-adapter/admission-loader.js'))};
    const profile = loadProfileDirectory(${JSON.stringify(profileName)}, ${JSON.stringify(paths.profile)}, ${JSON.stringify(anchor)});
    if (profile.skippedBundles.length) throw Error('Skipped local bundles: ' + JSON.stringify(profile.skippedBundles));
    const { ctx } = await runProfile({ environment: loadLayeredEnv('dsh'), profile: ${JSON.stringify(profileName)},
      patchFiles: [], args: [], resolvedProfile: { profile, installAnchor: ${JSON.stringify(anchor)} } });
    armAdmissionLoader(ctx);
    ctx.emit('devneya/reviewer-ui-ready');
  `;
  const childEnv = { ...env, HOME: paths.home, USERPROFILE: paths.home, DSH_HOME: paths.dshHome,
    DSH_TUI_LANG: 'en', DSH_TUI_PROFILE: profileName, DSH_TUI_SESSION_ROOT: paths.sessions,
    XDG_CONFIG_HOME: join(paths.home, '.config'), XDG_DATA_HOME: join(paths.home, '.local/share'),
    XDG_CACHE_HOME: join(paths.root, 'cache'), TMPDIR: join(paths.root, 'cache/tmp'),
    TMP: join(paths.root, 'cache/tmp'), TEMP: join(paths.root, 'cache/tmp') };
  // Do not inherit a foreign session/workspace target from another launcher.
  for (const key of Object.keys(childEnv).filter(key => /^DSH_TUI_(?:RESUME(?:_|$)|BACKEND(?:_|$)|RESTART(?:_|$)|HOST(?:_|$)|WORKSPACE_TARGET$|STANDALONE(?:_|$))/.test(key))) delete childEnv[key];
  if (options.resume) childEnv.DSH_TUI_RESUME_SESSION = options.resume;
  // The host supplies the linked bundle's declared peers through DSH's public
  // profile resolver. Keep Node's canonical module paths for manifest identity.
  return { command: process.execPath, args: ['--input-type=module', '--eval', source], cwd: options.cwd, env: childEnv };
}

export async function main(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  if (options.help) { process.stdout.write(help); return 0; }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 24 || major === 24 && minor < 9) throw Error('Node >=24.9.0 is required');
  const workspace = await stat(options.cwd).catch(error => { throw Error(`Invalid --cwd ${options.cwd}: ${error.message}`); });
  if (!workspace.isDirectory()) throw Error(`Invalid --cwd (not a directory): ${options.cwd}`);
  const paths = localPaths();
  const generation = await prepare(paths, options.refresh);
  if (options.prepare) { console.log(`Local runtime ready: ${paths.root}`); return 0; }
  const { command, args: childArgs, ...spawnOptions } = launchSpec(paths, { ...options, generation });
  return run(command, childArgs, spawnOptions);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(`dev-mix-local: ${error.message}`); process.exitCode = error.exitCode ?? 1; }
}
