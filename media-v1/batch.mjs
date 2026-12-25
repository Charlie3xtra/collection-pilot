import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {prepare,run} from './prepare.mjs';
import {runPool} from './pool.mjs';
import {atomicJson,readJson} from './state-file.mjs';

export async function analyzeBatch(root,candidates,{concurrency=1,report,save}){
 const config=readJson(path.join(root,'analysis-worker.json'));
 const folder=path.join(root,'agent-runs','batch-'+Date.now()+'-'+randomBytes(4).toString('hex'));
 fs.mkdirSync(folder,{recursive:true,mode:0o700});report.batch_directory=path.relative(root,folder);report.concurrency=concurrency;
 const prepared=[];
 // Media is prepared serially before dispatching agents. Whisper and video
 // decoding should not compete five ways for this small ARM server's memory.
 for(const candidate of candidates){
  report.phase='preparing';report.current_item=candidate.item_key;save();
  try{const material=config.prepare_media?await prepare(root,candidate.item_key):null;
   if(material?.state==='busy'){report.outcomes.push({item_id:candidate.item_key,status:'skipped',reason:'media_busy'});continue;}
   prepared.push(candidate);
  }catch(error){report.outcomes.push({item_id:candidate.item_key,status:'failed',error:error.message});}
 }
 delete report.current_item;report.phase='analyzing';report.current_items=[];save();let stopped=false;
 if(prepared.length)atomicJson(path.join(root,'agent-health.json'),{status:'ok',activity:'analyzing',worker:config.worker_name||'external-agent',updated_at:new Date().toISOString()});
 await runPool(prepared,concurrency,async(candidate,index)=>{
  const healthFile=path.join(folder,'health-'+index+'.json'),workerFile=path.join(folder,'worker-'+index+'.json');
  atomicJson(workerFile,{...config,prepare_media:false,health_file:healthFile});
  report.current_items.push(candidate.item_key);save();
  let outcome;
  try{const text=await run([process.execPath,path.join(root,'bridge-v1/worker.mjs'),'--root',root,'--config',workerFile,'--item',candidate.item_key,'--limit','1'],{cwd:root,timeout:55*60*1000});
   const details=JSON.parse(text),deferred=details.outcomes?.find(x=>x.deferred);
   outcome={item_id:candidate.item_key,status:deferred?'waiting':details.outcomes?.some(x=>x.accepted)?'processed':'skipped',details};
   if(deferred){if(deferred.kind!=='network'||config.stop_on_network_failure!==false)stopped=true;outcome.retry_at=deferred.retry_at;}
  }catch(error){const health=readJson(healthFile);const infrastructure=['waiting','login_required'].includes(health.status);if(infrastructure&&(health.reason!=='network'||config.stop_on_network_failure!==false))stopped=true;outcome={item_id:candidate.item_key,status:infrastructure?'waiting':'failed',error:health.message||error.message,health};if(health.retry_at)outcome.retry_at=health.retry_at;}
  finally{report.current_items=report.current_items.filter(x=>x!==candidate.item_key);}
  report.outcomes.push(outcome);const currentHealth=readJson(healthFile);if(currentHealth.status)atomicJson(path.join(root,'agent-health.json'),currentHealth);save();return outcome;
 },{stop:()=>stopped});
 const healths=prepared.map((_,i)=>readJson(path.join(folder,'health-'+i+'.json'))).filter(h=>h.status);
 const blocked=healths.filter(h=>['waiting','login_required'].includes(h.status)).sort((a,b)=>Number(b.status==='login_required')-Number(a.status==='login_required')||String(b.retry_at||'').localeCompare(String(a.retry_at||'')));
 const health=blocked[0]||healths.filter(h=>h.status==='ok').at(-1);if(health)atomicJson(path.join(root,'agent-health.json'),health);
 const retries=report.outcomes.map(x=>x.retry_at).filter(Boolean).sort();if(retries.length)report.retry_at=retries.at(-1);
 delete report.phase;delete report.current_items;
}
