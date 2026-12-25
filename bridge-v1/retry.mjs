// Vendor-neutral failure contract. No credentials or raw upstream logs go into health.
export const failureKinds=new Set(['quota','capacity','network','login_required','executor','validation']);
const messages={quota:'模型额度暂时耗尽',capacity:'模型服务暂时繁忙',network:'模型连接中断或超时',login_required:'AI 执行器需要重新登录',executor:'AI 执行器未正常完成',validation:'解读结果未通过格式或证据校验'};
export function classifyFailure(value){
 const text=typeof value==='string'?value:JSON.stringify(value||'');
 if(/invalid_grant|authentication|not authenticated|unauthenticated|login_required|需要重新登录/i.test(text))return 'login_required';
 if(/429|RESOURCE_EXHAUSTED|quota.*(?:reached|exhaust|exceed)|额度.*(?:耗尽|不足)/i.test(text))return 'quota';
 if(/503|No capacity available|capacity unavailable|UNAVAILABLE/i.test(text))return 'capacity';
 if(/\bEOF\b|ECONNRESET|ETIMEDOUT|ENETUNREACH|fetch failed|timed? out|connection.*(?:ended|closed|failed)|stream (?:was )?interrupted|stream reading error/i.test(text))return 'network';
 return 'executor';
}
export function failureInfo(kind,{retry_at,model,pool}={},attempt=1,now=Date.now(),random=Math.random){
 if(!failureKinds.has(kind))kind='executor';
 const base={quota:1800,capacity:300,network:120,login_required:1800,executor:600,validation:300}[kind];
 const delay=Math.min(3600,base*2**Math.min(5,Math.max(0,attempt-1)))*(1+random()*0.2);
 const explicit=Date.parse(retry_at);
 const retry=Number.isFinite(explicit)&&explicit>now?Math.min(explicit,now+7*86400000):now+delay*1000;
 return {kind,message:messages[kind],retry_at:new Date(retry).toISOString(),...(typeof model==='string'?{model:model.slice(0,100)}:{}),...(typeof pool==='string'?{pool:pool.slice(0,50)}:{})};
}
export function healthFor(info,worker){return {status:info.kind==='login_required'?'login_required':'waiting',reason:info.kind,message:info.message,retry_at:info.retry_at,model:info.model,pool:info.pool,worker,updated_at:new Date().toISOString()};}
