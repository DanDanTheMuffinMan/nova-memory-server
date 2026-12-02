#!/usr/bin/env node
'use strict';
// Read-only, redacted rollout inspection for UNOVA e4cbfb72ac6aba9fb03cffacbe6cfcb74e8031e7.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const MAX = 8 * 1024 * 1024;
const C = fs.constants;
function inspect(file) {
  const result = {candidate:'e4cbfb72ac6aba9fb03cffacbe6cfcb74e8031e7', registry:'unknown', marker:'unknown', active:0, revoked:0, malformed:0, duplicateHashes:0, modePrivate:false, reviewRequired:true, runtimeVerified:false, launchAuthorized:false};
  try { fs.lstatSync(file + '.required'); result.marker = 'present'; }
  catch (e) { if (e.code !== 'ENOENT') return result; result.marker = 'absent'; }
  if (typeof C.O_NOFOLLOW !== 'number' || typeof C.O_NONBLOCK !== 'number') return result;
  let fd;
  try {
    fd = fs.openSync(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX) { result.registry = 'unsupported'; return result; }
    result.modePrivate = (stat.mode & 0o777) === 0o600;
    const buf = Buffer.alloc(MAX + 1);
    let n = 0;
    while (n < buf.length) { const got = fs.readSync(fd, buf, n, buf.length - n, null); if (!got) break; n += got; }
    const end = fs.fstatSync(fd);
    if (n > MAX || n !== stat.size || end.size !== stat.size || end.mtimeMs !== stat.mtimeMs || end.ctimeMs !== stat.ctimeMs) { result.registry = 'unstable-or-oversize'; return result; }
    let payload;
    try { payload = JSON.parse(buf.subarray(0,n).toString('utf8')); } catch { result.registry = 'malformed'; return result; }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.tokens)) { result.registry = 'malformed'; return result; }
    const seen = new Set();
    for (const token of payload.tokens) {
      if (!token || typeof token !== 'object' || Array.isArray(token) || typeof token.hash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(token.hash) || (token.revokedAt !== null && (typeof token.revokedAt !== 'string' || !token.revokedAt.trim()))) { result.malformed++; continue; }
      if (seen.has(token.hash)) result.duplicateHashes++;
      seen.add(token.hash);
      if (token.revokedAt === null) result.active++; else result.revoked++;
    }
    result.registry = result.malformed ? 'malformed' : payload.tokens.length ? 'valid' : 'empty';
    result.reviewRequired = result.registry !== 'valid' || !result.active || !!result.duplicateHashes || !result.modePrivate || result.marker !== 'present';
    return result;
  } catch(e) { result.registry = e.code === 'ENOENT' ? 'missing' : 'unreadable'; return result; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function selfTest() {
  const assert = require('node:assert/strict');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'unova-auth-preflight-'));
  const file = path.join(dir,'registry.json');
  const hash = 'sha256:'+'a'.repeat(64);
  const token = {hash,revokedAt:null};
  const write = (tokens,mode=0o600) => { fs.writeFileSync(file,JSON.stringify({tokens})); fs.chmodSync(file,mode); };
  let count=0;
  const check = (name,fn) => { fn(); count++; console.log('PASS '+name); };
  try {
    check('missing never permits rollout',()=>{const r=inspect(file); assert.equal(r.registry,'missing'); assert.equal(r.reviewRequired,true);});
    fs.writeFileSync(file+'.required','');
    check('protected missing remains blocked',()=>{const r=inspect(file); assert.equal(r.marker,'present'); assert.equal(r.reviewRequired,true);});
    check('empty remains blocked',()=>{write([]); assert.equal(inspect(file).registry,'empty'); assert.equal(inspect(file).reviewRequired,true);});
    check('valid active and revoked, no secrets or mutation',()=>{write([token,{hash:'sha256:'+'b'.repeat(64),revokedAt:'2026-12-02'}]); const before=fs.readFileSync(file); const stat=fs.statSync(file); const r=inspect(file); assert.equal(r.reviewRequired,false); assert.equal(r.active,1); assert.equal(r.revoked,1); assert(!JSON.stringify(r).includes(hash)); assert.deepEqual(fs.readFileSync(file),before); assert.equal(fs.statSync(file).mode,stat.mode); assert.equal(fs.statSync(file).mtimeMs,stat.mtimeMs);});
    check('all seven malformed states block',()=>{for(const v of [undefined,false,0,'',' ',{},[]]) {write([{hash,revokedAt:v}]); const r=inspect(file); assert.equal(r.malformed,1); assert.equal(r.reviewRequired,true);}});
    check('duplicate hashes require review',()=>{write([token,{hash,revokedAt:'revoked'}]); assert.equal(inspect(file).duplicateHashes,1); assert.equal(inspect(file).reviewRequired,true);});
    check('revoked-only blocks',()=>{write([{hash,revokedAt:'revoked'}]); assert.equal(inspect(file).reviewRequired,true);});
    check('insecure mode reported not repaired',()=>{write([token],0o644); assert.equal(inspect(file).reviewRequired,true); assert.equal(fs.statSync(file).mode & 0o777,0o644);});
    check('invalid JSON blocked',()=>{fs.writeFileSync(file,'{'); assert.equal(inspect(file).registry,'malformed');});
    check('symlink refused',()=>{fs.unlinkSync(file); fs.symlinkSync(file+'.required',file); assert.equal(inspect(file).registry,'unreadable'); assert.equal(inspect(file).reviewRequired,true);});
    console.log(`${count}/${count} passed`);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}
if (process.argv.length===3 && process.argv[2]==='--self-test') selfTest();
else if (process.argv.length===3 && path.isAbsolute(process.argv[2])) { const r=inspect(process.argv[2]); console.log(JSON.stringify(r,null,2)); process.exitCode=r.reviewRequired?1:0; }
else { console.error('Usage: node auth-registry-preflight.cjs /absolute/path/to/auth_tokens.json | --self-test'); process.exitCode=2; }
