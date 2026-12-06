'use strict';
// Isolated Notion acceptance, never fall back to operational credentials.
// Provision a dedicated single-source database named UNOVA STAGING - SYNTHETIC ONLY
// with Name (title), User (rich_text), Tags (multi_select: synthetic, unicode),
// Entry Type (select: memory, journal). Use a staging-only integration token.
// Set NOVA_NOTION_STAGING_DATABASE_ID and NOVA_NOTION_STAGING_TOKEN privately.
// node check-notion-staging.js => read-only preflight.
// For two retained synthetic pages only, additionally set NOVA_NOTION_STAGING_WRITE=YES
// and NOVA_NOTION_STAGING_RUN_ID to a fresh 32 lowercase hex identifier.
// Do not retry a failed/ambiguous run or run concurrently. Inspect receipts first.
const {createBridgeIntegrations} = require('./bridge-integrations');
const ORIGIN = 'https://api.notion.com/v1', VERSION = '2022-06-28';
const MARKER = 'UNOVA STAGING - SYNTHETIC ONLY';
class StageError extends Error {}
function check(ok, code) { if (!ok) throw new StageError(code); }
const uuid = x => typeof x === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(x);
const norm = x => x.replace(/-/g,'').toLowerCase();
const same = (a,b) => uuid(a) && uuid(b) && norm(a) === norm(b);
const join = xs => Array.isArray(xs) && xs.every(x=>typeof x?.text?.content==='string')
  ? xs.map(x=>x.text.content).join('') : null;
// The credential-bearing read-only gate needs no npm packages. Keep the
// candidate's Axios transport for explicitly authorized write acceptance.
function readOnlyRequest(opts, get = require('node:https').get) {
  check(opts.method === 'GET' && opts.data === undefined &&
    opts.maxRedirects === 0 && opts.proxy === false &&
    typeof opts.url === 'string' &&
    opts.url.startsWith(ORIGIN + '/databases/') &&
    uuid(opts.url.slice((ORIGIN + '/databases/').length)),
    'READ_ONLY_TRANSPORT_REFUSED');
  return new Promise((resolve, reject) => {
    const req = get(opts.url, {
      headers: opts.headers, agent: false, rejectUnauthorized: true,
      signal: AbortSignal.timeout(opts.timeout)
    }, res => {
      res.on('error', reject);
      res.on('aborted', () => reject(new StageError('READ_ONLY_RESPONSE_ABORTED')));
      if (!Number.isInteger(res.statusCode) || res.statusCode < 200 || res.statusCode >= 300) {
        reject(new StageError('READ_ONLY_HTTP_REFUSED'));
        res.destroy();
        return;
      }
      const chunks = [];
      let bytes = 0;
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 1_000_000) {
          reject(new StageError('READ_ONLY_RESPONSE_TOO_LARGE'));
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          resolve({status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8'))});
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
  });
}
async function run({env=process.env, request, pause=()=>new Promise(r=>setTimeout(r,450))}={}) {
  const db=env.NOVA_NOTION_STAGING_DATABASE_ID, token=env.NOVA_NOTION_STAGING_TOKEN;
  const write=env.NOVA_NOTION_STAGING_WRITE==='YES', runId=env.NOVA_NOTION_STAGING_RUN_ID;
  check(uuid(db)&&typeof token==='string'&&token.trim()===token&&token.length>0,'MISSING_DEDICATED_STAGING_CONFIGURATION');
  check(!write||/^[a-f0-9]{32}$/.test(runId||''),'EXPLICIT_UNIQUE_RUN_ID_REQUIRED');
  check(![env.NOTION_DATABASE_ID,env.NOTION_MEMORY_DATABASE_ID,env.NOTION_JOURNAL_DATABASE_ID].some(x=>same(x,db)),'OPERATIONAL_DATABASE_REFUSED');
  check(!env.NOTION_TOKEN||token!==env.NOTION_TOKEN,'OPERATIONAL_TOKEN_REFUSED');
  const transport=request||(write ? (opts=>require('axios').request(opts)) : readOnlyRequest);
  const headers={Authorization:'Bearer '+token,'Notion-Version':VERSION,'Content-Type':'application/json'};
  async function call(method,path,data,signal) {
    await pause();
    try {
      const r=await transport({method,url:ORIGIN+path,data,signal,headers,timeout:9000,maxRedirects:0,proxy:false});
      check(r&&r.status>=200&&r.status<300,'TRANSPORT_REFUSED');
      return r;
    } catch { throw new StageError('NOTION_TRANSPORT_FAILED_OUTCOME_UNKNOWN'); }
  }
  const dbPath='/databases/'+db;
  const meta=(await call('GET',dbPath)).data;
  check(meta?.object==='database'&&same(meta.id,db)&&meta.archived===false&&meta.in_trash!==true&&join(meta.title)===MARKER,'STAGING_DATABASE_MARKER_MISMATCH');
  for(const [name,type] of Object.entries({Name:'title',User:'rich_text',Tags:'multi_select','Entry Type':'select'}))
    check(meta.properties?.[name]?.type===type,'STAGING_SCHEMA_MISMATCH');
  check(['memory','journal'].every(n=>meta.properties['Entry Type'].select?.options?.some(x=>x.name===n))&&
    ['synthetic','unicode'].every(n=>meta.properties.Tags.multi_select?.options?.some(x=>x.name===n)),'STAGING_OPTIONS_MISSING');
  let writes=0;
  if(!write)return {stage:'PREFLIGHT_PASS_READ_ONLY',pageWrites:writes};
  const bridge=createBridgeIntegrations({env:{NOTION_TOKEN:token,NOTION_DATABASE_ID:db,NOTION_TITLE_PROPERTY:'Name',
    NOTION_USER_PROPERTY:'User',NOTION_TAGS_PROPERTY:'Tags',NOTION_ENTRY_TYPE_PROPERTY:'Entry Type',NOTION_VERSION:VERSION},
    post:async(url,data,options)=>{
      check(url===ORIGIN+'/pages'&&data.parent.database_id===db&&options.maxRedirects===0&&
        options.headers.Authorization===headers.Authorization&&options.headers['Notion-Version']===VERSION,'CANDIDATE_TRANSPORT_MISMATCH');
      writes++; return call('POST','/pages',data,options.signal);
    }});
  const entries=['memory','journal'].map(entryType=>({entryType,title:'UNOVA synthetic '+runId+' '+entryType,
    userId:'synthetic-'+runId,tags:['synthetic','unicode'],content:'x'.repeat(1999)+'😀'+'漢字\n'.repeat(1000)}));
  const bad={...entries[0],title:'UNOVA synthetic '+runId+' refused',tags:['bad,tag']};
  async function query(title) {
    const r=(await call('POST',dbPath+'/query',{filter:{property:'Name',title:{equals:title}},page_size:2})).data;
    check(r?.object==='list'&&r.has_more===false&&Array.isArray(r.results),'QUERY_INCOMPLETE_OR_DUPLICATE');
    return r.results;
  }
  for(const e of [...entries,bad])check((await query(e.title)).length===0,'RUN_ID_ALREADY_PRESENT');
  const refused=await bridge.createNotionEntry(bad);
  check(refused.enabled===true&&refused.success===false&&writes===0,'LOCAL_REJECTION_NOT_ENFORCED');
  const pageIds=[];
  for(const e of entries) {
    const before=writes,r=await bridge.createNotionEntry(e);
    check(r.enabled===true&&r.success===true&&uuid(r.pageId)&&writes===before+1,'CREATE_NOT_CONFIRMED_OUTCOME_UNKNOWN');
    const rows=await query(e.title);
    check(rows.length===1&&same(rows[0]?.id,r.pageId),'PAGE_COUNT_OR_ID_MISMATCH');
    const page=rows[0],p=page.properties;
    check(page.object==='page'&&same(page.parent?.database_id,db)&&join(p?.Name?.title)===e.title&&
      join(p?.User?.rich_text)===e.userId&&p?.['Entry Type']?.select?.name===e.entryType&&
      JSON.stringify(p?.Tags?.multi_select?.map(x=>x.name).sort())===JSON.stringify([...e.tags].sort()),'METADATA_READBACK_MISMATCH');
    const blocks=(await call('GET','/blocks/'+r.pageId+'/children?page_size=100')).data;
    check(blocks?.object==='list'&&blocks.has_more===false&&blocks.results?.length===1&&
      blocks.results[0]?.type==='paragraph'&&join(blocks.results[0].paragraph?.rich_text)===e.content,'CONTENT_READBACK_MISMATCH');
    pageIds.push(r.pageId);
  }
  check(writes===2&&(await query(bad.title)).length===0,'UNEXPECTED_PAGE_WRITE');
  return {stage:'LIVE_CANDIDATE_NOTION_ACCEPTANCE_PASS',runId,pageWrites:writes,pageIds};
}
async function selfTest() {
  const db='11111111-1111-4111-8111-111111111111', env={NOVA_NOTION_STAGING_DATABASE_ID:db,
    NOVA_NOTION_STAGING_TOKEN:'synthetic-token',NOVA_NOTION_STAGING_RUN_ID:'1234567890abcdef1234567890abcdef'};
  const rich=x=>[{text:{content:x}}];
  function fixture(mode='') {
    const calls=[],pages=[];
    return {calls,pages,pause:async()=>{},request:async o=>{
      calls.push(o);check(o.maxRedirects===0&&o.proxy===false&&o.headers.Authorization==='Bearer synthetic-token','FIXTURE_SECURITY');
      const path=o.url.replace(ORIGIN,''),d=o.data;let data;
      if(path==='/databases/'+db)data={object:'database',id:db,archived:false,title:rich(mode==='marker'?'Operational':MARKER),
        properties:{Name:{type:'title'},User:{type:'rich_text'},Tags:{type:'multi_select',multi_select:{options:[{name:'synthetic'},{name:'unicode'}]}},
          'Entry Type':{type:'select',select:{options:[{name:'memory'},{name:'journal'}]}}}};
      else if(path.endsWith('/query')) {const rows=pages.filter(p=>join(p.properties.Name.title)===d.filter.title.equals);
        data={object:'list',has_more:false,results:mode==='existing'?[{}]:mode==='duplicate'&&rows.length?[...rows,...rows]:rows};}
      else if(path==='/pages'){data={object:'page',id:'22222222-2222-4222-8222-22222222222'+(pages.length+1),
        parent:d.parent,properties:d.properties,children:d.children};pages.push(data);}
      else if(path.startsWith('/blocks/'))data={object:'list',has_more:false,results:mode==='corrupt'?
        [{type:'paragraph',paragraph:{rich_text:rich('truncated')}}]:pages.find(p=>path.includes(p.id)).children};
      else throw Error('unexpected fixture path');
      return {status:200,data};
    }};
  }
  async function rejects(f,code){let error;try{await f()}catch(e){error=e}check(error?.message===code,'SELF_TEST_EXPECTED_'+code);}
  const write={...env,NOVA_NOTION_STAGING_WRITE:'YES'};
  let f=fixture();check((await run({env,...f})).stage==='PREFLIGHT_PASS_READ_ONLY'&&f.calls.length===1&&f.pages.length===0,'READ_ONLY_TEST_FAILED');
  f=fixture('marker');await rejects(()=>run({env:write,...f}),'STAGING_DATABASE_MARKER_MISMATCH');check(f.pages.length===0,'MARKER_TEST_FAILED');
  f=fixture();await rejects(()=>run({env:{...env,NOTION_DATABASE_ID:db},...f}),'OPERATIONAL_DATABASE_REFUSED');
  await rejects(()=>run({env:{...env,NOTION_TOKEN:env.NOVA_NOTION_STAGING_TOKEN},...f}),'OPERATIONAL_TOKEN_REFUSED');
  await rejects(()=>run({env:{...write,NOVA_NOTION_STAGING_RUN_ID:''},...f}),'EXPLICIT_UNIQUE_RUN_ID_REQUIRED');
  check(f.calls.length===0,'OPERATIONAL_GUARD_TEST_FAILED');
  f=fixture();const r=await run({env:write,...f});check(r.pageWrites===2&&r.pageIds.length===2&&f.pages.length===2,'ROUNDTRIP_TEST_FAILED');
  f=fixture('existing');await rejects(()=>run({env:write,...f}),'RUN_ID_ALREADY_PRESENT');check(f.pages.length===0,'REPLAY_TEST_FAILED');
  for(const [mode,code] of [['duplicate','PAGE_COUNT_OR_ID_MISMATCH'],['corrupt','CONTENT_READBACK_MISMATCH']]){
    f=fixture(mode);await rejects(()=>run({env:write,...f}),code);check(f.pages.length===1,'NO_RETRY_TEST_FAILED');
  }
  return {stage:'OFFLINE_HARNESS_SELF_TEST_PASS',cases:9,liveNotion:false};
}
async function readOnlyTransportSelfTest() {
  const db='11111111-1111-4111-8111-111111111111';
  const opts={method:'GET',url:ORIGIN+'/databases/'+db,headers:{Authorization:'Bearer synthetic'},timeout:9000,maxRedirects:0,proxy:false};
  let calls=0;
  function fake(status, body) {
    return (url, options, cb) => {
      calls++;
      check(url===opts.url&&options.headers===opts.headers&&options.agent===false&&
        options.rejectUnauthorized===true&&options.signal instanceof AbortSignal,'NATIVE_OPTIONS_MISMATCH');
      const {EventEmitter}=require('node:events');
      const req=new EventEmitter(), res=new EventEmitter();
      res.statusCode=status;
      res.destroy=()=>{res.destroyed=true;};
      queueMicrotask(()=>{
        cb(res);
        if(!res.destroyed)res.emit('data',body);
        if(!res.destroyed)res.emit('end');
      });
      return req;
    };
  }
  async function rejects(f, code) {
    let error;try{await f()}catch(e){error=e}
    check(error&&(code===undefined||error.message===code),'NATIVE_EXPECTED_'+code);
  }
  const ok=await readOnlyRequest(opts,fake(200,Buffer.from('{"object":"database"}')));
  check(ok.status===200&&ok.data.object==='database','NATIVE_READ_FAILED');
  await rejects(()=>readOnlyRequest({...opts,method:'POST'},fake(200,Buffer.from('{}'))),'READ_ONLY_TRANSPORT_REFUSED');
  await rejects(()=>readOnlyRequest({...opts,url:opts.url+'/query'},fake(200,Buffer.from('{}'))),'READ_ONLY_TRANSPORT_REFUSED');
  await rejects(()=>readOnlyRequest({...opts,url:'https://other.invalid/v1/databases/'+db},fake(200,Buffer.from('{}'))),'READ_ONLY_TRANSPORT_REFUSED');
  check(calls===1,'NATIVE_UNSAFE_CALL_MADE');
  await rejects(()=>readOnlyRequest(opts,fake(302,Buffer.from('{}'))),'READ_ONLY_HTTP_REFUSED');
  await rejects(()=>readOnlyRequest(opts,fake(200,Buffer.alloc(1_000_001))),'READ_ONLY_RESPONSE_TOO_LARGE');
  await rejects(()=>readOnlyRequest(opts,fake(200,Buffer.from('not json'))));
  check(calls===4,'NATIVE_CALL_COUNT_MISMATCH');
  return {stage:'NATIVE_READ_ONLY_TRANSPORT_SELF_TEST_PASS',cases:7,liveNotion:false};
}
if(require.main===module){
  const operation=process.argv.includes('--self-test')?async()=>{
    const original=await selfTest();
    console.log(JSON.stringify(await readOnlyTransportSelfTest()));
    return original;
  }:run;
  operation().then(r=>console.log(JSON.stringify(r))).catch(e=>{
    console.error(e instanceof StageError?e.message:'STAGING_ACCEPTANCE_FAILED_OUTCOME_UNKNOWN');process.exitCode=1;
  });
}
module.exports={run,selfTest,readOnlyTransportSelfTest};
