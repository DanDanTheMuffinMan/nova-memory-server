#!/usr/bin/env node
'use strict';
// Cross-repo acceptance: exact service module vs retained read-only preflight.
// Run with a locally fetched, reviewed core/auth_token_store.js; synthetic data only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const blob = b => crypto.createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
const sha = x => 'sha256:' + crypto.createHash('sha256').update(x).digest('hex');
const expectedService = '02d3aab16a112aa01297bd988743b296cdee0638';
const expectedInspector = '24d6b42ae5db0102ca490f57460b2f5b3a35b7ea';
assert.equal(process.argv.length, 3, 'Usage: node test_registry_service_parity.cjs /path/to/auth_token_store.js');
const service = fs.readFileSync(process.argv[2]);
const inspector = fs.readFileSync(path.join(__dirname, 'auth-registry-preflight.cjs'));
assert.equal(blob(service), expectedService, 'service pin mismatch');
assert.equal(blob(inspector), expectedInspector, 'inspector pin mismatch');
const active = {hash:sha('synthetic-active'),revokedAt:null};
const revoked = {hash:sha('synthetic-revoked'),revokedAt:'2026-12-05'};
const legacy = {hash:sha('synthetic-legacy'),revokedAt:null};
const encode = (tokens, version=1) => JSON.stringify({version,tokens});
const cases = [
  ['active-and-revoked',encode([active,revoked]),true,'active'],
  ['active-only',encode([active]),true,'active'],
  ['version-string',encode([active],'1'),true,'active'],
  ['version-null',encode([active],null),true,'active'],
  ['version-object',encode([active],{}),true,'active'],
  ['version-uncoercible-object',encode([active],{toString:null}),false,'reject'],
  ['version-uncoercible-array',encode([active],[{toString:null}]),false,'reject'],
  ['version-uncoercible-both',encode([active],{toString:0,valueOf:0}),false,'reject'],
  ['duplicate-member',`{"tokens":[{"hash":"${active.hash}","revokedAt":"old","revokedAt":null}]}`,false,'reject'],
  ['escaped-duplicate-member',`{"tokens":[{"hash":"${active.hash}","revokedAt":"old","revoked\\u0041t":null}]}`,false,'reject'],
  ['duplicate-token-array',`{"tokens":[],"tokens":[${JSON.stringify(active)}]}`,false,'reject'],
  ['duplicate-nested-audit',`{"tokens":[${JSON.stringify(active)}],"audit":[{"x":1,"x":2}]}`,false,'reject'],
  ['duplicate-hash',encode([active,{...active,revokedAt:'old'}]),false,'reject'],
  ['missing-revocation',encode([{hash:active.hash}]),false,'reject'],
  ['invalid-revocation',encode([{...active,revokedAt:false}]),false,'reject'],
  ['invalid-hash',encode([{...active,hash:'invalid'}]),false,'reject'],
  ['invalid-json','{',false,'reject'],
  ['revoked-only',encode([revoked]),false,'inactive'],
  ['empty-protected',encode([]),false,'inactive'],
  ['missing-protected',null,false,'inactive'],
  ['legacy-explicitly-provisioned',encode([legacy]),true,'legacy'],
];
const root = fs.mkdtempSync(path.join(os.tmpdir(),'unova-parity-'));
function call(args,env,cwd) {
  const r = spawnSync(process.execPath,args,{env,cwd,encoding:'utf8',timeout:5000,maxBuffer:64*1024});
  assert.ifError(r.error); assert.equal(r.signal,null); assert.equal(r.stderr,'');
  assert(!r.stdout.includes(active.hash) && !r.stdout.includes(revoked.hash) && !r.stdout.includes(legacy.hash));
  return {status:r.status,receipt:JSON.parse(r.stdout)};
}
try {
  const src = path.join(root,'service.js'), pre = path.join(root,'inspector.cjs');
  fs.writeFileSync(src,service,{mode:0o600}); fs.writeFileSync(pre,inspector,{mode:0o600});
  const probe = `const s=require(process.argv[1]); try { const protectedMode=s.requiresBearerProtection({loopback:true}); console.log(JSON.stringify({protectedMode,active:s.activeTokenMatches('synthetic-active'),revoked:s.activeTokenMatches('synthetic-revoked'),legacy:s.activeTokenMatches('synthetic-legacy'),unknown:s.activeTokenMatches('synthetic-unknown')})); } catch(e) { console.log(JSON.stringify({error:e.code||'unexpected'})); }`;
  for (const [name,raw,clear,mode] of cases) {
    const dir=fs.mkdtempSync(path.join(root,'case-')); const home=path.join(dir,'home');
    fs.mkdirSync(path.join(home,'.unova'),{recursive:true,mode:0o700});
    fs.writeFileSync(path.join(home,'.unova','http_token.txt'),'synthetic-legacy',{mode:0o600});
    const file=path.join(dir,'auth.json'); fs.writeFileSync(file+'.required','',{mode:0o600});
    if(raw!==null) fs.writeFileSync(file,raw,{mode:0o600});
    const env={HOME:home,UNOVA_AUTH_TOKENS_FILE:file,PATH:'/usr/bin:/bin',LC_ALL:'C'};
    const before=raw===null?null:fs.readFileSync(file); const st=raw===null?null:fs.statSync(file);
    const p=call([pre,file],env,dir);
    assert.equal(p.status,clear?0:1,name); assert.equal(p.receipt.reviewRequired,!clear,name);
    assert.equal(p.receipt.launchAuthorized,false,name); assert.equal(p.receipt.runtimeVerified,false,name);
    const r=call(['-e',probe,src],env,dir); assert.equal(r.status,0,name);
    if(mode==='reject') assert.deepEqual(r.receipt,{error:'UNOVA_AUTH_TOKEN_STORE_UNREADABLE'},name);
    else assert.deepEqual(r.receipt,{protectedMode:true,active:mode==='active',revoked:false,legacy:mode==='legacy',unknown:false},name);
    if(raw===null) assert(!fs.existsSync(file),name);
    else {assert.deepEqual(fs.readFileSync(file),before,name); const end=fs.statSync(file); assert.equal(end.mode,st.mode,name); assert.equal(end.mtimeMs,st.mtimeMs,name);}
    console.log('PASS '+name);
  }
  console.log(`${cases.length}/${cases.length} full-service parity cases passed`);
} finally {fs.rmSync(root,{recursive:true,force:true});}
