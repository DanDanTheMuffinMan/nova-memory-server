#!/usr/bin/env node
'use strict';
// Read-only, redacted rollout inspection for UNOVA 7c6715bb9fd9f964368977a01114804320e702e9.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const MAX = 8 * 1024 * 1024;
const C = fs.constants;
// Mirror the exact candidate service parser; compare decoded member names per object.
function parseUnambiguousRegistry(contents) {
  const payload = JSON.parse(contents);
  const scopes = [];
  let previous;
  for (const [token] of contents.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]/g)) {
    if (token === '{') scopes.push(new Set());
    else if (token === '[') scopes.push(null);
    else if (token === '}' || token === ']') scopes.pop();
    else if (token === ':') {
      const members = scopes[scopes.length - 1];
      const name = JSON.parse(previous);
      if (members.has(name)) throw new Error('Duplicate UNOVA auth registry JSON member');
      members.add(name);
    }
    previous = token;
  }
  return payload;
}
function inspect(file) {
  const result = {candidate:'7c6715bb9fd9f964368977a01114804320e702e9', registry:'unknown', marker:'unknown', active:0, revoked:0, malformed:0, duplicateHashes:0, modePrivate:false, reviewRequired:true, runtimeVerified:false, launchAuthorized:false};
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
    try { payload = parseUnambiguousRegistry(buf.subarray(0,n).toString('utf8')); } catch { result.registry = 'malformed'; return result; }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.tokens)) { result.registry = 'malformed'; return result; }
    // Match the candidate's normalizeStore version coercion; an uncoercible
    // JSON value must not pass preflight when service startup would reject it.
    try { Number(payload.version || 1); } catch { result.registry = 'malformed'; return result; }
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
    check('duplicate decoded JSON members require review without mutation',()=>{
      const record=JSON.stringify(token);
      const variants=[
        `{"tokens":[{"hash":"${hash}","revokedAt":"revoked","revokedAt":null}]}`,
        `{"tokens":[{"hash":"${hash}","revokedAt":"revoked","revoked\\u0041t":null}]}`,
        `{"tokens":[],"tokens":[${record}]}`,
        `{"tokens":[{"hash":"${hash}","revokedAt":null,"revokedAt":"revoked"}]}`,
        `{"tokens":[${record}],"audit":[{"x":1,"x":2}]}`
      ];
      for (const raw of variants) {
        fs.writeFileSync(file,raw); fs.chmodSync(file,0o600);
        const stat=fs.statSync(file); const r=inspect(file);
        assert.equal(r.registry,'malformed'); assert.equal(r.reviewRequired,true);
        assert.equal(r.launchAuthorized,false); assert.equal(r.runtimeVerified,false);
        assert(!JSON.stringify(r).includes(hash));
        assert.equal(fs.readFileSync(file,'utf8'),raw);
        assert.equal(fs.statSync(file).mode,stat.mode); assert.equal(fs.statSync(file).mtimeMs,stat.mtimeMs);
      }
      fs.writeFileSync(file,`{"tokens":[${record}],"audit":[{"x":"{}:,[]"},{"x":2}]}`);
      assert.equal(inspect(file).reviewRequired,false);
    });
    check('service version normalization parity',()=>{
      for (const version of [{toString:null},[{toString:null}],{toString:0,valueOf:0},1,'1',{},null]) {
        fs.writeFileSync(file,JSON.stringify({version,tokens:[token]})); fs.chmodSync(file,0o600);
        const before=fs.readFileSync(file); const stat=fs.statSync(file);
        let rejected=false; try { Number(version || 1); } catch { rejected=true; }
        const r=inspect(file); assert.equal(r.reviewRequired,rejected);
        assert.equal(r.registry,rejected?'malformed':'valid'); assert.equal(r.launchAuthorized,false);
        assert(!JSON.stringify(r).includes(hash)); assert.deepEqual(fs.readFileSync(file),before);
        assert.equal(fs.statSync(file).mode,stat.mode); assert.equal(fs.statSync(file).mtimeMs,stat.mtimeMs);
      }
    });
    check('symlink refused',()=>{fs.unlinkSync(file); fs.symlinkSync(file+'.required',file); assert.equal(inspect(file).registry,'unreadable'); assert.equal(inspect(file).reviewRequired,true);});
    console.log(`${count}/${count} passed`);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}
if (process.argv.length===3 && process.argv[2]==='--self-test') selfTest();
else if (process.argv.length===3 && path.isAbsolute(process.argv[2])) { const r=inspect(process.argv[2]); console.log(JSON.stringify(r,null,2)); process.exitCode=r.reviewRequired?1:0; }
else { console.error('Usage: node auth-registry-preflight.cjs /absolute/path/to/auth_tokens.json | --self-test'); process.exitCode=2; }
