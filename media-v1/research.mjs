// Bounded, read-only investigation shared by CLI, MCP and any agent runner.
// A discovered URL is a clue; only a successfully retrieved body is evidence.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {lookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {spawn} from 'node:child_process';
import {materialDirectory} from './materials.mjs';
import {appendMaterial} from './prepare.mjs';
import {plainText,privateAddress} from './evidence.mjs';
import {atomicJson,readJson,withFileLock} from './state-file.mjs';
import {browserComments} from './browser-comments.mjs';
import {quoteOptions} from './quotations.mjs';
import {searchPublicPlaces,publicMapUrl,parsePublicPlacePage} from './places-public.mjs';
import {searchPlaces} from './places.mjs';
import {parseSearch,searchWeb} from './search.mjs';
import {classifyPage} from './page-read.mjs';
import {renderPublicPage,searchBaiduPlaces} from './browser-page.mjs';
import {readPublicBody} from './public-transport.mjs';
export {parseSearch} from './search.mjs';

const digest=x=>createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const now=()=>new Date().toISOString();
export const RESEARCH_VERSION='investigate-v2.3-place-reading';
export const SOURCE_BODY_LIMIT_BYTES=4*1024*1024;
const limits={search:4,read:8,comments:3,seek_frame:6,image:8,investigate:2,places:3};
const clipped=(x,n=24000)=>String(x??'').slice(0,n);
function safeError(error){return String(error?.message||error).replace(/https?:\/\/\S+/g,'[source]').slice(0,500);}
function baiduSearchReceipt(uri){try{const u=new URL(uri);return u.protocol==='https:'&&u.hostname==='map.baidu.com'&&!u.username&&!u.password&&(!u.port||u.port==='443')&&/^\/(?:search|poi)\//.test(u.pathname);}catch{return false;}}
function searchEngines(root,query){
 const settings=readJson(path.join(root,'research-config.json')),chosen=Array.isArray(settings.search_engines)?settings.search_engines:['bing-rss','sogou-html'],q=encodeURIComponent(query);
 const catalog={'bing-rss':'https://www.bing.com/search?format=rss&q='+q,'sogou-html':'https://www.sogou.com/web?query='+q,'duckduckgo-html':'https://html.duckduckgo.com/html/?q='+q};
 const ids=[...new Set(chosen)].filter(id=>Object.hasOwn(catalog,id)).slice(0,2);return (ids.length?ids:['bing-rss','sogou-html']).map(id=>[id,catalog[id]]);
}
export function researchVersion(value){return digest((value?.sources||[]).map(s=>({id:s.id,state:s.state,sha256:s.sha256,uri:s.uri})).sort((a,b)=>a.id.localeCompare(b.id)));}
export function readResearch(root,id){
 const v=readJson(path.join(materialDirectory(root,id),'research.json'));
 if(v.item_id!==id)return {version:RESEARCH_VERSION,item_id:id,sources:[],attempts:[],routes:{},usage:{}};
 // Derived citation choices are regenerated on every load, including cached
 // early returns. Old ordinal quote IDs must never survive a format upgrade.
 for(const source of v.sources||[]){if(source.state==='retrieved')source.quote_options=quoteOptions(source.text);else delete source.quote_options;}
 return v;
}
function sourceRecord({uri,text='',state='retrieved',role='third_party_reference',kind='external_page',...extra}){
 const id='research_'+digest(uri+'|'+role+'|'+(extra.evidence_locator||'')).slice(0,16);
 const retained=clipped(text);return {id,kind,uri,state,role,text:retained,sha256:digest(text),retrieved_at:now(),...extra,...(state==='retrieved'?{quote_options:quoteOptions(retained)}:{})};
}
export function documentText(html){
 const main=String(html).match(/<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)>/i)?.[1]||String(html);
 return main.replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]+>/g,' ').replace(/&#(x[0-9a-f]+|\d+);/gi,(_,n)=>{const c=n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):Number(n);return c>0&&c<=0x10ffff?String.fromCodePoint(c):' ';}).replace(/&(?:nbsp|amp|quot|apos|lt|gt);/g,x=>({'&nbsp;':' ','&amp;':'&','&quot;':'"','&apos;':"'",'&lt;':'<','&gt;':'>'}[x])).replace(/\s+/g,' ').trim().slice(0,250000);
}
export function evidenceWindow(text,query='',cap=24000){
 const terms=String(query).toLowerCase().split(/[\s,，、?？]+/).filter(t=>t.length>1);let hit=-1;
 for(const term of terms){const at=text.toLowerCase().indexOf(term);if(at>=0&&(hit<0||at<hit))hit=at;}
 const start=hit>=0?Math.max(0,Math.min(text.length-cap,hit-2500)):0,end=Math.min(text.length,start+cap);
 return {text:text.slice(start,end),coverage:{total_characters:text.length,retained_start:start,retained_end:end,complete:start===0&&end===text.length,query:clipped(query,200),query_found:hit>=0},evidence_locator:'characters '+start+'-'+end};
}
function stateFor(error){if(['busy','restricted','transient_error','not_found'].includes(error?.state))return error.state;const message=String(error?.message||error);if(/HTTP (?:401|403|412|429|451|567)|captcha|验证码|登录|login required|fresh cookies|cookies.*needed|access denied|javascript.only|unreadable platform response/i.test(message))return 'restricted';if(/HTTP 404|not found/i.test(message))return 'not_found';return 'transient_error';}
export function extractLinks(html,base){
 const found=[];
 for(const m of String(html).matchAll(/(?:href\s*=\s*["']([^"']+)["']|\bhttps?:\/\/[^\s<>"'\])]+)/gi)){
  try{let u=new URL((m[1]||m[0]).replace(/&amp;/g,'&'),base);if(u.hostname==='duckduckgo.com'&&u.searchParams.has('uddg'))u=new URL(u.searchParams.get('uddg'));if(['https:','http:'].includes(u.protocol)&&!u.username&&!u.password)found.push(u.href);}catch{}
 }
 return [...new Set(found)].slice(0,40);
}
export function searchProxyDnsAllowed(uri,error,{proxy=process.env.HTTPS_PROXY||process.env.https_proxy}={}){
 try{const u=new URL(uri),p=new URL(proxy);return u.protocol==='https:'&&!u.username&&!u.password&&(!u.port||u.port==='443')&&['www.bing.com','html.duckduckgo.com'].includes(u.hostname)&&['http:','https:'].includes(p.protocol)&&/EAI_AGAIN|ENOTFOUND|DNS timeout/.test(String(error?.code||'')+' '+String(error?.message||error));}catch{return false;}
}
export function mapProxyDnsAllowed(uri,error,{proxy=process.env.HTTPS_PROXY||process.env.https_proxy}={}){
 try{const p=new URL(proxy);return !!publicMapUrl(uri)&&['http:','https:'].includes(p.protocol)&&/EAI_AGAIN|ENOTFOUND|DNS timeout/.test(String(error?.code||'')+' '+String(error?.message||error));}catch{return false;}
}
async function assertPublicUrl(uri,{proxyDns=false,searchTransport=false,mapTransport=false}={}){
 const u=new URL(uri);if(!['https:','http:'].includes(u.protocol)||u.username||u.password||u.port&&!['80','443'].includes(u.port)||/localhost|\.local$|\.internal$/i.test(u.hostname))throw Error('Unsupported external source');
 const h=u.hostname.replace(/^\[|\]$/g,'');let timer,addresses;
 try{addresses=isIP(h)?[{address:h}]:await Promise.race([lookup(h,{all:true}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Source DNS timeout')),6000);timer.unref();})]).finally(()=>clearTimeout(timer));}
 catch(error){if(searchTransport&&searchProxyDnsAllowed(u.href,error)||mapTransport&&mapProxyDnsAllowed(u.href,error))return u;throw error;}
 if(!addresses.length||addresses.some(x=>privateAddress(x.address,{proxyDns:proxyDns&&u.protocol==='https:'})))throw Error('Private source address rejected');return u;
}
async function boundedResponseText(response){
 const chunks=[];let size=0;
 // for-await owns the stream reader. Throwing closes its iterator; calling
 // response.body.cancel() here would instead fail because that reader is locked.
 for await(const part of response.body){size+=part.byteLength;if(size>SOURCE_BODY_LIMIT_BYTES)throw Error('Source body exceeds 4 MiB limit');chunks.push(part);}
 return Buffer.concat(chunks).toString('utf8');
}
function transportTimeout(timeout,deadline){const remaining=Number.isFinite(deadline)?Math.min(timeout,deadline-Date.now()):timeout;if(remaining<1)throw Error('Source read deadline reached');return Math.ceil(remaining);}
async function fetchBody(uri,{headers={},timeout=20000,deadline,proxyDns=false,searchTransport=false,mapTransport=false}={}){
 let current=uri;
 for(let i=0;i<4;i++){
  transportTimeout(timeout,deadline);const u=await assertPublicUrl(current,{proxyDns,searchTransport,mapTransport});
  const response=await fetch(u,{redirect:'manual',signal:AbortSignal.timeout(transportTimeout(timeout,deadline)),headers:{'User-Agent':'Mozilla/5.0','Accept':'text/html,application/json,application/rss+xml,text/plain',...headers}});
  if([301,302,303,307,308].includes(response.status)){const location=response.headers.get('location');await response.body?.cancel();if(!location)throw Error('Missing redirect');current=new URL(location,u).href;continue;}
  if(!response.ok){await response.body?.cancel();throw Error('HTTP '+response.status);}
  if(!/text\/|application\/(?:json|xml|rss\+xml|atom\+xml)/i.test(response.headers.get('content-type')||'')){await response.body?.cancel();throw Error('Source requires a different parser');}
  const html=await boundedResponseText(response);return {html,final_uri:u.href,status:response.status};
 }
 throw Error('Too many redirects');
}
// Node fetch does not inherit HTTP_PROXY on older runtimes. curl is only a
// transport fallback; redirects are still checked hop-by-hop, and no shell runs.
async function curlBody(uri,{headers={},timeout=20000,deadline,route,proxyDns=false,searchTransport=false,mapTransport=false}={}){
 let current=uri;
 for(let i=0;i<4;i++){
  transportTimeout(timeout,deadline);const u=await assertPublicUrl(current,{proxyDns,searchTransport,mapTransport});const remaining=transportTimeout(timeout,deadline);
  const argv=['--silent','--show-error','--max-time',String(remaining/1000),'--max-filesize',String(SOURCE_BODY_LIMIT_BYTES),'--proto','=http,https','--dump-header','-','--max-redirs','0','--user-agent','Mozilla/5.0'];
  const headerLines=Object.entries(headers).map(([k,v])=>{if(/[\r\n]/.test(k+v))throw Error('Invalid source header');return k+': '+v;}).join('\n');if(headerLines)argv.push('--header','@-');
  const proxy=process.env.HTTPS_PROXY||process.env.https_proxy;if(proxy){const p=new URL(proxy);if(!['http:','https:'].includes(p.protocol))throw Error('Unsupported proxy transport');}
  if(route==='direct')argv.push('--proxy','','--noproxy','*');else if(route==='proxy'&&proxy)argv.push('--proxy',proxy,'--noproxy','');
  argv.push('--',u.href);
  const out=await new Promise((resolve,reject)=>{const child=spawn('/usr/bin/curl',argv,{shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});child.stdin.on('error',()=>{});child.stdin.end(headerLines?headerLines+'\n':'');const parts=[];let bytes=0,err='',limitExceeded=false;const timer=setTimeout(()=>child.kill('SIGKILL'),remaining+1000);child.stdout.on('data',b=>{bytes+=b.length;if(bytes>SOURCE_BODY_LIMIT_BYTES+64*1024){limitExceeded=true;child.kill('SIGKILL');}else parts.push(b);});child.stderr.on('data',b=>{err=(err+b).slice(-1000);});child.on('error',reject);child.on('close',code=>{clearTimeout(timer);if(limitExceeded||code===63)return reject(Error('Source body exceeds 4 MiB limit'));code===0?resolve(Buffer.concat(parts).toString('utf8')):reject(Error('Source transport failed '+code+' '+safeError(err)));});});
  // A CONNECT proxy may prepend a second HTTP header block.
  let body=out,head='',status=0;while(/^HTTP\/\S+ \d{3}/.test(body)){const at=body.search(/\r?\n\r?\n/);if(at<0)break;head=body.slice(0,at);status=Number(head.match(/^HTTP\/\S+ (\d+)/)[1]);body=body.slice(at+(body.slice(at).startsWith('\r\n')?4:2));if(status!==200||!/^HTTP\/\S+ \d{3}/.test(body))break;}
  if([301,302,303,307,308].includes(status)){const location=head.match(/^location:\s*(.+)$/im)?.[1]?.trim();if(!location)throw Error('Missing redirect');current=new URL(location,u).href;continue;}
  if(status<200||status>=300)throw Error('HTTP '+status);
  if(!/content-type:\s*(?:text\/|application\/(?:json|xml|rss\+xml|atom\+xml))/i.test(head))throw Error('Source requires a different parser');
  if(Buffer.byteLength(body,'utf8')>SOURCE_BODY_LIMIT_BYTES)throw Error('Source body exceeds 4 MiB limit');return {html:body,final_uri:u.href,status};
 }
 throw Error('Too many redirects');
}
export async function readBody(uri,options={}){
 if(options.publicRead&&fs.existsSync('/usr/bin/curl'))return readPublicBody(uri,options,{read:curlBody});
 transportTimeout(options.timeout||20000,options.deadline);try{return await fetchBody(uri,options);}catch(error){if(!/fetch failed|timeout|abort|network|ECONN|ENET|EAI/i.test(error.message)||!fs.existsSync('/usr/bin/curl'))throw error;transportTimeout(options.timeout||20000,options.deadline);return curlBody(uri,options);}
}
function cookieHeaders(root,platform){
 const state=readJson(path.join(root,'research-cookies-'+platform+'.json'));const domain=platform==='bilibili'?'bilibili.com':'douyin.com';
 const cookies=(state.cookies||[]).filter(c=>typeof c.name==='string'&&typeof c.value==='string'&&!/[\r\n;]/.test(c.name+c.value)&&(c.domain===domain||c.domain==='.'+domain||c.domain==='www.'+domain)&&(c.expires<0||c.expires>Date.now()/1000));
 return cookies.length?{Cookie:cookies.map(c=>c.name+'='+c.value).join('; ')}:{};
}
function rowFor(root,id,fixture){if(fixture)return fixture;const db=new DatabaseSync(path.join(root,'collections.sqlite'),{readOnly:true});try{const r=db.prepare('SELECT * FROM items WHERE key=?').get(id);if(!r)throw Error('Unknown item');return {...r,raw:JSON.parse(r.raw_json)};}finally{db.close();}}
function addSource(state,source){const old=state.sources.find(s=>s.id===source.id);if(old?.state==='retrieved'&&source.state!=='retrieved')return false;if(old&&old.sha256===source.sha256&&old.state===source.state)return false;if(old)Object.assign(old,source);else state.sources.push(source);return true;}
function relevance(text,query){const terms=String(query||'').toLowerCase().split(/[\s,，、?？]+/).filter(x=>x.length>1);return terms.reduce((n,t)=>n+(String(text).toLowerCase().includes(t)?3:0),0);}
export function rankComments(rows,{query='',authorId='',limit=12}={}){
 const seen=new Set();return rows.filter(r=>r.id&&r.text&&!seen.has(String(r.id))&&seen.add(String(r.id))).map((r,i)=>{const author=!!r.is_author||!!authorId&&String(r.author_id)===String(authorId);return {...r,is_author:author,_rank:(author?50:0)+relevance(r.text,query)-i/1000};}).sort((a,b)=>b._rank-a._rank).slice(0,Math.min(12,Math.max(1,limit)));
}
async function platformJson(root,platform,endpoint,params,{request,platformGet}={}){
 if(platformGet)return platformGet(platform,endpoint,params);
 if(platform==='coolapk'){const require=createRequire(import.meta.url);const adapter=require(path.join(path.resolve(root),'coolapk-public.cjs'));return adapter.get(endpoint,params);}
 const host=platform==='bilibili'?'https://api.bilibili.com':'https://www.douyin.com';const u=new URL(endpoint,host);for(const [k,v] of Object.entries(params))u.searchParams.set(k,v);
 const {html}=await request(u.href,{headers:{Referer:platform==='bilibili'?'https://www.bilibili.com/':'https://www.douyin.com/',...cookieHeaders(root,platform)}});let value;try{value=JSON.parse(html);}catch{throw Error('Unreadable platform response; login or signed endpoint required');}
 if(platform==='bilibili'&&value.code!==0)throw Error(([-101,-352,-412].includes(value.code)?'Access denied ':'')+'Platform code '+value.code+(value.code===-101?' LOGIN REQUIRED':''));if(platform==='douyin'&&value.status_code!==0)throw Error('Access denied platform code '+value.status_code+' '+String(value.status_msg||value.status_message||''));return value;
}
async function httpPlatformComments(root,row,args,request,platformGet){
 const max=Math.min(12,Math.max(1,Number(args.limit)||12)),collected=[],records=[],p=row.platform,raw=row.raw;let cursor='';
 if(p==='bilibili'){
  let oid=raw.id||row.key.split(':').at(-1),author=raw.upper?.mid;const view=await platformJson(root,p,'/x/web-interface/view',{bvid:new URL(row.url).pathname.split('/').filter(Boolean).at(-1)},{request,platformGet});oid=view.data?.aid||oid;author=view.data?.owner?.mid||author;
  const response=await platformJson(root,p,'/x/v2/reply',{type:1,oid,pn:1,ps:20,sort:2},{request,platformGet});const data=response.data||{};const parents=[...(data.top_replies||[]),...(data.replies||[])];
  for(const r of parents){collected.push({id:r.rpid,text:r.content?.message,author_id:r.member?.mid,uri:row.url+'#reply'+r.rpid});for(const c of r.replies||[])collected.push({id:c.rpid,text:c.content?.message,author_id:c.member?.mid,uri:row.url+'#reply'+c.rpid,parent_id:r.rpid});}
  // Expand the one branch most relevant to the missing question, not every comment.
  const relevant=rankComments(parents.map(r=>({id:r.rpid,text:r.content?.message,author_id:r.member?.mid,count:r.rcount})),{query:args.query,authorId:author,limit:1})[0];
  if(relevant?.count>0&&args.query){try{const branch=await platformJson(root,p,'/x/v2/reply/reply',{type:1,oid,root:relevant.id,pn:1,ps:10},{request,platformGet});for(const c of branch.data?.replies||[])collected.push({id:c.rpid,text:c.content?.message,author_id:c.member?.mid,uri:row.url+'#reply'+c.rpid,parent_id:relevant.id});records.push({route:'relevant_reply_branch',parent_id:relevant.id,state:'retrieved'});}catch(error){records.push({route:'relevant_reply_branch',state:stateFor(error),error:safeError(error)});}}
  return {comments:rankComments(collected,{query:args.query,authorId:author,limit:max}),coverage:{top_level_page:1,top_level_seen:parents.length,reply_branches:records,retained_limit:max,complete:false}};
 }
 if(p==='coolapk'){
  const id=raw.id||row.key.split(':').at(-1),rows=[];let pages=1;
  for(const [endpoint,params,role] of [['/v6/feed/replyList',{id,listType:'lastupdate_desc',page:1,firstItem:'',lastItem:'',discussMode:1,feedType:'feed',fromFeedAuthor:1},'author_reply'],['/v6/feed/hotReplyList',{id,page:1,firstItem:'',lastItem:'',discussMode:1},'public_comment']]){
   try{const response=await platformJson(root,p,endpoint,params,{request,platformGet});for(const r of Array.isArray(response.data)?response.data:[]){rows.push({id:r.id,text:plainText(r.message||''),author_id:r.uid,is_author:role==='author_reply',role,uri:row.url+'?replyid='+r.id,count:r.rcount||r.replynum||0});for(const c of r.replyRows||r.replies||[])rows.push({id:c.id,text:plainText(c.message||''),author_id:c.uid,role:'public_comment',uri:row.url+'?replyid='+c.id,parent_id:r.id});}records.push({route:endpoint,state:'retrieved'});}catch(error){records.push({route:endpoint,state:stateFor(error),error:safeError(error)});}
  }
  // The maintained client API exposes replies via feedType=feed_reply. Only
  // expand the strongest relevant branch, not the whole discussion tree.
  const candidate=rankComments(rows,{query:args.query,authorId:raw.uid,limit:1})[0];
  if(args.query&&candidate?.count>0){
   try{const response=await platformJson(root,p,'/v6/feed/replyList',{id:candidate.id,listType:'',page:1,firstItem:'',lastItem:'',discussMode:0,feedType:'feed_reply',blockStatus:0,fromFeedAuthor:0},{request,platformGet});for(const c of Array.isArray(response.data)?response.data:[])rows.push({id:c.id,text:plainText(c.message||''),author_id:c.uid,is_author:String(c.uid)===String(raw.uid),role:'public_comment',uri:row.url+'?replyid='+c.id,parent_id:candidate.id});records.push({route:'relevant_reply_branch',parent_id:candidate.id,state:'retrieved'});}catch(error){records.push({route:'relevant_reply_branch',state:stateFor(error),error:safeError(error)});}
  }else if(args.query&&rows.length&&rows.every(r=>!relevance(r.text,args.query))){
   try{const response=await platformJson(root,p,'/v6/feed/replyList',{id,listType:'lastupdate_desc',page:2,firstItem:'',lastItem:'',discussMode:1,feedType:'feed',blockStatus:0,fromFeedAuthor:0},{request,platformGet});for(const c of Array.isArray(response.data)?response.data:[])rows.push({id:c.id,text:plainText(c.message||''),author_id:c.uid,role:'public_comment',uri:row.url+'?replyid='+c.id});pages=2;records.push({route:'targeted_next_page',page:2,state:'retrieved'});}catch(error){records.push({route:'targeted_next_page',state:stateFor(error),error:safeError(error)});}
  }
  if(!rows.length&&records.some(x=>x.state!=='retrieved'))throw Error(records.map(x=>x.error).filter(Boolean).join('; '));
  return {comments:rankComments(rows,{query:args.query,authorId:raw.uid,limit:max}),coverage:{pages,endpoint_routes:records,complete:false,retained_limit:max}};
 }
 if(p==='douyin'){
  const response=await platformJson(root,p,'/aweme/v1/web/comment/list/',{device_platform:'webapp',aid:6383,aweme_id:raw.id||row.key.split(':').at(-1),cursor:0,count:20,item_type:0},{request,platformGet});
  if(!Array.isArray(response.comments))throw Error('Unreadable platform response; signed endpoint or login required');cursor=response.cursor;
  for(const c of response.comments)collected.push({id:c.cid,text:c.text,author_id:c.user?.uid,uri:row.url+'?comment_id='+c.cid,count:c.reply_comment_total||0});
  const candidate=rankComments(collected,{query:args.query,authorId:raw.authorId,limit:1})[0];
  if(args.query&&candidate?.count>0){
   try{const branch=await platformJson(root,p,'/aweme/v1/web/comment/list/reply/',{device_platform:'webapp',aid:6383,item_id:raw.id||row.key.split(':').at(-1),comment_id:candidate.id,cursor:0,count:10,item_type:0},{request,platformGet});if(!Array.isArray(branch.comments))throw Error('Unreadable platform response; login required for comment replies');for(const c of branch.comments)collected.push({id:c.cid,text:c.text,author_id:c.user?.uid,is_author:raw.authorId&&String(c.user?.uid)===String(raw.authorId),uri:row.url+'?comment_id='+c.cid,parent_id:candidate.id});records.push({route:'relevant_reply_branch',parent_id:candidate.id,state:'retrieved'});}catch(error){records.push({route:'relevant_reply_branch',parent_id:candidate.id,state:stateFor(error),error:safeError(error)});}
  }
  return {comments:rankComments(collected,{query:args.query,authorId:raw.authorId,limit:max}),coverage:{cursor:0,next_cursor:cursor,has_more:!!response.has_more,complete:!response.has_more&&records.every(r=>r.state==='retrieved'),reply_branches:records.length?records:'not_requested',retained_limit:max}};
 }
 throw Error('Unsupported comments platform');
}
async function platformComments(root,row,args,request,platformGet,options={}){
 let http,error;try{http=await httpPlatformComments(root,row,args,request,platformGet);}catch(e){error=e;}
 const restrictedBranch=http?.coverage?.reply_branches?.some?.(r=>r.state==='restricted');
 const needsBrowser=row.platform==='douyin'&&(stateFor(error)==='restricted'||restrictedBranch)&&!(platformGet&&!options.browserComments);
 if(!needsBrowser){if(error)throw error;return {...http,retrieval_method:'platform_public_api'};}
 const fallback=await (options.browserComments||browserComments)(root,{item_id:row.key,url:row.url,query:args.query,author_id:row.raw.authorId,limit:Math.min(12,Math.max(1,Number(args.limit)||12)),timeout_ms:60000});
 if(fallback.state==='retrieved'){
  const rows=rankComments([...(fallback.comments||[]),...(http?.comments||[])],{query:args.query,authorId:row.raw.authorId,limit:Math.min(12,Math.max(1,Number(args.limit)||12))});
  return {comments:rows,state:'retrieved',retrieval_method:'browser_platform_response',coverage:{...fallback.coverage,http_attempt:{state:error?stateFor(error):'partial',error:error?safeError(error):undefined,coverage:http?.coverage},browser_fallback:'used'},next_action:fallback.next_action};
 }
 if(http?.comments?.length)return {...http,retrieval_method:'platform_public_api',coverage:{...http.coverage,browser_fallback:{state:fallback.state,error:fallback.error,next_action:fallback.next_action,coverage:fallback.coverage}}};
 throw Object.assign(Error(fallback.error||fallback.next_action||'Browser comment path restricted'),{state:fallback.state,coverage:fallback.coverage,next_action:fallback.next_action});
}
async function platformDetail(root,row,request,platformGet,query=''){
 if(row.platform==='bilibili'){
  const bvid=new URL(row.url).pathname.split('/').filter(Boolean).at(-1);const response=await platformJson(root,row.platform,'/x/web-interface/view',{bvid},{request,platformGet});const d=response.data;if(!d||d.bvid!==bvid)throw Error('Platform identity mismatch');
  return sourceRecord({kind:'original',role:'original_author',uri:row.url+'#research-description',retrieval_uri:'https://api.bilibili.com/x/web-interface/view?bvid='+bvid,text:[d.title,d.desc,'作者：'+(d.owner?.name||''),...(d.pages||[]).map(p=>'分P '+p.page+'：'+p.part)].filter(Boolean).join('\n'),coverage:{description:'full_returned',video:'not_read'}});
 }
 if(row.platform==='coolapk'){
  const id=row.raw.id||row.key.split(':').at(-1);const response=await platformJson(root,'coolapk','/v6/feed/detail',{id},{request,platformGet});const d=response.data;if(!d||String(d.id)!==String(id)||!d.message)throw Error('Detail missing or identity mismatch');const full=documentText(d.message),window=evidenceWindow(full,query),summary=Number(d.issummary)===1||/查看更多\s*$/.test(full);
  return sourceRecord({kind:'original',role:'original_author',uri:row.url+'#research-fulltext',retrieval_uri:'https://api.coolapk.com/v6/feed/detail?id='+id,text:window.text,evidence_locator:window.evidence_locator,coverage:{...window.coverage,text:summary?'summary_only':'source_text_returned',text_truncated:!window.coverage.complete,image_count:Array.isArray(d.picArr)?d.picArr.length:0,images:'pointers_only'},image_urls:(d.picArr||[]).filter(x=>typeof x==='string').slice(0,20),links:extractLinks(d.message,row.url),summary_only:summary});
 }
 if(row.platform==='douyin'){
  const {html}=await request(row.url);const text=plainText(html);if(text.length<80||/验证码|captcha|verifycenter|登录后.*查看/i.test(text)&&text.length<400)throw Error('Javascript-only or login required for full Douyin page');
  return sourceRecord({kind:'original',role:'original_author',uri:row.url+'#research-page',text,coverage:{page:'public_text_only',video:'not_read',complete:false},links:extractLinks(html,row.url)});
 }
 throw Error('Unsupported platform');
}

export async function research(root,args={},deps={}){
 root=path.resolve(root);const {item_id,action='investigate'}=args;if(typeof item_id!=='string'||!item_id||item_id.length>300)throw Error('item_id is required');if(!Object.hasOwn(limits,action))throw Error('Unknown research action');
 const row=rowFor(root,item_id,deps.fixtureItem),base=materialDirectory(root,item_id);fs.mkdirSync(base,{recursive:true,mode:0o700});
 return withFileLock(path.join(base,'research.lock'),async()=>{
  const state=readResearch(root,item_id),before=researchVersion(state),beforeEvidence=new Map(state.sources.filter(s=>s.state==='retrieved').map(s=>[s.id,s.sha256])),day=new Date().toISOString().slice(0,10);if(state.version!==RESEARCH_VERSION){state.version=RESEARCH_VERSION;state.routes={};state.usage={day};}if(state.usage.day!==day)state.usage={day};
  const routeKey=digest([action,args.query||'',args.city||'',args.url||'',args.at_seconds??'',args.image_index??'']);const route=state.routes[routeKey]||{no_new_evidence:0,attempts:0};
  const save=()=>{state.updated_at=now();state.material_version=researchVersion(state);state.attempts=state.attempts.slice(-40);atomicJson(path.join(base,'research.json'),state);};
  if(row.platform==='douyin'&&action==='comments'&&state.browser_busy_until>Date.now())return {state:'busy',sources:[],retry_after:new Date(state.browser_busy_until).toISOString(),checkpoint:{no_new_evidence:route.no_new_evidence},next_action:'平台profile仍在短暂占用冷却期；稍后重试或先补查其他来源。'};
  if(route.no_new_evidence>=2&&!args.refresh)return {state:'waiting_material',sources:state.sources,checkpoint:state.material_version,next_action:'这条路线连续两次没有新证据，已停止。需要新线索、恢复登录或显式 refresh 后重查。',stop_reason:'no_new_evidence',material_version:before};
  if((state.usage[action]||0)>=limits[action]&&!deps.noBudget)return {state:'budget_exhausted',sources:state.sources,material_version:before,next_action:'本条收藏当日此项补查预算已用完；保留现有答案，等待新材料或下一日有理由的补查。'};
  state.usage[action]=(state.usage[action]||0)+1;const attempt={action,query:clipped(args.query,300),uri:args.url||null,started_at:now(),route_id:routeKey.slice(0,16)};let result={};
  const request=deps.request||((url,opts={})=>readBody(url,{...opts,proxyDns:true,mapTransport:opts.mapTransport??!!publicMapUrl(url)}));
  try{
   if(action==='read'){
    if(typeof args.url!=='string')throw Error('url required');let response=await request(args.url,{publicRead:true}),text;
    let pageState=classifyPage({html:response.html,status:response.status});
    const initialProfile=publicMapUrl(response.final_uri||args.url)?parsePublicPlacePage(response.html,response.final_uri||args.url,{query:args.query||''}):null;
    if(initialProfile&&!initialProfile.restricted&&['javascript_required','no_readable_body'].includes(pageState.reason))pageState={state:'readable',reason:'public_merchant_fields_read'};
    if(pageState.reason==='javascript_required'&&publicMapUrl(response.final_uri||args.url)){
     const rendered=await (deps.renderPublicPage||renderPublicPage)(root,{url:response.final_uri||args.url,timeout_ms:25000,proxy:process.env.HTTPS_PROXY||process.env.https_proxy});
     if(['busy','deferred'].includes(rendered.state)){result={state:rendered.state,sources:[],coverage:rendered.coverage,next_action:'公开页面浏览器正在使用或资源不足；稍后继续该来源。'};}
     else if(rendered.state==='retrieved'){response={...rendered,status:200};pageState=classifyPage({html:response.html,text:response.text,status:200});}
    }
    if(!result.state){
    if(pageState.state!=='readable')throw Object.assign(Error('Page is not readable: '+pageState.reason),{state:'restricted',coverage:{reason:pageState.reason,http_status:response.status||null}});
    try{const value=JSON.parse(response.html);text=JSON.stringify(value,null,2).slice(0,250000);}catch{text=documentText(response.html);}
    const uri=response.final_uri||args.url,profile=publicMapUrl(uri)?parsePublicPlacePage(response.html,uri,{query:args.query||''}):null;
    if(profile&&!profile.restricted)text=profile.evidence+'\n\n页面其他可读文字：\n'+text;
    const window=evidenceWindow(text,args.query);const source=sourceRecord({uri,text:window.text,role:'third_party_reference',evidence_locator:window.evidence_locator,links:extractLinks(response.html,args.url),retrieval_method:response.coverage?.actual_rendered_dom?'public_page_browser_dom':'HTTP_GET_bounded_read',coverage:{parser:profile&&!profile.restricted?profile.extracted_from:'html_or_json',...window.coverage,...(response.transport?{transport:response.transport}:{}),...(response.coverage?{rendered_page:response.coverage}:{})}});addSource(state,source);result={state:'retrieved',sources:[source],links:source.links};
    }
   }else if(action==='search'){
    const query=String(args.query||'').trim().slice(0,200);if(!query)throw Error('query required');const found=await searchWeb(query,{request:(url,opts)=>request(url,{...opts,publicRead:true}),limit:12},{engines:searchEngines(root,query)});
    const sources=found.results.map(r=>sourceRecord({uri:r.uri,text:r.title+'\n'+r.snippet,state:'discovered',role:'third_party_reference',coverage:{search_engine:r.engine,query,relevance:r.relevance,search_snippet_only:true}}));sources.forEach(s=>addSource(state,s));result={...found,sources};attempt.search_attempts=found.attempts;attempt.search_quality=found.quality;
   }else if(action==='places'){
    const settings=readJson(path.join(root,'maps-config.json'));
    const mapDeadline=Date.now()+110000;
    const mapRequest=(url,options={})=>{const deadline=Math.min(mapDeadline,options.deadline||Infinity,Date.now()+(options.timeout||20000));if(deadline-Date.now()<1000)throw Error('Public map lookup time budget reached');return request(url,{...options,deadline,publicRead:true,mapTransport:!options.searchTransport,timeout:Math.max(500,Math.min(20000,deadline-Date.now()))});};
    // Public map pages are the default. An API is optional and must be explicitly configured.
    if(settings.provider==='amap_api')result=await (deps.searchPlaces||searchPlaces)(root,{item_id,query:args.query,city:args.city,limit:args.limit});
    else {
    let map;
    if(!deps.searchPublicPlaces||deps.searchBaiduPlaces){
     map=await (deps.searchBaiduPlaces||searchBaiduPlaces)(root,{query:String(args.query||''),city:String(args.city||''),limit:Math.min(3,Number(args.limit)||3),timeout_ms:Math.min(25000,Math.max(1,mapDeadline-Date.now()))});
     attempt.map_browser={state:map.state,coverage:map.coverage};
     if(map.state==='retrieved'&&map.candidates?.length){
      const sources=[],candidates=[];
      for(const [index,row] of map.candidates.entries()){
       const uri=row.map_url||map.final_uri;if(!baiduSearchReceipt(uri))continue;
       const text=row.text||row.name+'\n'+row.address;
       const source=sourceRecord({uri,text,role:'third_party_reference',kind:'external_page',evidence_locator:'visible_map_result_'+(index+1),retrieval_method:'baidu_public_map_browser_search',coverage:{provider:'baidu',actual_page_read:true,actual_rendered_dom:true,query:args.query,city:args.city,candidate_only:true,identity_confirmed:false,browser:map.coverage}});
       sources.push(source);candidates.push({...row,source_id:source.id,state:'retrieved',identity_status:'identity_unresolved'});
      }
      if(sources.length)result={provider:'baidu_public_maps',state:'retrieved',identity_status:'identity_unresolved',candidates,sources,coverage:map.coverage,next_action:'地图页面已实际读到名称和地址；与收藏的门头、品牌、道路和分店核对后再确认对象。地图候选不会自动等于原收藏商户。'};
     }
    }
    if(!result.state)result=await (deps.searchPublicPlaces||searchPublicPlaces)(root,{item_id,query:args.query,city:args.city,limit:args.limit},{read:mapRequest,render:async(url,options={})=>{
     const available=Math.min(25000,mapDeadline-Date.now(),(options.deadline||Infinity)-Date.now());if(available<1000)return {state:'deferred',coverage:{reason:'map_deadline_reached'}};
     return (deps.renderPublicPage||renderPublicPage)(root,{url,timeout_ms:Math.floor(available),proxy:process.env.HTTPS_PROXY||process.env.https_proxy});
    },search:async (query,transportOptions={})=>{
     const found=await searchWeb(query,{request:(url,options={})=>mapRequest(url,{...transportOptions,...options}),requirePlaces:publicMapUrl,limit:12},{engines:searchEngines(root,query)});
     attempt.search_attempts=[...(attempt.search_attempts||[]),...found.attempts];attempt.search_quality=found.quality;return found;
    }});
    if(!result.sources?.some(source=>source.state==='retrieved')&&map?.state==='busy')result={...result,state:'busy',reason:'public_map_browser_busy',retry_at:new Date(Date.now()+30000).toISOString()};
    }
    for(const source of result.sources||[]){if(source.state==='retrieved')source.quote_options=quoteOptions(source.text);addSource(state,source);}
   }else if(action==='comments'){
    const comments=await platformComments(root,row,args,request,deps.platformGet,deps);const sources=comments.comments.map(c=>sourceRecord({kind:'original',uri:c.uri,text:clipped(c.text,600),role:c.is_author||c.role==='author_reply'?'author_reply':'public_comment',retrieval_method:comments.retrieval_method,coverage:{comment_id:String(c.id),parent_id:c.parent_id?String(c.parent_id):null,...comments.coverage}}));sources.forEach(s=>addSource(state,s));result={state:comments.state||'retrieved',sources,coverage:comments.coverage,next_action:comments.next_action,warning:'评论是原作者补充或用户线索，不自动代表独立核实。'};
   }else if(action==='seek_frame'||action==='image'){
    const material=await (deps.appendMaterial||appendMaterial)(root,item_id,{at_seconds:action==='seek_frame'?args.at_seconds:undefined,image_index:action==='image'?args.image_index:undefined});result={...material,next_action:material.source_id?'调用 collection_material 读取 '+material.source_id+' 的实际图像。':material.next_action};
    if(material.state==='failed'||material.state==='restricted')throw Error(material.error||'Material append failed');
    // Material changes count even though the image is retained in manifest.json.
    attempt.material_source_id=material.cached?undefined:material.source_id;
   }else{
    const sources=[],routes=[];let detail;
    // Always retain original links even if a detail endpoint is restricted.
    const keepLinks=links=>{for(const uri of [...new Set(links)].slice(0,12)){const clue=sourceRecord({uri,state:'discovered',role:'third_party_reference',text:'原内容包含的链接；正文尚未读取。',coverage:{discovery:'original_link'}});addSource(state,clue);sources.push(clue);}};
    keepLinks([...(row.raw.links||[]),...extractLinks(row.raw.intro||row.raw.description||'',row.url)]);
    try{detail=await platformDetail(root,row,request,deps.platformGet,args.query);sources.push(detail);addSource(state,detail);keepLinks(detail.links||[]);routes.push({route:'platform_detail',state:'retrieved',coverage:detail.coverage});}
    catch(error){const failure=sourceRecord({uri:row.url+'#research-detail-attempt',state:stateFor(error),role:'original_author',kind:'original',restriction_or_error:safeError(error),coverage:{route:'platform_detail'}});addSource(state,failure);sources.push(failure);routes.push({route:'platform_detail',state:failure.state,error:failure.restriction_or_error});}
    // A blocked article endpoint does not imply the author's replies are blocked.
    // This is one limited comments request, independently recorded and budgeted.
    if((state.usage.comments||0)<limits.comments){
     state.usage.comments=(state.usage.comments||0)+1;
     try{const c=await platformComments(root,row,args,request,deps.platformGet,deps);for(const comment of c.comments){const s=sourceRecord({kind:'original',uri:comment.uri,text:clipped(comment.text,600),role:comment.is_author||comment.role==='author_reply'?'author_reply':'public_comment',retrieval_method:c.retrieval_method,coverage:{comment_id:String(comment.id),parent_id:comment.parent_id?String(comment.parent_id):null,...c.coverage}});addSource(state,s);sources.push(s);}routes.push({route:'comments',state:c.state||'retrieved',coverage:c.coverage});}
     catch(error){const failure=sourceRecord({uri:row.url+'#research-comments-attempt',state:stateFor(error),role:'public_comment',kind:'original',restriction_or_error:safeError(error),coverage:{route:'comments',...error.coverage}});if(failure.state==='busy')state.usage.comments=Math.max(0,(state.usage.comments||0)-1);addSource(state,failure);sources.push(failure);routes.push({route:'comments',state:failure.state,error:failure.restriction_or_error});}
    }
    attempt.route_outcomes=routes;const successful=sources.some(s=>s.state==='retrieved');
    result={state:successful?'retrieved':routes.some(r=>r.state==='busy')?'busy':routes.some(r=>r.state==='restricted')?'restricted':'transient_error',sources,coverage:{routes},next_action:detail?.summary_only?'原文仍为摘要；已独立尝试作者与热门评论。可读取后续原图或搜索原作者发布入口。':'按关键缺口读取已发现链接、指定片段或带 query 查相关回复。读取失败不代表对象不存在。'};
   }
   attempt.state=result.state||'retrieved';if(action==='places'){attempt.reason=result.reason;attempt.coverage=result.coverage;attempt.map_attempts=result.attempts?.slice(0,3);}
  }catch(error){
   const failureState=stateFor(error);attempt.state=failureState;attempt.error=safeError(error);const uri=args.url||row.url;
   if(uri){const s=sourceRecord({uri,state:failureState,role:action==='read'?'third_party_reference':action==='comments'?'public_comment':'original_author',kind:action==='read'?'external_page':'original',text:'',restriction_or_error:attempt.error,coverage:{action,query:clipped(args.query,300),...error.coverage}});addSource(state,s);result={state:failureState,sources:[s],error:attempt.error};}else result={state:failureState,error:attempt.error,sources:[]};
   result.next_action=error.next_action||(failureState==='restricted'?'当前读取路径受限，保留已有内容；需登录验证、新材料或其他有依据的来源，不能当成对象不存在。':'保留已有证据，按错误类型恢复后重查或选择另一条有依据的路径。');
  }
  const after=researchVersion(state),newEvidence=state.sources.some(s=>s.state==='retrieved'&&beforeEvidence.get(s.id)!==s.sha256)||!!attempt.material_source_id;
  if(['busy','deferred','not_configured'].includes(attempt.state)){state.usage[action]=Math.max(0,(state.usage[action]||0)-1);if(attempt.state==='busy'&&['comments','investigate'].includes(action))state.browser_busy_until=Date.now()+30000;}else route.no_new_evidence=newEvidence?0:route.no_new_evidence+1;route.attempts++;route.last_state=attempt.state;route.last_attempt=now();state.routes[routeKey]=route;attempt.new_evidence=!!newEvidence;attempt.finished_at=now();state.attempts.push(attempt);save();
  return {...result,attempt,material_version:state.material_version,checkpoint:{sources:state.sources.length,read_sources:state.sources.filter(s=>s.state==='retrieved').length,attempts:state.attempts.length,no_new_evidence:route.no_new_evidence},budget_remaining:Math.max(0,limits[action]-state.usage[action])};
 },{timeout:2000});
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args={};for(let i=2;i<process.argv.length;i+=2)args[process.argv[i].replace(/^--/,'')]=process.argv[i+1];
 research(args.root||path.join(path.dirname(fileURLToPath(import.meta.url)),'..'),{item_id:args.item,action:args.action||'investigate',query:args.query,city:args.city,url:args.url,at_seconds:args.seconds===undefined?undefined:Number(args.seconds),image_index:args.image===undefined?undefined:Number(args.image),refresh:args.refresh==='yes'}).then(value=>console.log(JSON.stringify(value))).catch(error=>{console.error(safeError(error));process.exitCode=1;});
}
