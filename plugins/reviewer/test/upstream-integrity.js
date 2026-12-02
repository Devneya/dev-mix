// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { join, resolve, sep } from 'node:path';

const root = process.env.REVIEWER_UPSTREAM_ROOT;
if (!root) throw new Error('Set REVIEWER_UPSTREAM_ROOT to the untouched pinned npm installation (with package-lock.json and evidence/*.tgz).');
const archives = process.env.REVIEWER_UPSTREAM_TARBALLS ?? join(root, 'evidence');
const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
const packages = [
  ['@deepseek-ai/dsh', '0.2.2-rc.5'], ['@deepseek-ai/dsh-base', '0.2.2-rc.5'],
  ['@deepseek-harness-tui/dsh-tui', '0.20.2'], ['@deepseek-ai/dsh-app-boot', '0.2.2-rc.5'],
  ['@deepseek-ai/dsh-plugin-manager', '0.2.2-rc.5'],
  ['@deepseek-harness-tui/dsh-tui/node_modules/dsh-working-activity', '0.6.0'],
];

function pax(buffer) {
  const entries = {};
  for (let offset = 0; offset < buffer.length;) {
    const space = buffer.indexOf(32, offset);
    const length = Number(buffer.toString('utf8', offset, space));
    assert.ok(length > 0 && offset + length <= buffer.length, 'valid PAX record');
    const record = buffer.toString('utf8', space + 1, offset + length - 1);
    const equal = record.indexOf('=');
    entries[record.slice(0, equal)] = record.slice(equal + 1);
    offset += length;
  }
  return entries;
}

function* files(archive) {
  const tar = gunzipSync(archive);
  const text = (start, length) => tar.toString('utf8', start, start + length).split('\0')[0];
  let attributes = {};
  for (let offset = 0; offset + 512 <= tar.length;) {
    if (tar.subarray(offset, offset + 512).every(byte => byte === 0)) break;
    const size = Number.parseInt(text(offset + 124, 12).trim() || '0', 8);
    assert.ok(Number.isSafeInteger(size) && size >= 0, 'valid tar member size');
    const type = text(offset + 156, 1);
    const data = tar.subarray(offset + 512, offset + 512 + size);
    const prefix = text(offset + 345, 155);
    const name = attributes.path ?? `${prefix ? `${prefix}/` : ''}${text(offset, 100)}`;
    if (type === 'x') attributes = pax(data);
    else {
      if (type === '' || type === '0' || type === '7') yield [name.replace(/^package\//, ''), data];
      attributes = {};
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
}

for (const [name, version] of packages) {
  test(`official tarball bytes are unchanged: ${name}@${version}`, async t => {
    const relative = `node_modules/${name}`;
    const pin = lock.packages[relative];
    assert.equal(pin.version, version);
    const archiveName = name.split('/node_modules/').at(-1).replaceAll('/', '__');
    const archive = await readFile(join(archives, `${archiveName}.tgz`));
    const [algorithm, expected] = pin.integrity.split('-');
    assert.equal(createHash(algorithm).update(archive).digest('base64'), expected, 'archive matches the original npm lock integrity');
    const directory = resolve(root, relative);
    let count = 0;
    for (const [path, original] of files(archive)) {
      const target = resolve(directory, path);
      assert.ok(target.startsWith(`${directory}${sep}`), 'member stays in its own package');
      assert.deepEqual(await readFile(target), original, `${name}/${path}`);
      count++;
    }
    assert.ok(count > 0);
    t.diagnostic(`${count} published files match byte for byte`);
  });
}
