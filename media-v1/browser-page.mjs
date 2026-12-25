// One public page in a fresh, disposable browser. No account profile is used.
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {lookup as systemLookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {publicMapUrl} from './places-public.mjs';
import {readJson,withFileLock} from './state-file.mjs';

const MAX_HTML=4*1024*1024;
const VENDORS=['amap.com','autonavi.com','alicdn.com','baidu.com','bdimg.com','bdstatic.com','baidubce.com','bcebos.com','city8.com','mapbar.com','ctrip.com','c-ctrip.com','tripcdn.com','michelin.com','google.com','gstatic.com','googleapis.com'];
const blockedTypes=new Set(['image','media','font','websocket','eventsource']);
const vendor=host=>VENDORS.some(base=>host===base||host.endsWith('.'+base));
const challenge=/验证码|人机验证|请完成验证|安全验证|滑块验证|访问异常|访问过于频繁|verify (?:that )?you are human|captcha|checking your browser|verifying your browser|before you continue to google|sign in to continue|log in to continue|登录后(?:才能|方可|查看|继续)|请先登录|请登录以继续/i;
const timeoutError=()=>Object.assign(Error('Public page time budget exhausted'),{code:'PUBLIC_PAGE_TIMEOUT'});
const policyError=message=>Object.assign(Error(message),{code:'PUBLIC_PAGE_RESTRICTED'});

function privateIp(address){
 const ip=address.toLowerCase();
 if(isIP(ip)===6){
  // Only globally routed unicast IPv6 is accepted, including no mapped IPv4.
  return !/^[23][0-9a-f]{0,3}:/.test(ip)||/^2001:(?:db8|0|10|20)(?::|$)/.test(ip)||/^2002:/.test(ip);
 }
 if(isIP(ip)!==4)return true;
 const n=ip.split('.').map(Number);
 return n[0]===0||n[0]===10||n[0]===127||n[0]>=224||n[0]===169&&n[1]===254||n[0]===172&&n[1]>=16&&n[1]<=31||n[0]===192&&(n[1]===168||n[1]===0||n[1]===2)||n[0]===100&&n[1]>=64&&n[1]<=127||n[0]===198&&(n[1]===18||n[1]===19||n[1]===51&&n[2]===100)||n[0]===203&&n[1]===0&&n[2]===113;
}
function permittedUrl(value){
 try{const u=new URL(value);if(u.protocol!=='https:'||u.username||u.password||u.port&&u.port!=='443'||!vendor(u.hostname)||/localhost|\.(?:local|internal)$/i.test(u.hostname))return null;return u;}catch{return null;}
}
function proxyOptions(value){
 if(value===undefined||value===null||value==='')return undefined;
 const p=typeof value==='string'?{server:value}:value;
 if(!p||typeof p!=='object'||Array.isArray(p)||typeof p.server!=='string')throw Error('Invalid public browser proxy');
 const u=new URL(p.server);if(!['http:','https:','socks5:'].includes(u.protocol)||!u.hostname||u.username||u.password)throw Error('Invalid public browser proxy');
 return {server:u.href.replace(/\/$/,''),...(typeof p.username==='string'?{username:p.username}:{}),...(typeof p.password==='string'?{password:p.password}:{})};
}
function memory(){
 if(process.platform!=='linux')return {available_mb:null,required:false};
 try{const hit=fs.readFileSync('/proc/meminfo','utf8').match(/^MemAvailable:\s+(\d+)/m);return {available_mb:hit?Math.floor(Number(hit[1])/1024):null,required:true};}catch{return {available_mb:null,required:true};}
}
const dnsFailure=error=>/EAI_AGAIN|ENOTFOUND|EAI_NONAME|DNS timeout/i.test(String(error?.code||'')+' '+String(error?.message||error));

function baiduNavigation(value){
 try{const u=permittedUrl(value);if(!u||u.hostname!=='map.baidu.com'||!(u.pathname==='/'||/^\/(?:@[^/]+|search\/.*|poi\/.*)$/.test(u.pathname))||[...u.searchParams.keys()].some(key=>/^(?:key|api_key|ak|sig|access_token|token|sk)$/i.test(key)))return null;return u.href;}catch{return null;}
}
export async function renderPublicPage(root,options={},deps={}){return browsePublicPage(root,options,deps);}
export async function searchBaiduPlaces(root,{query,city,limit=3,timeout_ms=25000,proxy}={},deps={}){
 if(typeof query!=='string'||!query.trim()||query.length>200||typeof city!=='string'||!city.trim()||city.length>100||!Number.isInteger(limit)||limit<1||limit>3)return {state:'restricted',coverage:{method:'baidu_public_map_ui',actual_rendered_dom:false,reason:'query_city_and_limit_1_to_3_required'},candidates:[]};
 const search={query:query.trim(),city:city.trim(),limit};
 const output=await browsePublicPage(root,{url:'https://map.baidu.com/',timeout_ms,proxy},deps,search);
 return {query:search.query,city:search.city,candidates:[],...output};
}
async function browsePublicPage(root,{url,timeout_ms=25000,proxy}={},deps={},search){
 root=path.resolve(root);const navigate=search?baiduNavigation:publicMapUrl;
 const coverage={method:search?'baidu_public_map_ui':'public_page_browser',phase:'validate',actual_rendered_dom:false,one_page:true,ephemeral_context:true,blocked_requests:0,blocked_by_reason:{},blocked_by_type:{},blocked_by_hostname:{},allowed_images:0,max_images:search?128:0,dns_proxy_fallbacks:0,...(search?{candidate_only:true,identity_confirmed:false,query:search.query,city:search.city,max_candidates:search.limit}:{})};
 let debugCount=0;
 const debug=event=>{if(typeof deps.debug==='function'&&debugCount++<40)try{deps.debug(event);}catch{}};
 const phase=value=>{coverage.phase=value;debug({phase:value});};
 const count=(field,key)=>{const bucket=coverage[field];key=typeof key==='string'?key.slice(0,253):'unknown';if(!Object.hasOwn(bucket,key)&&Object.keys(bucket).length>=24)key='other';bucket[key]=(bucket[key]||0)+1;};
 const blocked=(request,reason)=>{let hostname='invalid';try{hostname=new URL(request.url()).hostname;}catch{}coverage.blocked_requests++;count('blocked_by_reason',reason);count('blocked_by_type',request.resourceType());count('blocked_by_hostname',hostname);debug({phase:coverage.phase,blocked_reason:reason,resource_type:request.resourceType(),hostname});};
 const result=(state,extra={})=>({state,coverage:{...coverage},...extra});
 const top=navigate(url);if(!top)return result('restricted',{coverage:{...coverage,reason:'not_a_public_map_place_url'}});
 if(!Number.isInteger(timeout_ms)||timeout_ms<1||timeout_ms>25000)return result('transient_error',{coverage:{...coverage,reason:'invalid_time_budget'}});
 let proxyConfig;try{proxyConfig=proxyOptions(proxy);}catch{return result('restricted',{coverage:{...coverage,reason:'invalid_proxy_configuration'}});}
 fs.mkdirSync(root,{recursive:true,mode:0o700});
 const lock=deps.withLock||withFileLock;
 try{return await lock(path.join(root,'browser-public.lock'),async()=>{
  const resource=(deps.resources||memory)();
  if(resource.available_mb!==null&&resource.available_mb<768||resource.required&&resource.available_mb===null)return result('busy',{coverage:{...coverage,reason:'insufficient_available_memory'}});
  const clock=deps.now||Date.now,deadline=clock()+timeout_ms,remaining=()=>Math.max(0,deadline-clock());
  let browser,context,page,closing=false,mainBlocked=false,mainReason=null;
  const dns=new Map();
  const bounded=async(promise,max=remaining())=>{
   if(max<=0)throw timeoutError();let timer;
   try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(timeoutError()),Math.min(max,remaining()));})]);}finally{clearTimeout(timer);}
  };
  const assertPublic=async value=>{
   const u=permittedUrl(value);if(!u)throw policyError('Public browser URL rejected');
   if(!dns.has(u.hostname))dns.set(u.hostname,(async()=>{
    let addresses;
    try{addresses=await bounded((deps.lookup||systemLookup)(u.hostname,{all:true,verbatim:true}),Math.min(3500,remaining()));}
    catch(error){if(proxyConfig&&vendor(u.hostname)&&(dnsFailure(error)||error.code==='PUBLIC_PAGE_TIMEOUT'&&remaining()>0)){coverage.dns_proxy_fallbacks++;return;}throw error;}
    if(!Array.isArray(addresses)||!addresses.length||addresses.some(record=>privateIp(record.address)))throw policyError('Private or invalid public browser address rejected');
   })());
   await dns.get(u.hostname);return u.href;
  };
  const close=async owned=>{if(!owned?.close)return;try{await owned.close();}catch{}};
  try{
   await assertPublic(top);phase('launch');
   const config=readJson(path.join(root,'media-config.json'));
   const launch=deps.launch||(options=>createRequire(path.join(root,'package.json'))('playwright-core').chromium.launch(options));
   const launched=Promise.resolve().then(()=>launch({executablePath:config.chromium||'/usr/bin/chromium',headless:true,timeout:Math.min(10000,remaining()),args:['--disable-gpu','--disable-dev-shm-usage','--disable-background-networking','--disable-component-update','--disable-default-apps','--no-first-run'],...(proxyConfig?{proxy:proxyConfig}:{})})).then(async owned=>{if(closing){await close(owned);throw timeoutError();}browser=owned;return owned;});
   await bounded(launched);
   context=await bounded(browser.newContext({ignoreHTTPSErrors:false,acceptDownloads:false,serviceWorkers:'block',viewport:{width:1280,height:800},locale:'zh-CN'}));
   await bounded(context.route('**/*',async route=>{
    const request=route.request();let main=false;
    try{
     main=request.isNavigationRequest()&&request.frame()===page?.mainFrame();
     const image=search&&request.resourceType()==='image';
     if(blockedTypes.has(request.resourceType())&&!(image&&coverage.allowed_images<128)){blocked(request,image?'image_budget':'resource_type');return await route.abort('blockedbyclient');}
     if(main&&!navigate(request.url()))throw Error('Main redirect left public map place pages');
     await assertPublic(request.url());if(image){if(coverage.allowed_images>=128){blocked(request,'image_budget');return await route.abort('blockedbyclient');}coverage.allowed_images++;}await route.continue();
    }catch(error){blocked(request,error?.code==='PUBLIC_PAGE_RESTRICTED'?'url_or_private_dns':dnsFailure(error)||error?.code==='PUBLIC_PAGE_TIMEOUT'?'dns_or_deadline':'request_rejected');if(main){mainBlocked=true;mainReason='main_navigation_not_public';}try{await route.abort('blockedbyclient');}catch{}}
   }));
   page=await bounded(context.newPage());
   page.on('download',download=>{void download.cancel().catch(()=>{});});
   page.on('popup',popup=>{void close(popup);});
   phase('navigate');const response=await bounded(page.goto(top,{waitUntil:search?'commit':'domcontentloaded',timeout:remaining()}));
   if(mainBlocked)return result('restricted',{coverage:{...coverage,reason:mainReason}});
   let final_uri=navigate(page.url());if(!final_uri)return result('restricted',{coverage:{...coverage,reason:'redirect_not_a_public_map_place'}});
   await assertPublic(final_uri);
   if(response&&[401,403,407,429].includes(response.status()))return result('restricted',{final_uri,coverage:{...coverage,reason:'public_page_access_restricted',http_status:response.status()}});
   if(response&&response.status()>=400)return result('transient_error',{final_uri,coverage:{...coverage,reason:'public_page_http_error',http_status:response.status()}});
   if(search){
    phase('search_ready');
    const before=await bounded(page.locator('body').innerText({timeout:Math.min(1500,remaining())}));
    if(challenge.test(before))return result('restricted',{final_uri,coverage:{...coverage,reason:'visible_verification_or_login_required'}});
    // Baidu's first asynchronous map-centre route can overwrite a search
    // submitted before its ordinary UI handlers are installed.
    await bounded(page.waitForURL(/^https:\/\/map\.baidu\.com\/@/,{waitUntil:'domcontentloaded',timeout:Math.min(5000,remaining())}));
    await bounded(page.waitForLoadState('domcontentloaded',{timeout:Math.min(5000,remaining())}));
    await bounded(page.waitForSelector('#sole-input',{state:'visible',timeout:remaining()}));
    phase('search_input');const input=page.locator('#sole-input');await bounded(input.fill(search.city+' '+search.query,{timeout:remaining()}));await bounded(page.locator('#search-button').click({timeout:remaining()}));
    phase('search_results');await bounded(page.waitForSelector('#cards-level1 ul.poilist > li.search-item, #cards-level2',{state:'visible',timeout:remaining()}));
    await bounded(page.waitForTimeout(Math.min(400,Math.max(0,remaining()-100))));
    phase('read');const rendered=await bounded(page.evaluate(({limit})=>{
     const visible=el=>{if(!el)return false;const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.visibility!=='hidden'&&s.display!=='none';};
     const clean=value=>String(value||'').trim();
     const candidates=[];
     for(const card of document.querySelectorAll('#cards-level1 ul.poilist > li.search-item')){
      if(!visible(card))continue;const nameEl=card.querySelector('a.n-blue[data-index]'),addrEl=card.querySelector('.row.addr .n-grey[title]')||card.querySelector('.row.addr .n-grey');
      const name=clean(nameEl?.getAttribute('title')||nameEl?.innerText),address=clean(addrEl?.getAttribute('title')||addrEl?.innerText);
      if(name&&address)candidates.push({name,address,text:clean(card.innerText).slice(0,6000)});
      if(candidates.length>=limit)break;
     }
     // A single result can open the public detail card directly. Restrict
     // fallback extraction to the visible detail panel and its address label.
     if(!candidates.length){const panel=document.querySelector('#cards-level2');if(visible(panel)){
      const text=clean(panel.innerText),nameEl=[...panel.querySelectorAll('h1,h2,.card-place-name,.name')].find(visible),name=clean(nameEl?.getAttribute('title')||nameEl?.innerText);
      const addressEl=[...panel.querySelectorAll('.row.addr .n-grey[title],.addr [title],.address')].find(visible),address=clean(addressEl?.getAttribute('title')||addressEl?.innerText||text.match(/(?:地址|地\s*址)\s*[:：]\s*([^\n]{5,250})/)?.[1]);
      if(name&&address)candidates.push({name,address,text:text.slice(0,6000)});
     }}
     return {uri:location.href,text:(document.body?.innerText||'').slice(0,24000),candidates};
    },{limit:search.limit}));
    if(mainBlocked)return result('restricted',{coverage:{...coverage,reason:mainReason}});
    final_uri=navigate(rendered?.uri||page.url());if(!final_uri)return result('restricted',{coverage:{...coverage,reason:'redirect_not_a_public_map_place'}});
    if(rendered?.uri&&rendered.uri!==page.url())return result('transient_error',{coverage:{...coverage,reason:'public_page_changed_during_read'}});
    await assertPublic(final_uri);
    if(challenge.test(String(rendered?.text||'')))return result('restricted',{final_uri,coverage:{...coverage,reason:'visible_verification_or_login_required'}});
    const candidates=[];
    for(const card of (Array.isArray(rendered?.candidates)?rendered.candidates:[]).slice(0,3)){
     if(typeof card.name!=='string'||typeof card.address!=='string'||!card.name.trim()||card.name.length>250||card.address.trim().length<5||card.address.length>1000)continue;
     if(/(?:路|街|大道|公路|高速|大桥|地铁站|公交站|出口|入口)$/.test(card.name.trim()))continue;
     const city=search.city.replace(/市$/,''),addressCity=card.address.match(/^(.{2,12}?)市/)?.[1],city_match=card.address.includes(city)?'match':addressCity&&addressCity!==city?'mismatch':'unknown';
     candidates.push({name:card.name.trim(),address:card.address.trim(),text:[card.name.trim(),card.address.trim(),String(card.text||'').slice(0,6000)].filter(Boolean).join('\n'),map_url:final_uri,city_match,candidate_only:true,identity_confirmed:false});if(candidates.length>=search.limit)break;
    }
    if(!candidates.length)return result('restricted',{final_uri,coverage:{...coverage,reason:'no_readable_public_merchant_cards'}});
    coverage.actual_rendered_dom=true;coverage.read_candidates=candidates.length;coverage.text_characters=candidates.reduce((n,c)=>n+c.text.length,0);
    return result('retrieved',{final_uri,candidates,text:candidates.map(c=>c.text).join('\n\n')});
   }
   // Read the visible DOM after ordinary page rendering. This does not inspect
   // private APIs, storage, response payloads, or hidden application state.
   phase('read');await bounded(page.waitForTimeout(Math.min(1200,Math.max(0,remaining()-100))));
   const rendered=await bounded(page.evaluate(limit=>{
    const html=document.documentElement?.outerHTML||'',text=document.body?.innerText||'';
    return {html:html.slice(0,limit+1),text:text.slice(0,limit+1),uri:location.href};
   },MAX_HTML));
   if(mainBlocked)return result('restricted',{coverage:{...coverage,reason:mainReason}});
   final_uri=navigate(rendered?.uri||page.url());if(!final_uri)return result('restricted',{coverage:{...coverage,reason:'redirect_not_a_public_map_place'}});
   if(rendered?.uri&&rendered.uri!==page.url())return result('transient_error',{coverage:{...coverage,reason:'public_page_changed_during_read'}});
   await assertPublic(final_uri);
   if(typeof rendered?.html!=='string'||typeof rendered?.text!=='string'||Buffer.byteLength(rendered.html)>MAX_HTML||Buffer.byteLength(rendered.text)>MAX_HTML)return result('restricted',{final_uri,coverage:{...coverage,reason:'public_page_exceeds_retained_limit'}});
   if(challenge.test(rendered.text))return result('restricted',{final_uri,coverage:{...coverage,reason:'visible_verification_or_login_required'}});
   if(rendered.text.trim().length<30)return result('restricted',{final_uri,coverage:{...coverage,reason:'no_readable_rendered_content'}});
   coverage.actual_rendered_dom=true;coverage.html_bytes=Buffer.byteLength(rendered.html);coverage.text_characters=rendered.text.length;
   return result('retrieved',{html:rendered.html,text:rendered.text,final_uri});
  }catch(error){return result(mainBlocked||error?.code==='PUBLIC_PAGE_RESTRICTED'?'restricted':'transient_error',{coverage:{...coverage,reason:mainBlocked?mainReason:error?.code==='PUBLIC_PAGE_RESTRICTED'?'public_page_address_rejected':error?.code==='PUBLIC_PAGE_TIMEOUT'?'public_page_timeout':'public_page_browser_unavailable'}});}
  finally{closing=true;await close(context);await close(browser);}
 },{timeout:750});}
 catch(error){return result(error.message==='State probe is busy'?'busy':'transient_error',{coverage:{...coverage,reason:error.message==='State probe is busy'?'public_browser_busy':'public_browser_state_unavailable'}});}
}
