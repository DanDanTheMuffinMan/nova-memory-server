import contextlib, json, os, pathlib, shutil, subprocess, sys, tempfile, unittest
from unittest.mock import patch
import acceptance_gate as g
NODE=pathlib.Path(shutil.which('node')).resolve()
SECRET='sha256:'+'a'*64
class Integration(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.d=pathlib.Path(self.tmp.name); self.reg=self.d/'auth.json'
        self.reg.write_text(json.dumps({'tokens':[{'hash':SECRET,'revokedAt':None}]})); self.reg.chmod(0o600)
        self.marker=pathlib.Path(str(self.reg)+'.required'); self.marker.touch()
    def cli(self,root=g.ROOT,extra=()):
        p=subprocess.run([sys.executable,'-I','-S','-B',str(root/'acceptance_gate.py'),str(self.reg),'--node',str(NODE),*extra],capture_output=True,text=True,timeout=30)
        self.assertNotIn(SECRET,p.stdout+p.stderr); self.assertEqual(p.stderr,''); return p.returncode,json.loads(p.stdout)
    def assert_blocked(self,reason,root=g.ROOT,extra=()):
        code,r=self.cli(root,extra); self.assertEqual(code,1); self.assertEqual(r['reason'],reason); self.assertFalse(r['launch_authorized']); self.assertFalse(r['native_policy_verified']); return r
    def test_real_archive_prepare(self):
        before=self.reg.read_bytes(); st=self.reg.stat(); code,r=self.cli()
        self.assertEqual(code,0); self.assertEqual(r['stage'],'COMBINED_PREPARE_PASS'); self.assertFalse(r['binary_executed']); self.assertFalse(r['launch_authorized']); self.assertFalse(r['runtime_verified']); self.assertEqual(self.reg.read_bytes(),before); self.assertEqual((self.reg.stat().st_mode,self.reg.stat().st_mtime_ns),(st.st_mode,st.st_mtime_ns))
    def test_duplicate(self):
        self.reg.write_text('{"tokens":[{"hash":"'+SECRET+'","revokedAt":"revoked","revoked\\u0041t":null}]}'); self.assert_blocked('registry-review-required')
    def test_duplicate_hash(self):
        self.reg.write_text(json.dumps({'tokens':[{'hash':SECRET,'revokedAt':None}]*2})); self.assert_blocked('registry-review-required')
    def test_service_version_normalization(self):
        for version in ({'toString':None},[{'toString':None}],{'toString':0,'valueOf':0}):
            with self.subTest(version=version):
                self.reg.write_text(json.dumps({'version':version,'tokens':[{'hash':SECRET,'revokedAt':None}]}))
                before=self.reg.read_bytes(); st=self.reg.stat()
                self.assert_blocked('registry-review-required')
                self.assertEqual(self.reg.read_bytes(),before)
                self.assertEqual((self.reg.stat().st_mode,self.reg.stat().st_mtime_ns),(st.st_mode,st.st_mtime_ns))
    def test_missing_marker(self): self.marker.unlink(); self.assert_blocked('registry-review-required')
    def test_missing_registry(self): self.reg.unlink(); self.assert_blocked('registry-review-required')
    def test_insecure_permissions(self): self.reg.chmod(0o644); self.assert_blocked('registry-review-required'); self.assertEqual(self.reg.stat().st_mode&0o777,0o644)
    def copy_sources(self):
        for name in ['acceptance_gate.py','auth-registry-preflight.cjs']: shutil.copyfile(g.ROOT/name,self.d/name)
    def test_stale_inspector(self):
        self.copy_sources(); (self.d/'auth-registry-preflight.cjs').write_text('console.log("fake")'); self.assert_blocked('inspector-integrity',self.d)
    def test_corrupt_archive(self):
        self.copy_sources(); shutil.copyfile(g.ROOT/g.ARCHIVE,self.d/g.ARCHIVE)
        with (self.d/g.ARCHIVE).open('r+b') as f: b=f.read(1); f.seek(0); f.write(bytes([b[0]^1]))
        self.assert_blocked('archive-integrity',self.d)
    @unittest.skipIf(sys.platform=='darwin','non-native refusal only')
    def test_non_native(self): self.assert_blocked('native-platform-required',extra=('--native',))

class Policy(unittest.TestCase):
    def simulate(self, fail=None):
        calls=[]; binary=pathlib.Path('/tmp/codex'); archive=pathlib.Path('/tmp/archive.zip')
        def fake(args,*rest):
            a=[str(x) for x in args]; calls.append(a)
            key=(a[0],a[1]); out=b''; rc=0
            if a[0]=='/usr/bin/xattr' and a[1]=='-px': out=b'61 62 63\n'
            if key==('/usr/sbin/spctl','--status'): out=b'assessments enabled\n'
            if key==(str(binary),'--version'): out=b'codex-cli 1.0\n'
            if key==(str(binary),'--help'): out=b'Usage: codex\n'
            label='quarantine-source' if a[0]=='/usr/bin/xattr' and a[1]=='-px' and a[-1]==str(archive) else 'quarantine-readback' if a[0]=='/usr/bin/xattr' and a[1]=='-px' else 'quarantine-copy' if a[0]=='/usr/bin/xattr' else 'status' if a[1]=='--status' else 'codesign' if a[1]=='--verify' else 'assess' if a[1]=='--assess' else a[1]
            if label==fail: rc=1
            if fail=='disabled' and label=='status': out=b'assessments disabled\n'
            return subprocess.CompletedProcess(a,rc,out,b'')
        with patch.object(g.platform,'system',return_value='Darwin'),patch.object(g.platform,'machine',return_value='arm64'),patch.object(g,'run',side_effect=fake),patch.object(pathlib.Path,'chmod'),patch.object(pathlib.Path,'open',return_value=contextlib.nullcontext(None)),patch.object(g.hashlib,'file_digest') as digest:
            digest.return_value.hexdigest.return_value=g.BIN_SHA
            if fail:
                with self.assertRaises(g.Blocked): g.native_policy_and_smoke(archive,binary,pathlib.Path('/tmp'),{})
                if fail not in ('--version','--help'): self.assertFalse(any(a[0]==str(binary) for a in calls))
            else:
                g.native_policy_and_smoke(archive,binary,pathlib.Path('/tmp'),{})
                self.assertEqual([a[1] for a in calls],['-px','-wx','-px','--status','--verify','--assess','--version','--help'])
        return calls
    def test_policy_success_order(self): self.simulate()
    def test_source_quarantine_required(self): self.simulate('quarantine-source')
    def test_quarantine_copy_required(self): self.simulate('quarantine-copy')
    def test_quarantine_readback_required(self): self.simulate('quarantine-readback')
    def test_assessments_enabled_required(self): self.simulate('disabled')
    def test_codesign_required(self): self.simulate('codesign')
    def test_gatekeeper_required(self): self.simulate('assess')
    def test_version_required(self): self.simulate('--version')
    def test_help_required(self): self.simulate('--help')
if __name__=='__main__': unittest.main(verbosity=2)
