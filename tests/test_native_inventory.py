import struct
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from native_inventory import inventory, pe_imports


def pe_fixture():
    data = bytearray(2048)
    data[:2] = b'MZ'
    struct.pack_into('<I', data, 0x3c, 0x80)
    data[0x80:0x84] = b'PE\0\0'
    struct.pack_into('<HH', data, 0x84, 0x8664, 1)
    struct.pack_into('<H', data, 0x94, 0xf0)
    optional = 0x98
    struct.pack_into('<H', data, optional, 0x20b)
    struct.pack_into('<Q', data, optional+24, 0x140000000)
    struct.pack_into('<II', data, optional+112+8, 0x1000, 40)
    struct.pack_into('<II', data, optional+112+13*8, 0x1040, 64)
    struct.pack_into('<IIII', data, optional+0xf0+8, 0x400, 0x1000, 0x400, 0x400)
    struct.pack_into('<IIIII', data, 0x400, 0, 0, 0, 0x1080, 0)
    struct.pack_into('<IIIIIIII', data, 0x440, 1, 0x1090, 0, 0, 0, 0, 0, 0)
    data[0x480:0x48d] = b'KERNEL32.dll\0'
    data[0x490:0x4a1] = b'VCRUNTIME140.dll\0'
    return data

def elf_fixture(kind=3, machine=62):
    data=bytearray(64)
    data[:6]=b'\x7fELF\x02\x01'
    struct.pack_into('<HH',data,16,kind,machine)
    return data

def linux_tools(high=None):
    def run(args,**kwargs):
        high_abi=high and high in args[-1]
        output = ('GLIBC_2.38' if high_abi else 'GLIBC_2.35') if args[0]=='objdump' else 'libc.so.6 => /lib/libc.so.6 (0x1234)\n'
        return SimpleNamespace(returncode=0,stdout=output,stderr='')
    return run


class NativeInventory(unittest.TestCase):
    def test_normal_and_delayed_imports_are_inventoried(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp)/'node.exe'
            file.write_bytes(pe_fixture())
            self.assertEqual(pe_imports(file), (0x8664, ['kernel32.dll', 'vcruntime140.dll']))

    def test_installed_visual_cpp_runtime_is_not_assumed_to_be_an_os_library(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/'node.exe').write_bytes(pe_fixture())
            with self.assertRaisesRegex(ValueError, r'Unbundled libraries.*node\.exe: vcruntime140\.dll'):
                inventory(root, 'windows-x64')

    def test_truncated_or_invalid_pe_fails_instead_of_claiming_qualification(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp)/'broken.exe'
            file.write_bytes(b'MZ')
            with self.assertRaisesRegex(ValueError, 'Truncated PE'):
                pe_imports(file)

    def test_native_pty_build_selects_release_without_rewriting_published_prebuild(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);package=root/'app/node_modules/node-pty'
            for name in ['build/Release/pty.node','build/Release/obj.target/pty.o','prebuilds/linux-x64/pty.node','prebuilds/linux-arm64/pty.node']:
                file=package/name;file.parent.mkdir(parents=True,exist_ok=True)
                file.write_bytes(elf_fixture(kind=1 if name.endswith('.o') else 3,machine=183 if 'arm64' in name else 62))
            original=(package/'prebuilds/linux-x64/pty.node').read_bytes()
            with patch('native_inventory.subprocess.run',side_effect=linux_tools('prebuilds')) as run:
                rows=inventory(root,'linux-x64')['objects']
            selected=[r for r in rows if r.get('selected',True)]
            self.assertEqual([r['file'] for r in selected],['app/node_modules/node-pty/build/Release/pty.node'])
            self.assertEqual(run.call_count,2)
            self.assertEqual((package/'prebuilds/linux-x64/pty.node').read_bytes(),original)

    def test_selected_pty_build_and_unshadowed_prebuild_abi_errors_are_not_suppressed(self):
        for location in ['build/Release/pty.node','prebuilds/linux-x64/pty.node']:
            with self.subTest(location=location),tempfile.TemporaryDirectory() as tmp:
                root=Path(tmp);file=root/'node_modules/node-pty'/location;file.parent.mkdir(parents=True);file.write_bytes(elf_fixture())
                with patch('native_inventory.subprocess.run',side_effect=linux_tools(location)),self.assertRaisesRegex(ValueError,'GLIBC_2.38'):
                    inventory(root,'linux-x64')

    def test_only_known_libc_loader_alternatives_are_nonselected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            for name in ['bin/node','node_modules/@koromix/koffi-linux-x64/musl_x64/koffi.node','node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/musl/system.node']:
                file=root/name;file.parent.mkdir(parents=True,exist_ok=True);file.write_bytes(elf_fixture())
            with patch('native_inventory.subprocess.run',side_effect=linux_tools('musl')):
                rows=inventory(root,'linux-x64')['objects']
            self.assertEqual(sum(r.get('selected',True) for r in rows),1)
            file=root/'arbitrary/musl/required.node';file.parent.mkdir(parents=True);file.write_bytes(elf_fixture())
            with patch('native_inventory.subprocess.run',side_effect=linux_tools('arbitrary')),self.assertRaisesRegex(ValueError,'GLIBC_2.38'):
                inventory(root,'linux-x64')

    def test_nonselected_foreign_pe_cannot_satisfy_required_windows_dll(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);(root/'node.exe').write_bytes(pe_fixture())
            foreign=pe_fixture();struct.pack_into('<H',foreign,0x84,0xaa64)
            (root/'vcruntime140.dll').write_bytes(foreign)
            with self.assertRaisesRegex(ValueError,'vcruntime140.dll'):
                inventory(root,'windows-x64')

    def test_symbol_inspection_failure_is_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);(root/'node').write_bytes(elf_fixture())
            def fail(args,**kwargs):
                return SimpleNamespace(returncode=1 if args[0]=='objdump' else 0,stdout='',stderr='broken inspector')
            with patch('native_inventory.subprocess.run',side_effect=fail),self.assertRaisesRegex(ValueError,'symbol versions'):
                inventory(root,'linux-x64')


if __name__ == '__main__':
    unittest.main()
