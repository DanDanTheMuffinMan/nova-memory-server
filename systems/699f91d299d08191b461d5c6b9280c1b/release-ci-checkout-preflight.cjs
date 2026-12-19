#!/usr/bin/env node
'use strict';
// Read-only companion to release-ci-preflight.cjs. No merge/deploy authorization.
// Requires authenticated gh and retained GitHub Actions job logs.
// Staging builds the reviewed head, not GitHub's synthetic merge.
function verifyTreeBinding(receipt,mergeCommit,candidateCommit){
 const sha=s=>typeof s==="string"&&/^[a-f0-9]{40}$/.test(s);
 if(!sha(receipt?.head)||!sha(receipt?.proposed_merge)||candidateCommit?.sha!==receipt.head||
    mergeCommit?.sha!==receipt.proposed_merge||!sha(candidateCommit?.tree?.sha)||
    !sha(mergeCommit?.tree?.sha)||candidateCommit.tree.sha!==mergeCommit.tree.sha)
  throw Error("Reviewed staging source differs from tested merge tree");
 return candidateCommit.tree.sha;
}
function verifyCheckout(receipt,commit,logs){
 const ok=(v,m)=>{if(!v)throw Error(m)};
 const sha=s=>typeof s==="string"&&/^[a-f0-9]{40}$/.test(s);
 ok(receipt?.result==="CI_METADATA_PASS_ONLY"&&receipt.production_authorized===false&&receipt.staging_verified===false&&receipt.branch_enforcement_verified===false,"Invalid metadata receipt");
 const {head,main,proposed_merge:merge,jobs}=receipt;
 ok(sha(head)&&sha(main)&&sha(merge)&&new Set([head,main,merge]).size===3,"Invalid commit identities");
 ok(commit?.sha===merge&&Array.isArray(commit.parents)&&commit.parents.length===2&&commit.parents[0]?.sha===main&&commit.parents[1]?.sha===head,"Proposed merge parent mismatch");
 const names=["direct (ubuntu-latest)","direct (macos-latest)","production-build (22)","production-build (24)","audit"];
 ok(Array.isArray(jobs)&&jobs.length===5&&new Set(jobs.map(j=>j.job_id)).size===5&&names.every(n=>jobs.filter(j=>j.name===n).length===1),"Missing or duplicate job");
 ok(logs&&Object.keys(logs).length===jobs.length,"Incomplete job logs");
 const evidence=[];
 for(const j of jobs){
  ok(Number.isSafeInteger(j.job_id)&&j.job_id>0,"Invalid job identity");
  const raw=logs[j.job_id];
  ok(typeof raw==="string"&&raw.length>0&&raw.length<=16*1024*1024,"Job log unavailable or oversized");
  const lines=raw.split(/\r?\n/).map(l=>l.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z /,"").replace(/\x1b\[[0-9;]*m/g,""));
  const all=f=>lines.map((l,i)=>f(l)?i:-1).filter(i=>i>=0);
  const co=all(l=>/^\[command\]\/[^\r\n]+\/git checkout --progress --force refs\/remotes\/pull\/22\/merge$/.test(l)), h=all(l=>/^\[command\]\/[^\r\n]+\/git log -1 --format=%H$/.test(l)),a=all(l=>l==='test "$(git rev-parse HEAD)" = "$GITHUB_SHA"');
  ok(co.length===1&&h.length===1&&a.length===1&&co[0]<h[0]&&h[0]<a[0],"Missing or ambiguous checkout evidence");
  ok(lines[h[0]+1]===merge,"Checkout hash mismatch");
  ok(lines[a[0]+1]==="git rev-parse HEAD","Missing workflow assertion");
  const end=lines.indexOf("##[endgroup]",a[0]+2);
  ok(end>=0&&end-a[0]<=100&&lines[end+1]===merge,"Workflow assertion hash mismatch");
  evidence.push({job_id:j.job_id,name:j.name,checkout_sha:merge});
 }
 return {result:"CI_CHECKOUT_EVIDENCE_PASS_ONLY",head,main,proposed_merge:merge,jobs:evidence,production_authorized:false,staging_verified:false,branch_enforcement_verified:false};
}
function negativeChecks(receipt,commit,logs){
 const copy=x=>JSON.parse(JSON.stringify(x)),first=receipt.jobs[0].job_id,merge=receipt.proposed_merge,wrong="0".repeat(40);
 function replaceHash(s,which){let i=0;const pattern=new RegExp("^(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z )"+merge+"(\\r?)$","gm");const out=s.replace(pattern,(m,prefix,cr)=>i++===which?prefix+wrong+cr:m);if(out===s)throw Error("Negative fixture missing hash");return out}
 const cases=[
 ["reversed parents",(r,c,l)=>c.parents.reverse()],
 ["wrong parent",(r,c,l)=>c.parents[1].sha=wrong],
 ["wrong merge",(r,c,l)=>c.sha=wrong],
 ["missing log",(r,c,l)=>delete l[first]],
 ["wrong checkout hash",(r,c,l)=>l[first]=replaceHash(l[first],0)],
 ["wrong assertion hash",(r,c,l)=>l[first]=replaceHash(l[first],1)],
 ["missing assertion",(r,c,l)=>l[first]=l[first].replace('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',"true")],
 ["duplicate checkout",(r,c,l)=>l[first]+="\n[command]/usr/bin/git checkout --progress --force refs/remotes/pull/22/merge\n"],
 ["duplicate job",(r,c,l)=>r.jobs[1].job_id=r.jobs[0].job_id],
 ["authorization flag",(r,c,l)=>r.production_authorized=true]];
 for(const [name,mutate] of cases){let r=copy(receipt),c=copy(commit),l=copy(logs);mutate(r,c,l);let rejected=false;try{verifyCheckout(r,c,l)}catch{rejected=true}if(!rejected)throw Error("Negative accepted: "+name)}
 return cases.length;
}

// GitHub job logs are a signed HTTPS redirect, not an ordinary gh api JSON response.
// Only the fixed API origin receives the scoped token; the download never does.
async function downloadJobLog(jobId,token,fetchImpl=globalThis.fetch){
 const limit=16*1024*1024;
 if(!Number.isSafeInteger(jobId)||jobId<=0||typeof token!=="string"||!token||/\s/.test(token))throw Error("Invalid job log request");
 const response=await fetchImpl("https://api.github.com/repos/DanDanTheMuffinMan/nova-memory-server/actions/jobs/"+jobId+"/logs",{redirect:"manual",signal:AbortSignal.timeout(20000),headers:{Authorization:"Bearer "+token,Accept:"application/vnd.github+json","User-Agent":"UNOVA-isolated-preflight"}});
 const location=response.headers.get("location");
 await response.body?.cancel();
 if(response.status!==302||!location)throw Error("Expected signed HTTPS redirect");
 const dest=new URL(location);
 if(dest.protocol!=="https:"||dest.username||dest.password||dest.port||!/(^|\.)(githubusercontent\.com|blob\.core\.windows\.net)$/.test(dest.hostname))throw Error("Redirect destination rejected");
 const data=await fetchImpl(dest,{redirect:"error",signal:AbortSignal.timeout(30000)});
 if(data.status!==200||!data.body){await data.body?.cancel();throw Error("Log download unavailable");}
 const reader=data.body.getReader(),chunks=[];let total=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>limit)throw Error("Log too large");chunks.push(value);}}
 finally{await reader.cancel().catch(()=>{});}
 return new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks));
}

async function cli(){
 const {execFileSync}=require("node:child_process"),path=require("node:path");
 const [head,main,...extra]=process.argv.slice(2);
 if(extra.length||!(/^[a-f0-9]{40}$/.test(head||""))||!(/^[a-f0-9]{40}$/.test(main||"")))throw Error("Supply exactly two reviewed full SHAs");
 const exec=(cmd,args)=>execFileSync(cmd,args,{encoding:"utf8",timeout:60000,maxBuffer:16*1024*1024,stdio:["ignore","pipe","ignore"]});
 const preflight=()=>JSON.parse(exec(process.execPath,[path.join(__dirname,"release-ci-preflight.cjs"),head,main]));
 const get=p=>exec("gh",["api","--method","GET","repos/DanDanTheMuffinMan/nova-memory-server"+p]);
 const before=preflight();
 if(before.head!==head||before.main!==main||!(/^[a-f0-9]{40}$/.test(before.proposed_merge||""))||!Array.isArray(before.jobs)||before.jobs.length!==5||before.jobs.some(j=>!Number.isSafeInteger(j.job_id)||j.job_id<=0))throw Error("Invalid preflight");
 const commit=JSON.parse(get("/git/commits/"+before.proposed_merge));
 const candidate=JSON.parse(get("/git/commits/"+head));
 const sourceTree=verifyTreeBinding(before,commit,candidate);
 const token=process.env.GH_TOKEN||process.env.GITHUB_TOKEN||exec("gh",["auth","token","--hostname","github.com"]).trim();
 const logs={};for(const j of before.jobs)logs[j.job_id]=await downloadJobLog(j.job_id,token);
 const result=verifyCheckout(before,commit,logs);
 result.negative_tests=negativeChecks(before,commit,logs);
 result.reviewed_candidate_tree=sourceTree;
 result.tested_merge_tree=sourceTree;
 const after=preflight();
 if(JSON.stringify(before)!==JSON.stringify(after))throw Error("Release evidence changed during capture");
 console.log(JSON.stringify(result,null,2));
}
if(require.main===module){cli().catch(()=>{console.error('CI_CHECKOUT_BLOCKED: unavailable, inconsistent or invalid checkout evidence');process.exitCode=1;});}
module.exports={verifyCheckout,negativeChecks,downloadJobLog,verifyTreeBinding};
