// Select the user's ordinary direct/proxy paths for public pages. Never rotates
// proxies, changes TLS validation, retries rate limits, or carries login cookies.
const directDomains=['ctrip.com','c-ctrip.com','amap.com','gaode.com','baidu.com','sogou.com','city8.com','mapbar.com'];
const privateHeaders=headers=>Object.keys(headers||{}).some(key=>/^(?:cookie|authorization|proxy-authorization)$/i.test(key));
export function publicRoutes(uri,{proxy,headers}={}){
 const u=new URL(uri);if(!['https:','http:'].includes(u.protocol)||u.username||u.password)throw Error('Unsupported public page URL');
 if(privateHeaders(headers))throw Error('Public page routing cannot carry authenticated headers');
 const domestic=directDomains.some(host=>u.hostname===host||u.hostname.endsWith('.'+host));
 return proxy?(domestic?['direct','proxy']:['proxy','direct']):['direct'];
}
function retryable(error){
 const m=String(error?.message||error);if(/HTTP (?:401|407|412|429|451|567)\b/.test(m))return false;
 return /HTTP 403\b|transport failed (?:5|6|7|28|35)\b|ENOTFOUND|EAI_AGAIN|ECONN|ENET|fetch failed|TLS|timed? ?out|timeout|aborted/i.test(m);
}
export async function readPublicBody(uri,options={},deps={}){
 if(typeof deps.read!=='function')throw Error('A bounded public-page reader is required');
 const clock=deps.now||Date.now,proxy=deps.proxy??process.env.HTTPS_PROXY??process.env.https_proxy,timeout=Number(options.timeout)||20000;
 const deadline=Math.min(Number.isFinite(options.deadline)?options.deadline:Infinity,clock()+timeout),attempts=[];
 for(const route of publicRoutes(uri,{proxy,headers:options.headers})){
  const remaining=deadline-clock();if(remaining<1)throw Error('Source read deadline reached');
  const started=clock();
  try{const response=await deps.read(uri,{...options,route,deadline,timeout:remaining});attempts.push({route,state:'retrieved',http_status:response.status||null,elapsed_ms:clock()-started});return {...response,transport:{route,attempts}};}
  catch(error){attempts.push({route,state:'failed',http_status:Number(String(error?.message).match(/HTTP (\d+)/)?.[1])||null,elapsed_ms:clock()-started,error_code:typeof error?.code==='string'?error.code:String(error?.message||'').match(/transport failed (\d+)/)?.[1]||'public_read_failed'});if(!retryable(error)||clock()>=deadline||route===publicRoutes(uri,{proxy,headers:options.headers}).at(-1)){error.coverage={...error.coverage,transport:{attempts}};throw error;}}
 }
 throw Error('Public page transport unavailable');
}
