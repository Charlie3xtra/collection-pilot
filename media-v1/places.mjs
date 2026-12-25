// High-level callers must resolve identity before promoting a POI candidate to
// a saved restaurant/location. This adapter only retrieves provider candidates.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {lookup as dnsLookup} from 'node:dns/promises';
import {privateAddress} from './evidence.mjs';
import {atomicJson,readJson,withFileLock} from './state-file.mjs';

const endpoint='https://restapi.amap.com/v3/place/text';
const host='restapi.amap.com';
const version=1;
const cacheMs=24*60*60*1000;
const bodyLimit=1024*1024;
const itemLimit=3;
const identityMessage='地图搜索返回候选地点，不代表已确认与收藏中的店铺是同一对象；需要结合门头、地址、作者或其他线索消歧。';
const digest=value=>createHash('sha256').update(value).digest('hex');
const scalar=value=>typeof value==='string'?value.trim():typeof value==='number'&&Number.isFinite(value)?String(value):'';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const dayAt=ms=>new Date(ms+8*3600000).toISOString().slice(0,10);
const nextDay=ms=>Date.parse(dayAt(ms)+'T00:00:00+08:00')+86400000;
const stamp=ms=>new Date(ms).toISOString();
const configurationCodes=new Set(['10001','10002','10005','10006','10007','10008','10009','10011','10012','10013','10041']);
const dailyCodes=new Set(['10003','10044','10045']);
const minuteCodes=new Set(['10004','10014','10015','10019','10020','10021','10029']);
const manualCodes=new Set(['10010','10026','40000','40002','40003']);
const officialInfo={10001:'INVALID_USER_KEY',10002:'SERVICE_NOT_AVAILABLE',10003:'DAILY_QUERY_OVER_LIMIT',10004:'ACCESS_TOO_FREQUENT',10005:'INVALID_USER_IP',10006:'INVALID_USER_DOMAIN',10007:'INVALID_USER_SIGNATURE',10008:'INVALID_USER_SCODE',10009:'USERKEY_PLAT_NOMATCH',10010:'IP_QUERY_OVER_LIMIT',10011:'NOT_SUPPORT_HTTPS',10012:'INSUFFICIENT_PRIVILEGES',10013:'USER_KEY_RECYCLED',10014:'QPS_HAS_EXCEEDED_THE_LIMIT',10015:'GATEWAY_TIMEOUT',10016:'SERVER_IS_BUSY',10017:'RESOURCE_UNAVAILABLE',10019:'CQPS_HAS_EXCEEDED_THE_LIMIT',10020:'CKQPS_HAS_EXCEEDED_THE_LIMIT',10021:'CUQPS_HAS_EXCEEDED_THE_LIMIT',10026:'INVALID_REQUEST',10029:'ABROAD_DAILY_QUERY_OVER_LIMIT',10041:'NO_EFFECTIVE_INTERFACE',10044:'USER_DAILY_QUERY_OVER_LIMIT',10045:'USER_ABROAD_DAILY_QUERY_OVER_LIMIT',20000:'INVALID_PARAMS',20001:'MISSING_REQUIRED_PARAMS',20002:'ILLEGAL_REQUEST',20011:'INSUFFICIENT_ABROAD_PRIVILEGES',20012:'ILLEGAL_CONTENT',40000:'QUOTA_PLAN_RUN_OUT',40002:'SERVICE_EXPIRED',40003:'ABROAD_QUOTA_PLAN_RUN_OUT'};

function result(state,extra={}) {
  return {provider:'amap',state,identity_status:'identity_unresolved',identity_message:identityMessage,cached:false,candidates:[],sources:[],...extra};
}

function credential(root,env) {
  let config={};
  try{const file=path.join(root,'maps-config.json');if(fs.existsSync(file))config=JSON.parse(fs.readFileSync(file,'utf8'));}
  catch{return {error:'maps_config_invalid_json'};}
  const key=scalar(env.AMAP_WEB_KEY||config?.amap_web_key);
  if(!key)return {error:'amap_web_key_missing'};
  // Web-service keys are opaque strings. Reject control characters and obvious
  // URL fragments locally; never reflect the rejected value into an error.
  if(!/^[a-zA-Z0-9_-]{16,128}$/.test(key))return {error:'amap_web_key_invalid_format'};
  return {key};
}

function scrub(value,key) {
  if(typeof value==='string')return value.replaceAll(key,'[redacted]').replaceAll(encodeURIComponent(key),'[redacted]');
  if(Array.isArray(value))return value.map(v=>scrub(v,key));
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([name,v])=>[name,scrub(v,key)]));
  return value;
}

function location(value) {
  const text=scalar(value);
  if(!/^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(text))return null;
  const [lng,lat]=text.split(',').map(Number);
  return lng>=-180&&lng<=180&&lat>=-90&&lat<=90?{lng,lat,coordinate_system:'gcj02'}:null;
}

function available(value) {
  const text=scalar(value);
  return text&&!/^(?:暂无|未知|不详|无|--|null|undefined)$/i.test(text)?text:'';
}

function normalizedPoi(poi,key) {
  const raw={};
  for(const field of ['id','name','address','pname','cityname','adname','pcode','citycode','adcode','location','tel','type','typecode']) {
    const text=scalar(poi?.[field]);if(text)raw[field]=scrub(text.slice(0,1000),key);
  }
  const cost=available(poi?.biz_ext?.cost);
  if(cost)raw.biz_ext={cost:scrub(cost.slice(0,200),key)};
  // v3 search does not promise opening hours. Preserve them only if the actual
  // response provides an explicit value; do not infer them from categories.
  const hours=available(poi?.opening_hours)||available(poi?.opentime)||available(poi?.biz_ext?.open_time)||available(poi?.biz_ext?.opentime)||available(poi?.business?.opentime_today);
  if(hours)raw.opening_hours=scrub(hours.slice(0,500),key);
  return raw;
}

function mapUrl(candidate,requestedCity) {
  if(candidate.location)return 'https://uri.amap.com/marker?'+new URLSearchParams({position:candidate.location.lng+','+candidate.location.lat,name:candidate.name,coordinate:'gaode',src:'forms-archive',callnative:'0'});
  return 'https://uri.amap.com/search?'+new URLSearchParams({keyword:candidate.name,city:candidate.city||requestedCity,src:'forms-archive',callnative:'0'});
}

function extractPois(pois,{uri,city,limit,key,retrievedAt}) {
  const candidates=[],sources=[],seen=new Set();let discarded=0;
  for(const poi of pois.slice(0,limit)) {
    if(!poi||typeof poi!=='object'||Array.isArray(poi)){discarded++;continue;}
    const raw=normalizedPoi(poi,key);if(!raw.name){discarded++;continue;}
    const dedup=raw.id||JSON.stringify([raw.name,raw.address||'',raw.location||'']);
    if(seen.has(dedup))continue;seen.add(dedup);
    const text='高德 Web 服务 API 返回的地点候选。尚未与收藏中的店铺完成实体消歧。\n以下为本次实际返回的 POI 字段（缺失字段不作补全）：\n'+JSON.stringify(raw,null,2);
    const sourceId='research_'+digest('amap|'+uri+'|'+text).slice(0,16);
    const candidate={id:raw.id||null,name:raw.name,address:raw.address||null,province:raw.pname||null,city:raw.cityname||null,district:raw.adname||null,identity_status:'identity_unresolved',source_id:sourceId};
    if(raw.tel)candidate.telephone=raw.tel;
    const point=location(raw.location);if(point)candidate.location={...point,status:'source_claim',source_ids:[sourceId]};
    if(raw.biz_ext?.cost)candidate.price={text:raw.biz_ext.cost,currency:'CNY',basis:'provider_average_cost',note:'高德人均消费字段，不等于当前成交价或本次视频价格',source_id:sourceId};
    if(raw.opening_hours)candidate.opening_hours=raw.opening_hours;
    candidate.map_url=mapUrl(candidate,city);
    candidates.push(candidate);
    sources.push({id:sourceId,kind:'external_page',uri,role:'third_party_reference',state:'retrieved',text,coverage:{provider:'amap',poi_id:raw.id||null,candidate_only:true,identity_confirmed:false,query_city:city,citylimit:true,page:1,limit,selected_fields_only:true,coordinate_system:point?'gcj02':null,credential_removed:true},sha256:digest(text),retrieved_at:retrievedAt,retrieval_method:'amap_web_service_key_api_v3_place_text'});
  }
  return {candidates,sources,discarded};
}

async function publicHost(lookup) {
  let timer;
  const addresses=await Promise.race([lookup(host,{all:true}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('DNS timeout')),6000);timer.unref();})]).finally(()=>clearTimeout(timer));
  if(!Array.isArray(addresses)||!addresses.length||addresses.some(entry=>!entry?.address||privateAddress(entry.address)))throw Object.assign(new Error('Non-public provider DNS'),{providerDnsRestricted:true});
}

async function responseJson(response) {
  const declared=Number(response.headers?.get('content-length'));
  if(Number.isFinite(declared)&&declared>bodyLimit)throw new Error('Body limit');
  const chunks=[];let size=0;
  if(!response.body)throw new Error('Missing body');
  for await(const chunk of response.body){size+=chunk.byteLength;if(size>bodyLimit)throw new Error('Body limit');chunks.push(chunk);}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function searchPlaces(root,{item_id,query,city,limit=3}={},deps={}) {
  root=path.resolve(root);
  const clock=deps.now||Date.now,wait=deps.sleep||sleep,fetcher=deps.fetch||globalThis.fetch,lookup=deps.lookup||dnsLookup,env=deps.env||process.env;
  if(typeof item_id!=='string'||!item_id.trim()||item_id.length>300||typeof query!=='string'||!query.trim()||query.length>200||typeof city!=='string'||!city.trim()||city.length>100||!Number.isInteger(limit)||limit<1||limit>5)return result('invalid_request',{reason:'item_id_query_city_and_limit_1_to_5_required'});
  query=query.trim();city=city.trim();
  const config=credential(root,env);if(config.error)return result('not_configured',{reason:config.error});
  const key=config.key;
  if([item_id,query,city].some(value=>value.includes(key)))return result('invalid_request',{reason:'credential_must_not_be_used_as_search_text'});
  const request=new URL(endpoint);
  for(const [name,value] of Object.entries({keywords:query,city,citylimit:'true',offset:String(limit),page:'1',extensions:'all',output:'JSON'}))request.searchParams.set(name,value);
  // This URL is derived from the actual request before the credential is added.
  // It includes every non-secret parameter; no fabricated POI document URL.
  const publicUri=request.href;request.searchParams.set('key',key);
  const requestHash=digest(publicUri),itemHash=digest(item_id),directory=path.join(root,'maps'),cacheDirectory=path.join(directory,'amap-cache');
  const stateFile=path.join(directory,'amap-state.json'),cacheFile=path.join(cacheDirectory,requestHash+'.json');
  const coverage={city,citylimit:true,page:1,limit,request_uri:publicUri};
  try {
    fs.mkdirSync(cacheDirectory,{recursive:true,mode:0o700});
    return await withFileLock(path.join(directory,'amap-provider.lock'),async()=>{
      let time=clock();
      const cached=readJson(cacheFile);
      if(cached.version===version&&cached.request_uri===publicUri&&cached.expires_at>time&&cached.result?.state==='retrieved')return scrub({...cached.result,cached:true},key);
      let state=readJson(stateFile);if(state.version!==version)state={version};
      if(state.usage?.day!==dayAt(time))state.usage={day:dayAt(time),items:{}};
      state.usage.items||={};
      if(state.block?.manual)return result('restricted',{reason:state.block.reason,provider_code:state.block.provider_code,manual_action_required:true,coverage});
      if(state.block?.retry_at&&Date.parse(state.block.retry_at)>time)return result('deferred',{reason:state.block.reason,provider_code:state.block.provider_code,retry_at:state.block.retry_at,coverage});
      delete state.block;
      if(Number(state.usage.items[itemHash]||0)>=itemLimit)return result('deferred',{reason:'item_daily_request_budget_exhausted',retry_at:stamp(nextDay(time)),coverage});
      try{await publicHost(lookup);}catch(error){return result(error?.providerDnsRestricted?'restricted':'transient_error',{reason:error?.providerDnsRestricted?'provider_dns_not_public':'provider_dns_unavailable',coverage});}
      const delay=Math.max(0,Number(state.last_request_at||0)+1000-clock());
      if(delay)await wait(delay);
      time=clock();
      // The lock remains held through transport and response parsing. Record the
      // issue time before fetch so a crash cannot evade the cross-process rate.
      if(state.usage.day!==dayAt(time))state.usage={day:dayAt(time),items:{}};
      state.last_request_at=time;state.usage.items[itemHash]=Number(state.usage.items[itemHash]||0)+1;
      atomicJson(stateFile,state);
      const blocked=(code,reason,{manual=false,retryAt=clock()+60000,stateName='deferred'}={})=>{
        state.block={reason,provider_code:code,...(manual?{manual:true}:{retry_at:stamp(retryAt)})};atomicJson(stateFile,state);
        return result(stateName,{reason,...(code?{provider_code:code,provider_info:officialInfo[code]||'PROVIDER_ERROR'}:{}),...(manual?{manual_action_required:true}:{retry_at:state.block.retry_at}),coverage});
      };
      let response,data;
      try {
        response=await fetcher(request.href,{method:'GET',redirect:'error',signal:AbortSignal.timeout(15000),headers:{Accept:'application/json','User-Agent':'FormsPersonalArchive/2.0'}});
        if(response.status===429)return blocked(null,'provider_http_rate_limit');
        if(!response.ok)return blocked(null,response.status>=500?'provider_http_unavailable':'provider_http_request_rejected',{stateName:response.status>=500?'transient_error':'restricted'});
        data=await responseJson(response);
      }catch{return blocked(null,'provider_transport_or_response_error',{stateName:'transient_error'});}
      const code=/^\d{5}$/.test(String(data?.infocode))?String(data.infocode):null;
      if(String(data?.status)!=='1'||code!=='10000') {
        if(configurationCodes.has(code))return result('not_configured',{reason:'amap_key_or_service_configuration_invalid',provider_code:code,provider_info:officialInfo[code],coverage});
        if(dailyCodes.has(code))return blocked(code,'provider_daily_quota_exhausted',{retryAt:nextDay(clock())});
        if(minuteCodes.has(code))return blocked(code,'provider_rate_limit',{retryAt:Math.floor(clock()/60000)*60000+60000});
        if(manualCodes.has(code))return blocked(code,'provider_requires_manual_restore',{manual:true,stateName:'restricted'});
        if(code&&code.startsWith('200'))return result('restricted',{reason:'provider_query_rejected',provider_code:code,provider_info:officialInfo[code]||'PROVIDER_PARAMETER_ERROR',coverage});
        return blocked(code,'provider_response_not_successful',{stateName:'transient_error'});
      }
      if(!Array.isArray(data.pois))return blocked(null,'provider_pois_shape_invalid',{stateName:'transient_error'});
      const retrievedAt=stamp(clock()),parsed=extractPois(data.pois,{uri:publicUri,city,limit,key,retrievedAt});
      const output=scrub(result('retrieved',{...parsed,reason:parsed.candidates.length?undefined:data.pois.length?'provider_candidates_missing_names':'no_candidates_returned',coverage:{...coverage,returned_pois:data.pois.length,candidate_count:parsed.candidates.length,reported_total:scalar(data.count)||null},retrieved_at:retrievedAt}),key);
      if(JSON.stringify(output).includes(key))return result('restricted',{reason:'credential_redaction_failed'});
      atomicJson(cacheFile,{version,request_uri:publicUri,expires_at:clock()+cacheMs,result:output});
      return output;
    },{timeout:30000});
  }catch{return result('deferred',{reason:'provider_state_temporarily_unavailable',retry_at:stamp(clock()+60000),coverage});}
}
