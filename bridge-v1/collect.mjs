import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {Bridge,BridgeError,VERSION} from './bridge.mjs';
export async function collect(root,{platforms=['bilibili','douyin','coolapk'],coolapk_uid}={}){
  const scripts={bilibili:['sync-bilibili.cjs','last-run.json'],douyin:['sync-douyin.cjs','douyin-last-run.json'],coolapk:['sync-coolapk.cjs','coolapk-last-run.json']};
  if(!Array.isArray(platforms)||!platforms.length||platforms.some(p=>!scripts[p]))throw new BridgeError('PLATFORM_INVALID','Choose bilibili, douyin, coolapk');
  if(platforms.includes('coolapk')&&!/^\d+$/.test(String(coolapk_uid||'')))throw new BridgeError('UID_REQUIRED','coolapk_uid is required when collecting Coolapk');
  const results=[];
  for(const platform of [...new Set(platforms)]){
    const [script,reportFile]=scripts[platform];
    if(!fs.existsSync(path.join(root,script))){results.push({platform,status:'failed',error:'collector_not_installed'});continue;}
    const lockFile=path.join(root,{bilibili:'sync.lock',douyin:'sync-douyin.lock',coolapk:'sync-coolapk.lock'}[platform]);
    if(fs.existsSync(lockFile)){let alive=true;try{const pid=Number(fs.readFileSync(lockFile,'utf8'));if(!Number.isSafeInteger(pid)||pid<=0)throw new Error('Unrecognized collector lock');process.kill(pid,0);}catch(error){if(error.code==='ESRCH')alive=false;}if(!alive)fs.unlinkSync(lockFile);}
    const log=fs.openSync(path.join(root,`bridge-collector-${platform}.log`),'a',0o600);
    const code=await new Promise(resolve=>{
      const args=[path.join(root,script),...(platform==='coolapk'?[String(coolapk_uid)]:[])];
      const p=spawn(process.execPath,args,{cwd:root,stdio:['ignore',log,log],shell:false,windowsHide:true});
      const timer=setTimeout(()=>{p.kill('SIGTERM');setTimeout(()=>p.kill('SIGKILL'),2000).unref();},7*60*1000);
      p.on('error',()=>{clearTimeout(timer);resolve(-1);});p.on('exit',code=>{clearTimeout(timer);resolve(code??-1);});
    });
    fs.closeSync(log);
    let report;try{report=JSON.parse(fs.readFileSync(path.join(root,reportFile)));}catch{}
    results.push({platform,exit_code:code,status:code===0?(report?.status||'success'):'failed',finished:report?.finished||null,error:code===0?null:report?.error||'collector_failed'});
  }
  const bridge=new Bridge(root);let queue;try{queue=bridge.seed();}finally{bridge.close();}
  return {protocol_version:VERSION,collectors:results,queue,status:results.every(r=>r.exit_code===0)?'success':'partial'};
}
