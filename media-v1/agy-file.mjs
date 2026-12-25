// Optional adapter; the queue itself remains compatible with any argv worker.
import fs from 'node:fs';
import path from 'node:path';
import {runAgy,INLINE_PROMPT_LIMIT_BYTES} from './agy-exec.mjs';
import {decodeAgentResponse,upstreamFailure,failedResponseDraft} from './agent-response.mjs';
import {quotaPlan,blockModel,modelPool,modelSucceeded} from './agy-quota.mjs';
import {failureInfo} from '../bridge-v1/retry.mjs';
import {agentWorkspace} from './agent-workspace.mjs';
import {investigationPrompt} from './agent-prompt.mjs';
const args={};for(let i=2;i<process.argv.length;i+=2)args[process.argv[i].replace(/^--/,'')]=process.argv[i+1];
const root=path.resolve(args.root||path.join(path.dirname(args.job),'../..'));
const job=JSON.parse(fs.readFileSync(args.job,'utf8'));
const protocol=fs.readFileSync(args.protocol,'utf8');
let feedback='';if(fs.existsSync(args.result)){const previous=fs.readFileSync(args.result,'utf8');const file=path.join(path.dirname(args.result),'validation-feedback.json');if(fs.existsSync(file))feedback='上一轮候选结果与校验错误，仅用于修正，不能当作新证据：\n'+previous+'\n'+fs.readFileSync(file,'utf8');}
const prompt=investigationPrompt(job,protocol,feedback);
try{
 const binary=process.env.COLLECTION_AGY_BIN||path.join(root,'agent-compatibility/antigravity-1.4.2/agy');
 const workspace=agentWorkspace(root);
 const folder=path.dirname(args.result),attemptFile=path.join(folder,'agent-model-attempts.json');
 const deadline=Number(process.env.COLLECTION_AGENT_DEADLINE)||Date.now()+900000;
 let count=0;try{count=JSON.parse(fs.readFileSync(attemptFile,'utf8')).count||0;}catch{}
 let lastFailure,completed=false;
 const plan=await quotaPlan(root,{preferred:args.model||process.env.COLLECTION_AGY_MODEL});
 if(!plan.ready)throw Object.assign(new Error('No model available'),{failure:failureInfo(plan.kind,plan)});
 let calls=0;const exhaustedPools=new Set();
 for(const model of plan.models){
  if(exhaustedPools.has(modelPool(model)))continue;
  if(calls>=2||count>=3||deadline-Date.now()<45000)break;
  calls++;count++;fs.writeFileSync(attemptFile,JSON.stringify({count}),{mode:0o600});
  const budget=Math.min(720000,deadline-Date.now()-10000);
  const argv=[binary,'-p',prompt,'--sandbox','--output-format','json','--json-schema',args.schema,'--print-timeout',Math.floor(budget/1000)+'s','--model',model,'--log-file',path.join(folder,'native-'+count+'.log')];
  fs.writeFileSync(path.join(folder,'agent-selected-model.json'),JSON.stringify({model,pool:modelPool(model),at:new Date().toISOString()}),{mode:0o600});
  let stdout;
  try{
   stdout=await runAgy(argv,{cwd:workspace,timeout:budget+3000,logFile:path.join(folder,'native-'+count+'.log'),model,env:{...process.env,COLLECTION_BRIDGE_ROOT:root,COLLECTION_BRIDGE_READ_ONLY:'1',NODE_USE_ENV_PROXY:'1'}});
   fs.writeFileSync(path.join(folder,'agent-response-'+count+'.json'),stdout,{mode:0o600});
   fs.writeFileSync(path.join(folder,'agent-response.json'),stdout,{mode:0o600});
   const draft=failedResponseDraft(stdout,job.job_id);
   if(draft){
    // An error envelope is never accepted as success. Preserve work for repair.
    fs.writeFileSync(args.result,JSON.stringify(draft.candidate,null,2),{mode:0o600});
    fs.writeFileSync(path.join(folder,'validation-feedback.native.json'),JSON.stringify({error:draft.error,failed_envelope:true}),{mode:0o600});
   }
   let value;
   try{value=decodeAgentResponse(stdout,job.job_id);}catch(error){if(!error.failure)error.failure=failureInfo('validation');throw error;}
   modelSucceeded(root,model);
   fs.writeFileSync(args.result,JSON.stringify(value,null,2),{mode:0o600});
   completed=true;break;
  }catch(error){
   const info={...(error.failure||upstreamFailure(error.message)),model,pool:modelPool(model)};
   if(info.kind==='validation')throw Object.assign(error,{failure:info});
   lastFailure=blockModel(root,model,info);
   if(!['capacity','quota'].includes(info.kind))throw Object.assign(error,{failure:lastFailure});
   // Quota belongs to a shared pool: never try another name in the same
   // exhausted pool. Capacity is model-specific, so a different model may work.
   if(info.kind==='quota'){
    exhaustedPools.add(modelPool(model));
   }
  }
 }
 if(!completed)throw Object.assign(new Error('Agent deferred'),{failure:lastFailure||failureInfo('executor')});
 console.log('Agent result saved for validation');
}catch(error){
 const info=error.failure||upstreamFailure(error.message);
 const code=/^[A-Z0-9_]{1,40}$/.test(error.code||'')?error.code:null,diagnostic=code?{error_code:code,diagnostic:(error.launch_phase||'spawn')+' '+code}:{};
 fs.writeFileSync(process.env.COLLECTION_AGENT_ERROR_FILE||path.join(path.dirname(args.result),'agent-error.json'),JSON.stringify({...info,...diagnostic}),{mode:0o600});
 if(code)fs.writeFileSync(path.join(path.dirname(args.result),'agent-launch-error.json'),JSON.stringify({at:new Date().toISOString(),...diagnostic,prompt_bytes:Buffer.byteLength(prompt,'utf8'),transport:Buffer.byteLength(prompt,'utf8')>INLINE_PROMPT_LIMIT_BYTES?'stdin':'argv'}),{mode:0o600});
 console.error(info.message+(code?' ('+code+')':''));process.exitCode=1;
}
