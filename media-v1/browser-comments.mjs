// Normal, read-only platform connector. It lets the logged-in website make its
// own requests; it does not construct signatures, solve challenges or post.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readJson,withFileLock,atomicJson} from './state-file.mjs';
import {materialDirectory} from './materials.mjs';

const clip=(value,n=600)=>String(value??'').slice(0,n);
const safeError=error=>clip(error?.message||error,400).replace(/https?:\/\/\S+/g,'[platform]');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const restricted=message=>({state:'restricted',comments:[],error:message,next_action:'平台要求登录或安全验证。请通过既有登录流程完成验证，之后显式重试；不会自动绕过。'});
const busy=()=>({state:'busy',comments:[],next_action:'已有采集或浏览器正在使用该平台 profile；稍后重试，不删除活动锁、不终止现有浏览器。'});
function relevance(text,query){
 const q=String(query).toLowerCase(),s=String(text).toLowerCase(),terms=q.split(/[\s,，、?？]+/).filter(t=>t.length>1);let n=terms.reduce((score,t)=>score+(s.includes(t)?5:0),0);
 if(/店名|地址|位置|地点|哪家|餐厅/.test(q)&&/哪家|哪里|哪儿|店|地址|位置|坐标/.test(s))n+=3;
 if(/配比|比例|用量|克|配方/.test(q)&&/多少|几克|比例|配方|用量/.test(s))n+=3;
 return n;
}
export function normalizeBrowserComments(rows,{url,author_id,limit=12}={}){
 const seen=new Set();return (Array.isArray(rows)?rows:[]).filter(c=>c&&/^\d+$/.test(String(c.cid||''))&&typeof c.text==='string'&&!seen.has(String(c.cid))&&seen.add(String(c.cid))).slice(0,Math.min(40,Math.max(1,limit))).map(c=>({id:String(c.cid),text:clip(c.text),author_id:c.user?.uid?String(c.user.uid):'',is_author:!!author_id&&String(c.user?.uid)===String(author_id),uri:url+'?comment_id='+encodeURIComponent(c.cid),count:Math.max(0,Number(c.reply_comment_total)||0),parent_id:c._parent_id?String(c._parent_id):undefined}));
}
export function replyCandidate(rows,query){return query?rows.filter(r=>r.count>0&&relevance(r.text,query)>0).sort((a,b)=>relevance(b.text,query)-relevance(a.text,query))[0]:null;}
export function shouldLoadNextPage({query,count,limit=12,has_more,pages}={}){return !!String(query||'').trim()&&count<Math.min(12,limit)&&!!has_more&&pages===1;}
export function scrollableCommentAncestor(entries,{viewport_width,min_matches=2}={}){
 return entries.find(e=>!e.document_scroller&&!['BODY','HTML'].includes(e.tag)&&e.level>0&&e.level<=10&&e.client_height>80&&e.scroll_height-e.client_height>16&&/auto|scroll/.test(e.overflow_y)&&e.matched_comments>=min_matches&&(/comment|reply/i.test(e.data_e2e||'')||e.width<viewport_width*.8));
}
async function scrollCommentsOnce(page,comments,{remaining}){
 const texts=comments.map(c=>c.text).filter(Boolean).slice(0,12);if(!texts.length)return {state:'not_loaded',reason:'尚无可定位的评论，未滚动整页。'};
 for(const text of texts.slice(0,3)){
  const exact=page.getByText(text,{exact:true});if(await exact.count()!==1||!await exact.isVisible().catch(()=>false))continue;
  const metrics=await exact.evaluate((node,texts)=>{const entries=[];let element=node;for(let level=1;level<=10&&element?.parentElement;level++){element=element.parentElement;const rect=element.getBoundingClientRect(),style=getComputedStyle(element),visibleText=element.innerText||'';entries.push({level,tag:element.tagName,data_e2e:element.getAttribute('data-e2e')||'',role:element.getAttribute('role')||'',client_height:element.clientHeight,scroll_height:element.scrollHeight,scroll_top:element.scrollTop,width:rect.width,overflow_y:style.overflowY,matched_comments:texts.filter(t=>visibleText.includes(t)).length,document_scroller:element===document.scrollingElement});}return {entries,viewport_width:window.innerWidth};},texts);
  const selected=scrollableCommentAncestor(metrics.entries,{viewport_width:metrics.viewport_width,min_matches:Math.min(2,texts.length)});if(!selected)continue;
  let container=exact;for(let n=0;n<selected.level;n++)container=container.locator('xpath=..');
  const movement=await container.evaluate(element=>{const before=element.scrollTop,max=Math.max(0,element.scrollHeight-element.clientHeight);const target=before>=max-1?Math.max(0,max-1):max;element.scrollTop=target;return {before,after:element.scrollTop,max};});
  return {state:movement.before===movement.after?'not_loaded':'scrolled',method:'single_comment_container_scroll',container:{tag:selected.tag,data_e2e:selected.data_e2e,role:selected.role,matched_comments:selected.matched_comments},...movement};
 }
 return {state:'not_loaded',reason:'评论无法唯一定位，或未找到评论内部滚动容器；未滚动整页。'};
}
export function parsePlatformResponse(value,{itemId,requestUrl,replyParent}={}){
 let u;try{u=new URL(requestUrl);}catch{return {state:'ignored'};}
 if(u.hostname!=='www.douyin.com')return {state:'ignored'};
 const isReply=u.pathname==='/aweme/v1/web/comment/list/reply/',isList=u.pathname==='/aweme/v1/web/comment/list/';if(!isReply&&!isList)return {state:'ignored'};
 if(String(u.searchParams.get(isReply?'item_id':'aweme_id'))!==String(itemId))return {state:'ignored'};
 if(isReply&&(!replyParent||u.searchParams.get('comment_id')!==String(replyParent)))return {state:'ignored'};
 if(!value||value.status_code!==0||!Array.isArray(value.comments))return {state:'restricted',error:'页面评论请求未返回可读评论，可能要求登录或验证。'};
 return {state:'retrieved',isReply,comments:value.comments.slice(0,40),cursor:value.cursor,has_more:!!value.has_more};
}
export function extractMediaPointers(value,itemId){
 const a=value?.aweme_detail;if(!a||String(a.aweme_id)!==String(itemId))return null;
 const playbackUrls=[...new Set(a.video?.play_addr?.url_list||[])].filter(uri=>{try{const u=new URL(uri);return u.protocol==='https:'&&!u.username&&!u.password&&['douyinvod.com','douyin.com','douyincdn.com','byteoversea.com','byteimg.com','ibytedtos.com','snssdk.com'].some(h=>u.hostname===h||u.hostname.endsWith('.'+h));}catch{return false;}}).slice(0,3);
 return playbackUrls.length?{playbackUrls,durationSeconds:(Number(a.video?.duration)||0)/1000}:null;
}
export function embeddedMediaPointers(raw,itemId){
 if(typeof raw!=='string'||raw.length>2*1024*1024)return null;let data;try{data=JSON.parse(raw.trim());}catch{try{data=JSON.parse(decodeURIComponent(raw.trim()));}catch{return null;}}
 const pending=[data];let visited=0;
 while(pending.length&&visited++<10000){const value=pending.pop();if(!value||typeof value!=='object')continue;const result=extractMediaPointers({aweme_detail:value},itemId);if(result)return {...result,method:'normal_webpage_embedded_state'};for(const child of Object.values(value).slice(0,100))if(child&&typeof child==='object')pending.push(child);}
 return null;
}
async function hasGate(page){
 for(const selector of ['iframe[src*="captcha"]','iframe[src*="verifycenter"]','[id*="captcha"]','[class*="captcha_verify"]']){
  const loc=page.locator(selector);if(await loc.count()&&await loc.first().isVisible().catch(()=>false))return 'captcha';
 }
 const dialogs=page.getByRole('dialog');for(let i=0;i<Math.min(3,await dialogs.count());i++){const d=dialogs.nth(i);if(await d.isVisible().catch(()=>false)&&/扫码登录|验证码登录|手机号登录|请先登录|安全验证|拖动滑块/.test(await d.innerText().catch(()=>'')))return 'login_or_verification';}
 const gateText=page.getByText(/^(?:请完成安全验证|请通过验证后继续|拖动滑块完成拼图|请先登录后查看评论)$/);if(await gateText.count()&&await gateText.first().isVisible().catch(()=>false))return 'verification';return null;
}
async function openReplies(page,parent,{remaining}){
 const exact=page.getByText(parent.text,{exact:true});if(await exact.count()!==1)return {state:'not_loaded',reason:'父评论无法在当前页面唯一定位，未点击其他评论。'};
 let container=exact;const replyLabel=/(?:展开|查看).{0,8}(?:条)?回复|^共\s*\d+\s*条回复$|^\d+\s*条回复$/;
 for(let level=0;level<5;level++){
  container=container.locator('xpath=..');const controls=container.getByText(replyLabel);const count=await controls.count();
  if(count===1){const control=controls.first();if(await control.isVisible().catch(()=>false)){await control.click({timeout:Math.min(3000,remaining())});return {state:'clicked',parent_id:parent.id};}}
 }
 return {state:'not_loaded',reason:'当前父评论没有可唯一识别的“展开回复”控件；未点击回复输入框。'};
}
async function observePage(context,{url,itemId,query,author_id,limit,deadline}){
 const remaining=()=>Math.max(1,deadline-Date.now());const page=await context.newPage();const rows=[],pending=new Set(),events=[];let replyParent=null,listRequests=0,listAttempts=0,listPageBudget=1,replyRequests=0,gate=null,media_pointers=null;
 const output=value=>({...value,media_pointers});
 const coverage={method:'browser_platform_response',entry:url,top_level_pages:0,top_level_seen:0,retained_limit:limit,reply_branch:'not_requested',complete:false,media_download:'blocked'};
 await page.route('**/*',async route=>{
  const request=route.request();let u;try{u=new URL(request.url());}catch{return route.abort();}
  if(request.resourceType()==='media'||/(?:^|\.)(?:douyinvod\.com|douyincdn\.com|byteoversea\.com)$/.test(u.hostname))return route.abort();
  if(u.hostname==='www.douyin.com'&&u.pathname==='/aweme/v1/web/comment/list/'&&u.searchParams.get('aweme_id')===itemId){listAttempts++;if(listRequests>=listPageBudget||listRequests>0&&String(u.searchParams.get('cursor'))!==String(coverage.next_cursor))return route.abort();listRequests++;}
  if(u.hostname==='www.douyin.com'&&u.pathname==='/aweme/v1/web/comment/list/reply/'){
   if(!replyParent||u.searchParams.get('comment_id')!==replyParent||++replyRequests>1)return route.abort();
  }
  return route.continue();
 });
 const onResponse=response=>{
  const requestUrl=response.url();let u;try{u=new URL(requestUrl);}catch{return;}
  if(u.hostname!=='www.douyin.com'||!['/aweme/v1/web/comment/list/','/aweme/v1/web/comment/list/reply/','/aweme/v1/web/aweme/detail/'].includes(u.pathname))return;
  const task=(async()=>{
   if(!response.ok()){events.push({route:u.pathname,state:'restricted',http_status:response.status()});return;}
   let value;try{value=await response.json();}catch{events.push({route:u.pathname,state:'restricted',error:'页面响应正文不可读'});return;}
   if(u.pathname==='/aweme/v1/web/aweme/detail/'){media_pointers=extractMediaPointers(value,itemId)||media_pointers;return;}
   const parsed=parsePlatformResponse(value,{itemId,requestUrl,replyParent});if(parsed.state==='ignored')return;
   events.push({route:u.pathname,state:parsed.state,error:parsed.error});if(parsed.state!=='retrieved')return;
   if(parsed.isReply){for(const c of parsed.comments)rows.push({...c,_parent_id:replyParent});coverage.reply_branch={parent_id:replyParent,state:'retrieved',returned:parsed.comments.length};}
   else{rows.push(...parsed.comments);coverage.top_level_pages++;coverage.top_level_seen+=parsed.comments.length;coverage.has_more=parsed.has_more;coverage.next_cursor=parsed.cursor;}
  })();pending.add(task);task.finally(()=>pending.delete(task));
 };
 page.on('response',onResponse);
 try{
  await page.goto(url,{waitUntil:'domcontentloaded',timeout:Math.min(20000,remaining())});
  // Some normal video pages embed the same metadata instead of requesting the
  // detail API. Parse JSON only, never execute script content from the page.
  for(const selector of ['script#RENDER_DATA','script#SIGI_STATE']){const script=page.locator(selector);if(!media_pointers&&await script.count()===1){const text=await script.textContent({timeout:Math.min(1000,remaining())}).catch(()=>null);media_pointers=embeddedMediaPointers(text,itemId)||media_pointers;}}
  const firstUntil=Math.min(deadline-18000,Date.now()+15000);
  while(Date.now()<firstUntil&&!coverage.top_level_pages){gate=await hasGate(page);if(gate)return output({...restricted('页面出现'+gate+'，已停止。'),coverage:{...coverage,events}});await delay(200);}
  if(!coverage.top_level_pages&&remaining()>10000){
   const icon=page.locator('[data-e2e="comment-icon"]');if(await icon.count()===1&&await icon.isVisible().catch(()=>false))await icon.click({timeout:Math.min(3000,remaining())});
   const until=Math.min(deadline-10000,Date.now()+7000);while(Date.now()<until&&!coverage.top_level_pages){gate=await hasGate(page);if(gate)return output({...restricted('页面出现'+gate+'，已停止。'),coverage:{...coverage,events}});await delay(200);}
  }
  gate=await hasGate(page);if(gate){const comments=normalizeBrowserComments(rows,{url,author_id,limit});return output({state:comments.length?'retrieved':'restricted',comments,coverage:{...coverage,events,access_gate:'restricted',reply_branch:{state:'restricted',reason:'页面出现登录或验证，立即停止后续操作'}},next_action:'已保留此前读取的公开评论；完成平台验证后才能继续读取回复。'});}
  let top=normalizeBrowserComments(rows,{url,author_id,limit:40});
  if(shouldLoadNextPage({query,count:top.length,limit,has_more:coverage.has_more,pages:coverage.top_level_pages})&&remaining()>12000){
   listPageBudget=2;const previousPages=coverage.top_level_pages;coverage.pagination=await scrollCommentsOnce(page,top,{remaining});
   if(coverage.pagination.state==='scrolled'){
    const until=Math.min(deadline-7000,Date.now()+6000);while(Date.now()<until&&coverage.top_level_pages===previousPages){gate=await hasGate(page);if(gate){coverage.pagination={...coverage.pagination,state:'restricted',reason:'页面要求登录或验证，已停止'};break;}await delay(150);}
    if(coverage.top_level_pages>previousPages)coverage.pagination.state='retrieved';else if(coverage.pagination.state!=='restricted')coverage.pagination={...coverage.pagination,state:'not_loaded',reason:'已在评论容器滚动一次，未取得可读下一页；不重复滚动。'};
   }
   top=normalizeBrowserComments(rows,{url,author_id,limit:40});
  }
  if(gate)coverage.reply_branch={state:'restricted',reason:'页面要求登录或验证，未继续展开回复'};
  const candidate=gate?null:replyCandidate(top,query);
  if(candidate&&remaining()>5000){
   replyParent=candidate.id;const opened=await openReplies(page,candidate,{remaining});coverage.reply_branch=opened;
   if(opened.state==='clicked'){const until=Math.min(deadline-2000,Date.now()+8000);while(Date.now()<until&&coverage.reply_branch.state==='clicked'){gate=await hasGate(page);if(gate){coverage.reply_branch={parent_id:candidate.id,state:'restricted',reason:'页面要求登录或验证'};break;}await delay(150);}if(coverage.reply_branch.state==='clicked')coverage.reply_branch={parent_id:candidate.id,state:'restricted',reason:'展开后未取得可读回复响应'};}
  }
  await Promise.allSettled([...pending]);const normalized=normalizeBrowserComments(rows,{url,author_id,limit:40}).sort((a,b)=>(b.is_author?20:0)+relevance(b.text,query)-((a.is_author?20:0)+relevance(a.text,query))).slice(0,limit);
  coverage.events=events;coverage.requests={top_level:listRequests,top_level_attempts:listAttempts,reply:replyRequests};coverage.retained=normalized.length;
  if(!coverage.top_level_pages)return output({...restricted('正常页面未提供可读评论响应，未尝试生成签名或绕过验证。'),coverage});
  return output({state:'retrieved',comments:normalized,coverage,next_action:coverage.reply_branch?.state==='restricted'?'主评论已读取，相关回复仍受限；保留现有线索，完成验证或取得新材料后重查。':undefined});
 }finally{page.off('response',onResponse);await page.close().catch(()=>{});}
}

export async function browserComments(root,{item_id,url,query='',author_id,limit=12,timeout_ms=60000}={},deps={}){
 root=path.resolve(root);const match=String(item_id||'').match(/^douyin:aweme:(\d+)$/);if(!match)throw Error('A Douyin aweme item_id is required');const itemId=match[1],expected='https://www.douyin.com/video/'+itemId;
 if(url&&url.replace(/\/$/,'')!==expected)throw Error('Browser connector only opens the matching official video URL');url=expected;limit=Math.min(12,Math.max(1,Number(limit)||12));const budget=Math.min(60000,Math.max(1000,Number(timeout_ms)||60000)),deadline=Date.now()+budget;
 const settings=readJson(path.join(root,'research-config.json')),sessionRoot=path.resolve(deps.sessionRoot||process.env.COLLECTION_SESSION_ROOT||settings.session_root||root),config=readJson(path.join(sessionRoot,'media-config.json'));
 const profile=path.resolve(sessionRoot,config.browser_profiles?.douyin||'douyin-profile');if(!deps.launch&&!fs.existsSync(profile))return restricted('尚无既有抖音登录 profile。');
 const locked=deps.withLock||withFileLock;let context,timer;
 try{return await locked(path.join(sessionRoot,'sync-douyin.lock'),async()=>{
  try{
   const launch=deps.launch||((p,options)=>import('playwright-core').then(({chromium})=>chromium.launchPersistentContext(p,options)));
   const headless=settings.browser_headless!==false;
   context=await launch(profile,{executablePath:config.chromium||'/usr/bin/chromium',headless,args:[...(!headless?['--ozone-platform=wayland']:[]),'--disable-gpu','--disable-dev-shm-usage'],timeout:Math.min(15000,Math.max(1000,deadline-Date.now())),env:{...process.env,...(!headless?{XDG_RUNTIME_DIR:process.env.XDG_RUNTIME_DIR||'/run/user/'+(process.getuid?.()||10000),WAYLAND_DISPLAY:process.env.WAYLAND_DISPLAY||'wayland-0'}:{})}});
   // Only this function's owned context is ever closed. Foreign browsers are
   // neither connected to nor terminated when a profile is already in use.
   timer=setTimeout(()=>context?.close().catch(()=>{}),Math.max(1,deadline-Date.now()));
   if(typeof context.route==='function')await context.route('**/*',route=>{const r=route.request();let u;try{u=new URL(r.url());}catch{return route.abort();}return r.resourceType()==='media'||/(?:^|\.)(?:douyinvod\.com|douyincdn\.com|byteoversea\.com)$/.test(u.hostname)?route.abort():route.continue();});
   const cookies=await context.cookies('https://www.douyin.com');if(!cookies.some(c=>c.name==='sessionid'&&(c.expires<0||c.expires>Date.now()/1000)))return restricted('既有登录状态已过期，需要重新登录抖音。');
   const {media_pointers,...observed}=await (deps.observe||observePage)(context,{url,itemId,query:clip(query,200),author_id,limit,deadline});
   if(media_pointers?.playbackUrls?.length){const base=materialDirectory(root,item_id);fs.mkdirSync(base,{recursive:true,mode:0o700});atomicJson(path.join(base,'fresh-pointers.json'),{item_id,...media_pointers,updated_at:new Date().toISOString(),method:media_pointers.method||'normal_webpage_response'});}
   return {...observed,coverage:{...observed.coverage,method:'browser_platform_response',time_budget_ms:budget,elapsed_ms:budget-Math.max(0,deadline-Date.now()),fresh_media_pointers:media_pointers?.playbackUrls?.length||0,complete:false}};
  }finally{clearTimeout(timer);if(context)await context.close().catch(()=>{});}
 },{timeout:Math.min(300,Math.max(1,deadline-Date.now()))});}
 catch(error){if(/State probe is busy|ProcessSingleton|SingletonLock|profile.*in use|already in use/i.test(error.message))return busy();return {state:Date.now()>=deadline?'restricted':'transient_error',comments:[],error:safeError(error),coverage:{method:'browser_platform_response',time_budget_ms:budget,complete:false},next_action:'已有内容保留；浏览器读取失败或超时，需要新的登录状态或材料后再试。'};}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args={};for(let i=2;i<process.argv.length;i+=2)args[process.argv[i].replace(/^--/,'')]=process.argv[i+1];browserComments(args.root||path.join(path.dirname(fileURLToPath(import.meta.url)),'..'),{item_id:args.item,query:args.query,limit:Number(args.limit)||12}).then(r=>console.log(JSON.stringify(r))).catch(error=>{console.error(safeError(error));process.exitCode=1;});
}
