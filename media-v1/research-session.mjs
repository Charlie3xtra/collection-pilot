// Operator-only session export for the existing, explicitly logged-in platform
// profiles. No agent tool exposes the cookies or this command's filesystem args.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
import {atomicJson,withFileLock,readJson} from './state-file.mjs';

export async function exportResearchSession(root,platform,{sessionRoot=root}={}){
 root=path.resolve(root);if(!['bilibili','douyin'].includes(platform))throw Error('Only existing Bilibili and Douyin profiles are supported');
 sessionRoot=path.resolve(sessionRoot);const config=readJson(path.join(sessionRoot,'media-config.json'));
 const profile=path.resolve(sessionRoot,config.browser_profiles?.[platform]||(platform==='bilibili'?'headless-profile':'douyin-profile'));
 if(!fs.existsSync(profile))return {platform,state:'missing_profile',next_action:'先用原有登录流程完成首次登录。'};
 const lock=path.join(sessionRoot,platform==='bilibili'?'sync.lock':'sync-douyin.lock');
 try{return await withFileLock(lock,async()=>{
  let context;
  try{
   context=await chromium.launchPersistentContext(profile,{executablePath:config.chromium||'/usr/bin/chromium',headless:true,args:['--disable-gpu','--disable-dev-shm-usage'],timeout:20000});
   const domain=platform==='bilibili'?'bilibili.com':'douyin.com';const cookies=(await context.cookies()).filter(c=>c.domain===domain||c.domain.endsWith('.'+domain));
   const session=cookies.find(c=>c.name===(platform==='bilibili'?'SESSDATA':'sessionid')&&(c.expires<0||c.expires>Date.now()/1000));
   const target=path.join(root,'research-cookies-'+platform+'.json');atomicJson(target,{platform,exported_at:new Date().toISOString(),cookies});fs.chmodSync(target,0o600);
   return {platform,state:session?'session_copied':'login_required',cookie_count:cookies.length,session_present:!!session,expires_at:session?.expires>0?new Date(session.expires*1000).toISOString():null,notice:'Existing session copied for same-platform read-only HTTP requests; cookie values are never returned.'};
  }finally{if(context)await context.close();}
 },{timeout:2000});}catch(error){return {platform,state:/State probe is busy|ProcessSingleton|SingletonLock|already in use/i.test(error.message)?'busy':'export_failed',error:String(error.message).replace(/https?:\/\/\S+/g,'[source]').slice(0,350),next_action:'等待当前平台采集结束后再导出；不要删除活动浏览器的锁文件。'};}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args={};for(let i=2;i<process.argv.length;i+=2)args[process.argv[i].replace(/^--/,'')]=process.argv[i+1];
 exportResearchSession(args.root||path.join(path.dirname(fileURLToPath(import.meta.url)),'..'),args.platform,{sessionRoot:args['session-root']||args.root||path.join(path.dirname(fileURLToPath(import.meta.url)),'..')}).then(r=>console.log(JSON.stringify(r))).catch(error=>{console.error(error.message);process.exitCode=1;});
}
