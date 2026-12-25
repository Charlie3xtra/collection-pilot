import {lookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {createHash} from 'node:crypto';
import {resolveQuotation} from './quotations.mjs';
export function plainText(html){
 const main=html.match(/<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)>/i)?.[1]||html;
 return main.replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]+>/g,' ').replace(/&#(x[0-9a-f]+|\d+);/gi,(_,n)=>{const c=n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):Number(n);return c>0&&c<=0x10ffff?String.fromCodePoint(c):' ';}).replace(/&(?:nbsp|amp|quot|apos|lt|gt);/g,x=>({'&nbsp;':' ','&amp;':'&','&quot;':'"','&apos;':"'",'&lt;':'<','&gt;':'>'}[x])).replace(/\s+/g,' ').trim().slice(0,24000);
}
export function privateAddress(ip,{proxyDns=false}={}){
 if(ip.includes(':'))return /^::|^f[cd]|^fe[89ab]/i.test(ip)||/^::ffff:/i.test(ip);
 const n=ip.split('.').map(Number);
 return n[0]===0||n[0]===10||n[0]===127||n[0]===169&&n[1]===254||n[0]===172&&n[1]>=16&&n[1]<=31||n[0]===192&&n[1]===168||n[0]===100&&n[1]>=64&&n[1]<=127||n[0]>=224||n[0]===198&&[18,19].includes(n[1])&&!proxyDns;
}
export async function publicPage(uri,{proxyDns=false}={}){
 let current=uri;
 for(let redirects=0;redirects<4;redirects++){
  const u=new URL(current);if(!['https:','http:'].includes(u.protocol)||u.username||u.password||u.port&&!['80','443'].includes(u.port)||/localhost|\.local$|\.internal$/i.test(u.hostname))throw new Error('Unsupported external source');
  const host=u.hostname.replace(/^\[|\]$/g,'');let timer;const addresses=isIP(host)?[{address:host}]:await Promise.race([lookup(host,{all:true}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Source DNS timeout')),6000);timer.unref();})]).finally(()=>clearTimeout(timer));
  if(!addresses.length||addresses.some(x=>privateAddress(x.address,{proxyDns:proxyDns&&u.protocol==='https:'})))throw new Error('Private source address rejected');
  const response=await fetch(u,{redirect:'manual',headers:{'User-Agent':'Mozilla/5.0 (compatible; FormsPersonalArchive/1.0)','Accept':'text/html,application/json,text/plain'},signal:AbortSignal.timeout(14000)});
  if([301,302,303,307,308].includes(response.status)){const location=response.headers.get('location');await response.body?.cancel();if(!location)throw new Error('Missing redirect');current=new URL(location,u).href;continue;}
  if(!response.ok)throw new Error('Source HTTP '+response.status);
  if(!/text\/|application\/json/.test(response.headers.get('content-type')||'')){await response.body?.cancel();throw new Error('External source requires a different parser');}
  const chunks=[];let size=0;for await(const chunk of response.body){size+=chunk.length;if(size>768*1024)throw new Error('External source too large');chunks.push(chunk);}
  const text=plainText(Buffer.concat(chunks).toString('utf8'));if(text.length<30)throw new Error('External source has no readable text');
  return {text,retrieved_at:new Date().toISOString(),sha256:createHash('sha256').update(text).digest('hex'),final_uri:u.href};
 }
 throw new Error('Too many redirects');
}
export async function auditExternal(job,result,{proxyDns=false}={}){
 const cache=new Map(),records=[],issues=[],blocked=new Set();
 for(const source of result.sources||[]){
  if(source.kind!=='external_page')continue;
  try{
   const origin=source.alias_of?job.sources.find(s=>s.id===source.alias_of&&s.kind==='external_page'&&s.uri===source.uri&&s.retrieval_status==='available_text'&&s.text?.length>=30):null;
   const retained=origin||job.sources.find(s=>s.id===source.id&&s.kind==='external_page'&&s.uri===source.uri&&s.retrieval_status==='available_text'&&s.text?.length>=30);
   if(!retained&&!cache.has(source.uri)){
    if(cache.size>=8)throw new Error('At most eight external pages per result');
    cache.set(source.uri,publicPage(source.uri,{proxyDns}).then(value=>({value}),error=>({error})));
   }
   const outcome=retained?{value:{text:retained.text,sha256:createHash('sha256').update(retained.text).digest('hex'),retrieved_at:retained.retrieved_at||new Date().toISOString(),final_uri:retained.uri}}:await cache.get(source.uri);if(outcome.error)throw outcome.error;const page=outcome.value;
   const existing=job.sources.find(x=>x.id===source.id);if(existing&&(existing.kind!=='external_page'||existing.uri!==source.uri))throw new Error('External source ID conflicts with supplied material');
   const input={...(origin||{}),id:source.id,kind:'external_page',uri:source.uri,retrieval_status:'available_text',text:page.text,...(origin?{alias_of:origin.alias_of||origin.id}:{})};if(existing)Object.assign(existing,input);else job.sources.push(input);
   try{const quote=resolveQuotation(existing||input,source);if(quote===null)issues.push(source.id+' 的引用不是实际保留文字中的连续原文；请选择对应quote_id或实际连续原句，不拼接、改写或删除其他有依据的答案。');else source.quote=quote;}
   catch(error){issues.push(source.id+' 引文选择无效：'+error.message);}
   records.push({id:source.id,uri:source.uri,state:'retrieved',sha256:page.sha256,retrieved_at:page.retrieved_at,...(input.alias_of?{alias_of:input.alias_of}:{})});
  }catch(error){blocked.add(source.id);issues.push(source.id+' 当前读取路径无法核验（'+error.message+'）。保留已得到的其他答案；对该字段使用 collection_research 换有依据的读取路径，或明确标为读取受限。不得编造页面，也不得为通过校验删除其他有证据的答案。');records.push({id:source.id,uri:source.uri,state:'restricted',error:error.message});}
 }
 if(blocked.size)issues.push('无法核验的来源 ID：'+[...blocked].join(', '));
 return {issues,records};
}
