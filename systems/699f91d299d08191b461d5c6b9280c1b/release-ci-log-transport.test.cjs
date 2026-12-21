'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {downloadJobLog,verifyTreeBinding}=require('./release-ci-checkout-preflight.cjs');
const token='synthetic-test-token',signed='https://fixture.blob.core.windows.net/log?sig=synthetic';
const redirect=(url=signed,status=302)=>new Response(null,{status,headers:{location:url}});
function fake(first,second=new Response('raw log\n')){const calls=[];return {calls,fetch:async(url,options)=>{calls.push({url:String(url),options});return calls.length===1?first:second;}};}
test('only the fixed GitHub API receives authorization; no auth or follow on signed download',async()=>{
 const f=fake(redirect());assert.equal(await downloadJobLog(42,token,f.fetch),'raw log\n');
 assert.equal(f.calls.length,2);assert.equal(f.calls[0].url,'https://api.github.com/repos/DanDanTheMuffinMan/nova-memory-server/actions/jobs/42/logs');
 assert.equal(f.calls[0].options.headers.Authorization,'Bearer '+token);assert.equal(f.calls[0].options.redirect,'manual');
 assert.equal(f.calls[1].url,signed);assert.equal(f.calls[1].options.headers,undefined);assert.equal(f.calls[1].options.redirect,'error');
});
test('reject invalid request before network',async()=>{const f=fake(redirect());for(const [id,key] of [[0,token],[1,''],[1,'bad key']])await assert.rejects(downloadJobLog(id,key,f.fetch));assert.equal(f.calls.length,0);});
test('reject untrusted, HTTP, userinfo and nonstandard-port redirects before download',async()=>{
 for(const url of ['https://evil.example/log','http://fixture.blob.core.windows.net/log','https://fixture.blob.core.windows.net.evil.example/log','https://user@fixture.blob.core.windows.net/log','https://fixture.blob.core.windows.net:444/log']){const f=fake(redirect(url));await assert.rejects(downloadJobLog(1,token,f.fetch));assert.equal(f.calls.length,1);}
});
test('reject API denial, missing location and unexpected direct body',async()=>{for(const response of [new Response('denied',{status:403}),new Response(null,{status:302}),new Response('unexpected')]){const f=fake(response);await assert.rejects(downloadJobLog(1,token,f.fetch));assert.equal(f.calls.length,1);}});
test('reject failed or redirected log download',async()=>{for(const response of [new Response('denied',{status:403}),redirect('https://evil.example/log')]){const f=fake(redirect(),response);await assert.rejects(downloadJobLog(1,token,f.fetch));assert.equal(f.calls.length,2);}});
test('reject oversized and invalid UTF-8 log data',async()=>{for(const data of [new Uint8Array(16*1024*1024+1),new Uint8Array([0xff])]){const f=fake(redirect(),new Response(data));await assert.rejects(downloadJobLog(1,token,f.fetch));}});

test('binds distinct candidate and merge identities to the same exact Git tree',()=>{
 const head='a'.repeat(40),merge='b'.repeat(40),tree='c'.repeat(40);
 const r={head,proposed_merge:merge},m={sha:merge,tree:{sha:tree}},h={sha:head,tree:{sha:tree}};
 assert.equal(verifyTreeBinding(r,m,h),tree);
});
test('rejects different, absent or malformed source trees and wrong commit identities',()=>{
 const head='a'.repeat(40),merge='b'.repeat(40),tree='c'.repeat(40);
 const r={head,proposed_merge:merge},m={sha:merge,tree:{sha:tree}},h={sha:head,tree:{sha:tree}};
 for(const [mm,hh] of [[m,{...h,tree:{sha:'d'.repeat(40)}}],[m,{...h,tree:undefined}],[{...m,tree:{sha:'bad'}},h],[m,{...h,sha:merge}],[{...m,sha:head},h],[m,null]])assert.throws(()=>verifyTreeBinding(r,mm,hh),/Reviewed staging source differs/);
});
