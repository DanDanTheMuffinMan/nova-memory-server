'use strict';
// Operator companion for reviewed PR #22; no changes to the candidate or provider.
// Run only against a separately approved isolated authentication-only staging origin.
const { randomBytes, createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const REVIEWED = '981e4cd0af30a928b41aac40149a1acef4368d52';
const PINNED = {
  'check-staging.js': 'e5f7e06554b9e23c3bc8279eb7f5c316ccf298e7',
  'openapi.js': '78f3c93b4e0bcd4ea1415894790a24854e6eded1'
};
function gitBlob(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}
function checkedOrigin(value) {
  let u; try { u = new URL(value); } catch { throw Error('Invalid staging origin'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/' ||
      u.search || u.hash || u.hostname === 'nova-memory-server.onrender.com') throw Error('Invalid staging origin');
  return u.origin;
}
async function cancel(body) { try { await body?.cancel(); } catch {} }
async function exactDenial(response, status, expected, stage) {
  if (response.status !== status) {
    await cancel(response.body); // Never read a potentially admitted response.
    throw Error(`${stage}: unexpected HTTP status`);
  }
  let reader;
  try {
    reader = response.body.getReader();
    const chunks = []; let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) throw Error('oversize denial');
      chunks.push(Buffer.from(value));
    }
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!isDeepStrictEqual(data, { error: expected })) throw Error('wrong denial');
  } catch {
    try { await reader?.cancel(); } catch {}
    throw Error(`${stage}: invalid denial`);
  } finally { reader?.releaseLock(); }
}
async function checkRestIsolation({ origin, key, request = fetch } = {}) {
  const base = checkedOrigin(origin);
  if (typeof key !== 'string' || key.length < 32 || !/^[A-Za-z0-9._~+/-]+=*$/.test(key)) throw Error('Invalid staging key');
  const synthetic = 'unova-isolation-probe-' + randomBytes(24).toString('hex');
  for (const route of ['/memory', '/journal']) {
    for (const [label, token, code, denial] of [['anonymous', undefined, 401, 'Unauthorized'], ['staging-key', key, 403, 'Authentication-only staging']]) {
      const stage = `${route} ${label}`;
      let response;
      try {
        response = await request(base + route + '?userId=' + synthetic, {
          method: 'GET', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(10000),
          headers: { Accept: 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }
        });
      } catch { throw Error(`${stage}: transport failed`); }
      await exactDenial(response, code, denial, stage);
    }
  }
  return { memoryRest: 'denied', journalRest: 'denied', probes: 4 };
}
async function run(candidateRoot, env = process.env) {
  if (env.NOVA_STAGING_AUTH_ONLY !== '1' || env.NOVA_STAGING_EXPECTED_SHA !== REVIEWED) throw Error('Exact reviewed authentication-only candidate required');
  const origin = checkedOrigin(env.NOVA_STAGING_ORIGIN);
  const root = path.resolve(candidateRoot);
  for (const [file, sha] of Object.entries(PINNED)) {
    if (gitBlob(readFileSync(path.join(root, file))) !== sha) throw Error('Reviewed verifier source mismatch');
  }
  const { checkStaging } = require(path.join(root, 'check-staging.js'));
  const key = env.NOVA_MEMORY_API_KEY;
  const base = await checkStaging({ origin, key, expectedSha: REVIEWED, authOnly: true });
  const rest = await checkRestIsolation({ origin, key });
  return { ...base, ...rest, receipt: 'STRICT_STAGING_REST_AND_TRANSPORT_PASS_ONLY' };
}
async function selfTest() {
  const assert = require('node:assert/strict');
  const origin = 'https://staging.example.invalid', key = 'k'.repeat(64);
  const options = { origin, key };
  const fixture = (change = {}) => {
    const calls = []; let cancelled = false;
    const request = async (url, opts) => {
      const n = calls.length; calls.push({ url, opts });
      const code = n % 2 ? 403 : 401;
      if (n === change.slot) {
        if (change.error) throw Error(key);
        if (change.admit) return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 200 });
        return new Response(change.body ?? '{}', { status: change.status ?? code });
      }
      return new Response(JSON.stringify({ error: n % 2 ? 'Authentication-only staging' : 'Unauthorized' }), { status: code });
    };
    return { calls, request, cancelled: () => cancelled };
  };
  let checks = 0;
  const good = fixture();
  assert.deepEqual(await checkRestIsolation({ ...options, request: good.request }), {memoryRest:'denied',journalRest:'denied',probes:4});
  assert.deepEqual(good.calls.map(x=>new URL(x.url).pathname), ['/memory','/memory','/journal','/journal']);
  assert.ok(good.calls.every(x=>new URL(x.url).origin===origin && /^unova-isolation-probe-[a-f0-9]{48}$/.test(new URL(x.url).searchParams.get('userId')) && x.opts.method==='GET' && x.opts.redirect==='manual' && x.opts.signal));
  assert.deepEqual(good.calls.map(x=>x.opts.headers.Authorization), [undefined,'Bearer '+key,undefined,'Bearer '+key]); checks++;
  for (const slot of [0,1,2,3]) {
    const f = fixture({slot,admit:true});
    await assert.rejects(checkRestIsolation({...options,request:f.request}), /unexpected HTTP status/);
    assert.equal(f.calls.length,slot+1); assert.equal(f.cancelled(),true); checks++;
  }
  for (const change of [{slot:1,status:307},{slot:1,body:JSON.stringify({error:'proxy denial'})},{slot:3,body:'x'.repeat(4097)},{slot:0,body:'not-json'},{slot:2,error:true},{slot:1,body:JSON.stringify({error:key})}]) {
    const f=fixture(change);
    await assert.rejects(checkRestIsolation({...options,request:f.request}), e=>!e.message.includes(key));
    assert.equal(f.calls.length,change.slot+1); checks++;
  }
  const f=fixture();
  for (const bad of ['http://localhost','https://nova-memory-server.onrender.com','https://x.invalid/path','https://user:pass@x.invalid']) await assert.rejects(checkRestIsolation({origin:bad,key,request:f.request}));
  assert.equal(f.calls.length,0); checks++;
  await assert.rejects(run('.',{}),/Exact reviewed/); checks++;
  console.log(JSON.stringify({receipt:'REST_ISOLATION_SELF_TEST_PASS',checks,liveStaging:false}));
}
if (require.main === module) {
  (process.argv[2] === '--self-test' ? selfTest() : run(process.argv[2] || '.'))
    .then(result=>{if(result)console.log(JSON.stringify(result));})
    .catch(error=>{ console.error('STAGING REST GATE FAILED: '+error.message);process.exitCode=1; });
}
module.exports = { checkRestIsolation, run };
