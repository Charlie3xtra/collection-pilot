// Durable full-history dispatcher. Five cloud agents; one media producer.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {BackfillStore} from './backfill-state.mjs';
import {readMaterials} from './materials.mjs';
import {prepare,run} from './prepare.mjs';
import {quotaPlan} from './agy-quota.mjs';
import {atomicJson,readJson,withFileLock} from './state-file.mjs';

export function assertGoogleOnly(root,config){
 const models=readJson(path.join(root,'agent-models.json')).models;
 if(!Array.isArray(models)||!models.length||models.some(m=>typeof m!=='string'||!/^gemini-/i.test(m)))throw Error('History rebuild requires an explicit Google-only agent-models.json');
 for(const argv of [config.argv,config.preflight_argv]){
  if(!Array.isArray(argv)||!argv.some(v=>/agy-(?:file|status)\.mjs$/.test(v)))throw Error('History rebuild requires the quota-aware Google adapter');
  const at=argv.indexOf('--model');if(at<0||!models.includes(argv[at+1]))throw Error('Adapter model must be in the Google-only model list');
 }
 return models;
}
export function resources(root){
 let available_mb=null,free_mb=null;
 try{const hit=fs.readFileSync('/proc/meminfo','utf8').match(/^MemAvailable:\s+(\d+)/m);if(hit)available_mb=Math.floor(Number(hit[1])/1024);}catch{}
 try{const stat=fs.statfsSync(root);free_mb=Math.floor(Number(stat.bavail)*Number(stat.bsize)/1048576);}catch{}
 return {available_mb,free_mb};
}
export function resourceGate(sample,{heavy=false,min_agent_mb=768,min_media_mb=1536,min_disk_mb=3072}={}){
 if(sample.free_mb!==null&&sample.free_mb<min_disk_mb)return 'disk';
 if(sample.available_mb!==null&&sample.available_mb<(heavy?min_media_mb:min_agent_mb))return 'memory';
 return null;
}
export function occupiedSlots(status,active){
 const own=new Set([...active.values()].map(v=>v.job_id));
 return Array.isArray(status.global_active_job_ids)?active.size+status.global_active_job_ids.filter(id=>!own.has(id)).length:active.size+Number(status.global_active||0);
}
const cached=m=>!!m&&(['ready','not_required'].includes(m.state)||m.state==='partial'&&(m.frames?.length||m.transcript?.text));
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

export async function runHistory(root,options={},deps={}){
 root=path.resolve(root);const config=readJson(path.join(root,'analysis-worker.json'));assertGoogleOnly(root,config);
 return withFileLock(path.join(root,'pipeline-analyze.lock'),async()=>{
  const store=deps.store||new BackfillStore(root),active=new Map(),ready=new Map(),cooldown=new Map();
  const sample=deps.resources||(()=>resources(root)),probe=deps.quotaPlan||(()=>quotaPlan(root)),build=deps.prepare||prepare,execute=deps.run||run;
  const folder=path.join(root,'agent-runs','history-dispatch');fs.mkdirSync(folder,{recursive:true,mode:0o700});
  let stopped=false,preparing=null,plan={ready:true},probeAt=0,starts=0,peak=0,reconcileAt=0,lastStatus;
  const stop=()=>{stopped=true;};process.on('SIGTERM',stop);process.on('SIGINT',stop);
  const save=(extra={})=>{
   const status=store.status();lastStatus={...status,...extra,concurrency:5,dispatch_active:active.size,peak_dispatch:peak,started_this_process:starts,preparing:preparing?.item_key||null,resources:sample(),updated_at:new Date().toISOString()};
   atomicJson(path.join(root,'backfill-last.json'),lastStatus);return lastStatus;
  };
  try{
   if(options.run_id||!store.status().run_id)store.start({run_id:options.run_id,concurrency:5});
   const launch=candidate=>{
    assertGoogleOnly(root,config);
    const slot=Array.from({length:5},(_,i)=>i+1).find(i=>![...active.values()].some(v=>v.slot===i));
    const healthFile=path.join(folder,candidate.job_id+'-health.json'),workerFile=path.join(folder,candidate.job_id+'-worker.json');
    atomicJson(workerFile,{...config,worker_name:'history-google-'+slot,prepare_media:false,research:true,resume_candidate:false,health_file:healthFile});
    const value={...candidate,slot,promise:null};active.set(candidate.item_key,value);ready.delete(candidate.item_key);starts++;peak=Math.max(peak,active.size);save();
    value.promise=(async()=>{
     let outcome;
     try{const output=await execute([process.execPath,path.join(root,'bridge-v1/worker.mjs'),'--root',root,'--config',workerFile,'--item',candidate.item_key,'--job',candidate.job_id,'--limit','1'],{cwd:root,timeout:(Number(config.timeout_seconds||900)+240)*1000});const details=JSON.parse(output);outcome={details,status:details.outcomes?.some(v=>v.accepted)?'processed':'waiting'};}
     catch(error){outcome={status:'failed',error:String(error.message).slice(0,700)};}
     const health=readJson(healthFile);if(health.status)atomicJson(path.join(root,'agent-health.json'),health);
     fs.appendFileSync(path.join(root,'backfill-events.jsonl'),JSON.stringify({at:new Date().toISOString(),run_id:store.runId,item_id:candidate.item_key,job_id:candidate.job_id,slot,...outcome,health})+'\n',{mode:0o600});
     cooldown.set(candidate.item_key,Date.now()+5000);active.delete(candidate.item_key);store.reconcile();reconcileAt=Date.now();probeAt=0;save();
    })();
   };
   while(!stopped){
    if(Date.now()-reconcileAt>15000){store.reconcile();reconcileAt=Date.now();}
    const status=save();if(['complete','complete_with_gaps'].includes(status.state)&&!active.size&&!preparing)break;
    if(Date.now()>=probeAt){plan=await probe();probeAt=plan.ready?Date.now()+60000:Math.max(Date.now()+5000,Math.min(Date.now()+60000,Date.parse(plan.retry_at)||Date.now()+60000));}
    if(!plan.ready){save({state:'waiting',reason:plan.kind||'model_unavailable',retry_at:plan.retry_at});await (deps.sleep||sleep)(options.poll_ms||3000);continue;}
    const excluded=[...active.keys(),...(preparing?[preparing.item_key]:[]),...[...cooldown].filter(([,until])=>until>Date.now()).map(([key])=>key)];
    const candidates=store.candidates({limit:10000,exclude:excluded});
    for(const candidate of candidates){if(cached(readMaterials(root,candidate.item_key)))ready.set(candidate.item_key,candidate);}
    const valid=new Set(candidates.map(c=>c.job_id));for(const [key,candidate] of ready)if(!valid.has(candidate.job_id))ready.delete(key);
    let gate=resourceGate(sample(),options);
    // Existing old leases count toward the same five-slot ceiling.
    while(ready.size&&occupiedSlots(status,active)<5&&!gate&&(!options.max_starts||starts<options.max_starts)){
     launch(ready.values().next().value);gate=resourceGate(sample(),options);
    }
    const heavyGate=resourceGate(sample(),{...options,heavy:true});
    if(!preparing&&!heavyGate&&ready.size<5&&(!options.max_starts||starts+ready.size<options.max_starts)){
     const candidate=candidates.find(c=>!active.has(c.item_key)&&!ready.has(c.item_key));
     if(candidate){preparing={...candidate,promise:null};const task=preparing;
      task.promise=(async()=>{try{const material=config.prepare_media?await build(root,candidate.item_key):null;if(material?.state==='busy')cooldown.set(candidate.item_key,Date.now()+15000);else ready.set(candidate.item_key,candidate);}
       catch(error){cooldown.set(candidate.item_key,Date.now()+60000);fs.appendFileSync(path.join(root,'backfill-events.jsonl'),JSON.stringify({at:new Date().toISOString(),item_id:candidate.item_key,phase:'prepare',error:String(error.message).slice(0,500)})+'\n');}
       finally{if(preparing===task)preparing=null;}})();
     }
    }
    save({resource_wait:gate||heavyGate||null,reason:null,retry_at:status.retry_at});
    if(options.max_starts&&starts>=options.max_starts&&!active.size&&!preparing)break;
    await (deps.sleep||sleep)(options.poll_ms||3000);
   }
   await Promise.allSettled([...active.values()].map(v=>v.promise).concat(preparing?[preparing.promise]:[]));
   store.reconcile();return save(stopped?{state:'stopped'}:{});
  }finally{process.removeListener('SIGTERM',stop);process.removeListener('SIGINT',stop);if(!deps.store)store.close();}
 },{timeout:1000});
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args={};for(let i=2;i<process.argv.length;i+=2)args[process.argv[i].replace(/^--/,'')]=process.argv[i+1];const root=path.resolve(args.root||path.join(path.dirname(fileURLToPath(import.meta.url)),'..'));
 try{if(args.action==='status'){const store=new BackfillStore(root);try{console.log(JSON.stringify(store.status()));}finally{store.close();}}
 else console.log(JSON.stringify(await runHistory(root,{run_id:args['run-id'],max_starts:args['max-starts']?Number(args['max-starts']):undefined})));}
 catch(error){console.error(error.message);process.exitCode=1;}
}
