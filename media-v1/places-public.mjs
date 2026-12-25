// Public, documented merchant pages only. Search snippets are discovery clues,
// never retained evidence and never an automatic same-store confirmation.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {atomicJson,readJson,withFileLock} from './state-file.mjs';
import {canonicalSearchKey} from './search.mjs';

const digest=value=>createHash('sha256').update(value).digest('hex');
const scalar=value=>typeof value==='string'?value.trim():'';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const stamp=ms=>new Date(ms).toISOString();
const dayAt=ms=>new Date(ms+8*3600000).toISOString().slice(0,10);
const nextDay=ms=>Date.parse(dayAt(ms)+'T00:00:00+08:00')+86400000;
const message='公开地图搜索结果只是候选；即使取得商户地址，也仍需与收藏中的门头、道路和作者线索核对，不能自动确认同一店铺。';
const states=(state,extra={})=>({provider:'public_maps',state,cached:false,identity_status:'identity_unresolved',identity_message:message,candidates:[],sources:[],attempts:[],...extra});

function entities(value) {
  return String(value||'').replace(/&#(x[0-9a-f]+|\d+);/gi,(_,n)=>{const code=n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):Number(n);return code>0&&code<=0x10ffff?String.fromCodePoint(code):' ';}).replace(/&(?:amp|quot|apos|nbsp|lt|gt);/g,x=>({'&amp;':'&','&quot;':'"','&apos;':"'",'&nbsp;':' ','&lt;':'<','&gt;':'>'}[x]||' '));
}
function textOf(html) {
  return entities(String(html).replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi,' ').replace(/<\/(?:p|div|section|li|h[1-6])\s*>/gi,'\n').replace(/<[^>]+>/g,' ')).replace(/[\t\r ]+/g,' ').replace(/\n\s+/g,'\n').trim();
}
function attributes(tag) {
  const attrs={};for(const match of String(tag).matchAll(/([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g))attrs[match[1].toLowerCase()]=entities(match[2]??match[3]??match[4]);return attrs;
}
export function publicMapUrl(value) {
  try {
    const url=new URL(value);if(url.protocol!=='https:'||url.username||url.password||url.port&&url.port!=='443')return null;
    if([...url.searchParams.keys()].some(key=>/^(?:key|api_key|ak|sig|access_token|token|sk)$/i.test(key)))return null;
    const h=url.hostname.toLowerCase(),p=url.pathname;
    if(['amap.com','www.amap.com'].includes(h)&&/^\/place\/[a-z0-9_-]+\/?$/i.test(p))return url.href;
    if(h==='map.baidu.com'&&(/^\/(?:poi|place)\/[^/]+/.test(p)||p==='/'&&url.searchParams.has('uid')))return url.href;
    if((h==='google.com'||h==='www.google.com'||h==='maps.google.com')&&/^\/maps\/place\/[^/]+/.test(p))return url.href;
    if(h==='poi.mapbar.com'&&/^\/[a-z]+\/MAP[a-z0-9]+\/?$/i.test(p))return url.href;
    if(h==='ditu.city8.com'&&/^\/[a-z]+\/(?:[a-z]+\/)?[a-z0-9]+\/?$/i.test(p))return url.href;
    if(h==='guide.michelin.com'&&/^\/(?:[^/]+\/){2,6}restaurant\/[^/]+\/?$/.test(p))return url.href;
    if(h==='gs.ctrip.com'&&/^\/html5\/you\/foods\/fooddetail\/[a-z0-9_-]+\/[a-z0-9_-]+\.html$/i.test(p))return url.href;
    if(h==='you.ctrip.com'&&/^\/food\/[a-z0-9_-]+\/[a-z0-9_]+(?:-dianping\d*)?\.html$/i.test(p))return url.href;
  }catch{}
  return null;
}
function addressValue(value) {
  if(typeof value==='string')return value.trim();
  if(!value||typeof value!=='object'||Array.isArray(value))return '';
  const street=scalar(value.streetAddress);if(!street)return '';
  return [...new Set([scalar(value.addressRegion),scalar(value.addressLocality),street,scalar(value.postalCode)].filter(Boolean))].join(' ');
}
function meaningfulAddress(value) {
  return value.length>=5&&value.length<=500&&/(?:路|街|巷|弄|大道|公路|号|大厦|广场|商场|商厦|园区|Road\b|Rd\b|Street\b|St\b|Lane\b|Avenue\b|Ave\b|Boulevard\b|Way\b)/i.test(value);
}
function merchantName(value) {
  const name=entities(value).replace(/\s*(?:[-–—|_]\s*)?(?:高德地图|百度地图|Google Maps)\s*$/i,'').trim();
  return name.length>=2&&name.length<=200&&!/^(?:高德地图|百度地图|Google Maps|地图|搜索|搜索结果|访问验证|安全验证|验证页面|Before you continue)/i.test(name)?name:'';
}
const comparable=value=>entities(value).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
function sameName(name,label){const a=comparable(name),b=comparable(label);return !!a&&!!b&&(a===b||a.length>=3&&b.includes(a)||b.length>=3&&a.includes(b));}
function discoveryRelevance(entry,query,city) {
  const title=comparable(entry.title||''),snippet=comparable(entry.snippet||entry.description||''),uri=comparable(entry.url||entry.uri||'');
  const cityTerms=city.split(/[,，\s]+/).map(part=>comparable(part).replace(/(?:特别行政区|自治区|省|市)$/,'')).filter(term=>term.length>=2);
  const queryTerms=[...query.normalize('NFKC').toLowerCase().matchAll(/[a-z\d]{2,}|[\p{Script=Han}]{2,}/gu)].map(match=>match[0]).filter(term=>!cityTerms.includes(term)&&!['地址','地图','餐厅','地点'].includes(term));
  const nameScore=queryTerms.reduce((score,term)=>score+(title.includes(term)?Math.min(24,term.length*4):snippet.includes(term)?Math.min(12,term.length*2):uri.includes(term)?2:0),0);
  const cityScore=cityTerms.some(term=>(title+snippet+uri).includes(term))?1:0;
  return {nameScore,cityScore,relevant:nameScore>0};
}
function profileFromHtml(html,uri) {
  const visible=textOf(html),meta={};
  for(const match of html.matchAll(/<meta\b[^>]*>/gi)){const a=attributes(match[0]);if(a.content)meta[(a.property||a.name||a.itemprop||'').toLowerCase()]=a.content;}
  const title=merchantName(meta['og:title']||html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]||'');
  if(/验证码|人机验证|请完成验证|安全验证|访问异常|访问过于频繁|verify you are human|captcha|checking your browser|enable javascript|please turn on javascript|请启用.{0,15}javascript|verifying your browser|before you continue to google/i.test(title+'\n'+visible))return {restricted:true,reason:'verification_or_javascript_required'};
  const heading=merchantName(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g,' ')||''),objects=[],mainReferences=new Set();
  if(['gs.ctrip.com','you.ctrip.com'].includes(new URL(uri).hostname)){
    for(const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)){
      if(attributes(script[1]).id!=='__NEXT_DATA__'||Buffer.byteLength(script[2])>4*1024*1024)continue;
      try{
        const state=JSON.parse(script[2])?.props?.pageProps?.initialState,detail=state?.restaurantDetail;
        const name=merchantName(detail?.name),address=scalar(detail?.address),poiId=detail?.poiId;
        if(!name||!meaningfulAddress(address)||!['string','number'].includes(typeof poiId)||String(poiId)!==String(state?.poiId)||!(sameName(name,heading)||sameName(name,title)))continue;
        // Public HTML embedded state, not a private endpoint. Retain only the
        // actual main merchant fields, never nearby rows, comments, or tokens.
        return {name,address,extracted_from:'ctrip_public_next_data',evidence:'携程公开商户页 __NEXT_DATA__.props.pageProps.initialState.restaurantDetail 原始字段（与页面主标题及 initialState.poiId 一致）：\n'+JSON.stringify({name:detail.name,address:detail.address,poiId},null,2)};
      }catch{}
    }
  }
  function visit(value,depth=0,main=false){if(depth>8||objects.length>=100||!value||typeof value!=='object')return;if(Array.isArray(value)){for(const node of value)visit(node,depth+1,main);return;}objects.push({value,main});for(const key of ['@graph','itemListElement','item','mainEntity','location'])if(value[key]){if(key==='mainEntity'){const ref=typeof value[key]==='string'?value[key]:value[key]?.['@id'];if(ref)mainReferences.add(ref);}visit(value[key],depth+1,main||key==='mainEntity');}}
  for(const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)){
    if(attributes(match[1]).type?.toLowerCase()!=='application/ld+json'||match[2].length>256000)continue;
    try{visit(JSON.parse(match[2]));}catch{}
  }
  const profiles=[];
  for(const {value:object,main} of objects){
    const type=Array.isArray(object['@type'])?object['@type'].join(' '):String(object['@type']||'');
    if(!/LocalBusiness|Restaurant|FoodEstablishment|CafeOrCoffeeShop|Place|Store|TouristAttraction|Hotel|BarOrPub|Bakery|ShoppingCenter|Museum|Park/i.test(type))continue;
    const name=merchantName(object.name),address=addressValue(object.address);
    if(!name||!meaningfulAddress(address))continue;
    const ids=[object.url,object['@id'],typeof object.mainEntityOfPage==='string'?object.mainEntityOfPage:object.mainEntityOfPage?.['@id']].filter(value=>typeof value==='string');
    const pageMatch=ids.some(value=>{try{return canonicalSearchKey(new URL(value,uri).href)===canonicalSearchKey(uri);}catch{return false;}});
    const referenced=ids.some(value=>mainReferences.has(value)),headingMatch=sameName(name,heading),titleMatch=sameName(name,title);
    if(heading&&!headingMatch&&!titleMatch&&!main&&!referenced)continue;
    // A Restaurant in an ItemList/nearby widget is not the page's merchant.
    // Keep only explicitly primary or page-heading/URL-linked objects.
    const score=(main||referenced?100:0)+(headingMatch?80:0)+(pageMatch?60:0)+(titleMatch?30:0);
    if(score>0)profiles.push({score,profile:{name,address,telephone:scalar(object.telephone)||undefined,extracted_from:'public_json_ld',evidence:'公开商户页面中的 JSON-LD 原始字段：\n'+JSON.stringify({'@type':object['@type'],name:object.name,address:object.address,...(scalar(object.telephone)?{telephone:object.telephone}:{})},null,2)}});
  }
  if(profiles.length)return profiles.sort((a,b)=>b.score-a.score)[0].profile;
  const name=merchantName(meta.name||html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g,' ')||title);
  const content=[meta['og:description'],meta.description,visible].filter(Boolean).join('\n');
  let address=scalar(meta.streetaddress);
  if(!address){const tag=html.match(/<([a-z]+)\b[^>]*itemprop\s*=\s*["']streetAddress["'][^>]*>([\s\S]*?)<\/\1>/i);if(tag)address=textOf(tag[2]);}
  if(!address){const tag=html.match(/<address\b[^>]*>([\s\S]*?)<\/address>/i);if(tag)address=textOf(tag[1]);}
  if(!address)address=content.match(/(?:地址|Address)\s*[:：]\s*([^\n]{5,180}?)(?=\s*(?:电话|营业|评分|公交|人均|路线|收藏|分享|Telephone|Phone|Hours|$))/i)?.[1]?.trim()||'';
  if(!address)address=content.match(/(?:位于|地址为|地址是)\s*[:：]?\s*([^，。；\n]{5,120})/)?.[1]?.trim()||'';
  // Michelin publishes an unlabelled address directly beneath the restaurant
  // heading. Limit this fallback to that publisher and the immediate heading
  // context; a street in a nearby-restaurant listing is not the main address.
  if(!address&&new URL(uri).hostname==='guide.michelin.com'){
    const heading=html.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/i);
    if(heading){const after=html.slice(heading.index+heading[0].length,heading.index+heading[0].length+1200);address=textOf(after).split('\n').map(line=>line.trim()).filter(Boolean).slice(0,3).find(line=>line.length<=300&&meaningfulAddress(line)&&/\d/.test(line))||'';}
  }
  if(name&&meaningfulAddress(address)&&content.includes(name)){
    const at=content.indexOf(address),context=at>=0?content.slice(Math.max(0,at-800),Math.min(content.length,at+address.length+1000)):address;
    return {name,address,extracted_from:'public_profile_text',evidence:'公开商户页面实际商户标题：\n'+name+'\n地址所在连续原文片段：\n'+context};
  }
  return {restricted:true,reason:'merchant_name_and_address_not_readable'};
}

// Shared with ordinary public-page reads so the same main-merchant selector
// and retained field receipt are used there as in the place-search tool.
export function parsePublicPlacePage(html,uri,{query='',city=''}={}) {
  const allowed=publicMapUrl(uri);
  if(!allowed||typeof html!=='string'||Buffer.byteLength(html)>4*1024*1024)return {restricted:true,reason:'not_a_readable_public_place_page'};
  return {...profileFromHtml(html,allowed),identity_status:'identity_unresolved',query,city};
}

export async function searchPublicPlaces(root,{item_id,query,city,limit=3}={},deps={}) {
  if(typeof item_id!=='string'||!item_id.trim()||item_id.length>300||typeof query!=='string'||!query.trim()||query.length>200||typeof city!=='string'||!city.trim()||city.length>100||!Number.isInteger(limit)||limit<1||limit>3)return states('invalid_request',{reason:'item_id_query_city_and_limit_1_to_3_required'});
  if(typeof deps.search!=='function'||typeof deps.read!=='function')return states('not_configured',{reason:'public_map_search_and_read_transports_required'});
  root=path.resolve(root);query=query.trim();city=city.trim();
  const clock=deps.now||Date.now,wait=deps.sleep||sleep,directory=path.join(root,'maps'),cacheDir=path.join(directory,'public-cache'),stateFile=path.join(directory,'public-state.json');
  const deadline=clock()+120000;
  // Injected transports must honor these bounds, including their own fallback
  // attempts. No detached Promise.race leaves late reads running after return.
  const transportOptions=(maximum=20000)=>{const remaining=deadline-clock();return remaining>=1000?{timeout:Math.min(maximum,remaining),deadline,signal:AbortSignal.timeout(Math.min(maximum,remaining))}:null;};
  const searchQuery=query+' '+city+' 地址 地图';
  const cacheFile=path.join(cacheDir,digest(JSON.stringify({version:3,query,city,limit}))+'.json'),coverage={query,city,max_pages:limit,search_query:searchQuery,candidate_only:true};
  try {
    fs.mkdirSync(cacheDir,{recursive:true,mode:0o700});
    return await withFileLock(path.join(directory,'public-provider.lock'),async()=>{
      const cached=readJson(cacheFile);if(cached.expires_at>clock()&&cached.result?.provider==='public_maps')return {...cached.result,cached:true};
      const state=readJson(stateFile);if(state.day!==dayAt(clock())){state.day=dayAt(clock());state.items={};}state.items||={};
      const itemHash=digest(item_id);
      if(Number(state.items[itemHash]||0)>=3)return states('deferred',{reason:'item_public_map_page_budget_exhausted',retry_at:stamp(nextDay(clock())),coverage});
      const firstOptions=transportOptions();if(!firstOptions)return states('deferred',{reason:'public_map_deadline_exhausted',retry_at:stamp(clock()+60000),coverage});
      let found;try{found=await deps.search(searchQuery,firstOptions);}catch{return states('transient_error',{reason:'public_map_search_unavailable',coverage});}
      let rawResults=Array.isArray(found)?found:found?.results||[];
      const searchQueries=[searchQuery];
      const readableRank=entry=>{const uri=publicMapUrl(entry?.url||entry?.uri);if(!uri)return 3;const host=new URL(uri).hostname;return ['guide.michelin.com','gs.ctrip.com','you.ctrip.com'].includes(host)?0:['poi.mapbar.com','ditu.city8.com'].includes(host)?1:2;};
      // Generic official-map results are frequently JavaScript shells. Discover
      // static merchant directories before spending the three-page read budget.
      if(!rawResults.some(entry=>readableRank(entry)<2&&discoveryRelevance(entry,query,city).relevant)){
        const fallback=query.slice(0,70)+' '+city+' (site:poi.mapbar.com OR site:ditu.city8.com OR site:guide.michelin.com OR site:you.ctrip.com/food OR site:gs.ctrip.com/html5/you/foods/fooddetail)';
        searchQueries.push(fallback);
        const options=transportOptions();
        if(options)try{const extra=await deps.search(fallback,options);rawResults=[...rawResults,...(Array.isArray(extra)?extra:extra?.results||[])];}catch{}
      }
      const selected=[],seen=new Set();
      const ranked=rawResults.map((entry,index)=>({entry,index,rank:readableRank(entry),relevance:discoveryRelevance(entry,query,city)})).sort((a,b)=>b.relevance.nameScore-a.relevance.nameScore||b.relevance.cityScore-a.relevance.cityScore||a.rank-b.rank||a.index-b.index);
      for(const {entry,relevance} of ranked){const uri=publicMapUrl(entry?.url||entry?.uri),key=uri&&canonicalSearchKey(uri);if(!uri||seen.has(key))continue;seen.add(key);selected.push({uri,title:scalar(entry.title).slice(0,300),snippet:scalar(entry.snippet||entry.description).slice(0,500),relevance});if(selected.length>=limit)break;}
      const candidates=[],sources=[],attempts=[],retainedPois=new Set();let deferredReason;
      for(const entry of selected){
        const candidate={id:null,name:merchantName(entry.title)||query,map_url:entry.uri,state:'discovered_only',identity_status:'identity_unresolved',evidence_state:'not_read',discovery:{title:entry.title,snippet:entry.snippet,search_snippet_only:true,relevance:entry.relevance}};
        if(Number(state.items[itemHash]||0)>=3){candidate.evidence_state='deferred';candidates.push(candidate);break;}
        const delay=Math.max(0,Number(state.last_read_at||0)+1000-clock());if(delay)await wait(delay);
        const options=transportOptions();if(!options){candidate.evidence_state='deferred';candidates.push(candidate);break;}
        state.last_read_at=clock();state.items[itemHash]=Number(state.items[itemHash]||0)+1;atomicJson(stateFile,state);
        let page,readFailed=false,readErrorCode,renderUsed=false,rendererReceipt;
        try{page=await deps.read(entry.uri,options);}catch(error){readFailed=true;readErrorCode=typeof error?.code==='string'&&/^[A-Z0-9_.-]{1,50}$/i.test(error.code)?error.code:undefined;}
        let finalUri=publicMapUrl(page?.final_uri||page?.uri||entry.uri),html=typeof page?.html==='string'?page.html:'',profile;
        if(!readFailed&&finalUri&&html&&Buffer.byteLength(html)<=4*1024*1024)profile=profileFromHtml(html,finalUri);
        const renderAllowed=readFailed||profile?.reason==='merchant_name_and_address_not_readable';
        if(renderAllowed&&typeof deps.render==='function'){
          const renderOptions=transportOptions(25000);
          if(!renderOptions){candidate.evidence_state='deferred';candidates.push(candidate);break;}
          let rendered;try{rendered=await deps.render(entry.uri,renderOptions);}catch{}
          if(['busy','deferred'].includes(rendered?.state)){
            candidate.evidence_state=rendered.state;candidates.push(candidate);deferredReason='public_map_renderer_'+rendered.state;
            attempts.push({uri:entry.uri,state:rendered.state,reason:deferredReason,...(readErrorCode?{read_error_code:readErrorCode}:{})});
            // A busy shared browser has not read this place. Leave room for a
            // later real read instead of exhausting today's page allowance.
            state.items[itemHash]=Math.max(0,Number(state.items[itemHash]||0)-1);atomicJson(stateFile,state);break;
          }
          renderUsed=true;rendererReceipt=rendered?.coverage;
          page=rendered;finalUri=publicMapUrl(page?.final_uri||page?.uri||entry.uri);html=typeof page?.html==='string'?page.html:'';
          profile=(!rendered?.state||rendered.state==='retrieved')&&finalUri&&html&&Buffer.byteLength(html)<=4*1024*1024?profileFromHtml(html,finalUri):{restricted:true,reason:'public_map_browser_page_unreadable'};
        }
        if(!finalUri||!html||Buffer.byteLength(html)>4*1024*1024||!profile){candidate.evidence_state='restricted';candidates.push(candidate);attempts.push({uri:entry.uri,state:'restricted',reason:readFailed?'public_map_page_read_failed':!finalUri?'redirect_not_a_public_map_place':'public_map_page_unreadable',...(readErrorCode?{read_error_code:readErrorCode}:{})});continue;}
        const poiKey=canonicalSearchKey(finalUri);if(retainedPois.has(poiKey)){attempts.push({uri:finalUri,state:'redundant',reason:'same_public_place_already_read'});continue;}
        if(profile.restricted){candidate.evidence_state='restricted';candidates.push(candidate);attempts.push({uri:finalUri,state:'restricted',reason:profile.reason,render_used:renderUsed,...(readErrorCode?{read_error_code:readErrorCode}:{})});continue;}
        const text=profile.evidence,sourceId='research_'+digest('public_maps|'+finalUri+'|'+text).slice(0,16),retrievedAt=stamp(clock());
        retainedPois.add(poiKey);
        Object.assign(candidate,{id:finalUri,name:profile.name,address:profile.address,...(profile.telephone?{telephone:profile.telephone}:{}),place_url:finalUri,map_url:finalUri,source_id:sourceId,evidence_state:'retrieved'});
        const publisher=new URL(finalUri).hostname;
        candidates.push(candidate);sources.push({id:sourceId,kind:'external_page',uri:finalUri,role:'third_party_reference',state:'retrieved',text,coverage:{provider:'public_maps',publisher,third_party_directory:['poi.mapbar.com','ditu.city8.com'].includes(publisher),candidate_only:true,identity_confirmed:false,parser:profile.extracted_from,query_city:city,actual_page_read:true,...(renderUsed?{actual_dom:true,renderer_receipt:rendererReceipt||null}:{})},sha256:digest(text),retrieved_at:retrievedAt,retrieval_method:renderUsed?'public_map_browser_dom':'public_map_merchant_page_html'});
        attempts.push({uri:finalUri,state:'retrieved',source_id:sourceId,...(renderUsed?{render_used:true}:{}),...(readErrorCode?{read_error_code:readErrorCode}:{})});
      }
      const deadlineExhausted=clock()>=deadline||candidates.some(candidate=>candidate.evidence_state==='deferred')&&!deferredReason;
      const output=states(sources.length?'retrieved':deadlineExhausted||deferredReason?'deferred':candidates.length?'restricted':'discovered_only',{candidates,sources,attempts,coverage:{...coverage,search_queries:searchQueries,selected_pages:selected.length,read_pages:attempts.length,deadline_exhausted:deadlineExhausted},reason:deferredReason|| (deadlineExhausted?'public_map_deadline_or_page_budget_exhausted':sources.length?undefined:candidates.length?'public_merchant_pages_require_verification_or_are_unreadable':'no_public_map_place_pages_discovered'),...(deferredReason?{retry_at:stamp(clock()+60000)}:{}),retrieved_at:stamp(clock())});
      if(!deferredReason)atomicJson(cacheFile,{expires_at:clock()+(sources.length?86400000:900000),result:output});
      return output;
    },{timeout:15000});
  }catch{return states('deferred',{reason:'public_map_state_temporarily_unavailable',retry_at:stamp(clock()+60000),coverage});}
}
