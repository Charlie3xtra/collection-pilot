// Search titles and snippets are discovery hints, never retrieved evidence.
import {classifyPage} from './page-read.mjs';

const clip=(value,max)=>String(value??'').slice(0,max);
const decode=value=>String(value||'').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1').replace(/&#(x[0-9a-f]+|\d+);/gi,(_,n)=>{const c=n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):Number(n);return c>0&&c<=0x10ffff?String.fromCodePoint(c):' ';}).replace(/&(?:amp|quot|apos|nbsp|lt|gt);/gi,s=>({'&amp;':'&','&quot;':'"','&apos;':"'",'&nbsp;':' ','&lt;':'<','&gt;':'>'}[s.toLowerCase()]));
const text=value=>decode(decode(value)).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim();
const attrs=tag=>Object.fromEntries([...String(tag).matchAll(/([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)].map(m=>[m[1].toLowerCase(),decode(m[2]??m[3]??m[4])]));
function sourceUrl(value){try{const link=decode(value).trim();if(!/^(?:https?:\/\/|\/\/|\/l\/\?)/i.test(link))return null;let u=new URL(link,'https://duckduckgo.com');if(u.hostname==='duckduckgo.com'&&u.searchParams.has('uddg'))u=new URL(u.searchParams.get('uddg'));return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password?u.href:null;}catch{return null;}}

export function canonicalSearchKey(uri){
 try{
  const u=new URL(uri);if(!['https:','http:'].includes(u.protocol)||u.username||u.password)return null;
  const host=u.hostname.toLowerCase().replace(/^www\./,''),p=u.pathname.replace(/\/+$/,'')||'/';let m;
  if(/^(?:m\.)?amap\.com$/.test(host)&&(m=p.match(/^\/(?:place|detail)\/([a-z0-9_-]+)$/i)))return 'amap:'+m[1].toUpperCase();
  if(host==='map.baidu.com'&&u.searchParams.get('uid'))return 'baidu:'+u.searchParams.get('uid');
  if(host==='poi.mapbar.com'&&(m=p.match(/\/(MAP[a-z0-9]+)$/i)))return 'mapbar:'+m[1].toUpperCase();
  if(/^(?:gs|you|m)\.ctrip\.com$/.test(host)&&(m=p.match(/\/(?:html5\/you\/foods\/fooddetail|food)\/[^/]+\/([a-z0-9_-]+)\.html$/i)))return 'ctrip:food:'+m[1].toLowerCase();
  if(host==='ditu.city8.com')return 'city8:'+p.toLowerCase();
  if(/^(?:maps\.)?google\.com$/.test(host)&&u.searchParams.get('cid'))return 'google:cid:'+u.searchParams.get('cid');
  u.hostname=host;u.hash='';u.pathname=p;
  for(const key of [...u.searchParams.keys()])if(/^(?:utm_.+|from|source|ref|referrer|spm|share|fbclid|gclid|msclkid)$/i.test(key))u.searchParams.delete(key);
  u.searchParams.sort();return u.href;
 }catch{return null;}
}
function provider(uri){const key=canonicalSearchKey(uri);if(key&&!/^https?:/.test(key))return key.split(':')[0];try{return new URL(uri).hostname.replace(/^www\./,'');}catch{return 'unknown';}}

export function parseSearch(html,engine){
 const results=[],raw=String(html).slice(0,4*1024*1024);
 const add=(uri,title,snippet)=>{uri=sourceUrl(uri);if(uri)results.push({uri,title:clip(text(title),500),snippet:clip(text(snippet),1200)});};
 if(engine==='bing-rss')for(const match of raw.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item\s*>/gi)){
  const field=key=>match[1].match(new RegExp('<'+key+'\\b[^>]*>([\\s\\S]*?)<\\/'+key+'\\s*>','i'))?.[1]||'';
  add(field('link'),field('title'),field('description'));if(results.length>=40)break;
 }
 if(engine==='duckduckgo-html'){
  const links=[...raw.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)].filter(m=>(attrs(m[1]).class||'').split(/\s+/).includes('result__a'));
  for(let i=0;i<Math.min(40,links.length);i++){
   const match=links[i],a=attrs(match[1]),after=raw.slice(match.index+match[0].length,Math.min(links[i+1]?.index??raw.length,match.index+7000));let snippet='';
   for(const part of after.matchAll(/<(a|div|span)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi)){if((attrs(part[2]).class||'').split(/\s+/).includes('result__snippet')){snippet=part[3];break;}}
   // A wrapper div may surround the snippet; locating its own opening tag is
   // sufficient because snippet markup is inline, unlike the result wrapper.
   if(!snippet){const part=after.match(/<(?:a|div|span)\b[^>]*\bclass\s*=\s*["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span)\s*>/i);snippet=part?.[1]||'';}
   add(a.href,match[2],snippet);
  }
 }
 if(engine==='sogou-html'){
  const headings=[...raw.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3\s*>/gi)];
  for(let i=0;i<Math.min(40,headings.length);i++){
   const heading=headings[i],link=heading[1].match(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/i);if(!link)continue;
   let uri=attrs(link[1]).href;if(uri?.startsWith('/link?'))uri=new URL(uri,'https://www.sogou.com').href;
   const after=raw.slice(heading.index+heading[0].length,Math.min(headings[i+1]?.index??raw.length,heading.index+16000));let snippet='';
   for(const part of after.matchAll(/<(?:div|p)\b([^>]*)>([\s\S]*?)<\/(?:div|p)\s*>/gi)){const classes=attrs(part[1]).class||'';if(/(?:^|\s)(?:str_info|str-text-info|space-txt|txt-info|text-info)(?:\s|$)/.test(classes)){snippet=part[2];break;}}
   if(!snippet)snippet=after.match(/<(?:div|p)\b[^>]*class\s*=\s*["'][^"']*(?:str_info|str-text-info|space-txt|txt-info|text-info)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|p)\s*>/i)?.[1]||'';
   add(uri,link[2],snippet);
  }
 }
 const seen=new Set();return results.filter(r=>{const key=canonicalSearchKey(r.uri);return key&&!seen.has(key)&&seen.add(key);}).slice(0,20);
}

const stop=new Set(['地址','地图','位置','地点','附近','电话','官网','官方网站','网站','搜索','查询','介绍','餐厅','饭店','restaurant','address','map','maps','official','website','site','the','and','for','with','where','what','how','in','at','of','to','or','le','la','les','de','du','des','el','il']);
function anchorsFor(query){
 const q=String(query).normalize('NFKC').toLowerCase().replace(/site:\S+/g,' '),tokens=q.match(/[\p{Script=Han}]{2,}|[a-z0-9][a-z0-9+_.-]{1,}/gu)||[],all=[];
 for(const token of tokens){if(stop.has(token))continue;all.push(token);if(/[\p{Script=Han}]/u.test(token)&&token.length>4&&typeof Intl.Segmenter==='function')for(const part of new Intl.Segmenter('zh',{granularity:'word'}).segment(token))if(part.isWordLike&&part.segment.length>1&&!stop.has(part.segment))all.push(part.segment);}
 const anchors=[...new Set(all)].slice(0,24).map(term=>({term,weight:/(?:路|街|巷|弄|大道|road|street|avenue)$/.test(term)?6:term.length>=4?5:term.length>=3?3:2}));
 for(const m of q.matchAll(/["“]([a-z0-9][a-z0-9 ._-]*\s+[a-z0-9 ._-]+)["”]/g)){const term=m[1].trim().replace(/\s+/g,' ');anchors.push({term,weight:10,phrase:true,required:true});}
 if(/[\p{Script=Han}]/u.test(q)&&anchors.some(a=>/^[a-z][a-z0-9+_.-]{2,}$/.test(a.term)))for(const a of anchors)if(/^[a-z][a-z0-9+_.-]{2,}$/.test(a.term))a.latin_core=true;
 return anchors;
}
function grade(entry,anchors){
 if(!anchors.length)return {...entry,relevance:{state:'unscored',score:0,matched_anchors:[]}};
 const hay=(entry.title+' '+entry.snippet+' '+(sogouLink(entry.uri)?'':decode(entry.uri))).normalize('NFKC').toLowerCase();
 const matches=a=>/[a-z]/.test(a.term)?new RegExp('(?:^|[^a-z0-9])'+a.term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&').replace(/\s+/g,'[\\s_–—-]+')+'(?=$|[^a-z0-9])','i').test(hay):hay.includes(a.term);
 const hits=anchors.filter(matches),weight=hits.reduce((n,a)=>n+a.weight,0),total=anchors.reduce((n,a)=>n+a.weight,0),strong=hits.some(a=>a.weight>=5),missingPhrase=anchors.some(a=>a.required&&!matches(a)),missingLatin=anchors.some(a=>a.latin_core)&&!hits.some(a=>a.latin_core);
 return {...entry,relevance:{state:!missingPhrase&&!missingLatin&&weight>0&&(strong||weight/Math.max(1,total)>=0.32||hits.length>=2)?'relevant':'low_relevance',score:Math.round(weight/Math.max(1,total)*1000)/1000,matched_anchors:hits.map(a=>a.term)}};
}
function diverse(entries,limit){
 const groups=new Map();for(const entry of entries){const p=provider(entry.uri);if(!groups.has(p))groups.set(p,[]);groups.get(p).push(entry);}
 const result=[];while(result.length<limit&&groups.size)for(const [p,rows]of groups){result.push(rows.shift());if(!rows.length)groups.delete(p);if(result.length>=limit)break;}return result;
}
const safeError=error=>clip(String(error?.message||error).replace(/https?:\/\/\S+/g,'[source]').replace(/\b(?:token|password|cookie|authorization)\s*[:=]\s*\S+/gi,'[credential omitted]'),500);
function sogouLink(uri){try{const u=new URL(uri);return ['www.sogou.com','sogou.com'].includes(u.hostname)&&u.pathname==='/link'&&u.searchParams.has('url');}catch{return false;}}
function publicTarget(uri){const value=sourceUrl(uri);if(!value)return null;const u=new URL(value),h=u.hostname.replace(/^\[|\]$/g,'');if(/localhost|\.local$|\.internal$/i.test(h)||h.includes(':')&&/^::|^f[cd]|^fe[89ab]/i.test(h)||/^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(h))return null;return value;}
export function literalRedirectTarget(html,base){
 for(const script of String(html).matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)){
  const code=script[1].trim(),m=code.match(/^(?:(?:window\.)?location(?:\.href)?\s*=\s*|(?:window\.)?location\.replace\(\s*)(["'])((?:\\.|(?!\1)[^\\\r\n])*)\1\s*\)?\s*;?$/);if(!m)continue;
  if(/\\(?![\\/"'bnrtf]|x[0-9a-f]{2}|u[0-9a-f]{4})/i.test(m[2]))continue;
  const literal=m[2].replace(/\\(?:x([0-9a-f]{2})|u([0-9a-f]{4})|([\\/"'bnrtf]))/gi,(_,x,u,c)=>x||u?String.fromCharCode(parseInt(x||u,16)):({'b':'\b','n':'\n','r':'\r','t':'\t','f':'\f'}[c]??c));
  try{return publicTarget(new URL(literal,base).href);}catch{}
 }
 return null;
}

export async function searchWeb(query,{request,requirePlaces,limit=12,deadline,timeout=20000,signal}={},deps={}){
 const q=String(query||'').trim().slice(0,200);if(!q||typeof request!=='function')throw Error('query and search request transport are required');
 if(requirePlaces!==undefined&&typeof requirePlaces!=='function')throw Error('requirePlaces must be a URL eligibility function');
 limit=Math.min(20,Math.max(1,Math.floor(Number(limit)||12)));const anchors=anchorsFor(q),attempts=[],all=[],low=[],seen=new Set();let redirectRequests=0;
 const options=searchTransport=>{const remaining=Number.isFinite(deadline)?deadline-Date.now():timeout;if(remaining<=0)throw Error('Search deadline reached');return {searchTransport,timeout:Math.max(1,Math.min(timeout,remaining)),...(deadline?{deadline}:{}),...(signal?{signal}:{})};};
 const engines=deps.engines||[['bing-rss','https://www.bing.com/search?format=rss&q='+encodeURIComponent(q)],['duckduckgo-html','https://html.duckduckgo.com/html/?q='+encodeURIComponent(q)]];
 for(const [engine,url]of engines.slice(0,2)){
  const attempt={engine,state:'transient_error',result_count:0,eligible_count:0,relevant_count:0,redirects:[]};attempts.push(attempt);
  try{
   const response=await request(url,options(true)),found=parseSearch(response.html,engine);attempt.result_count=found.length;
   if(!found.length){const page=classifyPage({html:response.html,status:response.status});attempt.state=page.state==='restricted'?'restricted':'empty';attempt.reason=page.state==='restricted'?page.reason:'no_search_results_parsed';continue;}
   const ranked=found.map(raw=>({...grade(raw,anchors),engine,discovery_only:true})).sort((a,b)=>b.relevance.score-a.relevance.score);
   for(let entry of ranked){
    if(sogouLink(entry.uri)&&entry.relevance.state!=='low_relevance'){
     const origin=entry.uri,record={uri:origin,state:'restricted',requests:0};attempt.redirects.push(record);let current=origin,resolved=null;
     while(redirectRequests<3){
      try{const redirectOptions=options(sogouLink(current));redirectRequests++;record.requests++;const page=await request(current,redirectOptions),final=publicTarget(page.final_uri||page.uri||current);if(!final){record.reason='unsafe_redirect_target';break;}
       if(!sogouLink(final)){resolved=final;record.state='resolved';record.final_uri=final;break;}
       const classification=classifyPage({html:page.html,status:page.status});if(classification.state==='restricted'&&classification.reason!=='javascript_required'){record.reason=classification.reason;break;}
       const target=literalRedirectTarget(page.html,final);if(!target){record.reason='sogou_redirect_not_a_supported_literal';break;}if(target===current){record.reason='sogou_redirect_loop';break;}current=target;
      }catch(error){record.reason='sogou_redirect_read_failed';record.error=safeError(error);break;}
     }
     if(!resolved){record.reason||='sogou_redirect_budget_exhausted';low.push({...entry,exclusion:record.reason});continue;}
     entry={...entry,uri:resolved,discovery_redirect_uri:origin,redirect_state:'resolved'};
    }
    const key=canonicalSearchKey(entry.uri),eligible=!requirePlaces||!!requirePlaces(entry.uri);if(eligible)attempt.eligible_count++;if(entry.relevance.state!=='low_relevance'&&eligible){attempt.relevant_count++;if(!seen.has(key)){seen.add(key);all.push(entry);}}else low.push({...entry,exclusion:eligible?'low_relevance':'not_a_public_place_page'});
   }
   attempt.state=attempt.relevant_count?'discovered':attempt.redirects.length&&attempt.redirects.every(r=>r.state==='restricted')?'restricted':'low_relevance';attempt.reason=attempt.relevant_count?undefined:attempt.state==='restricted'?'sogou_redirects_unresolved':attempt.eligible_count?'query_anchors_not_matched':'no_eligible_place_pages';
   const providers=new Set(all.map(r=>provider(r.uri)));
   if(all.length&&(!requirePlaces||all.length>=3&&providers.size>=2))break;
  }catch(error){attempt.error=safeError(error);attempt.state=/HTTP (?:401|403|412|429|451|567)|captcha|验证码|access denied/i.test(attempt.error)?'restricted':'transient_error';attempt.reason='search_transport_failed';}
 }
 all.sort((a,b)=>b.relevance.score-a.relevance.score);const results=diverse(all,limit),state=results.length?'discovered':attempts.some(a=>a.state==='low_relevance')?'low_relevance':attempts.some(a=>a.state==='restricted')?'restricted':'transient_error';
 return {state,results,engine:results.length?[...new Set(results.map(r=>r.engine))].join('+'):null,attempts,quality:{discovery_only:true,query:q,query_anchors:anchors.map(a=>a.term),engines_tried:attempts.length,redirect_requests:redirectRequests,relevant_results:all.length,providers:[...new Set(results.map(r=>provider(r.uri)))],low_relevance_results:low.slice(0,8)},next_action:results.length?'搜索标题与摘要仅是线索；读取实际页面并核对收藏对象后再引用。':'本次搜索未取得足够相关的可用候选；保留已有线索，调整名称或道路查询，不能当成地点不存在。'};
}
