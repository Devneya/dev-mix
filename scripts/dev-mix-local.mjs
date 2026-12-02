#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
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
const profileName = 'dev-mix-local';
const help = `Usage: dev-mix-local.mjs [--prepare] [--refresh] [--cwd DIR] [--resume ID]
       dev-mix-local.mjs --help

--prepare    Install/migrate the local runtime and profile, then exit.
--refresh    Reinstall the pinned official packages before preparing/launching.
--cwd DIR    Use DIR as workspace (default: invoking directory).
--resume ID  Resume a saved Chimney session.
DEV_MIX_HOME must be absolute, private, and separate from DSH/release data.
Default: $XDG_DATA_HOME/dev-mix-local or ~/.local/share/dev-mix-local.
Requires Node >=24.9 and npm; first preparation needs registry access.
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
  const root = canonical(resolve(value ?? join(data, 'dev-mix-local')));
  const home = canonical(resolve(userHome));
  const forbidden = [join(home, '.dsh'), join(home, '.dsh-tui'), join(home, '.local/share/devneya'),
    join(home, 'Library/Application Support/devneya'), join(data, 'devneya'), repository,
    ...[env.DSH_HOME, env.DEVNEYA_HOME, env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'devneya')]
      .filter(path => path && isAbsolute(path))];
  if (root === dirname(root) || root === home || forbidden.some(path => within(root, canonical(resolve(path))))) {
    throw Error('DEV_MIX_HOME must be separate from home, DSH, release data and the source checkout');
  }
  return { root, runtime: join(root, 'runtime'), dshHome: join(root, 'data'),
    home: join(root, 'home'), profile: join(root, 'data/profiles', profileName) };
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
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
export async function runtimeReady(runtime) {
  try {
    if (!isDeepStrictEqual(await readJson(join(runtime, 'package.json')), runtimeManifest)) return false;
    for (const [name, version] of Object.entries(versions)) {
      if ((await readJson(join(runtime, 'node_modules', name, 'package.json'))).version !== version) return false;
    }
    return realpathSync(join(runtime, 'node_modules/@devneya/dsh-reviewer')) === realpathSync(pluginRoot);
  } catch { return false; }
}

function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    child.once('error', reject);
    // Forward signals received outside the shared terminal process group.
    const handlers = new Map(['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => {
      const handler = () => child.kill(signal);
      process.on(signal, handler);
      return [signal, handler];
    }));
    child.once('close', (code, signal) => {
      for (const [name, handler] of handlers) process.off(name, handler);
      resolve(code ?? (signal === 'SIGINT' ? 130 : 1));
    });
  });
}

export async function prepare(paths, refresh = false) {
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  const entries = await readdir(paths.root);
  if (entries.length && !entries.includes(marker)) throw Error(`Refusing nonempty unowned directory: ${paths.root}`);
  await writeFile(join(paths.root, marker), 'dev-mix local runtime v1\n', { mode: 0o600 });
  const lock = join(paths.root, '.prepare-lock');
  await mkdir(lock); // Concurrent preparation must not replace a runtime in use by another preparation.
  try {
    if (refresh || !await runtimeReady(paths.runtime)) {
      const stage = await mkdtemp(join(paths.root, '.runtime-'));
      try {
        await writeFile(join(stage, 'package.json'), JSON.stringify(runtimeManifest, null, 2) + '\n');
        const code = await run('npm', ['install', '--save-exact', '--install-links=false', '--prefer-offline', '--no-audit', '--no-fund',
          '--cache', join(paths.root, 'cache/npm')], { cwd: stage });
        if (code !== 0) throw Error(`npm install exited ${code}`);
        if (!await runtimeReady(stage)) throw Error('Installed runtime failed pinned version/link validation');
        await rm(paths.runtime, { recursive: true, force: true });
        await rename(stage, paths.runtime);
      } finally { await rm(stage, { recursive: true, force: true }); }
    }
    await mkdir(paths.profile, { recursive: true, mode: 0o700 });
    await mkdir(paths.home, { recursive: true, mode: 0o700 });
    const manifestPath = join(paths.profile, 'package.json');
    const current = existsSync(manifestPath) ? await readJson(manifestPath) : {};
    const next = migrateProfile(current);
    if (JSON.stringify(current) !== JSON.stringify(next)) {
      const temp = manifestPath + '.tmp';
      await writeFile(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
      await rename(temp, manifestPath);
    }
    const modules = join(paths.profile, 'node_modules');
    if (existsSync(modules)) {
      if (realpathSync(modules) !== realpathSync(join(paths.runtime, 'node_modules'))) {
        throw Error(`Refusing unrelated profile node_modules: ${modules}`);
      }
    } else await symlink(join(paths.runtime, 'node_modules'), modules, 'dir');
    // cordis.patch.yml is deliberately never written: Settings owns its values.
  } finally { await rm(lock, { recursive: true, force: true }); }
}

export function launchSpec(paths, options, env = process.env) {
  const modules = join(paths.runtime, 'node_modules');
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
  `;
  const childEnv = { ...env, HOME: paths.home, USERPROFILE: paths.home, DSH_HOME: paths.dshHome,
    DSH_TUI_LANG: 'en', DSH_TUI_PROFILE: profileName };
  // Do not inherit a foreign session/workspace target from another launcher.
  for (const key of ['DSH_TUI_RESUME', 'DSH_TUI_RESUME_SESSION', 'DSH_TUI_RESUME_BACKEND', 'DSH_TUI_WORKSPACE_TARGET']) delete childEnv[key];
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
  const paths = localPaths();
  await prepare(paths, options.refresh);
  if (options.prepare) { console.log(`Local runtime ready: ${paths.root}`); return 0; }
  const { command, args: childArgs, ...spawnOptions } = launchSpec(paths, options);
  return run(command, childArgs, spawnOptions);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(`dev-mix-local: ${error.message}`); process.exitCode = 1; }
}
