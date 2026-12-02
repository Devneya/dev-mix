import copy,hashlib,io,json,stat,subprocess,sys,tarfile,tempfile,unittest,zipfile
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
from release_common import CONFIG,ROOT,read_archive,validate_receipt,sha
from frozen_tree import reviewer_digest

class ReleaseGates(unittest.TestCase):
    def test_optimized_python_cannot_disable_release_assertions(self):
        result=subprocess.run([sys.executable,'-O','-c',f'import sys;sys.path.insert(0,{str(ROOT/"scripts")!r});import release_common'],capture_output=True,text=True)
        self.assertNotEqual(result.returncode,0)
        self.assertIn('required release checks must remain enabled',result.stderr)
    def fixture(self):
        identity={'sourceCommit':'a'*40,'target':'linux-x64','abi':'glibc-2.35','payloadFormatVersion':1,'lockfileSha256':sha(ROOT/'runtime/package-lock.json'),'placementLockSha256':sha(ROOT/'runtime/locks/linux-x64.json'),'reviewerSha256':reviewer_digest(ROOT/'plugins/reviewer'),'nodeArchiveSha256':json.loads((ROOT/'node-checksums.json').read_text())['node-v24.22.0-linux-x64.tar.xz'],'payloadSha256':'d'*64}
        full=hashlib.sha256(json.dumps(identity,sort_keys=True,separators=(',',':')).encode()).hexdigest()
        m={'product':'dev-mix','version':CONFIG['version'],'buildId':full[:20],'fullIdentity':full,'identity':identity,'target':'linux-x64','sourceCommit':'a'*40,'nodeVersion':'24.22.0','dshVersion':CONFIG['dsh'],'tuiVersion':CONFIG['tui'],'reviewerVersion':CONFIG['reviewer'],'reviewerPackage':CONFIG['reviewerPackage'],'releaseEligible':True}
        spec=json.loads((ROOT/'tests/scenarios.json').read_text())
        r={'buildId':m['buildId'],'sourceCommit':m['sourceCommit'],'target':'linux-x64','binarySha256':'b'*64,'passed':True,'scenarios':[{'scenario':k,'pass':True,'buildId':m['buildId'],'sourceCommit':m['sourceCommit'],'target':'linux-x64','durationMs':1,'actualResult':'observed','expectedResult':v} for k,v in spec.items()]}
        return m,r
    def test_complete_receipt_and_exact_source(self):
        m,r=self.fixture();validate_receipt(m,r,'linux-x64',m['sourceCommit'])
        with self.assertRaises(AssertionError):validate_receipt(m,r,'linux-x64','c'*40)
    def test_missing_failed_duplicate_and_false_aggregate_rejected(self):
        for mutation in ['missing','failed','duplicate','aggregate','cleanup']:
            m,r=self.fixture()
            if mutation=='missing':r['scenarios'].pop()
            elif mutation=='failed':r['scenarios'][0]['pass']=False
            elif mutation=='duplicate':r['scenarios'].append(copy.deepcopy(r['scenarios'][0]))
            elif mutation=='cleanup':r['cleanupFailures']=[{'operation':'owned-processes','pids':[123]}]
            else:r['passed']=False
            with self.assertRaises(AssertionError):validate_receipt(m,r,'linux-x64')
    def test_candidate_and_identity_mismatch_rejected(self):
        m,r=self.fixture();m['releaseEligible']=False
        with self.assertRaises(AssertionError):validate_receipt(m,r,'linux-x64')
    def test_recomputed_identity_cannot_substitute_another_build_input(self):
        for key in ['sourceCommit','target','abi','nodeArchiveSha256','lockfileSha256','placementLockSha256','reviewerSha256','payloadFormatVersion']:
            m,r=self.fixture();m['identity'][key]=2 if key=='payloadFormatVersion' else 'e'*64
            full=hashlib.sha256(json.dumps(m['identity'],sort_keys=True,separators=(',',':')).encode()).hexdigest()
            m['fullIdentity']=full;m['buildId']=r['buildId']=full[:20]
            with self.assertRaises(AssertionError):validate_receipt(m,r,'linux-x64')
        m,r=self.fixture();m['fullIdentity']='0'*64
        with self.assertRaises(AssertionError):validate_receipt(m,r,'linux-x64')
    def test_legacy_or_extra_identity_fields_are_rejected(self):
        for field in ['integrationPatchSha256', 'unreviewedInput']:
            m,r=self.fixture();m['identity'][field]='e'*64
            full=hashlib.sha256(json.dumps(m['identity'],sort_keys=True,separators=(',',':')).encode()).hexdigest()
            m['fullIdentity']=full;m['buildId']=r['buildId']=full[:20]
            with self.assertRaises(AssertionError):validate_receipt(m,r,'linux-x64')
    def test_reviewer_version_is_part_of_the_compatibility_set(self):
        m,r=self.fixture();m['reviewerVersion']='0.0.0'
        with self.assertRaises(AssertionError):validate_receipt(m,r,'linux-x64')
    def test_platform_archive_binds_the_included_placement_lock(self):
        for suffix in ['.tar.gz','.zip']:
            for tampered in [False,True]:
                with self.subTest(suffix=suffix,tampered=tampered),tempfile.TemporaryDirectory() as tmp:
                    m,r=self.fixture();binary=b'accepted executable';r['binarySha256']=hashlib.sha256(binary).hexdigest()
                    files={name:b'notice' for name in ['LICENSE','NODE_LICENSE','THIRD_PARTY_NOTICES.txt','sbom.cdx.json']}
                    files.update({'build-manifest.json':json.dumps(m).encode(),'acceptance-report.json':json.dumps(r).encode(),'placement-lock.json':b'changed' if tampered else (ROOT/'runtime/locks/linux-x64.json').read_bytes(),('dev-mix.exe' if suffix=='.zip' else 'dev-mix'):binary})
                    file=Path(tmp)/('package'+suffix)
                    if suffix=='.zip':
                        with zipfile.ZipFile(file,'w') as archive:
                            for name,data in files.items():
                                info=zipfile.ZipInfo(name);info.create_system=3;info.external_attr=(stat.S_IFREG|0o644)<<16;archive.writestr(info,data)
                    else:
                        with tarfile.open(file,'w:gz') as archive:
                            for name,data in files.items():
                                info=tarfile.TarInfo(name);info.size=len(data);archive.addfile(info,io.BytesIO(data))
                    if tampered:
                        with self.assertRaisesRegex(AssertionError,'Archived placement lock differs'):read_archive(file)
                    else:self.assertEqual(read_archive(file),(m,r))
