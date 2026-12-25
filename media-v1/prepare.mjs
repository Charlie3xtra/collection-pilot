import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {materialDirectory,readMaterials,artifactFile} from './materials.mjs';
import {cleanupStale} from './cleanup.mjs';
import {atomicJson,withFileLock,readJson} from './state-file.mjs';
const here=path.dirname(fileURLToPath(import.meta.url));
export async function run(argv,{timeout=180000,cwd,env=process.env}={}){
  if(!Array.isArray(argv)||!argv.length||argv.some(x=>typeof x!=='string'))throw new Error('Invalid command argv');
  return new Promise((resolve,reject)=>{
    const child=spawn(argv[0],argv.slice(1),{cwd,env,stdio:['ignore','pipe','pipe'],shell:false,windowsHide:true});let out='',err='',settled=false;
    child.stdout.on('data',b=>{out=(out+b).slice(-8*1024*1024);});child.stderr.on('data',b=>{err=(err+b).slice(-16000);});
    const timer=setTimeout(()=>{child.kill('SIGTERM');setTimeout(()=>child.kill('SIGKILL'),2000).unref();finish(new Error('Command timed out'));},timeout);
    function finish(error){if(settled)return;settled=true;clearTimeout(timer);error?reject(error):resolve(out);}
    child.on('error',e=>finish(new Error('Cannot start '+path.basename(argv[0])+': '+e.code)));
    child.on('exit',code=>finish(code===0?null:new Error(path.basename(argv[0])+' exited '+code+'; '+err.replace(/https?:\/\/\S+/g,'[URL]').slice(-700))));
  });
}
export function sourceAllowed(uri){try{const u=new URL(uri);return u.protocol==='https:'&&!u.username&&!u.password&&['douyinvod.com','douyin.com','douyincdn.com','byteoversea.com','byteimg.com','ibytedtos.com','snssdk.com'].some(h=>u.hostname===h||u.hostname.endsWith('.'+h));}catch{return false;}}
export function imageAllowed(uri){try{const u=new URL(uri);return u.protocol==='https:'&&!u.username&&!u.password&&['hdslb.com','coolapk.com','coolapkmarket.com','douyinpic.com','byteimg.com','douyincdn.com'].some(h=>u.hostname===h||u.hostname.endsWith('.'+h));}catch{return false;}}
async function download(uri,file,maxBytes,{image=false}={}){
  let current=uri;
  for(let i=0;i<5;i++){
    if(!(image?imageAllowed(current):sourceAllowed(current)))throw new Error('Media host is not allowed');
    const host=new URL(current).hostname;const referer=host.endsWith('hdslb.com')?'https://www.bilibili.com/':host.endsWith('coolapk.com')?'https://www.coolapk.com/':'https://www.douyin.com/';
    const response=await fetch(current,{redirect:'manual',headers:{'User-Agent':'Mozilla/5.0',Referer:referer},signal:AbortSignal.timeout(image?20000:120000)});
    if([301,302,303,307,308].includes(response.status)){const target=response.headers.get('location');await response.body?.cancel();if(!target)throw new Error('Missing redirect');current=new URL(target,current).href;continue;}
    if(!response.ok)throw new Error('Media HTTP '+response.status);
    if(/text\/|application\/json/i.test(response.headers.get('content-type')||'')){await response.body?.cancel();throw new Error('Media endpoint did not return media');}
    const size=Number(response.headers.get('content-length'));if(size>maxBytes){await response.body?.cancel();throw new Error('Video exceeds temporary storage limit');}
    const handle=fs.openSync(file,'wx',0o600);let bytes=0;
    try{for await(const chunk of response.body){bytes+=chunk.length;if(bytes>maxBytes)throw new Error('Video exceeds temporary storage limit');fs.writeSync(handle,chunk);}}finally{fs.closeSync(handle);}
    return;
  }
  throw new Error('Too many redirects');
}
const usefulCachedMaterial=m=>!!m&&(m.state==='ready'||m.state==='partial'&&(m.frames?.length||m.transcript?.text));
async function mediaHeavy(root,itemId,work){
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  try{return await withFileLock(path.join(root,'media-heavy.lock'),work,{timeout:750});}
  catch(error){if(error.message==='State probe is busy')return {state:'busy',item_id:itemId,next_action:'另一条收藏正在下载、解码或转写；已有材料保留，请稍后再请求补充。'};throw error;}
}
export async function prepare(root,itemId,options={}){
  root=path.resolve(root);const cached=readMaterials(root,itemId);
  if(!options.force&&usefulCachedMaterial(cached))return cached;
  return mediaHeavy(root,itemId,()=>prepareItem(root,itemId,options));
}
async function prepareItem(root,itemId,{force=false,config:provided,fixtureInput}={}){
  process.umask(0o077);root=path.resolve(root);const base=materialDirectory(root,itemId);fs.mkdirSync(base,{recursive:true,mode:0o700});
  let lock;try{lock=fs.openSync(path.join(base,'prepare.lock'),'wx',0o600);fs.writeSync(lock,JSON.stringify({pid:process.pid,at:Date.now()}));}catch(error){
    if(error.code!=='EEXIST')throw error;
    let alive=false;try{const value=JSON.parse(fs.readFileSync(path.join(base,'prepare.lock'),'utf8'));if(Number.isInteger(value.pid)&&value.pid>0){process.kill(value.pid,0);alive=true;}}catch{}
    if(alive)return {state:'busy',item_id:itemId};
    fs.unlinkSync(path.join(base,'prepare.lock'));cleanupStale(root);return prepareItem(root,itemId,{force,config:provided,fixtureInput});
  }
  const temp=fs.mkdtempSync(path.join(base,'working-'));const started=new Date().toISOString();let m={version:1,item_id:itemId,state:'preparing',started_at:started,frames:[]};
  const save=()=>{fs.writeFileSync(path.join(base,'manifest.json.tmp'),JSON.stringify(m,null,2));fs.renameSync(path.join(base,'manifest.json.tmp'),path.join(base,'manifest.json'));};
  try{
    const previous=readMaterials(root,itemId);if(!force&&usefulCachedMaterial(previous))return previous;
    const config=provided||JSON.parse(fs.readFileSync(path.join(root,'media-config.json'),'utf8'));
    const db=new DatabaseSync(path.join(root,'collections.sqlite'),{readOnly:true});let row;try{row=db.prepare('SELECT * FROM items WHERE key=?').get(itemId);}finally{db.close();}if(!row)throw new Error('Unknown item');
    const raw=JSON.parse(row.raw_json);
    if(raw.imageUrls?.length){
      m.media_kind='images';m.original_image_count=raw.imageUrls.length;const errors=[];
      for(const [i,original] of raw.imageUrls.slice(0,Math.min(12,Math.max(1,config.image_count||6))).entries()){
        try{
          const uri=new URL(original);if(uri.protocol==='http:'&&imageAllowed(uri.href.replace(/^http:/,'https:')))uri.protocol='https:';
          const source=path.join(temp,'image-source-'+i);if(!fixtureInput)await download(uri.href,source,5*1024*1024,{image:true});
          const filename='frame-'+String(i+1).padStart(2,'0')+'.jpg';const target=path.join(temp,filename);
          await run([config.ffmpeg||'/usr/bin/ffmpeg','-nostdin','-hide_banner','-loglevel','error','-y','-i',fixtureInput||source,'-frames:v','1','-vf','scale=min(1280\\,iw):-2','-q:v','3',target],{timeout:45000});
          const bytes=fs.readFileSync(target);if(bytes.length>3*1024*1024)throw new Error('Archived image exceeds limit');fs.renameSync(target,path.join(base,filename));
          m.frames.push({id:'frame_'+(i+1),kind:'image',file:filename,original_uri:uri.href,at_seconds:null,sha256:createHash('sha256').update(bytes).digest('hex'),mime_type:'image/jpeg'});save();
        }catch(error){errors.push(String(error.message).replace(/https?:\/\/\S+/g,'[URL]'));}
      }
      m.state=errors.length?(m.frames.length?'partial':'failed'):'ready';if(errors.length)m.error=errors.join('; ').slice(0,1000);m.finished_at=new Date().toISOString();save();return m;
    }
    if(!['douyin','bilibili'].includes(row.platform)){m.state='not_required';m.finished_at=started;save();return m;}
    save();const maxBytes=Math.min(350,Math.max(20,config.max_video_mb||180))*1024*1024;let input;
    if(fixtureInput){input=path.resolve(fixtureInput);}
    else{
      if(row.platform==='douyin'&&raw.playbackUrls?.length){
        let last;for(const uri of raw.playbackUrls.slice(0,3)){try{input=path.join(temp,'source.mp4');if(fs.existsSync(input))fs.unlinkSync(input);await download(uri,input,maxBytes);last=null;break;}catch(e){last=e;}}if(last){if(input&&fs.existsSync(input))fs.unlinkSync(input);input=null;}
      }
      if(!input){
      const original=new URL(row.url);if(!['www.bilibili.com','bilibili.com','www.douyin.com'].includes(original.hostname)||original.protocol!=='https:')throw new Error('Unsupported platform URL');
      const argv=[config.ytdlp||'/usr/bin/yt-dlp','--no-playlist','--no-progress','--no-warnings','--socket-timeout','30','--retries','1','--max-filesize',String(maxBytes),'--format','bv*[height<=720]+ba/b[height<=720]/b','--merge-output-format','mp4','--output',path.join(temp,'source.%(ext)s')];
      const profile=config.browser_profiles?.[row.platform];if(profile)argv.push('--cookies-from-browser','chromium:'+profile);
      argv.push('--',row.url);await run(argv,{timeout:240000});
      const files=fs.readdirSync(temp).filter(x=>/^source\.(mp4|mkv|webm|flv)$/.test(x));if(files.length!==1)throw new Error('No single downloadable video; login or extractor may need attention');input=path.join(temp,files[0]);
      }
    }
    const ffmpeg=config.ffmpeg||'/usr/bin/ffmpeg',ffprobe=config.ffprobe||'/usr/bin/ffprobe';
    const info=JSON.parse(await run([ffprobe,'-v','error','-show_format','-show_streams','-of','json',input],{timeout:30000}));
    const video=info.streams?.find(x=>x.codec_type==='video');const audio=info.streams?.find(x=>x.codec_type==='audio');const duration=Number(info.format?.duration);if(!video||!Number.isFinite(duration)||duration<=0)throw new Error('Invalid video metadata');
    const coverage=Math.min(duration,Math.min(1800,Math.max(30,config.max_seconds||480)));m.duration_seconds=duration;m.coverage_seconds=coverage;
    const count=Math.min(12,Math.max(2,config.frame_count||8));
    for(let i=0;i<count;i++){
      // Include opening and near-ending frames: URLs and menus are often there.
      const at=Number((Math.min(coverage-.05,Math.max(0,coverage*(i/(count-1))*(.98)))).toFixed(2));const name='frame-'+String(i+1).padStart(2,'0')+'.jpg',file=path.join(temp,name);
      await run([ffmpeg,'-nostdin','-hide_banner','-loglevel','error','-y','-ss',String(at),'-i',input,'-frames:v','1','-vf','scale=min(1280\\,iw):-2','-q:v','3',file],{timeout:45000});
      const bytes=fs.readFileSync(file);fs.renameSync(file,path.join(base,name));m.frames.push({id:'frame_'+(i+1),file:name,at_seconds:at,sha256:createHash('sha256').update(bytes).digest('hex'),mime_type:'image/jpeg'});save();
    }
    if(audio){
      const wav=path.join(temp,'audio.wav');await run([ffmpeg,'-nostdin','-hide_banner','-loglevel','error','-y','-i',input,'-t',String(coverage),'-vn','-ac','1','-ar','16000',wav],{timeout:180000});
      if(!config.transcriber?.argv?.length)throw new Error('Speech transcriber is not configured');
      const output=path.join(temp,'transcript');const vars={'{audio}':wav,'{output}':output,'{model}':config.transcriber.model||''};
      const argv=config.transcriber.argv.map(x=>Object.entries(vars).reduce((s,[k,v])=>s.replaceAll(k,v),x));await run(argv,{timeout:Math.min(3600,config.transcriber.timeout_seconds||1800)*1000});
      const text=fs.readFileSync(output+'.txt','utf8').trim().slice(0,90000);if(!text)throw new Error('Speech transcript was empty');m.transcript={text,engine:config.transcriber.name||'configured-transcriber',machine_generated:true};
    }else m.notes=['没有音轨，仅提供画面抽样。'];
    m.state='ready';m.finished_at=new Date().toISOString();save();return m;
  }catch(error){m.state=m.frames.length?'partial':'failed';m.error=String(error.message).replace(/https?:\/\/\S+/g,'[URL]').slice(0,1000);m.finished_at=new Date().toISOString();save();return m;}
  finally{const resolved=path.resolve(temp);if(path.dirname(resolved)!==path.resolve(base)||!path.basename(resolved).startsWith('working-'))throw new Error('Unsafe temporary directory');fs.rmSync(resolved,{recursive:true,force:true});fs.closeSync(lock);fs.unlinkSync(path.join(base,'prepare.lock'));}
}
// Add just the missing image or time point; never repeat ASR or delete an old
// answer. The source clip is temporary and removed after a single extraction.
export async function appendMaterial(root,itemId,options={}){
 root=path.resolve(root);const {at_seconds,image_index}=options;
 validateAppendRequest(at_seconds,image_index);
 const cached=readMaterials(root,itemId)?.frames?.find(f=>image_index!==undefined?f.original_index===image_index||f.kind==='image'&&f.id==='frame_'+image_index:typeof f.at_seconds==='number'&&Math.abs(f.at_seconds-at_seconds)<.15);
 if(cached&&artifactFile(root,itemId,cached.id))return {state:'ready',cached:true,item_id:itemId,source_id:cached.id,at_seconds:cached.at_seconds};
 return mediaHeavy(root,itemId,()=>appendMaterialItem(root,itemId,options));
}
function validateAppendRequest(at_seconds,image_index){
 if((at_seconds===undefined)===(image_index===undefined))throw Error('Specify exactly one of at_seconds or image_index');
 if(at_seconds!==undefined&&(!Number.isFinite(at_seconds)||at_seconds<0||at_seconds>1800))throw Error('at_seconds must be 0..1800');
 if(image_index!==undefined&&(!Number.isInteger(image_index)||image_index<1||image_index>20))throw Error('image_index must be 1..20');
}
async function appendMaterialItem(root,itemId,{at_seconds,image_index,config:provided,fixtureInput}={}){
 const base=materialDirectory(root,itemId);fs.mkdirSync(base,{recursive:true,mode:0o700});
 try{return await withFileLock(path.join(base,'prepare.lock'),async()=>{
  const m=readMaterials(root,itemId)||{version:1,item_id:itemId,state:'partial',frames:[]};
  const old=m.frames.find(f=>image_index!==undefined?f.original_index===image_index||f.kind==='image'&&f.id==='frame_'+image_index:typeof f.at_seconds==='number'&&Math.abs(f.at_seconds-at_seconds)<.15);
  if(old&&artifactFile(root,itemId,old.id))return {state:'ready',cached:true,item_id:itemId,source_id:old.id,at_seconds:old.at_seconds};
  if(m.frames.length>=40)throw Error('Per-item retained image budget exhausted (40)');
  const config=provided||JSON.parse(fs.readFileSync(path.join(root,'media-config.json'),'utf8'));
  const db=new DatabaseSync(path.join(root,'collections.sqlite'),{readOnly:true});let row;try{row=db.prepare('SELECT * FROM items WHERE key=?').get(itemId);}finally{db.close();}if(!row)throw Error('Unknown item');const raw=JSON.parse(row.raw_json);
  const temp=fs.mkdtempSync(path.join(base,'working-'));let input;
  try{
   if(fixtureInput)input=path.resolve(fixtureInput);
   else if(image_index!==undefined){
    const uri=raw.imageUrls?.[image_index-1];if(!uri)throw Error('Requested original image does not exist');
    input=path.join(temp,'image-source');const u=new URL(uri);if(u.protocol==='http:'&&imageAllowed(u.href.replace(/^http:/,'https:')))u.protocol='https:';await download(u.href,input,5*1024*1024,{image:true});
   }else{
    // Reuse only a caller-owned cache if present, not arbitrary filesystem paths.
    const cached=path.join(base,'source-cache.mp4');if(fs.existsSync(cached)&&fs.lstatSync(cached).isFile()&&!fs.lstatSync(cached).isSymbolicLink())input=cached;
    const maxBytes=Math.min(350,Math.max(20,config.max_video_mb||180))*1024*1024;
    const fresh=readJson(path.join(base,'fresh-pointers.json'));const freshUrls=fresh.item_id===itemId&&Date.now()-Date.parse(fresh.updated_at)<3600000?(fresh.playbackUrls||[]):[];
    if(!input&&row.platform==='douyin')for(const uri of [...new Set([...freshUrls,...(raw.playbackUrls||[])])].slice(0,3)){try{input=path.join(temp,'source.mp4');await download(uri,input,maxBytes);break;}catch{if(input&&fs.existsSync(input))fs.unlinkSync(input);input=null;}}
    if(!input){
     const u=new URL(row.url);if(u.protocol!=='https:'||!['www.bilibili.com','bilibili.com','www.douyin.com'].includes(u.hostname))throw Error('Unsupported platform video');
     const argv=[config.ytdlp||'/usr/bin/yt-dlp','--no-playlist','--no-progress','--no-warnings','--socket-timeout','20','--retries','0','--max-filesize',String(maxBytes),'-f','b[height<=720]/bv*[height<=720]+ba','--merge-output-format','mp4','-o',path.join(temp,'source.%(ext)s')];
     const profile=config.browser_profiles?.[row.platform];if(profile)argv.push('--cookies-from-browser','chromium:'+profile);argv.push('--',row.url);await run(argv,{timeout:180000});
     const files=fs.readdirSync(temp).filter(x=>/^source\.(mp4|mkv|webm|flv)$/.test(x));if(files.length!==1)throw Error('No downloadable video; login or source refresh needed');input=path.join(temp,files[0]);
    }
   }
   const maxFrame=Math.max(0,...m.frames.map(f=>Number(f.id.match(/^frame_(\d+)$/)?.[1])||0)),id='frame_'+(maxFrame+1),name='frame-'+String(maxFrame+1).padStart(2,'0')+'.jpg',target=path.join(temp,name);
   if(at_seconds!==undefined){const info=JSON.parse(await run([config.ffprobe||'/usr/bin/ffprobe','-v','error','-show_format','-of','json',input],{timeout:15000}));const duration=Number(info.format?.duration);if(!Number.isFinite(duration)||at_seconds>=duration)throw Error('Requested time is outside the video');m.duration_seconds=duration;}
   const argv=[config.ffmpeg||'/usr/bin/ffmpeg','-nostdin','-hide_banner','-loglevel','error','-y'];if(at_seconds!==undefined)argv.push('-ss',String(at_seconds));argv.push('-i',input,'-frames:v','1','-vf','scale=min(1600\\,iw):-2','-q:v','3',target);await run(argv,{timeout:45000});
   const bytes=fs.readFileSync(target);if(bytes.length>3*1024*1024)throw Error('Archived image exceeds limit');fs.renameSync(target,path.join(base,name));
   const frame={id,file:name,at_seconds:at_seconds??null,kind:image_index!==undefined?'image':'video_frame',sha256:createHash('sha256').update(bytes).digest('hex'),mime_type:'image/jpeg',requested_at:new Date().toISOString()};
   if(image_index!==undefined){frame.original_index=image_index;frame.original_uri=raw.imageUrls?.[image_index-1]||null;m.media_kind='images';m.original_image_count=raw.imageUrls?.length||m.original_image_count;}
   m.frames.push(frame);m.updated_at=new Date().toISOString();atomicJson(path.join(base,'manifest.json'),m);
   return {state:'ready',item_id:itemId,source_id:id,at_seconds:frame.at_seconds,sha256:frame.sha256,coverage:'One requested image or frame; no full-video claim'};
  }finally{if(path.dirname(path.resolve(temp))!==path.resolve(base)||!path.basename(temp).startsWith('working-'))throw Error('Unsafe temporary directory');fs.rmSync(temp,{recursive:true,force:true});}
 },{timeout:2000});}catch(error){if(/State probe is busy/.test(error.message))return {state:'busy',item_id:itemId,next_action:'材料准备正在进行，完成后再请求指定帧。'};throw error;}
}
if(process.argv[1]&&path.resolve(process.argv[1])===path.join(here,'prepare.mjs')){
 const args={};for(let i=2;i<process.argv.length;i+=2)args[process.argv[i].replace(/^--/,'')]=process.argv[i+1];
 try{const m=await prepare(args.root||path.join(here,'..'),args.item,{force:args.force==='yes'});console.log(JSON.stringify({item_id:m.item_id,state:m.state,frames:m.frames?.length||0,transcript_characters:m.transcript?.text?.length||0,error:m.error||null}));if(['failed','partial'].includes(m.state))process.exitCode=2;}catch(e){console.error(e.message);process.exitCode=1;}
}
