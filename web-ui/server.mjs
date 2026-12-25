import http from 'node:http';
import {spawn} from 'node:child_process';
import {Bridge} from '../bridge-v1/bridge.mjs';
import {cleanupStale} from '../media-v1/cleanup.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes,createHash,scryptSync,timingSafeEqual} from 'node:crypto';
import {LibraryStore} from './store.mjs';
import {artifactFile} from '../media-v1/materials.mjs';
import {templates} from './templates.mjs';

export const here=path.dirname(fileURLToPath(import.meta.url));
const digest=value=>createHash('sha256').update(value).digest('hex');
const MIME={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'application/javascript; charset=utf-8','.svg':'image/svg+xml','.json':'application/json; charset=utf-8','.png':'image/png','.jpg':'image/jpeg','.webp':'image/webp','.woff2':'font/woff2'};
const allowedImageHost=host=>['hdslb.com','douyinpic.com','byteimg.com','douyincdn.com','coolapk.com','coolapkmarket.com'].some(suffix=>host===suffix||host.endsWith('.'+suffix));

export function createWebServer(root,{trustProxy=false}={}){
  process.umask(0o077);root=path.resolve(root);const store=new LibraryStore(root);
  const authFile=path.join(root,'web-auth.json');let auth;
  if(fs.existsSync(authFile))auth=JSON.parse(fs.readFileSync(authFile,'utf8'));
  else{
    const password=randomBytes(14).toString('base64url');const salt=randomBytes(16).toString('hex');
    auth={salt,password_hash:scryptSync(password,salt,32).toString('hex'),created_at:new Date().toISOString()};
    fs.writeFileSync(authFile,JSON.stringify(auth),{flag:'wx',mode:0o600});
    fs.writeFileSync(path.join(root,'web-access.txt'),'集形 / FORMS · 私人收藏馆\n访问口令：'+password+'\n请勿分享此文件。此口令仅用于网页，不是 SSH 或平台密码。\n',{flag:'wx',mode:0o600});
  }
  const attempts=new Map();const cacheDir=path.join(root,'web-cache','covers');fs.mkdirSync(cacheDir,{recursive:true,mode:0o700});
  const pendingImages=new Map();let activeImages=0;const imageWaiters=[];
  const imageSlot=async()=>{if(activeImages>=4)await new Promise((resolve,reject)=>{if(imageWaiters.length>=30){reject(Object.assign(new Error('图片正在排队'),{status:503}));return;}imageWaiters.push(resolve);});activeImages++;};
  const imageDone=()=>{activeImages--;imageWaiters.shift()?.();};
  async function cachedImage(uri){
    const file=path.join(cacheDir,digest(uri)+'.bin');const metaFile=file+'.json';
    try{const meta=JSON.parse(fs.readFileSync(metaFile));if(Date.now()-meta.saved_at<7*86400000&&fs.existsSync(file))return {file,...meta};}catch{}
    if(pendingImages.has(uri))return pendingImages.get(uri);
    const work=(async()=>{
      await imageSlot();try{
        const url=new URL(uri);if(url.protocol!=='https:'||!allowedImageHost(url.hostname))throw Object.assign(new Error('图片来源暂不支持代理'),{status:415});
        const referer=url.hostname.endsWith('hdslb.com')?'https://www.bilibili.com/':url.hostname.endsWith('coolapk.com')?'https://www.coolapk.com/':'https://www.douyin.com/';
        const response=await fetch(url,{redirect:'error',headers:{Referer:referer,'User-Agent':'CollectionForms/1.0 personal-archive','Accept':'image/avif,image/webp,image/*'},signal:AbortSignal.timeout(14000)});
        const type=(response.headers.get('content-type')||'').split(';')[0];
        if(!response.ok||!['image/jpeg','image/png','image/webp','image/avif','image/gif'].includes(type))throw Object.assign(new Error('原图片暂不可用'),{status:502});
        const parts=[];let bytes=0;for await(const chunk of response.body){bytes+=chunk.length;if(bytes>5*1024*1024){await response.body.cancel().catch(()=>{});throw Object.assign(new Error('图片超过缓存限制'),{status:413});}parts.push(chunk);}
        fs.writeFileSync(file,Buffer.concat(parts));const meta={type,saved_at:Date.now()};fs.writeFileSync(metaFile,JSON.stringify(meta));return {file,...meta};
      }finally{imageDone();}
    })();pendingImages.set(uri,work);try{return await work;}finally{pendingImages.delete(uri);}
  }
  function pruneImages(){
    try{cleanupStale(root);}catch{}
    try{const entries=fs.readdirSync(cacheDir).filter(x=>x.endsWith('.bin')).map(name=>{const file=path.join(cacheDir,name);const stat=fs.statSync(file);return {file,size:stat.size,at:stat.mtimeMs};}).sort((a,b)=>a.at-b.at);let total=entries.reduce((s,x)=>s+x.size,0);for(const entry of entries){if(total<=200*1024*1024)break;fs.unlinkSync(entry.file);try{fs.unlinkSync(entry.file+'.json');}catch{}total-=entry.size;}}catch{}
  }
  const timer=setInterval(()=>{pruneImages();store.db.prepare('DELETE FROM web_sessions WHERE expires_at<=?').run(Date.now());for(const [ip,a] of attempts)if(Date.now()>a.until)attempts.delete(ip);},10*60*1000);timer.unref();
  function send(res,code,value){res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));}
  async function body(req){let size=0;const parts=[];for await(const chunk of req){size+=chunk.length;if(size>128*1024)throw Object.assign(new Error('请求内容过大'),{status:413});parts.push(chunk);}try{return JSON.parse(Buffer.concat(parts).toString()||'{}');}catch{throw Object.assign(new Error('请求格式错误'),{status:400});}}
  function session(req){const match=(req.headers.cookie||'').match(/(?:^|;\s*)forms_session=([a-f0-9]{64})(?:;|$)/);if(!match)return null;const row=store.db.prepare('SELECT token_hash FROM web_sessions WHERE token_hash=? AND expires_at>?').get(digest(match[1]),Date.now());return row?.token_hash||null;}
  function checkOrigin(req){const origin=req.headers.origin;if(origin&&new URL(origin).host!==req.headers.host)throw Object.assign(new Error('请求来源不匹配'),{status:403});}
  function cookie(req,token,maxAge){const secure=!!req.socket.encrypted||(trustProxy&&req.headers['x-forwarded-proto']==='https');return `forms_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure?'; Secure':''}`;}
  const server=http.createServer(async(req,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','strict-origin-when-cross-origin');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try{
      const url=new URL(req.url,'http://localhost');
      if(req.method==='GET'&&url.pathname==='/health'){send(res,200,{status:'ok',service:'collection-forms',version:'2.0.0'});return;}
      if(url.pathname==='/api/session'&&req.method==='GET'){send(res,200,{authenticated:!!session(req),app_name:'集形',version:'2.0.0'});return;}
      if(url.pathname==='/api/login'&&req.method==='POST'){
        checkOrigin(req);const ip=req.socket.remoteAddress||'local';const previous=attempts.get(ip);
        if(previous&&previous.until>Date.now()&&previous.count>=6){send(res,429,{error:'尝试过于频繁，请稍后再试。'});return;}
        const data=await body(req);const password=typeof data?.password==='string'?data.password:'';
        if(password.length>512){send(res,400,{error:'口令格式不正确'});return;}
        const actual=scryptSync(password,auth.salt,32);const expected=Buffer.from(auth.password_hash,'hex');
        if(actual.length!==expected.length||!timingSafeEqual(actual,expected)){const a=previous&&previous.until>Date.now()?previous:{count:0,until:Date.now()+10*60*1000};a.count++;attempts.set(ip,a);send(res,401,{error:'口令不正确，再试一次。'});return;}
        attempts.delete(ip);const token=randomBytes(32).toString('hex');const age=30*86400;store.db.prepare('INSERT INTO web_sessions(token_hash,expires_at) VALUES(?,?)').run(digest(token),Date.now()+age*1000);res.setHeader('Set-Cookie',cookie(req,token,age));send(res,200,{authenticated:true});return;
      }
      if(url.pathname.startsWith('/api/')){
        const current=session(req);if(!current){send(res,401,{error:'请先进入你的收藏馆。'});return;}
        if(!['GET','HEAD'].includes(req.method)){checkOrigin(req);if(req.headers['x-collection-request']!=='1')throw Object.assign(new Error('缺少请求标识'),{status:403});}
        if(req.method==='POST'&&url.pathname==='/api/logout'){store.db.prepare('DELETE FROM web_sessions WHERE token_hash=?').run(current);res.setHeader('Set-Cookie',cookie(req,'',0));send(res,200,{ok:true});return;}
        if(req.method==='POST'&&url.pathname==='/api/analyze'){
          const input=await body(req);const bridge=new Bridge(root);let result;try{result=bridge.requestAnalysis({item_id:input?.id});}finally{bridge.close();}
          if(result.state!=='leased'&&fs.existsSync(path.join(root,'pipeline-config.json'))){const child=spawn('systemctl',['--user','start','--no-block','collection-analysis.service'],{stdio:'ignore',windowsHide:true});child.on('error',()=>{});child.unref();}
          send(res,202,result);return;
        }
        if(req.method==='GET'&&url.pathname==='/api/overview'){send(res,200,store.overview());return;}
        if(req.method==='GET'&&url.pathname==='/api/items'){send(res,200,store.list({q:url.searchParams.get('q')||'',template:url.searchParams.get('template')||'',platform:url.searchParams.get('platform')||'',status:url.searchParams.get('status')||'',answer_status:url.searchParams.get('answer_status')||'',form:url.searchParams.get('form')||'',category:url.searchParams.get('category')||'',view:url.searchParams.get('view')||'',sort:url.searchParams.get('sort')||'newest',limit:Number(url.searchParams.get('limit')||30),offset:Number(url.searchParams.get('offset')||0)}));return;}
        if(req.method==='GET'&&url.pathname==='/api/item'){send(res,200,store.detail(url.searchParams.get('id')));return;}
        if(req.method==='PATCH'&&url.pathname==='/api/item'){send(res,200,store.update(url.searchParams.get('id'),await body(req)));return;}
        if(req.method==='GET'&&url.pathname==='/api/points'){send(res,200,{points:store.points()});return;}
        if(req.method==='GET'&&url.pathname==='/api/templates'){send(res,200,{templates});return;}
        if(req.method==='GET'&&url.pathname==='/api/config'){send(res,200,{map:{tile_url:process.env.MAP_TILE_URL||'https://tile.openstreetmap.org/{z}/{x}/{y}.png',attribution:'© OpenStreetMap contributors',max_zoom:19},public_url:process.env.WEB_PUBLIC_URL||null});return;}
        if(req.method==='GET'&&url.pathname==='/api/artifact'){
          const asset=artifactFile(root,url.searchParams.get('id')||'',url.searchParams.get('source')||'');if(!asset)throw Object.assign(new Error('关键帧不可用'),{status:404});
          if(url.searchParams.has('v')&&url.searchParams.get('v')!==asset.frame.sha256.slice(0,12))throw Object.assign(new Error('图片版本已更新，请刷新'),{status:404});
          res.writeHead(200,{'Content-Type':asset.mime,'Content-Length':asset.bytes.length,'Cache-Control':'private, max-age=86400'});res.end(asset.bytes);return;
        }
        if(req.method==='GET'&&url.pathname==='/api/media'){
          const index=Number(url.searchParams.get('index')||0);if(!Number.isInteger(index)||index<0||index>11)throw Object.assign(new Error('图片不存在'),{status:404});
          const uri=store.media(url.searchParams.get('id'),index);if(!uri)throw Object.assign(new Error('图片不存在'),{status:404});
          const asset=await cachedImage(uri);const stat=fs.statSync(asset.file);res.writeHead(200,{'Content-Type':asset.type,'Content-Length':stat.size,'Cache-Control':'private, max-age=86400'});fs.createReadStream(asset.file).pipe(res);return;
        }
        send(res,404,{error:'接口不存在'});return;
      }
      if(!['GET','HEAD'].includes(req.method)){send(res,405,{error:'不支持此请求'});return;}
      const requested=decodeURIComponent(url.pathname);const relative=requested==='/'?'index.html':requested.replace(/^\/+/, '');const publicDir=path.join(here,'public');const file=path.resolve(publicDir,relative);
      if(!file.startsWith(publicDir+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){send(res,404,{error:'页面不存在'});return;}
      const stat=fs.statSync(file);res.writeHead(200,{'Content-Type':MIME[path.extname(file)]||'application/octet-stream','Content-Length':stat.size,'Cache-Control':path.extname(file)==='.html'?'no-cache':'public, max-age=3600'});if(req.method==='HEAD')res.end();else fs.createReadStream(file).pipe(res);
    }catch(error){if(!res.headersSent)send(res,error.status||500,{error:error.status?error.message:'暂时无法完成，请稍后重试。'});else res.end();}
  });
  server.requestTimeout=30000;server.headersTimeout=15000;server.on('close',()=>{clearInterval(timer);store.close();});return server;
}
if(process.argv[1]&&path.resolve(process.argv[1])===path.join(here,'server.mjs')){
  const args={};for(let i=2;i<process.argv.length;i+=2)args[process.argv[i].replace(/^--/,'')]=process.argv[i+1];
  const root=path.resolve(args.root||path.join(here,'..'));const server=createWebServer(root,{trustProxy:process.env.WEB_TRUST_PROXY==='1'});const port=Number(args.port||process.env.PORT||8787);const host=args.host||process.env.HOST||'0.0.0.0';
  server.listen(port,host,()=>process.stdout.write(JSON.stringify({status:'listening',host,port,credentials_file:path.join(root,'web-access.txt')})+'\n'));
  server.on('error',e=>{process.stderr.write(e.message+'\n');process.exitCode=1;});let shuttingDown=false;const stop=()=>{if(shuttingDown)return;shuttingDown=true;server.close();setTimeout(()=>process.exit(0),5000).unref();};process.on('SIGTERM',stop);process.on('SIGINT',stop);
}
