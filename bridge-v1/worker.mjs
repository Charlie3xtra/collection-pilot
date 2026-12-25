// Optional file-based adapter for any noninteractive agent command.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {auditExternal} from '../media-v1/evidence.mjs';
import {artifactFile} from '../media-v1/materials.mjs';
import {research} from '../media-v1/research.mjs';
import {Bridge,directory,VERSION} from './bridge.mjs';
import {classifyFailure,failureInfo,healthFor,failureKinds} from './retry.mjs';
import {run} from '../media-v1/prepare.mjs';
import {atomicJson} from '../media-v1/state-file.mjs';
import {recoverDraft,quoteRepairHints} from '../media-v1/drafts.mjs';
process.umask(0o077);
const options={};for(let i=2;i<process.argv.length;i+=2)options[process.argv[i].replace(/^--/,'')]=process.argv[i+1];
let bridge;
try{
  if(!options.config)throw new Error('--config is required');
  const config=JSON.parse(fs.readFileSync(path.resolve(options.config),'utf8'));
  if(!Array.isArray(config.argv)||!config.argv.length||config.argv.some(x=>typeof x!=='string'))throw new Error('config.argv must be a nonempty string array');
  const timeout=Number(config.timeout_seconds||600);if(!Number.isInteger(timeout)||timeout<1||timeout>3600)throw new Error('timeout_seconds must be 1..3600');
  const root=path.resolve(options.root||path.join(directory,'..'));bridge=new Bridge(root);
  const limit=Number(options.limit||1);if(!Number.isInteger(limit)||limit<1||limit>20)throw new Error('limit must be 1..20');
  const outcomes=[];
  const healthFile=path.resolve(root,config.health_file||'agent-health.json');
  const waiting=info=>{atomicJson(healthFile,healthFor(info,config.worker_name||'external-agent'));outcomes.push({deferred:true,...info});};
  let previousHealth;try{previousHealth=JSON.parse(fs.readFileSync(healthFile,'utf8'));}catch{}
  if(previousHealth?.worker===(config.worker_name||'external-agent')&&['waiting','login_required'].includes(previousHealth?.status)&&Date.parse(previousHealth.retry_at)>Date.now()){
    outcomes.push({deferred:true,kind:previousHealth.reason,retry_at:previousHealth.retry_at});
    console.log(JSON.stringify({protocol_version:VERSION,outcomes}));exitEarly();
  }
  if(config.preflight_argv){
    if(!Array.isArray(config.preflight_argv)||!config.preflight_argv.length||config.preflight_argv.some(x=>typeof x!=='string'))throw new Error('Invalid preflight_argv');
    const probeTimeout=Number(config.preflight_timeout_seconds??45);if(!Number.isInteger(probeTimeout)||probeTimeout<1||probeTimeout>180)throw new Error('preflight_timeout_seconds must be 1..180');
    let status;try{status=JSON.parse(await run(config.preflight_argv,{cwd:root,timeout:probeTimeout*1000}));}catch(error){status={ready:false,kind:classifyFailure(error.message)};}
    if(status.ready!==true){waiting(failureInfo(status.kind,status));console.log(JSON.stringify({protocol_version:VERSION,outcomes}));exitEarly();}
  }
  for(let index=0;index<limit;index++){
    bridge.reclaim();
    const candidate=options.job?bridge.db.prepare("SELECT id,item_key,infra_failures FROM bridge_jobs WHERE state='queued' AND retry_after<=? AND id=? AND (? IS NULL OR item_key=?)").get(Date.now(),options.job,options.item||null,options.item||null):options.item?bridge.db.prepare("SELECT id,item_key,infra_failures FROM bridge_jobs WHERE state='queued' AND retry_after<=? AND item_key=? ORDER BY created_at DESC,id LIMIT 1").get(Date.now(),options.item):bridge.db.prepare("SELECT id,item_key,infra_failures FROM bridge_jobs WHERE state='queued' AND retry_after<=? ORDER BY created_at DESC,id LIMIT 1").get(Date.now());
    if(!candidate)break;
    if(config.prepare_media){const {prepare}=await import('../media-v1/prepare.mjs');const material=await prepare(root,candidate.item_key);if(material.state==='busy')break;}
    if(config.research===true){
      // This is real collection work, before asking a model to interpret it.
      // A restricted source is retained as a material limitation, not a global model outage.
      try{await research(root,{item_id:candidate.item_key,action:'investigate'});}catch(error){fs.appendFileSync(path.join(root,'research-errors.jsonl'),JSON.stringify({item_id:candidate.item_key,at:new Date().toISOString(),error:error.message})+'\n');}
    }
    const claim=bridge.claim({worker:config.worker_name||'external-agent',limit:1,lease_seconds:Math.max(60,timeout+60),item_id:candidate.item_key,job_id:candidate.id}).claims[0];
    if(!claim)break;
    fs.appendFileSync(path.join(root,'analysis-attempts.jsonl'),JSON.stringify({at:new Date().toISOString(),item_id:claim.job.item.id,worker:config.worker_name||'external-agent'})+'\n');
    const folder=path.join(root,'agent-runs',claim.job.job_id+'-'+randomBytes(6).toString('hex'));fs.mkdirSync(folder,{recursive:true,mode:0o700});
    const input=path.join(folder,'job.json');const output=path.join(folder,'result.json');
    fs.writeFileSync(input,JSON.stringify(claim.job,null,2));
    if(config.resume_candidate===true)recoverDraft(root,claim.job,folder);
    const assets=[];for(const source of claim.job.sources){if(!/^frame_\d+$/.test(source.id))continue;const asset=artifactFile(root,claim.job.item.id,source.id);if(!asset)continue;const target=path.join(folder,source.id+'.jpg');try{fs.linkSync(asset.file,target);}catch{fs.copyFileSync(asset.file,target);}assets.push({source_id:source.id,path:target,mime_type:asset.mime,at_seconds:asset.frame.at_seconds});}
    const materialsFile=path.join(folder,'materials.json');fs.writeFileSync(materialsFile,JSON.stringify({item_id:claim.job.item.id,assets},null,2));
    const errorFile=path.join(folder,'agent-error.json');
    const variables={'{error_file}':errorFile,'{materials_file}':materialsFile,'{job_file}':input,'{result_file}':output,'{protocol_file}':path.join(directory,'AGENT_PROTOCOL.md'),'{result_schema}':path.join(directory,'schemas/result.schema.json')};
    const argv=config.argv.map(x=>Object.entries(variables).reduce((s,[k,v])=>s.replaceAll(k,v),x));
    const log=fs.openSync(path.join(folder,'agent.log'),'a',0o600);
    try{
      const deadline=Date.now()+timeout*1000;
      for(let pass=0;pass<2;pass++){
       let phase='executor';
       try{
      fs.rmSync(errorFile,{force:true});
      const exit=await new Promise((resolve,reject)=>{
        const child=spawn(argv[0],argv.slice(1),{cwd:folder,stdio:['ignore',log,log],shell:false,detached:process.platform!=='win32',windowsHide:true,env:{...process.env,COLLECTION_AGENT_DEADLINE:String(deadline),COLLECTION_AGENT_ERROR_FILE:errorFile}});
        const kill=signal=>{try{if(process.platform!=='win32')process.kill(-child.pid,signal);else child.kill(signal);}catch{}};
        let timedOut=false;const timer=setTimeout(()=>{timedOut=true;kill('SIGTERM');setTimeout(()=>kill('SIGKILL'),2000).unref();},Math.max(1000,deadline-Date.now()));
        child.on('error',error=>{clearTimeout(timer);reject(error);});
        child.on('exit',code=>{clearTimeout(timer);if(timedOut)reject(new Error('External agent timed out'));else resolve(code);});
      });
      if(exit!==0){
        let details;try{details=JSON.parse(fs.readFileSync(errorFile,'utf8'));}catch{}
        const tail=fs.readFileSync(path.join(folder,'agent.log'),'utf8').slice(-3000);
        const kind=failureKinds.has(details?.kind)?details.kind:classifyFailure(tail);
        phase=kind==='validation'?'validation':'executor';
        throw Object.assign(new Error('External agent failed: '+kind),{failure:failureInfo(kind,details,candidate.infra_failures+1)});
      }
      phase='validation';
      const result=JSON.parse(fs.readFileSync(output,'utf8'));
      // Tool calls may have acquired new text or images after the original lease.
      // Validate against those retained materials instead of the stale input snapshot.
      Object.assign(claim.job,bridge.refreshInput({job_id:claim.job.job_id,lease_token:claim.lease_token}));
      if(config.audit_external){const audit=await auditExternal(claim.job,result,{proxyDns:!!config.allow_proxy_dns});fs.writeFileSync(path.join(folder,'source-audit-'+pass+'.json'),JSON.stringify(audit,null,2));fs.writeFileSync(input,JSON.stringify(claim.job,null,2));bridge.transaction(()=>{bridge.checkLease(bridge.db.prepare('SELECT * FROM bridge_jobs WHERE id=?').get(claim.job.job_id),claim.lease_token);bridge.db.prepare('UPDATE bridge_jobs SET input_json=? WHERE id=?').run(JSON.stringify(claim.job),claim.job.job_id);});if(audit.issues.length)throw new Error(audit.issues.join(' '));}
      const accepted=bridge.submit({lease_token:claim.lease_token,result});outcomes.push(accepted);
      fs.writeFileSync(path.join(folder,'accepted.json'),JSON.stringify(accepted),{mode:0o600});
      let selected;try{selected=JSON.parse(fs.readFileSync(path.join(folder,'agent-selected-model.json'),'utf8'));}catch{}
      atomicJson(healthFile,{status:'ok',worker:config.worker_name||'external-agent',model:selected?.model,updated_at:new Date().toISOString()});
        break;
       }catch(error){
        if(phase!=='validation'||error.code==='LEASE_INVALID'){error.failure||=failureInfo(classifyFailure(error.message),{},candidate.infra_failures+1);throw error;}
        error.failure=failureInfo('validation');
        if(pass===1||Date.now()+30000>=deadline)throw error;
        let quoteHints=[];try{quoteHints=quoteRepairHints(claim.job,JSON.parse(fs.readFileSync(output,'utf8')));}catch{}
        let nativeFeedback;try{nativeFeedback=JSON.parse(fs.readFileSync(path.join(folder,'validation-feedback.native.json')));}catch{}
        fs.writeFileSync(path.join(folder,'validation-feedback.json'),JSON.stringify({error:error.message,native_error:nativeFeedback?.error,quote_hints:quoteHints,previous_result:output}));
        claim.job.instructions.push('上一轮结果未通过核验。请修正后重新生成严格 JSON：'+error.message);
        fs.writeFileSync(input,JSON.stringify(claim.job,null,2));
       }
      }
    }catch(error){
      const info=error.failure||failureInfo(classifyFailure(error.message),{},candidate.infra_failures+1);
      atomicJson(healthFile,info.kind==='validation'?{status:'error',reason:'validation',message:info.message,worker:config.worker_name||'external-agent',updated_at:new Date().toISOString()}:healthFor(info,config.worker_name||'external-agent'));
      try{const value={job_id:claim.job.job_id,lease_token:claim.lease_token,error:info.message};outcomes.push({...info,...(info.kind==='validation'?bridge.fail(value):bridge.defer({...value,retry_at:info.retry_at}))});}catch{outcomes.push({job_id:claim.job.job_id,error:info.message});}
      process.exitCode=2;
      break; // Leave retries to the next scheduled run, rather than repeatedly selecting the same failed job.
    }finally{fs.closeSync(log);}
  }
  process.stdout.write(JSON.stringify({protocol_version:VERSION,outcomes},null,2)+'\n');
}catch(error){if(error.code!=='EARLY_RETURN'){process.stderr.write(JSON.stringify({error:{message:error.message}})+'\n');process.exitCode=1;}}
finally{bridge?.close();}
function exitEarly(){throw Object.assign(new Error('Worker deferred'),{code:'EARLY_RETURN'});}
