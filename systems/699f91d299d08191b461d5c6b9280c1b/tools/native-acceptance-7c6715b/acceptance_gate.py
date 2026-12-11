#!/usr/bin/env python3
"""Exact-head, read-only registry and private native build acceptance. No installation."""
import argparse, hashlib, io, json, os, pathlib, platform, re, shutil, stat, subprocess, sys, tarfile, tempfile, zipfile
ROOT = pathlib.Path(__file__).resolve().parent
HEAD = '7c6715bb9fd9f964368977a01114804320e702e9'
MERGE = 'bbadcc42e18a0b465340cf1b36678fce49a4cd4f'
CODEX = '622a4cb400c6023d13965f0e09f49d1f3deb605a'
ZIP_SHA = 'b0696a63ebd642a1f007e11809bfc87c837af7235884dba9074bb084cbaa77f0'
TAR_SHA = '59c479275ab39aa5ddae6f231eb0ca6b0518c1a31da9ab63d1961e7be65b80f0'
BIN_SHA = 'bc5d84a0231d18fc1a5e1df7200a4d06697a00d606c837d74b61ee004029bcd6'
INSPECTOR_SHA = '835f3b0410aee174b8ac91a0175720adc4f1e3c70436dd8dff4a65024f138e28'
ARCHIVE = 'github-actions-artifact-15927262122.zip'
TAR = 'codex-macos-arm64.tar.gz'
FILES = {'codex','LICENSE','NOTICE','BUILD-INFO.txt','README.txt','SHA256SUMS'}
class Blocked(Exception): pass

def require(ok, reason):
    if not ok: raise Blocked(reason)

def sha(data): return hashlib.sha256(data).hexdigest()

def run(args, cwd, env, seconds=30):
    # Child output never enters user-facing failures or logs.
    return subprocess.run([str(a) for a in args],cwd=cwd,env=env,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=seconds,check=False)

def registry_check(registry, node, scratch, env):
    inspector=ROOT/'auth-registry-preflight.cjs'
    require(sha(inspector.read_bytes())==INSPECTOR_SHA,'inspector-integrity')
    r=run([node,inspector,registry],scratch,env)
    require(r.returncode==0,'registry-review-required')
    try: data=json.loads(r.stdout)
    except (ValueError,UnicodeError): raise Blocked('registry-receipt-invalid')
    require(isinstance(data,dict) and data.get('candidate')==HEAD and data.get('registry')=='valid' and data.get('marker')=='present' and data.get('modePrivate') is True and type(data.get('active')) is int and data['active']>0 and type(data.get('malformed')) is int and data['malformed']==0 and type(data.get('duplicateHashes')) is int and data['duplicateHashes']==0 and all(data.get(k) is False for k in ('reviewRequired','runtimeVerified','launchAuthorized')),'registry-receipt-invalid')

def verify_archive(archive, scratch):
    with archive.open('rb') as f:
        raw=f.read(36473330)
    require(len(raw)==36473329 and sha(raw)==ZIP_SHA,'archive-integrity')
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        require(sorted(z.namelist())==sorted([TAR,TAR+'.sha256']),'zip-members')
        compressed=z.read(TAR)
        require(sha(compressed)==TAR_SHA and z.read(TAR+'.sha256')==f'{TAR_SHA}  {TAR}\n'.encode(),'tar-integrity')
    with tarfile.open(fileobj=io.BytesIO(compressed),mode='r:gz') as t:
        members=t.getmembers()
        require(len(members)==len(FILES) and {m.name for m in members}==FILES and all(m.isfile() and 0<=m.size<=122000000 for m in members),'tar-members')
        for m in members:
            # Exact allowlist, no links, no inherited archive permissions.
            target=scratch/m.name
            with t.extractfile(m) as src, target.open('xb') as dst: shutil.copyfileobj(src,dst)
            target.chmod(0o600)
    entries={}
    for line in (scratch/'SHA256SUMS').read_text().splitlines():
        match=re.fullmatch(r'([0-9a-f]{64})  ([A-Za-z0-9.\-]+)',line)
        require(match is not None,'manifest-format')
        digest,name=match.groups()
        require(name in FILES-{'SHA256SUMS'} and name not in entries,'manifest-member')
        entries[name]=digest
    require(set(entries)==FILES-{'SHA256SUMS'},'manifest-completeness')
    for name,digest in entries.items():
        with (scratch/name).open('rb') as f: actual=hashlib.file_digest(f,'sha256').hexdigest()
        require(actual==digest,'manifest-integrity')
    binary=scratch/'codex'
    require(entries['codex']==BIN_SHA and binary.stat().st_size==121507344,'binary-integrity')
    with binary.open('rb') as f: require(f.read(8)==bytes.fromhex('cffaedfe0c000001'),'binary-architecture')
    info=(scratch/'BUILD-INFO.txt').read_text().splitlines()
    require(info==[f'codex_commit={CODEX}',f'unova_pr_head={HEAD}',f'unova_test_merge={MERGE}','rust_host=aarch64-apple-darwin','rust_toolchain=1.90.0','build_profile=dev'],'provenance')
    return binary

def native_policy_and_smoke(archive,binary,scratch,env):
    require(platform.system()=='Darwin' and platform.machine()=='arm64','native-platform-required')
    # Manual extraction does not reliably propagate quarantine. Require the normal
    # download attribute and explicitly copy it; never clear or weaken it.
    xattr='/usr/bin/xattr'
    q=run([xattr,'-px','com.apple.quarantine',archive],scratch,env)
    require(q.returncode==0 and re.fullmatch(rb'[0-9A-Fa-f\s]+',q.stdout) is not None,'download-quarantine-required')
    value=b''.join(q.stdout.split()).decode('ascii')
    require(bool(value) and len(value)%2==0,'download-quarantine-invalid')
    require(run([xattr,'-wx','com.apple.quarantine',value,binary],scratch,env).returncode==0,'quarantine-copy-failed')
    readback=run([xattr,'-px','com.apple.quarantine',binary],scratch,env)
    require(readback.returncode==0 and b''.join(readback.stdout.split()).decode('ascii').lower()==value.lower(),'quarantine-readback-failed')
    binary.chmod(0o700)
    status=run(['/usr/sbin/spctl','--status'],scratch,env)
    require(status.returncode==0 and (status.stdout+status.stderr).strip()==b'assessments enabled','native-assessments-not-enabled')
    require(run(['/usr/bin/codesign','--verify','--strict',binary],scratch,env).returncode==0,'native-codesign-failed')
    require(run(['/usr/sbin/spctl','--assess','--type','execute',binary],scratch,env).returncode==0,'native-gatekeeper-refused')
    with binary.open('rb') as f: require(hashlib.file_digest(f,'sha256').hexdigest()==BIN_SHA,'binary-changed')
    v=run([binary,'--version'],scratch,env,15)
    require(v.returncode==0 and re.search(rb'(?im)^codex(?:-cli)?\s+\S+',v.stdout) is not None,'native-version-failed')
    h=run([binary,'--help'],scratch,env,15)
    require(h.returncode==0 and b'Usage:' in h.stdout,'native-help-failed')

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('registry',type=pathlib.Path)
    p.add_argument('--node',required=True,type=pathlib.Path,help='absolute path to an operator-trusted Node executable')
    p.add_argument('--native',action='store_true',help='explicitly attempt native policy and version/help checks')
    a=p.parse_args()
    receipt={'candidate':HEAD,'artifact_id':15927262122,'stage':'BLOCKED','native_policy_verified':False,'binary_executed':False,'launch_authorized':False,'runtime_verified':False}
    try:
        require(a.registry.is_absolute() and a.node.is_absolute() and a.node.is_file() and os.access(a.node,os.X_OK),'absolute-registry-and-node-required')
        if a.native: require(platform.system()=='Darwin' and platform.machine()=='arm64','native-platform-required')
        with tempfile.TemporaryDirectory(prefix='unova-acceptance-') as d:
            scratch=pathlib.Path(d); home=scratch/'home'; home.mkdir(mode=0o700)
            env={'HOME':str(home),'CODEX_HOME':str(home/'.codex'),'PATH':'/usr/bin:/bin','LC_ALL':'C','TMPDIR':d}
            registry_check(a.registry,a.node,scratch,env)
            binary=verify_archive(ROOT/ARCHIVE,scratch)
            if a.native:
                native_policy_and_smoke(ROOT/ARCHIVE,binary,scratch,env)
                receipt.update(stage='REGISTRY_AND_NATIVE_SMOKE_PASS',native_policy_verified=True,binary_executed=True)
            else: receipt.update(stage='COMBINED_PREPARE_PASS')
    except Blocked as exc: receipt['reason']=str(exc)
    except (OSError,ValueError,UnicodeError,subprocess.SubprocessError,zipfile.BadZipFile,tarfile.TarError): receipt['reason']='local-io-or-tool-failure'
    # On blocked native attempts execution can have occurred (e.g. --help failed).
    if a.native and receipt['stage']=='BLOCKED': receipt['binary_executed']=None
    print(json.dumps(receipt,sort_keys=True)); return int(receipt['stage']=='BLOCKED')
if __name__=='__main__': sys.exit(main())
