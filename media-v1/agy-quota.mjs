import fs from 'node:fs';
import path from 'node:path';
import {run} from './prepare.mjs';
import {classifyFailure,failureInfo} from '../bridge-v1/retry.mjs';
import {usageWithRecovery} from './usage-recovery.mjs';
import {readJson,updateJson,withFileLock} from './state-file.mjs';
import {agentWorkspace} from './agent-workspace.mjs';

export const defaultModels=['gemini-3.8-flash-medium','gemini-3.8-flash-low'];
export const modelPool=model=>/^gemini-/i.test(model)?'gemini':/^(claude-|gpt-)/i.test(model)?'claude_gpt':null;
export function parseUsage(stdout,now=Date.now()){
 let envelope=JSON.parse(stdout);if(envelope.error||String(envelope.status).toUpperCase()==='ERROR')throw new Error(JSON.stringify(envelope.error||'Usage unavailable'));
 const text=typeof envelope.response==='string'?envelope.response:typeof envelope.result==='string'?envelope.result:JSON.stringify(envelope.structured_output||envelope);
 const pools={};let pool=null,window=null;
 for(const line of text.split(/\r?\n/)){
  if(/Gemini Models/i.test(line))pool='gemini';
  else if(/Claude and GPT models/i.test(line))pool='claude_gpt';
  if(!pool)continue;
  if(/Weekly Limit/i.test(line))window='weekly';
  else if(/Five Hour Limit|5[- ]Hour Limit/i.test(line))window='five_hour';
  const percentage=line.match(/(?:Remaining\s*[:=]?\s*|)(\d+(?:\.\d+)?)\s*%/i);
  const reset=line.match(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)/);
  if(window&&percentage){const value=Number(percentage[1]);if(value<=100){(pools[pool]||={})[window]={remaining_percent:value,reset_at:reset?.[0]||null};}}
  else if(window&&reset&&pools[pool]?.[window])pools[pool][window].reset_at=reset[0];
 }
 if(!['gemini','claude_gpt'].every(pool=>pools[pool]?.weekly&&pools[pool]?.five_hour))throw new Error('Usage report format not recognized');
 return {checked_at:new Date(now).toISOString(),pools};
}
export function availableModels(models,state,now=Date.now()){
 const ready=[],blocked=[];
 for(const model of [...new Set(models)]){
  const pool=modelPool(model);const windows=Object.values(state.pools?.[pool]||{});
  const stops=windows.filter(x=>x.remaining_percent===0&&(!x.reset_at||Date.parse(x.reset_at)>now)).map(x=>Date.parse(x.reset_at)||now+1800000);
  for(const entry of [state.blocks?.['model:'+model],state.blocks?.['pool:'+pool]])if(entry&&Date.parse(entry.retry_at)>now)stops.push(Date.parse(entry.retry_at));
  if(stops.length)blocked.push({model,pool,retry_at:new Date(Math.max(...stops)).toISOString()});else ready.push(model);
 }
 return {models:ready,blocked,retry_at:blocked.length?blocked.map(x=>x.retry_at).sort()[0]:null};
}
const read=readJson;
export async function quotaPlan(root,{preferred,force=false,execute=run,now=Date.now()}={}){
 return withFileLock(path.join(root,'agent-quota-probe.lock'),()=>quotaPlanUnlocked(root,{preferred,force,execute,now}));
}
async function quotaPlanUnlocked(root,{preferred,force,execute,now}){
 const file=path.join(root,'agent-quota.json');let state=read(file),settings=read(path.join(root,'agent-models.json'));
 const models=Array.isArray(settings.models)&&settings.models.length?settings.models:defaultModels;
 if(models.some(x=>typeof x!=='string'||!modelPool(x)))throw new Error('agent-models.json contains unsupported model pool');
 if(!force&&state.usage_error&&Date.parse(state.usage_retry_at)>now)return {ready:false,...failureInfo(state.usage_error,{retry_at:state.usage_retry_at},1,now),models:[],quota:state.pools||{},checked_at:state.checked_at||null};
 const checked=Date.parse(state.checked_at);const cacheValid=Number.isFinite(checked)&&checked<=now+60000&&now-checked<=300000&&['gemini','claude_gpt'].every(pool=>['weekly','five_hour'].every(window=>{const value=state.pools?.[pool]?.[window]?.remaining_percent;return typeof value==='number'&&value>=0&&value<=100;}));
 if(force||!cacheValid){
  try{
   const binary=process.env.COLLECTION_AGY_BIN||path.join(root,'agent-compatibility/antigravity-1.4.2/agy');
   const {stdout,recovered}=await usageWithRecovery([binary,'-p','/usage','--output-format','json','--print-timeout','30s'],{execute,logDir:path.join(root,'agent-runs'),cwd:agentWorkspace(root),timeout:40000,env:{...process.env,COLLECTION_BRIDGE_READ_ONLY:'1'}});
   const usage=parseUsage(stdout,now);state=updateJson(file,latest=>({...latest,...usage,usage_error:null,usage_retry_at:null,...(recovered?{auth_recovered_at:new Date().toISOString()}: {})}));
  }catch(error){
   const kind=error.kind||classifyFailure(error.message);const info=failureInfo(kind,{},1,now);
   // Keep known exhausted pools even if discovery temporarily fails. Unknown
   // quota is not proof of availability: avoid starting a costly job blindly.
   state=updateJson(file,latest=>({...latest,usage_error:kind,usage_retry_at:info.retry_at}));
   return {ready:false,...info,models:[],quota:state.pools||{},checked_at:state.checked_at||null};
  }
 }
 const ordered=preferred&&models.includes(preferred)?[preferred,...models.filter(x=>x!==preferred)]:models;
 const plan=availableModels(ordered,state,now);
 const next=plan.blocked.find(x=>x.retry_at===plan.retry_at),block=state.blocks?.['model:'+next?.model];
 const kind=next&&block&&Date.parse(block.retry_at)===Date.parse(next.retry_at)?block.kind:'quota';
 return {ready:plan.models.length>0,...plan,kind,quota:state.pools||{},checked_at:state.checked_at};
}
export function blockModel(root,model,info){
 let delay;updateJson(path.join(root,'agent-quota.json'),state=>{state.blocks||={};
  const key=info.kind==='quota'?'pool:'+modelPool(model):'model:'+model;
  const attempts=(state.blocks[key]?.attempts||0)+1;
  delay=failureInfo(info.kind,{...info,retry_at:info.kind==='quota'?info.retry_at:undefined},attempts);
  state.blocks[key]={...delay,attempts};return state;
 });return delay;
}
export function modelSucceeded(root,model){
 updateJson(path.join(root,'agent-quota.json'),state=>{if(state.blocks){delete state.blocks['model:'+model];}return state;});
}
