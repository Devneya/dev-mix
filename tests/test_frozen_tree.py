import base64
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from frozen_tree import archive_path, extract, fetch, pack_reviewer, prefetch, reviewer_digest, verify


class FrozenTreeTests(unittest.TestCase):
    def archive(self, root, entries, prefix='package'):
        path = root / 'fixture.tgz'
        with tarfile.open(path, 'w:gz') as archive:
            for name, value in entries.items():
                info = tarfile.TarInfo(prefix + '/' + name)
                data = value.encode()
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
        sri = 'sha512-' + base64.b64encode(hashlib.sha512(path.read_bytes()).digest()).decode()
        row = dict(path='node_modules/example', name='example', version='1.0.0', resolved='https://registry.npmjs.org/example/-/example-1.0.0.tgz', integrity=sri)
        cache = root / 'cache'; cache.mkdir()
        target = archive_path(row, cache); target.write_bytes(path.read_bytes())
        return path, row, cache

    def test_verbatim_workspace_manifests_and_corruption_detection(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            content = '{"name":"example","version":"1.0.0","dependencies":{"sibling":"workspace:*"}}\n'
            path, row, cache = self.archive(root, {'package.json': content, 'index.js': 'export default 42;\n'}, prefix='example')
            app = root / 'app'
            extract(path, app / row['path'])
            lock = dict(packages=[row], bundled=[], workspaceReferences=[])
            self.assertEqual(verify(app, lock, cache)['publishedFilesUnchanged'], 2)
            self.assertEqual((app / row['path'] / 'package.json').read_text(), content)
            (app / row['path'] / 'index.js').write_text('export default 43;\n')
            with self.assertRaisesRegex(ValueError, 'Published upstream bytes changed'):
                verify(app, lock, cache)

    def test_corrupted_cache_is_never_replayed(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, row, cache = self.archive(Path(tmp), {'package.json': '{}'})
            archive_path(row, cache).write_bytes(b'tampered')
            with self.assertRaisesRegex(ValueError, 'integrity mismatch'):
                fetch(row, cache)

    def test_prefetch_shared_placements_download_once_and_close_before_publish(self):
        with tempfile.TemporaryDirectory() as tmp:
            path, row, cache = self.archive(Path(tmp), {'package.json': '{}'})
            archive_path(row, cache).unlink()
            streams = []
            real_digest = hashlib.file_digest
            real_replace = os.replace

            def digest(stream, algorithm):
                streams.append(stream)
                return real_digest(stream, algorithm)

            def replace(source, destination):
                self.assertTrue(all(stream.closed for stream in streams))
                return real_replace(source, destination)

            with mock.patch('frozen_tree.urllib.request.urlopen', return_value=io.BytesIO(path.read_bytes())) as download, \
                 mock.patch('frozen_tree.hashlib.file_digest', side_effect=digest), \
                 mock.patch('frozen_tree.os.replace', side_effect=replace):
                prefetch([row, {**row, 'path': 'node_modules/nested/node_modules/example'}], cache)
            download.assert_called_once()
            self.assertTrue(all(stream.closed for stream in streams))
            self.assertEqual(fetch(row, cache).read_bytes(), path.read_bytes())

    def test_transient_download_retries_use_fresh_temporary_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            path, row, cache = self.archive(Path(tmp), {'package.json': '{}'})
            archive_path(row, cache).unlink()
            with mock.patch('frozen_tree.urllib.request.urlopen', side_effect=[TimeoutError('read timed out'), io.BytesIO(path.read_bytes())]) as download, \
                 mock.patch('frozen_tree.time.sleep') as sleep:
                self.assertEqual(fetch(row, cache).read_bytes(), path.read_bytes())
            self.assertEqual(download.call_count, 2)
            sleep.assert_called_once_with(2)
            self.assertEqual(list(cache.glob('archive-*')), [])

    def test_download_retry_is_bounded_and_integrity_failure_is_fatal(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, row, cache = self.archive(Path(tmp), {'package.json': '{}'})
            archive_path(row, cache).unlink()
            with mock.patch('frozen_tree.urllib.request.urlopen', side_effect=TimeoutError('read timed out')) as download, \
                 mock.patch('frozen_tree.time.sleep') as sleep:
                with self.assertRaisesRegex(RuntimeError, 'after three attempts'):
                    fetch(row, cache)
            self.assertEqual(download.call_count, 3)
            self.assertEqual(sleep.call_count, 2)
            with mock.patch('frozen_tree.urllib.request.urlopen', return_value=io.BytesIO(b'tampered')) as download, \
                 mock.patch('frozen_tree.time.sleep') as sleep:
                with self.assertRaisesRegex(ValueError, 'integrity mismatch'):
                    fetch(row, cache)
            download.assert_called_once()
            sleep.assert_not_called()
            self.assertEqual(list(cache.iterdir()), [])

    def test_rejects_archive_traversal_and_escaping_link(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path, _, _ = self.archive(root, {'../../sentinel': 'changed'})
            with self.assertRaisesRegex(ValueError, 'Unsafe'):
                extract(path, root / 'app')
            with tarfile.open(path, 'w') as archive:
                info = tarfile.TarInfo('package/link'); info.type = tarfile.SYMTYPE; info.linkname = '../../sentinel'
                archive.addfile(info)
            with self.assertRaisesRegex(ValueError, 'Escaping'):
                extract(path, root / 'app2')
            self.assertFalse((root / 'sentinel').exists())

    def test_reviewer_pack_is_reproducible_declared_files_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); package = root / 'reviewer'; package.mkdir()
            (package / 'package.json').write_text(json.dumps({'name': '@devneya/dsh-reviewer', 'files': ['src/']}))
            (package / 'src').mkdir(); (package / 'src/index.js').write_text('export default 42;')
            (package / 'private.log').write_text('must not ship')
            first = root / 'first.tar'; second = root / 'second.tar'
            pack_reviewer(package, first); pack_reviewer(package, second)
            self.assertEqual(first.read_bytes(), second.read_bytes())
            with tarfile.open(first) as archive:
                self.assertEqual(archive.getnames(), ['package/package.json', 'package/src/index.js'])
            before = reviewer_digest(package)
            (package / 'private.log').write_text('irrelevant')
            self.assertEqual(before, reviewer_digest(package))
            (package / 'src/index.js').write_text('export default 43;')
            self.assertNotEqual(before, reviewer_digest(package))


if __name__ == '__main__':
    unittest.main()
