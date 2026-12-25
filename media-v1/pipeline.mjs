import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Bridge} from '../bridge-v1/bridge.mjs';
import {collect} from '../bridge-v1/collect.mjs';
import {analyzeBatch} from './batch.mjs';
import {withFileLock} from './state-file.mjs';
const here=path.dirname(fileURLToPath(import.meta.url));
const args={};for(let i=2;i<process.argv.length;i+=2)args[process.argv[i].replace(/^--/,'')]=process.argv[i+1];
const root=path.resolve(args.root||path.join(here,'..')),mode=args.mode||'analyze';
process.umask(0o077);
const config=JSON.parse(fs.readFileSync(args.config?path.resolve(args.config):path.join(root,'pipeline-config.json'),'utf8'));
const dailyLimit=config.daily_limit===null?null:config.daily_limit??24;
const concurrency=Number(config.concurrency??1);if(!Number.isInteger(concurrency)||concurrency<1||concurrency>5)throw new Error('concurrency must be 1..5');
try{
 if(!['collect','analyze'].includes(mode))throw new Error('Choose collect or analyze');
 await withFileLock(path.join(root,'pipeline-'+mode+'.lock'),async()=>{
 const report={mode,state:'running',started_at:new Date().toISOString(),outcomes:[]};
 const save=()=>{const file=path.join(root,'pipeline-'+mode+'-last.json');fs.writeFileSync(file+'.tmp',JSON.stringify(report,null,2));fs.renameSync(file+'.tmp',file);};save();
 try{
  if(config.enabled===false){report.state='paused';}
  else if(mode==='collect'){
   const result=await collect(root,{coolapk_uid:String(config.coolapk_uid||'3867200')});report.collectors=result.collectors;report.state=result.status;
  }else{
   const bridge=new Bridge(root);
   try{
    bridge.seed();bridge.reclaim();const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
    const start=new Date(day+'T00:00:00+08:00').toISOString();let attempts=0;try{attempts=fs.readFileSync(path.join(root,'analysis-attempts.jsonl'),'utf8').split('\n').filter(line=>{try{return JSON.parse(line).at>=start;}catch{return false;}}).length;}catch{}const used=Math.max(attempts,Number(bridge.db.prepare('SELECT count(*) AS n FROM bridge_results WHERE submitted_at>=?').get(start).n));
    report.daily_used=used;report.daily_limit=dailyLimit;
    let health;try{health=JSON.parse(fs.readFileSync(path.join(root,'agent-health.json'),'utf8'));}catch{}
    let workerName;try{workerName=JSON.parse(fs.readFileSync(path.join(root,'analysis-worker.json'),'utf8')).worker_name||'external-agent';}catch{}
    if(health?.worker===workerName&&['waiting','login_required'].includes(health?.status)&&Date.parse(health.retry_at)>Date.now()){
     report.state='waiting';report.reason=health.reason;report.retry_at=health.retry_at;
    }else{
    const allowance=Math.max(0,Math.min(5,config.batch_size??2,dailyLimit===null?Infinity:dailyLimit-used));
    const validation=Array.isArray(config.validation_items)&&config.validation_items.length?JSON.stringify(config.validation_items):null;report.validation_only=!!validation;
    const candidates=bridge.db.prepare("SELECT j.item_key FROM bridge_jobs j JOIN items i ON i.key=j.item_key LEFT JOIN analysis_requests ar ON ar.item_key=i.key WHERE j.state='queued' AND j.retry_after<=? AND NOT EXISTS(SELECT 1 FROM bridge_jobs busy WHERE busy.item_key=j.item_key AND busy.state='leased') AND (? IS NULL OR j.item_key IN (SELECT value FROM json_each(?))) GROUP BY j.item_key ORDER BY ar.requested_at DESC,i.first_seen DESC,CASE WHEN i.title LIKE '%餐厅%' OR i.title LIKE '%网站%' OR i.title LIKE '%工具%' THEN 0 ELSE 1 END,j.id LIMIT ?").all(Date.now(),validation,validation,allowance);
    if(candidates.length)await analyzeBatch(root,candidates,{concurrency,report,save});
    report.state=report.outcomes.some(x=>x.status==='waiting')?'waiting':report.outcomes.some(x=>x.status==='failed')?'partial':!allowance?'daily_limit':validation&&!candidates.length?'awaiting_validation':'success';
    }
   }finally{bridge.close();}
  }
 }catch(error){report.state='failed';report.error=error.message;process.exitCode=1;}
 finally{delete report.current_item;report.finished_at=new Date().toISOString();save();console.log(JSON.stringify({mode,state:report.state,processed:report.outcomes.length,error:report.error||null}));}
 },{timeout:250});
}catch(error){if(error.message==='State probe is busy')console.log('Pipeline already running');else{console.error(error.message);process.exitCode=1;}}
