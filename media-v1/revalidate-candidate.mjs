// Revalidate a native SUCCESS after a validator fix; this module never runs a model.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {Bridge} from '../bridge-v1/bridge.mjs';
import {decodeAgentResponse} from './agent-response.mjs';
import {auditExternal} from './evidence.mjs';
import {atomicJson} from './state-file.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const inside = (base, target) => {
  const relative=path.relative(base,target);
  return !!relative && relative!=='..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative);
};
const error = (code,message) => Object.assign(new Error(message),{code});

export function resolveRunDirectory(root,run) {
  const realRoot=fs.realpathSync(path.resolve(root));
  const runs=fs.realpathSync(path.join(realRoot,'agent-runs'));
  if(!inside(realRoot,runs))throw error('RUN_OUTSIDE_ROOT','agent-runs must be inside the data root');
  const rooted=/^agent-runs(?:[/\\]|$)/.test(run);
  const requested=path.isAbsolute(run)?path.resolve(run):path.resolve(rooted?realRoot:runs,run);
  const directory=fs.realpathSync(requested);
  if(!inside(runs,directory)||!fs.statSync(directory).isDirectory())throw error('RUN_OUTSIDE_ROOT','--run must name a directory inside root/agent-runs');
  return {root:realRoot,runs,directory};
}

function retainedFile(directory,name) {
  const file=path.join(directory,name),stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink()||!inside(directory,fs.realpathSync(file)))throw error('RUN_FILE_INVALID','Run files must be regular files inside the selected run');
  if(stat.size>8*1024*1024)throw error('RUN_FILE_TOO_LARGE',name+' exceeds the bounded JSON read limit');
  return {file,stat,text:fs.readFileSync(file,'utf8')};
}

export function loadSuccessfulCandidate(directory,job,{response}={}) {
  let files;
  if(response!==undefined){
    const match=typeof response==='string'&&response.match(/^agent-response-([1-9]\d*)\.json$/);
    if(!match||path.basename(response)!==response||!Number.isSafeInteger(Number(match[1])))throw error('RESPONSE_INVALID','--response must be an exact agent-response-N.json basename inside the selected run');
    files=[{name:response,number:Number(match[1])}];
  }else files=fs.readdirSync(directory).map(name=>({name,number:Number(name.match(/^agent-response-(\d+)\.json$/)?.[1])})).filter(x=>Number.isInteger(x.number)&&x.number>0).sort((a,b)=>b.number-a.number);
  const skipped=[];
  for(const entry of files) {
    try {
      const input=retainedFile(directory,entry.name),envelope=JSON.parse(input.text);
      // decodeAgentResponse also accepts direct result JSON; this recovery path
      // intentionally requires the stronger native SUCCESS marker first.
      if(String(envelope.status).toUpperCase()!=='SUCCESS') {
        if(response!==undefined)throw error('SELECTED_RESPONSE_NOT_SUCCESS','The explicitly selected response is not native SUCCESS');
        skipped.push({file:entry.name,reason:'not_native_SUCCESS',status:envelope.status??null});
        continue;
      }
      const candidate=decodeAgentResponse(input.text,job.job_id);
      return {...entry,...input,candidate,response_sha256:sha256(input.text),skipped};
    } catch(e) {if(response!==undefined){if(e.code==='SELECTED_RESPONSE_NOT_SUCCESS')throw e;throw error('SELECTED_RESPONSE_INVALID','The explicitly selected response is not a matching readable native SUCCESS: '+e.message);}skipped.push({file:entry.name,reason:e.message});}
  }
  throw Object.assign(error('NO_NATIVE_SUCCESS','No matching decodable native SUCCESS response exists in this run'),{skipped});
}

function modelProvenance(directory,candidate,number) {
  let selected=null,attempts=null;
  try{selected=JSON.parse(retainedFile(directory,'agent-selected-model.json').text);}catch{}
  try{attempts=JSON.parse(retainedFile(directory,'agent-model-attempts.json').text);}catch{}
  const matches=Number(attempts?.count)===number;
  return {
    original_model:matches&&selected?.model?selected.model:candidate.agent?.model||null,
    original_model_source:matches&&selected?.model?'agent-selected-model.json matched to agent-model-attempts.json':'native candidate agent.model (reported; exact selected variant may be unknown)',
    original_agent:candidate.agent||null,
    run_latest_selected_model:selected,
    selected_attempt_matches_response:matches
  };
}

function knownExternalUris(...jobs) {
  const uris=new Set();
  for(const job of jobs)for(const source of job?.sources||[])if(source.kind==='external_page') {
    try{const url=new URL(source.uri);if(['https:','http:'].includes(url.protocol)&&!url.username&&!url.password)uris.add(url.href);}catch{}
  }
  return uris;
}

export async function revalidateCandidate({root,run,response,auditor=auditExternal}={}) {
  if(!root||!run)throw error('ARGUMENT_REQUIRED','--root DATA and --run agent-runs/RUN are required');
  const resolved=resolveRunDirectory(root,run);root=resolved.root;
  const directory=resolved.directory,originalJob=JSON.parse(retainedFile(directory,'job.json').text);
  if(typeof originalJob.item?.id!=='string'||typeof originalJob.job_id!=='string')throw error('RUN_JOB_INVALID','Run job.json must identify its item and original job');
  const candidate=loadSuccessfulCandidate(directory,originalJob,{response});
  const originalPayload=JSON.stringify(candidate.candidate);
  const base={
    revalidated_without_new_model:true,
    original_run:path.relative(root,directory),
    original_job_id:originalJob.job_id,
    original_response:candidate.name,
    response_selection:response===undefined?'latest_native_SUCCESS':'explicit',
    requested_response:response??null,
    original_response_sha256:candidate.response_sha256,
    original_candidate_sha256:sha256(originalPayload),
    ...modelProvenance(directory,candidate.candidate,candidate.number),
    item_id:originalJob.item.id,
    skipped_responses:candidate.skipped
  };
  const acceptedFile=path.join(directory,'accepted.json');
  if(fs.existsSync(acceptedFile))throw error('RUN_ALREADY_ACCEPTED','This run already has accepted.json; refusing to create a duplicate revision');
  const dbFile=path.join(root,'collections.sqlite');
  if(!fs.existsSync(dbFile))throw error('DATABASE_MISSING','The data root must contain an existing collections.sqlite');
  if(fs.lstatSync(dbFile).isSymbolicLink()||!inside(root,fs.realpathSync(dbFile)))throw error('DATABASE_OUTSIDE_ROOT','The staging database must be a regular file inside the data root');
  // Reject a production-size database before Bridge can run additive migrations.
  const scope=new DatabaseSync(dbFile,{readOnly:true});
  try{const count=Number(scope.prepare('SELECT count(*) AS n FROM items').get().n);if(count<1||count>7)throw error('STAGING_SCOPE_REQUIRED','Candidate revalidation is restricted to an isolated acceptance database with at most seven items');}finally{scope.close();}
  let bridge,claim,submitted=false;
  const append=record=>fs.appendFileSync(path.join(root,'revalidated-candidates.jsonl'),JSON.stringify(record)+'\n',{mode:0o600});
  try {
    bridge=new Bridge(root);
    const count=Number(bridge.db.prepare('SELECT count(*) AS n FROM items').get().n);
    if(count<1||count>7)throw error('STAGING_SCOPE_REQUIRED','Candidate revalidation is restricted to an isolated acceptance database with at most seven items');
    const item=bridge.db.prepare('SELECT key FROM items WHERE key=?').get(originalJob.item.id);
    if(!item)throw error('ITEM_NOT_FOUND','The original run item is not present in this staging database');
    bridge.reclaim();
    const live=bridge.db.prepare("SELECT id,lease_until FROM bridge_jobs WHERE item_key=? AND state='leased' AND lease_until>? LIMIT 1").get(item.key,Date.now());
    if(live)throw error('ACTIVE_LEASE','The item is owned by an active worker until '+new Date(live.lease_until).toISOString());
    const cooldown=bridge.db.prepare("SELECT id,retry_after FROM bridge_jobs WHERE item_key=? AND state='queued' AND retry_after>? ORDER BY retry_after DESC LIMIT 1").get(item.key,Date.now());
    if(cooldown)throw error('RETRY_AFTER','The existing task is deferred until '+new Date(cooldown.retry_after).toISOString());
    bridge.requestAnalysis({item_id:item.key});
    claim=bridge.claim({worker:'candidate-revalidator',limit:1,lease_seconds:900,item_id:item.key}).claims[0];
    if(!claim)throw error('NO_ELIGIBLE_LEASE','No eligible task could be claimed; no retry or ownership restriction was bypassed');
    const result=structuredClone(candidate.candidate);
    result.job_id=claim.job.job_id; // The sole candidate change before Bridge canonicalization.
    const job=bridge.refreshInput({job_id:claim.job.job_id,lease_token:claim.lease_token});
    const known=knownExternalUris(originalJob,job);
    for(const source of result.sources||[])if(source.kind==='external_page') {
      let uri;try{uri=new URL(source.uri).href;}catch{throw error('SOURCE_URI_INVALID','Candidate contains an invalid external source URI');}
      if(!known.has(uri))throw error('SOURCE_URI_NOT_RETAINED','External source URI was not supplied in the original run or retained tool materials: '+uri);
    }
    let proxyDns=process.env.COLLECTION_ALLOW_PROXY_DNS==='1';
    try{proxyDns ||= JSON.parse(fs.readFileSync(path.join(root,'analysis-worker.json'),'utf8')).allow_proxy_dns===true;}catch{}
    // The auditor normalizes whitespace in its argument. Isolate that mutation;
    // only Bridge may canonicalize a submitted quotation or source metadata.
    const audit=await auditor(job,structuredClone(result),{proxyDns});
    const auditedAt=new Date().toISOString();
    atomicJson(path.join(directory,'source-audit-revalidation.json'),{...audit,checked_at:auditedAt,revalidated_without_new_model:true,original_response:candidate.name});
    bridge.transaction(()=>{
      bridge.checkLease(bridge.db.prepare('SELECT * FROM bridge_jobs WHERE id=?').get(claim.job.job_id),claim.lease_token);
      bridge.db.prepare('UPDATE bridge_jobs SET input_json=? WHERE id=?').run(JSON.stringify(job),claim.job.job_id);
    });
    if(audit.issues.length)throw error('SOURCE_AUDIT_REJECTED',audit.issues.join(' '));
    if(JSON.stringify(candidate.candidate)!==originalPayload)throw error('CANDIDATE_CHANGED','The original native candidate was unexpectedly modified');
    const beforeSubmit=sha256(JSON.stringify(result));
    // submit refreshes retained materials, canonicalizes its own copy, then
    // invokes checkEvidence and schema validation before committing anything.
    const accepted=bridge.submit({lease_token:claim.lease_token,result});
    submitted=true;
    if(beforeSubmit!==sha256(JSON.stringify(result)))throw error('CANDIDATE_CHANGED','Bridge unexpectedly mutated the caller-owned candidate');
    const record={...base,...accepted,at:new Date().toISOString(),revalidated_job_id:claim.job.job_id,job_id_changed:claim.job.job_id!==originalJob.job_id,submitted_candidate_sha256:beforeSubmit,audit_records:audit.records};
    atomicJson(acceptedFile,record);
    append(record);
    return record;
  } catch(e) {
    let released=null;
    if(claim&&!submitted)try{released=bridge.fail({job_id:claim.job.job_id,lease_token:claim.lease_token,error:('Revalidation failed: '+e.message).slice(0,2000)});}catch(releaseError){released={error:releaseError.message};}
    const record={...base,at:new Date().toISOString(),accepted:submitted,error:{code:e.code||'REVALIDATION_FAILED',message:e.message},lease_release:released};
    try{append(record);}catch{}
    throw Object.assign(e,{revalidation:record});
  } finally {bridge?.close();}
}

async function main(argv) {
  process.umask(0o077);
  if(argv.length===1&&argv[0]==='--help') {
    console.log('Usage: node media-v1/revalidate-candidate.mjs --root DATA --run agent-runs/RUN [--response agent-response-N.json]\nOnly native SUCCESS candidates in an isolated database of at most seven items are eligible. An explicit response is read as-is without fallback. No model is invoked.');
    return;
  }
  const options={};
  for(let i=0;i<argv.length;i+=2) {
    const key=argv[i]?.replace(/^--/,'');
    if(!['root','run','response'].includes(key)||!argv[i]?.startsWith('--')||!argv[i+1]||options[key])throw error('ARGUMENT_INVALID','Expected --root DATA --run RUN and optional --response agent-response-N.json');
    options[key]=argv[i+1];
  }
  const result=await revalidateCandidate(options);
  console.log(JSON.stringify(result,null,2));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(e=>{console.error(JSON.stringify(e.revalidation||{error:{code:e.code||'REVALIDATION_FAILED',message:e.message},skipped:e.skipped},null,2));process.exitCode=1;});
}
