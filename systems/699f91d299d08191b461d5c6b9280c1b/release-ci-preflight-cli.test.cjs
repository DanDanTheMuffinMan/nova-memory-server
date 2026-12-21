'use strict';
// Disposable subprocess contract test. No network, credentials, or GitHub mutation.
// Run: node --test release-ci-preflight-cli.test.cjs
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const script=path.join(__dirname,'release-ci-preflight.cjs');
const head='a'.repeat(40), main='b'.repeat(40), merge='c'.repeat(40), repo={id:1113740588};
const ref='fixture-only';
const pr={number:22,state:'open',draft:true,merged:false,mergeable:true,auto_merge:null,head:{sha:head,ref,repo},base:{sha:main,ref:'main',repo},merge_commit_sha:merge};
const specs=[
 [430097900,'candidate-regression.yml',['direct (ubuntu-latest)','direct (macos-latest)']],
 [443417917,'render-frozen-build-acceptance.yml',['production-build (22)','production-build (24)']],
 [443460207,'candidate-dependency-audit.yml',['audit']]
];
const runs={total_count:3,workflow_runs:specs.map(([workflow_id,file],i)=>({id:100+i,workflow_id,path:'.github/workflows/'+file,run_number:1,run_attempt:1,head_sha:head,event:'pull_request',repository:repo,head_repository:repo,status:'completed',conclusion:'success',pull_requests:[{number:22,head:pr.head,base:pr.base}]}))};
const jobs=Object.fromEntries(specs.map(([, ,names],i)=>[100+i,{total_count:names.length,jobs:names.map((name,j)=>({id:1000+i*10+j,name,run_id:100+i,run_attempt:1,head_sha:head,status:'completed',conclusion:'success'}))}]));
const prefix='repos/DanDanTheMuffinMan/nova-memory-server';
const runPath='/actions/runs?head_sha='+head+'&event=pull_request&per_page=100';
const paths=['/pulls/22','/branches/main',runPath,...specs.map((_,i)=>'/actions/runs/'+(100+i)+'/jobs?per_page=100'),runPath,'/pulls/22','/branches/main'];
const responses=[pr,{commit:{sha:main}},runs,...Object.values(jobs),runs,pr,{commit:{sha:main}}];
function invoke(mode,args=[head,main]){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'unova-cli-test-'));
 try{
  const log=path.join(dir,'calls.jsonl');
  const fixture=path.join(dir,'gh');
  fs.writeFileSync(fixture,'#!'+process.execPath+'\n'+`const fs=require('node:fs');const {paths,responses,prefix,mode,log}=JSON.parse(process.env.UNOVA_TEST_FIXTURE);const args=process.argv.slice(2);const i=fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\\n').length:0;fs.appendFileSync(log,JSON.stringify(args)+'\\n');if(JSON.stringify(args)!==JSON.stringify(['api','--method','GET',prefix+paths[i]]))process.exit(88);if(mode==='malformed'){process.stdout.write('SYNTHETIC_SECRET_VALUE');process.exit(0)}if(mode==='nonzero'){process.stderr.write('SYNTHETIC_SECRET_VALUE');process.exit(23)}if(mode==='primitive'){process.stdout.write('null');process.exit(0)}const v=JSON.parse(JSON.stringify(responses[i]));if(mode==='missing-auto-merge'&&i===0)delete v.auto_merge;if(mode==='merge-conflict'&&i===0)v.mergeable=false;if(mode==='merge-unknown'&&i===0)v.mergeable=null;if(mode==='changed-main'&&i===8)v.commit.sha='d'.repeat(40);process.stdout.write(JSON.stringify(v));`,{mode:0o700});
  const env={PATH:dir,UNOVA_TEST_FIXTURE:JSON.stringify({paths,responses,prefix,mode,log})};
  if(mode==='missing-gh')fs.unlinkSync(fixture);
  const r=spawnSync(process.execPath,[script,...args],{env,encoding:'utf8',timeout:30000});
  assert.ifError(r.error);return {...r,calls:fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse):[]};
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
}
test('positive receipt with exact nine read-only subprocess calls',()=>{
 const r=invoke('ok');assert.equal(r.status,0,r.stderr);assert.equal(r.stderr,'');const v=JSON.parse(r.stdout);
 assert.equal(v.result,'CI_METADATA_PASS_ONLY');assert.equal(v.jobs.length,5);assert.equal(v.negative_tests,15);
 for(const flag of ['production_authorized','staging_verified','branch_enforcement_verified'])assert.equal(v[flag],false);
 assert.deepEqual(r.calls,paths.map(p=>['api','--method','GET',prefix+p]));
});
for(const mode of ['malformed','nonzero','primitive','missing-gh','missing-auto-merge','merge-conflict','merge-unknown','changed-main'])test('blocks '+mode+' without receipt or raw payload',()=>{
 const r=invoke(mode);assert.equal(r.status,1);assert.equal(r.stdout,'');assert.match(r.stderr,/^CI_METADATA_BLOCKED:/);assert.doesNotMatch(r.stderr,/SYNTHETIC_SECRET_VALUE|SYNTHETIC_/);
 if(['malformed','nonzero','primitive','missing-gh'].includes(mode))assert.match(r.stderr,/Read-only GitHub API response unavailable or invalid/);
});
test('bad reviewed SHA stops before subprocess execution',()=>{const r=invoke('ok',['bad',main]);assert.equal(r.status,1);assert.equal(r.stdout,'');assert.deepEqual(r.calls,[])});
