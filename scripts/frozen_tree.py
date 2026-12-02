#!/usr/bin/env python3
"""Replay reviewed npm archives at frozen placements, without npm resolution.

Published files (including bundled workspace manifests) are immutable. Native
install scripts may add their normal outputs, but may not change archive bytes.
The reference npm lock is provenance, not input to `npm ci`.
"""
import argparse
import base64
import concurrent.futures
import hashlib
import http.client
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import tarfile
import tempfile
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
LIFECYCLES = {
    'node-pty': {'install': 'node scripts/prebuild.js || node-gyp rebuild', 'postinstall': 'node scripts/post-install.js'},
    'koffi': {'install': 'node ./cnoke.cjs -P . -D src/koffi --prebuild --release'},
    'protobufjs': {'postinstall': 'node scripts/postinstall'},
    '@deepseek-ai/dsh-subprocess-local': {'postinstall': 'node scripts/ensure-spawn-helper.mjs'},
}

def sha(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()

def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()

def safe_path(value):
    path = PurePosixPath(value)
    if not value or path.is_absolute() or '..' in path.parts or '\\' in value or ':' in value:
        raise ValueError('Unsafe archive/placement path: ' + value)
    return path

def reviewer_files(root):
    """The package's declared distribution files, excluding tests/dev dependencies."""
    root = Path(root)
    pkg = json.loads((root / 'package.json').read_text())
    paths = {root / 'package.json'}
    for spec in pkg['files']:
        source = root / safe_path(spec)
        if source.is_dir():
            paths.update(p for p in source.rglob('*') if p.is_file())
        elif source.is_file():
            paths.add(source)
        else:
            raise ValueError('Missing reviewer package file: ' + spec)
    for path in paths:
        if path.is_symlink() or not path.resolve().is_relative_to(root.resolve()):
            raise ValueError('Reviewer distribution must contain ordinary local files')
    return sorted(paths)

def reviewer_digest(root):
    root = Path(root)
    return hashlib.sha256(canonical({p.relative_to(root).as_posix(): sha(p) for p in reviewer_files(root)})).hexdigest()

def pack_reviewer(root, output):
    """Create a deterministic ordinary npm-layout archive; never a file: symlink."""
    with tarfile.open(output, 'w', format=tarfile.PAX_FORMAT) as archive:
        for path in reviewer_files(root):
            info = archive.gettarinfo(str(path), 'package/' + path.relative_to(root).as_posix())
            info.uid = info.gid = info.mtime = 0
            info.uname = info.gname = ''
            info.mode = 0o644
            with path.open('rb') as stream:
                archive.addfile(info, stream)

def archive_path(row, cache):
    integrity = row['integrity']
    if not integrity.startswith('sha512-'):
        raise ValueError('Every registry archive requires exact SHA-512 SRI')
    expected = base64.b64decode(integrity[7:], validate=True)
    if len(expected) != 64:
        raise ValueError('Invalid SHA-512 integrity')
    return Path(cache) / (expected.hex() + '.tgz')

def fetch(row, cache):
    path = archive_path(row, cache)
    path.parent.mkdir(parents=True, exist_ok=True)
    if not row['resolved'].startswith('https://registry.npmjs.org/'):
        raise ValueError('Only official npm registry archives are allowed')
    for attempt in range(3):
        if path.exists():
            break
        fd, temporary = tempfile.mkstemp(prefix='archive-', dir=path.parent)
        try:
            with os.fdopen(fd, 'wb') as dest, urllib.request.urlopen(row['resolved'], timeout=180) as source:
                shutil.copyfileobj(source, dest)
            with open(temporary, 'rb') as stream:
                actual = base64.b64encode(hashlib.file_digest(stream, 'sha512').digest()).decode()
            if actual != row['integrity'][7:]:
                raise ValueError('Downloaded npm archive integrity mismatch: ' + row['path'])
            os.replace(temporary, path)
            break
        except (urllib.error.URLError, TimeoutError, ConnectionError, http.client.IncompleteRead) as error:
            if isinstance(error, urllib.error.HTTPError) and error.code != 429 and error.code < 500:
                raise
            if attempt == 2:
                raise RuntimeError('npm archive download failed after three attempts: ' + row['path']) from error
            time.sleep(2 ** (attempt + 1))
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
    with path.open('rb') as stream:
        actual = base64.b64encode(hashlib.file_digest(stream, 'sha512').digest()).decode()
    if actual != row['integrity'][7:]:
        raise ValueError('Cached npm archive integrity mismatch: ' + row['path'])
    return path

def prefetch(rows, cache):
    # Many placements share one content-addressed archive. Fetch it once so
    # Windows never replaces a cache entry while another worker verifies it.
    unique = {archive_path(row, cache): row for row in rows}
    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        list(pool.map(lambda row: fetch(row, cache), unique.values()))

def members(archive):
    """Strip npm's package prefix; reject traversal, devices and escaping links."""
    result = []
    seen = {}
    for entry in archive.getmembers():
        full = safe_path(entry.name.rstrip('/'))
        if len(full.parts) < 2:
            if entry.isdir():
                continue
            raise ValueError('Missing npm archive prefix')
        name = PurePosixPath(*full.parts[1:]).as_posix()
        safe_path(name)
        if name in seen:
            previous = seen[name]
            # Two official proxy archives repeat package/./dist and
            # package/dist members. Accept only identical published bytes.
            if entry.isdir() and previous.isdir():
                continue
            if entry.isfile() and previous.isfile() and entry.mode == previous.mode and entry.size == previous.size:
                with archive.extractfile(entry) as current, archive.extractfile(previous) as prior:
                    if hashlib.file_digest(current, 'sha256').digest() == hashlib.file_digest(prior, 'sha256').digest():
                        continue
            raise ValueError('Conflicting duplicate npm archive member: ' + name)
        seen[name] = entry
        if not (entry.isfile() or entry.isdir() or entry.issym() or entry.islnk()):
            raise ValueError('Unsupported npm archive member: ' + name)
        if entry.issym() or entry.islnk():
            link = PurePosixPath(entry.linkname)
            if link.is_absolute() or '\\' in entry.linkname or ':' in entry.linkname:
                raise ValueError('Unsafe npm archive link')
            parts = list(PurePosixPath(name).parent.parts) if entry.issym() else []
            for part in link.parts:
                if part == '..':
                    if not parts:
                        raise ValueError('Escaping npm archive link')
                    parts.pop()
                elif part != '.':
                    parts.append(part)
        result.append((name, entry))
    return result

def extract(path, destination):
    destination.mkdir(parents=True, exist_ok=True)
    with tarfile.open(path) as archive:
        rows = members(archive)
        for name, entry in rows:
            dest = destination / name
            if entry.isdir():
                dest.mkdir(parents=True, exist_ok=True)
            elif entry.isfile():
                dest.parent.mkdir(parents=True, exist_ok=True)
                if dest.exists() or dest.is_symlink():
                    raise ValueError('Overlapping archive placement: ' + str(dest))
                with archive.extractfile(entry) as source, dest.open('xb') as output:
                    shutil.copyfileobj(source, output)
                dest.chmod(0o755 if entry.mode & 0o111 else 0o644)
        # npm archives rarely contain links. Materialize only internal regular
        # targets, because the embedded ZIP intentionally contains no symlinks.
        for name, entry in rows:
            if entry.issym() or entry.islnk():
                dest = destination / name
                target = (dest.parent / entry.linkname) if entry.issym() else (destination / PurePosixPath(*PurePosixPath(entry.linkname).parts[1:]))
                if not target.resolve().is_relative_to(destination.resolve()) or not target.is_file():
                    raise ValueError('Unresolvable npm archive link: ' + name)
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(target, dest)

def load_lock(target, repo=ROOT):
    lock = json.loads((repo / 'runtime/locks' / (target + '.json')).read_text())
    if lock['schemaVersion'] != 1 or lock['target'] != target or lock['packageLockSha256'] != sha(repo / 'runtime/package-lock.json'):
        raise ValueError('Placement/reference lock identity mismatch')
    paths = set()
    for row in lock['packages']:
        safe_path(row['path'])
        if not row['path'].startswith('node_modules/') or row['path'] in paths:
            raise ValueError('Invalid/duplicate placement')
        paths.add(row['path'])
        archive_path(row, '.')
    return lock

def generate_locks(repo, cache):
    """Explicit maintainer operation. Build replay never calls this function."""
    reference = json.loads((repo / 'runtime/package-lock.json').read_text())['packages']
    config = json.loads((repo / 'build.json').read_text())
    registries = []
    bundled = []
    for path, spec in sorted(reference.items()):
        if not path:
            continue
        if spec.get('inBundle'):
            bundled.append({'path': path, 'version': spec['version']})
            continue
        if spec.get('link') or not spec.get('integrity') or not spec.get('resolved'):
            raise ValueError('Unfrozen reference package: ' + path)
        name = path.rsplit('node_modules/', 1)[1]
        registries.append({'path': path, 'name': spec.get('name', name), **{key: spec[key] for key in ['version', 'resolved', 'integrity']}})
    prefetch(registries, cache)
    metadata = {}
    workspace_by_archive = {}
    links_by_archive = {}
    for row in registries:
        with tarfile.open(archive_path(row, cache)) as archive:
            contents = members(archive)
            manifest, = [entry for name, entry in contents if name == 'package.json']
            metadata[row['path']] = json.load(archive.extractfile(manifest))
            workspace_by_archive[row['path']] = workspace = []
            links_by_archive[row['path']] = [{'path': row['path'] + '/' + name, 'target': entry.linkname, 'type': 'symbolic' if entry.issym() else 'hard'} for name, entry in contents if entry.issym() or entry.islnk()]
            if any(child['path'].startswith(row['path'] + '/node_modules/') for child in bundled):
                for name, entry in contents:
                    if name.endswith('/package.json') and any(row['path'] + '/' + name == child['path'] + '/package.json' for child in bundled) and entry.isfile():
                        pkg = json.load(archive.extractfile(entry))
                        for dep, value in pkg.get('dependencies', {}).items():
                            if value.startswith('workspace:'):
                                workspace.append({'package': row['path'] + '/' + name.removesuffix('/package.json'), 'dependency': dep, 'spec': value})
    for target in config['targets']:
        system, cpu = target.split('-')
        system = 'win32' if system == 'windows' else system
        def permits(values, selected):
            return not values or (('any' in values or selected in values or all(v.startswith('!') for v in values)) and '!' + selected not in values)
        eligible = {row['path'] for row in registries if all(permits(reference[row['path']].get(key), value) for key, value in [('os', system), ('cpu', cpu), ('libc', 'glibc')])}
        def parents_selected(path):
            parent = path
            while '/node_modules/' in parent:
                parent = parent.rsplit('/node_modules/', 1)[0]
                if parent in reference and parent not in eligible:
                    return False
            return True
        selected = [row for row in registries if row['path'] in eligible and parents_selected(row['path'])]
        lifecycle = []
        bins = {}
        workspace = []
        for row in sorted(selected, key=lambda x: (x['path'].count('/'), x['path'])):
            pkg = metadata[row['path']]
            scripts = {k: v for k, v in pkg.get('scripts', {}).items() if k in ['preinstall', 'install', 'postinstall']}
            if scripts:
                if scripts != LIFECYCLES.get(pkg['name']):
                    raise ValueError('Unreviewed native lifecycle: ' + pkg['name'])
                lifecycle.extend({'path': row['path'], 'event': event, 'command': command} for event, command in scripts.items())
            declared = pkg.get('bin', {})
            if isinstance(declared, str):
                declared = {pkg['name'].split('/')[-1]: declared}
            modules = row['path'].rsplit('node_modules/', 1)[0] + 'node_modules'
            for name, entry in declared.items():
                safe_path(name); safe_path(entry.lstrip('./'))
                placement = modules + '/.bin/' + name
                # First at each physical .bin location, in reviewed order.
                bins.setdefault(placement, row['path'] + '/' + entry.lstrip('./'))
        for row in selected:
            workspace.extend(workspace_by_archive[row['path']])
        if len(workspace) != 10:
            raise ValueError('Expected exactly ten published workspace references')
        value = {'schemaVersion': 1, 'target': target, 'packageLockSha256': sha(repo / 'runtime/package-lock.json'), 'packages': selected, 'bundled': bundled, 'links': [link for row in selected for link in links_by_archive[row['path']]], 'lifecycle': lifecycle, 'bins': dict(sorted(bins.items())), 'workspaceReferences': workspace}
        directory = repo / 'runtime/locks'; directory.mkdir(exist_ok=True)
        (directory / (target + '.json')).write_text(json.dumps(value, indent=2) + '\n')
        print(target, len(selected), 'archives;', len(workspace), 'unchanged workspace references', flush=True)

def make_bins(destination, lock):
    for path, target in lock['bins'].items():
        binfile = destination / safe_path(path)
        script = destination / safe_path(target)
        if not script.is_file():
            raise ValueError('Missing frozen executable: ' + target)
        binfile.parent.mkdir(parents=True, exist_ok=True)
        relative = os.path.relpath(script, binfile.parent).replace(os.sep, '/')
        node = os.path.relpath(destination.parent / 'bin/node', binfile.parent).replace(os.sep, '/')
        with script.open('rb') as stream:
            header = stream.read(180)
        uses_node = b'node' in header.split(b'\n')[0] or script.suffix in ['.js', '.mjs', '.cjs']
        command = f'"$here/{node}" ' if uses_node else ''
        binfile.write_text('#!/bin/sh\nhere=$(CDPATH= cd -- "${0%/*}" && pwd)\nexec ' + command + f'"$here/{relative}" "$@"\n')
        binfile.chmod(0o755)
        relative_win = relative.replace('/', '\\')
        node_win = node.replace('/', '\\') + '.exe'
        command_win = f'"%~dp0{node_win}" ' if uses_node else ''
        binfile.with_name(binfile.name + '.cmd').write_bytes(('@echo off\r\n' + command_win + f'"%~dp0{relative_win}" %*\r\n').encode())

def verify(destination, lock, cache):
    checked = 0
    for row in lock['packages']:
        with tarfile.open(fetch(row, cache)) as archive:
            for name, entry in members(archive):
                if not entry.isfile():
                    continue
                file = destination / row['path'] / name
                with archive.extractfile(entry) as stream:
                    expected = hashlib.file_digest(stream, 'sha256').hexdigest()
                if not file.is_file() or file.is_symlink() or sha(file) != expected:
                    raise ValueError('Published upstream bytes changed: ' + row['path'] + '/' + name)
                checked += 1
    for row in lock['bundled']:
        pkg = json.loads((destination / row['path'] / 'package.json').read_text())
        if pkg['version'] != row['version']:
            raise ValueError('Bundled identity changed')
    for row in lock['workspaceReferences']:
        parent = destination / row['package']
        pkg = json.loads((parent / 'package.json').read_text())
        if pkg['dependencies'][row['dependency']] != row['spec']:
            raise ValueError('Bundled workspace manifest was rewritten')
        found = False
        for ancestor in [parent, *parent.parents]:
            candidate = ancestor / 'node_modules' / row['dependency'] / 'package.json'
            if candidate.is_file():
                found = True; break
            if ancestor == destination:
                break
        if not found:
            raise ValueError('Unresolved bundled workspace sibling: ' + row['dependency'])
    return {'archives': len(lock['packages']), 'publishedFilesUnchanged': checked, 'workspaceReferences': len(lock['workspaceReferences'])}

def tree_digest(directory):
    files = {}
    for path in sorted(directory.rglob('*')):
        if path.is_symlink():
            raise ValueError('Residual symlink in assembled dependency tree')
        if path.is_file():
            files[path.relative_to(directory).as_posix()] = [sha(path), 0o755 if path.stat().st_mode & 0o111 else 0o644]
    return hashlib.sha256(canonical(files)).hexdigest()

def assemble(destination, target, cache, node, npm, env, repo=ROOT):
    destination = Path(destination)
    if destination.exists() and any(destination.iterdir()):
        raise ValueError('Frozen assembly requires a clean directory')
    destination.mkdir(parents=True, exist_ok=True)
    lock = load_lock(target, repo)
    prefetch(lock['packages'], cache)
    shutil.copyfile(repo / 'runtime/package.json', destination / 'package.json')
    shutil.copyfile(repo / 'runtime/package-lock.json', destination / 'package-lock.json')
    for row in sorted(lock['packages'], key=lambda row: (row['path'].count('/'), row['path'])):
        extract(archive_path(row, cache), destination / row['path'])
        published = json.loads((destination / row['path'] / 'package.json').read_text())
        if (published['name'], published['version']) != (row['name'], row['version']):
            raise ValueError('Archive identity differs from frozen placement: ' + row['path'])
    reviewer = repo / 'plugins/reviewer'
    with tempfile.TemporaryDirectory(dir=cache) as temporary:
        archive = Path(temporary) / 'reviewer.tar'
        pack_reviewer(reviewer, archive)
        extract(archive, destination / 'node_modules/@devneya/dsh-reviewer')
    # Validate the approved command against the archive manifest before running.
    # Explicit npm run --ignore-scripts runs only this event, without implicit
    # pre/post events. No package install, resolution, or native download occurs.
    order = {'node-pty': 0, 'koffi': 1, 'protobufjs': 2, '@deepseek-ai/dsh-subprocess-local': 3}
    for step in sorted(lock['lifecycle'], key=lambda x: order[x['path'].rsplit('node_modules/', 1)[1]]):
        package = destination / step['path']
        actual = json.loads((package / 'package.json').read_text())
        if actual['scripts'][step['event']] != step['command'] or LIFECYCLES.get(actual['name'], {}).get(step['event']) != step['command']:
            raise ValueError('Native lifecycle differs from reviewed placement lock')
        subprocess.run([str(node), str(npm), 'run', '--ignore-scripts', step['event']], cwd=package, env={**env, 'npm_config_offline': 'true'}, check=True)
    make_bins(destination, lock)
    receipt = verify(destination, lock, cache)
    receipt.update(placementLockSha256=sha(repo / 'runtime/locks' / (target + '.json')), reviewerSha256=reviewer_digest(reviewer), treeSha256=tree_digest(destination))
    return receipt

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['lock', 'verify'])
    parser.add_argument('--target', choices=json.loads((ROOT / 'build.json').read_text())['targets'])
    parser.add_argument('--app', type=Path)
    parser.add_argument('--cache', type=Path, default=ROOT / '.build/npm-archives')
    args = parser.parse_args()
    if args.action == 'lock':
        generate_locks(ROOT, args.cache)
    else:
        if not args.target or not args.app:
            parser.error('verify requires --target and --app')
        print(json.dumps(verify(args.app, load_lock(args.target), args.cache), indent=2))

if __name__ == '__main__':
    main()
