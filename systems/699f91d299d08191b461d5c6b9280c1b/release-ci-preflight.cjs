#!/usr/bin/env node
'use strict';
// Read-only PR #22 CI preflight. Requires Node and authenticated gh CLI.
// Usage: node release-ci-preflight.cjs <reviewed-head-sha> <reviewed-main-sha>
// This is metadata acceptance only, never merge, staging or production authorization.
const validate = function validate(s,head,main){
 const fail=m=>{throw Error(m)}, req=(b,m)=>{if(!b)fail(m)};
 const gates=[
 [430097900,".github/workflows/candidate-regression.yml",["direct (ubuntu-latest)","direct (macos-latest)"]],
 [443417917,".github/workflows/render-frozen-build-acceptance.yml",["production-build (22)","production-build (24)"]],
 [443460207,".github/workflows/candidate-dependency-audit.yml",["audit"]]];
 const rid=1113740588;
 req(/^[a-f0-9]{40}$/.test(head)&&/^[a-f0-9]{40}$/.test(main),"Expected full SHAs required");
 function identity(x){const p=x.pr;req(x.main.commit.sha===main,"Main changed");req(p.number===22&&p.state==="open"&&p.draft===true&&p.merged===false&&p.auto_merge===null&&p.mergeable===true,"PR is not an explicitly mergeable open unmerged draft with auto-merge off");req(p.head.sha===head&&p.base.sha===main&&p.base.ref==="main"&&p.head.repo.id===rid&&p.base.repo.id===rid,"PR identity changed");req(/^[a-f0-9]{40}$/.test(p.merge_commit_sha||""),"No proposed merge SHA");return [p.head.ref,p.merge_commit_sha].join(":");}
 req(identity(s.before)===identity(s.after),"PR changed during capture");
 function select(page,id,path){
 req(Number.isInteger(page.total_count)&&page.total_count===page.workflow_runs.length&&page.total_count<100,"Incomplete or saturated run page");
 const matches=page.workflow_runs.filter(r=>r.workflow_id===id).sort((a,b)=>b.run_number-a.run_number||b.id-a.id);
 req(matches.length>0,"Missing workflow "+path);
 const r=matches[0],p=r.pull_requests?.find(p=>p.number===22);
 req(r.path===path&&r.head_sha===head&&r.event==="pull_request"&&r.repository?.id===rid&&r.head_repository?.id===rid,"Wrong workflow source/event "+path);
 req(p?.base?.ref==="main"&&p.base.sha===main&&p.base.repo.id===rid&&p.head.sha===head&&p.head.repo.id===rid&&p.head.ref===s.before.pr.head.ref,"Wrong PR/base association "+path);
 req(Number.isInteger(r.run_attempt)&&r.run_attempt>0&&r.status==="completed"&&r.conclusion==="success","Latest PR run not successful "+path);
 return r;
 }
 const receipt=[];
 for(const [id,path,names] of gates){
 const r=select(s.runsBefore,id,path),again=select(s.runsAfter,id,path);
 req(r.id===again.id&&r.run_attempt===again.run_attempt,"Workflow changed during capture "+path);
 const page=s.jobs[r.id];
 req(page&&page.total_count===page.jobs.length&&page.jobs.length===names.length,"Missing/extra jobs "+path);
 for(const name of names){const js=page.jobs.filter(j=>j.name===name);req(js.length===1,"Missing/duplicate job "+name);const j=js[0];req(j.run_id===r.id&&j.run_attempt===r.run_attempt&&j.head_sha===head&&j.status==="completed"&&j.conclusion==="success","Job identity or result failed "+name);receipt.push({workflow_id:id,run_id:r.id,attempt:r.run_attempt,job_id:j.id,name});}
 }
 return {result:"CI_METADATA_PASS_ONLY",head,main,proposed_merge:s.before.pr.merge_commit_sha,jobs:receipt,production_authorized:false,staging_verified:false,branch_enforcement_verified:false};
};
const exercise = function exercise(s,head,main){
 const tests=[
 ["main moved",x=>x.after.main.commit.sha="0".repeat(40)],
 ["PR moved",x=>x.after.pr.head.sha="0".repeat(40)],
 ["auto merge enabled",x=>x.before.pr.auto_merge={}],
 ["auto merge evidence missing",x=>delete x.before.pr.auto_merge],
 ["mergeability unknown",x=>x.before.pr.mergeable=null],
 ["merge conflict",x=>x.before.pr.mergeable=false],
 ["missing workflow",x=>{x.runsBefore.workflow_runs=x.runsBefore.workflow_runs.filter(r=>r.workflow_id!==430097900);x.runsBefore.total_count=x.runsBefore.workflow_runs.length;}],
 ["push substituted",x=>x.runsBefore.workflow_runs.find(r=>r.workflow_id===430097900).event="push"],
 ["wrong base",x=>x.runsBefore.workflow_runs.find(r=>r.workflow_id===430097900).pull_requests[0].base.sha="0".repeat(40)],
 ["newer pending run",x=>{let r=JSON.parse(JSON.stringify(x.runsBefore.workflow_runs.find(r=>r.workflow_id===430097900)));r.run_number+=1;r.id+=1;r.status="in_progress";r.conclusion=null;x.runsBefore.workflow_runs.push(r);x.runsBefore.total_count++;}],
 ["skipped job",x=>Object.values(x.jobs)[0].jobs[0].conclusion="skipped"],
 ["wrong attempt",x=>Object.values(x.jobs)[0].jobs[0].run_attempt+=1],
 ["duplicate job",x=>{let p=Object.values(x.jobs).find(p=>p.jobs.length===2);p.jobs[1].name=p.jobs[0].name;}],
 ["truncated list",x=>x.runsBefore.total_count++],
 ["run changes",x=>x.runsAfter.workflow_runs.find(r=>r.workflow_id===430097900).run_attempt+=1]
 ];
 for(const [name,mutate] of tests){const x=JSON.parse(JSON.stringify(s));mutate(x);let rejected=false;try{validate(x,head,main)}catch(e){rejected=true}if(!rejected)throw Error("Negative test accepted: "+name);}
 return tests.length;
};

function run(){
 const {execFileSync}=require("node:child_process");
 const [head,main,...extra]=process.argv.slice(2);
 if(extra.length||!(/^[a-f0-9]{40}$/.test(head||""))||!(/^[a-f0-9]{40}$/.test(main||"")))throw Error("Supply exactly two full reviewed SHAs");
 const get=p=>{
   try{
     const raw=execFileSync("gh",["api","--method","GET","repos/DanDanTheMuffinMan/nova-memory-server"+p],{encoding:"utf8",timeout:30000,maxBuffer:16*1024*1024,stdio:["ignore","pipe","ignore"]});
     const value=JSON.parse(raw);
     if(!value||typeof value!=="object"||Array.isArray(value))throw Error("Unexpected JSON shape");
     return value;
   }catch{throw Error("Read-only GitHub API response unavailable or invalid");}
 };
 const identity=()=>({pr:get("/pulls/22"),main:get("/branches/main")});
 const path="/actions/runs?head_sha="+head+"&event=pull_request&per_page=100";
 const before=identity(),runsBefore=get(path),jobs={};
 for(const id of [430097900,443417917,443460207]){
   const r=runsBefore.workflow_runs.filter(r=>r.workflow_id===id).sort((a,b)=>b.run_number-a.run_number||b.id-a.id)[0];
   if(!r||!Number.isSafeInteger(r.id))throw Error("Required workflow absent");
   jobs[r.id]=get("/actions/runs/"+r.id+"/jobs?per_page=100");
 }
 const snap={before,runsBefore,jobs,runsAfter:get(path),after:identity()};
 const result=validate(snap,head,main);
 result.negative_tests=exercise(snap,head,main);
 console.log(JSON.stringify(result,null,2));
}
if(require.main===module){try{run()}catch(e){console.error("CI_METADATA_BLOCKED: "+(e.code?"read-only GitHub API command failed":e.message));process.exitCode=1;}}
module.exports={validate,exercise};
