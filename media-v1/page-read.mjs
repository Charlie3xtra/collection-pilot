// Readability classification only: this never solves a challenge or logs in.
const entities=value=>String(value||'').replace(/&#(x[0-9a-f]+|\d+);/gi,(_,n)=>{const c=n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):Number(n);return c>0&&c<=0x10ffff?String.fromCodePoint(c):' ';}).replace(/&(?:amp|quot|apos|nbsp|lt|gt);/gi,s=>({'&amp;':'&','&quot;':'"','&apos;':"'",'&nbsp;':' ','&lt;':'<','&gt;':'>'}[s.toLowerCase()]));
const visible=value=>entities(String(value||'').replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]*>/g,' ')).replace(/\s+/g,' ').trim();

export function classifyPage({html='',text,title,status=200}={}){
 const raw=String(html),body=typeof text==='string'?text:visible(raw),heading=visible(title??raw.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]??'');
 const result=(state,reason)=>({state,reason,title:heading.slice(0,300),characters:body.length});
 if([401,403,412,429,451,567].includes(Number(status)))return result('restricted','http_access_restricted');
 const titleChallenge=/(?:^|[-—|:：]\s*)(?:just a moment[.!… ]*|access denied|security (?:check|verification)|verify (?:you are human|your identity)|checking your browser|attention required!?|安全验证|访问验证|人机验证|验证页面|访问异常|请稍候|请稍等)(?:\s*[-—|:：].*|[.!… ]*)$/i.test(heading);
 const instruction=/verify you are human|verifying (?:your browser|you are human)|checking your browser|complete (?:the|this) (?:security )?(?:check|challenge)|please (?:solve|complete).{0,30}(?:captcha|puzzle)|请完成.{0,12}(?:验证|拼图)|请进行.{0,12}验证|访问过于频繁|访问异常|人机验证|安全验证|before you continue to google|bots use duckduckgo too/i.test(body);
 const structuralChallenge=/<(?:form|iframe)\b[^>]*(?:action|src|id)\s*=\s*["'][^"']*(?:captcha|challenge|recaptcha|hcaptcha|verifycenter|verify[_/-]|security[_/-]check)/i.test(raw)||/<(?:div|input)\b[^>]*id\s*=\s*["'](?:cf-chl-[^"']*|challenge-form|captcha(?:[-_][^"']*)?)["']/i.test(raw);
 const article=/<article\b/i.test(raw)&&body.length>=500;
 const challengeRuntime=/<script\b[^>]*src\s*=\s*["'][^"']*(?:challenges\.cloudflare\.com|\/cdn-cgi\/challenge-platform\/|verifycenter|geetest)|<script\b[^>]*>[^<]{0,2000}(?:_cf_chl_opt|cf-chl-)/i.test(raw);
 if(titleChallenge||!article&&instruction&&(structuralChallenge||challengeRuntime))return result('restricted','verification_required');
 const loginTitle=/^(?:(?:用户|账号|帐号|帐号安全)\s*)?(?:登录|登入)(?:\s*[-—|:：].*)?$|^(?:sign in|log in|login)(?:\s*[-—|:：].*)?$/i.test(heading);
 const loginForm=/<input\b[^>]*type\s*=\s*["']?password\b/i.test(raw)&&/<form\b/i.test(raw);
 const loginPrompt=/请(?:先)?登录(?:后|以)|登录后(?:即可|才能|可)?(?:查看|访问)|sign in to (?:continue|view|access)|log in to (?:continue|view|access)/i.test(body);
 if(loginTitle||!article&&loginForm&&loginPrompt)return result('restricted','login_required');
 const noScript=visible((raw.match(/<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi)||[]).join(' '));
 const jsRequired=/enable javascript|please turn on javascript|javascript (?:is )?(?:required|disabled)|请启用.{0,15}javascript|请开启.{0,15}javascript/i.test(noScript+' '+body);
 if(jsRequired&&body.length<500||body.length<40&&/<script\b|id\s*=\s*["'](?:app|root|__next)["']/i.test(raw))return result('restricted','javascript_required');
 if(body.length<40)return result('empty','no_readable_body');
 return result('readable','readable_body');
}
