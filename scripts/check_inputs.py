#!/usr/bin/env python3
import json
import re
import hashlib
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
b=json.loads((ROOT/'build.json').read_text());p=json.loads((ROOT/'runtime/package.json').read_text());lock=json.loads((ROOT/'runtime/package-lock.json').read_text())
assert (b['version'],b['dsh'],b['tui'],b['node'],b['npm'],b['go'],b['python'])==('0.2.0','0.2.2-rc.5','0.20.2','24.22.0','11.19.1','1.27.2','3.14.4')
assert p['version']==lock['version']==b['version']
assert p['dependencies']==lock['packages']['']['dependencies']=={'@deepseek-ai/dsh':b['dsh'],'@deepseek-ai/dsh-base':b['dsh'],'@deepseek-harness-tui/dsh-tui':b['tui']}
assert p['peerDependencies']=={b['reviewerPackage']:b['reviewer']}
reviewer=json.loads((ROOT/'plugins/reviewer/package.json').read_text())
assert (b['reviewerPackage'],b['reviewer'])==(reviewer['name'],reviewer['version'])==('@devneya/dsh-reviewer','0.1.0')
from frozen_tree import load_lock,reviewer_digest
assert re.fullmatch('[0-9a-f]{64}',reviewer_digest(ROOT/'plugins/reviewer'))
for target in b['targets']:
 placement=load_lock(target)
 reference={name:spec for name,spec in lock['packages'].items() if name}
 for row in placement['packages']:
  assert all(row[k]==reference[row['path']][k] for k in ['version','resolved','integrity']),row['path']
 assert len(placement['workspaceReferences'])==10
 assert all(row['spec']=='workspace:*' for row in placement['workspaceReferences'])
# These are distinct upstream release lines and client peers of bundled adapters,
# not the selected top-level harness/base release. Preserve their published bytes.
adapter_clients={'dsh-client-ui-conversation','dsh-client-ui-renderer','dsh-client-ui-session','dsh-session-projection'}
for name,spec in lock['packages'].items():
 if re.search(r'(?:^|/)node_modules/@deepseek-ai/dsh-[^/]+$',name):
  expected=b['dsh']
  if name=='node_modules/@deepseek-ai/dsh-invariants':expected='0.1.0-rc.8'
  elif name.startswith('node_modules/@deepseek-harness-tui/dsh-tui/node_modules/@deepseek-ai/') and name.rsplit('/',1)[-1] in adapter_clients:
   expected='0.2.0-rc.2'
  assert spec['version']==expected,name
 if name and not spec.get('inBundle'):
  assert spec.get('integrity','').startswith('sha512-'),name
  assert spec.get('resolved','').startswith('https://registry.npmjs.org/'),name
assert all(re.fullmatch('[0-9a-f]{64}',x) for x in json.loads((ROOT/'node-checksums.json').read_text()).values())
assert not any(k in p.get('overrides',{}) for k in ['resolve.exports'])
assert json.loads((ROOT/'tests/package.json').read_text())['dependencies']['node-pty']=='1.1.0'
assert all(re.fullmatch('[0-9a-f]{40}', b[k]) for k in ['dshSource','tuiSource'])
origins=json.loads((ROOT/'third_party/origins.json').read_text())
packages={row['name']:row for row in origins['packages']}
assert packages['@deepseek-ai/dsh']['revision']==packages['@deepseek-ai/dsh-base']['revision']==b['dshSource']
assert packages['@deepseek-harness-tui/dsh-tui']['revision']==b['tuiSource']
assert packages['@deepseek-harness-tui/dsh-tui']['revisionEvidence']=='npm gitHead'
assert set(b['linuxAcceptanceImages'])=={'linux-x64','linux-arm64'}
assert all(re.fullmatch(r'docker.io/library/ubuntu@sha256:[0-9a-f]{64}',image) for image in b['linuxAcceptanceImages'].values())
from source_bundle import validate_native_provenance
validate_native_provenance(json.loads((ROOT/'third_party/native-sources.json').read_text()),lock,json.loads((ROOT/'third_party/origins.json').read_text()))
for record in json.loads((ROOT/'third_party/origins.json').read_text())['files']:
 file=ROOT/'third_party'/record['file'];assert file.resolve().is_relative_to((ROOT/'third_party').resolve())
 assert not file.is_symlink() and hashlib.sha256(file.read_bytes()).hexdigest()==record['sha256'],record['file']
print('Pinned build inputs and frozen dependency identities verified')
