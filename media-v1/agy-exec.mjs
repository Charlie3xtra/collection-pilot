import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {upstreamFailure} from './agent-response.mjs';

// Native CLI retries can mask an explicit quota/capacity failure for minutes.
// Inspect only this invocation's private log and stop on these definitive errors.
export function detectNativeFailure(text,model){
 const lines=text.split('\n');
 const capacity=lines.find(line=>/No capacity available for model/i.test(line)&&line.includes(model));
 const quota=lines.find(line=>/RESOURCE_EXHAUSTED|Individual quota reached/i.test(line));
 return quota?upstreamFailure(quota):capacity?upstreamFailure(capacity):null;
}
export const INLINE_PROMPT_LIMIT_BYTES=48*1024;
export function promptTransport(argv){
 const prepared=[...argv],index=prepared.findIndex((value,i)=>i>0&&['-p','--print','--prompt'].includes(value));
 if(index<0||typeof prepared[index+1]!=='string'||Buffer.byteLength(prepared[index+1],'utf8')<=INLINE_PROMPT_LIMIT_BYTES)return {argv:prepared,input:undefined,transport:'argv'};
 const prompt=prepared[index+1],format=prepared.indexOf('--input-format');
 if(format>=0&&prepared[format+1]!=='text')throw Object.assign(new Error('Large prompt transport requires text input'),{code:'ENOTSUP'});
 // agy 1.4.2 reads text stdin only when NO prompt flag is supplied. An empty
 // -p value is rejected before stdin is considered (confirmed with /usage).
 prepared.splice(index,2);if(format<0)prepared.push('--input-format','text');
 return {argv:prepared,input:Buffer.from(prompt,'utf8'),transport:'stdin'};
}
function launchFailure(error,phase='spawn'){
 const code=/^[A-Z0-9_]{1,40}$/.test(error?.code||'')?error.code:'LAUNCH_FAILED';
 return Object.assign(new Error('Cannot start agent: '+code),{code,launch_phase:phase,failure:{...upstreamFailure(code),error_code:code,diagnostic:phase+' '+code}});
}
export function runAgy(argv,{timeout,cwd,env=process.env,logFile,model}){
 return new Promise((resolve,reject)=>{
  let prepared,child;try{prepared=promptTransport(argv);child=spawn(prepared.argv[0],prepared.argv.slice(1),{cwd,env,stdio:[prepared.input===undefined?'ignore':'pipe','pipe','pipe'],shell:false,windowsHide:true});}catch(error){reject(launchFailure(error));return;}
  let stdout='',stderr='',failure,forceKill,settled=false;
  child.stdout.on('data',data=>{stdout=(stdout+data).slice(-8*1024*1024);});
  child.stderr.on('data',data=>{stderr=(stderr+data).slice(-16000);});
  function stop(error){if(failure||settled)return;failure=error;child.kill('SIGTERM');forceKill=setTimeout(()=>child.kill('SIGKILL'),2000);forceKill.unref();}
  const watch=setInterval(()=>{
   try{const size=fs.statSync(logFile).size;const fd=fs.openSync(logFile,'r');let data;try{data=Buffer.alloc(Math.min(size,65536));fs.readSync(fd,data,0,data.length,Math.max(0,size-data.length));}finally{fs.closeSync(fd);}
    const info=detectNativeFailure(data.toString('utf8'),model);if(info)stop(Object.assign(new Error(info.message),{failure:info}));
   }catch{}
  },500);
  const timer=setTimeout(()=>stop(Object.assign(new Error('Agent command timed out'),{failure:upstreamFailure('timed out')})),timeout);
  function finish(error){if(settled)return;settled=true;clearInterval(watch);clearTimeout(timer);if(forceKill)clearTimeout(forceKill);error?reject(error):resolve(stdout);}
  child.on('error',error=>finish(launchFailure(error)));
  child.on('exit',code=>{
   if(failure){finish(failure);return;}
   if(code===0){finish();return;}
   const info=upstreamFailure(stderr);finish(Object.assign(new Error(info.message),{failure:info}));
  });
  if(prepared.input!==undefined){child.stdin.on('error',error=>{if(error.code!=='EPIPE')stop(launchFailure(error,'stdin'));});child.stdin.end(prepared.input);}
 });
}
