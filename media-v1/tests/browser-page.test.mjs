import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {renderPublicPage,searchBaiduPlaces} from '../browser-page.mjs';

const url='https://www.amap.com/place/B001TEST';
const actualText='测试咖啡馆\n地址：上海市测试路123号\n营业时间：每日09:00–18:00\n这是实际渲染的页面内容。';
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'public-browser-test-'));t.after(()=>{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('public-browser-test-'));fs.rmSync(root,{recursive:true,force:true});});return root;}
function fake(options={}){
 const state={browser_closed:0,context_closed:0,continued:[],aborted:[],lookups:[],launches:0};let handler;
 const frame={},page={on(){},mainFrame:()=>frame,url:()=>state.current||url,waitForTimeout:async()=>{},evaluate:async(fn,arg)=>options.dom?vm.runInNewContext('('+fn.toString()+')(argument)',{document:options.dom(state),location:{href:state.current},getComputedStyle:()=>({visibility:'visible',display:'block'}),argument:arg}):options.rendered||{html:'<html><body>'+actualText+'</body></html>',text:actualText}};
 page.locator=selector=>({innerText:async()=>options.beforeText||'',fill:async value=>{state.fill_selector=selector;state.filled=value;},click:async()=>{state.click_selector=selector;assert.ok(state.initial_ready);state.current=options.searchURL||'https://map.baidu.com/search/fixture/@13500000,3500000,15z';}});
 page.waitForURL=async(pattern)=>{state.initial_ready=true;state.current='https://map.baidu.com/@13500000,3500000,15z';assert.match(state.current,pattern);};
 page.waitForLoadState=async value=>{state.initial_load_state=value;};
 page.waitForSelector=async selector=>{state.wait_selector=selector;if(options.waitError&&selector.includes('#cards'))throw options.waitError;};
 page.goto=async(initial,gotoOptions)=>{
  state.goto_options=gotoOptions;
  for(const entry of [{url:initial,main:true,type:'document'},...(options.requests||[])]){
   let aborted=false;const request={url:()=>entry.url,isNavigationRequest:()=>!!entry.main,frame:()=>frame,resourceType:()=>entry.type||'script'};
   await handler({request:()=>request,continue:async()=>{state.continued.push(entry.url);if(entry.main)state.current=entry.url;},abort:async()=>{state.aborted.push(entry.url);aborted=true;}});
   if(entry.main&&aborted)throw Error('navigation blocked');
  }
  if(options.gotoError)throw options.gotoError;return {status:()=>options.status||200};
 };
 const context={route:async(_,cb)=>{handler=cb;},newPage:async()=>page,close:async()=>{state.context_closed++;}};
 const browser={newContext:async opts=>{state.context_options=opts;return context;},close:async()=>{state.browser_closed++;}};
 const deps={launch:async opts=>{state.launches++;state.launch_options=opts;return browser;},lookup:async(host)=>{state.lookups.push(host);return [{address:'93.184.216.34'}];},resources:()=>({available_mb:3000,required:true})};
 return {state,deps,browser};
}

test('fresh public browser retains actual visible DOM, validates TLS and closes both owned resources',async t=>{
 const root=fixture(t),f=fake({requests:[{url:'https://webapi.amap.com/maps.js'},{url:'https://webapi.amap.com/second.js'},{url:'https://a.alicdn.com/theme.css',type:'stylesheet'}]});
 fs.writeFileSync(path.join(root,'media-config.json'),JSON.stringify({chromium:'/configured/chromium',browser_profiles:{douyin:'/private/session'}}));
 const output=await renderPublicPage(root,{url},f.deps);assert.equal(output.state,'retrieved');assert.equal(output.text,actualText);assert.match(output.html,/<body>/);assert.equal(output.final_uri,url);assert.equal(output.coverage.actual_rendered_dom,true);
 assert.equal(f.state.launch_options.executablePath,'/configured/chromium');assert.equal(f.state.launch_options.headless,true);assert.equal(f.state.launch_options.ignoreHTTPSErrors,undefined);assert.equal(f.state.context_options.ignoreHTTPSErrors,false);assert.equal(f.state.context_options.acceptDownloads,false);assert.equal(f.state.context_options.serviceWorkers,'block');assert.equal(f.state.context_options.storageState,undefined);assert.equal(f.state.context_options.userDataDir,undefined);
 assert.equal(f.state.lookups.filter(h=>h==='webapi.amap.com').length,1);assert.equal(f.state.browser_closed,1);assert.equal(f.state.context_closed,1);assert.equal(fs.existsSync(path.join(root,'browser-public.lock')),false);
});

test('invalid top URLs never start a browser or DNS lookup',async t=>{
 const root=fixture(t);for(const invalid of ['http://www.amap.com/place/B001','https://user:pass@www.amap.com/place/B001','https://www.amap.com:8443/place/B001','https://127.0.0.1/place/B001','https://www.amap.com.evil.test/place/B001','https://www.amap.com/place/B001?token=secret']){
  const f=fake(),output=await renderPublicPage(root,{url:invalid},f.deps);assert.equal(output.state,'restricted');assert.equal(f.state.launches,0);assert.equal(f.state.lookups.length,0);
 }
});

test('private DNS is rejected even when an explicit proxy is configured',async t=>{
 const root=fixture(t);for(const address of ['127.0.0.1','192.168.31.1','169.254.169.254','100.64.0.1','198.18.0.1','::1','::ffff:127.0.0.1','fc00::1','fe80::1','2001:db8::1']){
  const f=fake();f.deps.lookup=async()=>[{address:'93.184.216.34'},{address}];const output=await renderPublicPage(root,{url,proxy:'http://127.0.0.1:7890'},f.deps);assert.equal(output.state,'restricted',address);assert.equal(f.state.launches,0);
 }
});

test('request guard blocks private asset DNS, unrelated hosts, plain HTTP, media and fonts',async t=>{
 const root=fixture(t),requests=[{url:'https://cdn.alicdn.com/private.js'},{url:'https://unknown.example/script.js'},{url:'https://alicdn.com.evil.test/script.js'},{url:'http://webapi.amap.com/plain.js'},{url:'https://a.alicdn.com/image.jpg',type:'image'},{url:'https://a.alicdn.com/movie.mp4',type:'media'},{url:'https://a.alicdn.com/font.woff',type:'font'}],f=fake({requests});
 f.deps.lookup=async host=>[{address:host==='cdn.alicdn.com'?'10.0.0.1':'93.184.216.34'}];const output=await renderPublicPage(root,{url},f.deps);
 assert.equal(output.state,'retrieved');assert.equal(f.state.aborted.length,requests.length);assert.equal(output.coverage.blocked_requests,requests.length);assert.deepEqual(f.state.continued,[url]);
});

test('main redirects outside public place pages are blocked, including allowed-vendor login pages',async t=>{
 const root=fixture(t);for(const redirect of ['https://www.amap.com/login','https://www.google.com/search?q=restaurant','https://attacker.example/place/1']){
  const f=fake({requests:[{url:redirect,main:true,type:'document'}]}),output=await renderPublicPage(root,{url},f.deps);assert.equal(output.state,'restricted');assert.equal(output.html,undefined);assert.ok(f.state.aborted.includes(redirect));assert.equal(f.state.browser_closed,1);assert.equal(f.state.context_closed,1);
 }
});

test('only explicit proxies can handle a known vendor DNS transport failure',async t=>{
 const root=fixture(t),failedLookup=async()=>{throw Object.assign(Error('temporary name failure'),{code:'EAI_AGAIN'});};
 const direct=fake();direct.deps.lookup=failedLookup;assert.equal((await renderPublicPage(root,{url},direct.deps)).state,'transient_error');assert.equal(direct.state.launches,0);
 const proxied=fake();proxied.deps.lookup=failedLookup;const output=await renderPublicPage(root,{url,proxy:'http://127.0.0.1:7890'},proxied.deps);assert.equal(output.state,'retrieved');assert.equal(output.coverage.dns_proxy_fallbacks,1);assert.deepEqual(proxied.state.launch_options.proxy,{server:'http://127.0.0.1:7890'});
});

test('visible challenge/login and oversized DOM never become retained evidence',async t=>{
 const root=fixture(t);for(const rendered of [{html:'<body>验证码</body>',text:'请完成人机验证后继续访问，拖动滑块验证码。'},{html:'<body>登录</body>',text:'请先登录，登录后才能查看此页面内容。'},{html:'x'.repeat(4*1024*1024+1),text:actualText},{html:'汉'.repeat(2*1024*1024),text:actualText}]){
  const f=fake({rendered}),output=await renderPublicPage(root,{url},f.deps);assert.equal(output.state,'restricted');assert.equal(output.html,undefined);assert.equal(output.text,undefined);assert.equal(output.coverage.actual_rendered_dom,false);assert.equal(f.state.browser_closed,1);
 }
});

test('the retained URI belongs to the rendered DOM and a changing page is not mixed with its old URL',async t=>{
 const root=fixture(t),redirect='https://www.amap.com/place/B002TEST';
 const changed=fake({requests:[{url:redirect,main:true,type:'document'}],rendered:{html:'<html>actual new place</html>',text:actualText,uri:redirect}}),output=await renderPublicPage(root,{url},changed.deps);assert.equal(output.state,'retrieved');assert.equal(output.final_uri,redirect);
 const mixed=fake({rendered:{html:'<html>different document</html>',text:actualText,uri:redirect}}),rejected=await renderPublicPage(root,{url},mixed.deps);assert.equal(rejected.state,'transient_error');assert.equal(rejected.html,undefined);assert.equal(rejected.coverage.reason,'public_page_changed_during_read');assert.equal(mixed.state.browser_closed,1);
});

test('memory gate and lock contention return busy without launching another browser',async t=>{
 const root=fixture(t),low=fake();low.deps.resources=()=>({available_mb:767,required:true});assert.equal((await renderPublicPage(root,{url},low.deps)).state,'busy');assert.equal(low.state.launches,0);
 const unknown=fake();unknown.deps.resources=()=>({available_mb:null,required:true});assert.equal((await renderPublicPage(root,{url},unknown.deps)).state,'busy');assert.equal(unknown.state.launches,0);
 let release,started;const launchStarted=new Promise(resolve=>{started=resolve;}),first=fake();first.deps.launch=()=>{started();return new Promise(resolve=>{release=()=>resolve(first.browser);});};
 const running=renderPublicPage(root,{url},first.deps);await launchStarted;const second=fake(),busy=await renderPublicPage(root,{url},second.deps);assert.equal(busy.state,'busy');assert.equal(busy.coverage.reason,'public_browser_busy');assert.equal(second.state.launches,0);release();assert.equal((await running).state,'retrieved');assert.equal(first.state.browser_closed,1);
});

test('navigation failure and late launch timeout close every browser they own',async t=>{
 const root=fixture(t),failed=fake({gotoError:Error('render failed')});assert.equal((await renderPublicPage(root,{url},failed.deps)).state,'transient_error');assert.equal(failed.state.browser_closed,1);assert.equal(failed.state.context_closed,1);
 let release;const late=fake();late.deps.launch=()=>new Promise(resolve=>{release=()=>resolve(late.browser);});const output=await renderPublicPage(root,{url,timeout_ms:20},late.deps);assert.equal(output.state,'transient_error');assert.equal(output.coverage.reason,'public_page_timeout');release();await new Promise(r=>setTimeout(r,10));assert.equal(late.state.browser_closed,1);assert.equal(late.state.context_closed,0);
});

function merchantDom(cards,{detail=false,bodyText}={}){
 const element=(text,title)=>({innerText:text,getAttribute:key=>key==='title'?title:null,getBoundingClientRect:()=>({width:100,height:30})});
 return state=>{
  state.dom_selectors=[];const nodes=cards.map(card=>({...element(card.text||card.name+'\n'+card.address),querySelector:selector=>{state.dom_selectors.push(selector);return selector==='a.n-blue[data-index]'?element(card.name,card.name):selector==='.row.addr .n-grey[title]'?element(card.address,card.address):null;}}));
  const panel=detail?{...element(cards[0].name+'\n地址：'+cards[0].address),querySelectorAll:selector=>selector.startsWith('h1')?[element(cards[0].name,cards[0].name)]:[element(cards[0].address,cards[0].address)]}:null;
  return {body:{innerText:bodyText||cards.map(c=>c.name+'\n'+c.address).join('\n')},querySelectorAll:selector=>{state.dom_selectors.push(selector);return selector==='#cards-level1 ul.poilist > li.search-item'&&!detail?nodes:[];},querySelector:selector=>selector==='#cards-level2'?panel:null};
 };
}

test('Baidu UI search types the city/query, reads exact visible merchant card selectors and keeps the actual search URL',async t=>{
 const root=fixture(t),searchURL='https://map.baidu.com/search/%E6%B5%8B%E8%AF%95%E5%92%96%E5%95%A1/@13500000,3500000,15z',f=fake({searchURL,dom:merchantDom([{name:'测试咖啡店',address:'上海市杨浦区测试路10号'},{name:'同名咖啡店',address:'杭州市西湖区测试路20号'},{name:'测试路',address:'上海市杨浦区测试路'}])});
 const output=await searchBaiduPlaces(root,{query:'测试咖啡店',city:'上海',limit:3},f.deps);
 assert.equal(output.state,'retrieved');assert.equal(f.state.fill_selector,'#sole-input');assert.equal(f.state.filled,'上海 测试咖啡店');assert.equal(f.state.initial_load_state,'domcontentloaded');assert.equal(f.state.click_selector,'#search-button');assert.match(f.state.wait_selector,/#cards-level2/);assert.ok(f.state.dom_selectors.includes('a.n-blue[data-index]'));assert.ok(f.state.dom_selectors.includes('.row.addr .n-grey[title]'));
 assert.equal(output.candidates.length,2);assert.equal(output.candidates[0].address,'上海市杨浦区测试路10号');assert.equal(output.candidates[0].city_match,'match');assert.equal(output.candidates[1].city_match,'mismatch');assert.equal(output.candidates[0].map_url,searchURL);assert.equal(output.final_uri,searchURL);assert.equal(output.candidates[0].identity_confirmed,false);assert.equal(output.coverage.candidate_only,true);assert.equal(output.coverage.actual_rendered_dom,true);assert.match(output.text,/测试路10号/);assert.equal(output.html,undefined);assert.equal(f.state.browser_closed,1);assert.equal(f.state.context_closed,1);
});

test('Baidu single-hit detail panel uses its real public poi URL without constructing a UID',async t=>{
 const root=fixture(t),poiURL='https://map.baidu.com/poi/%E6%B5%8B%E8%AF%95%E5%92%96%E5%95%A1/@13500000,3500000,15z?uid=actual-browser-uid',f=fake({searchURL:poiURL,dom:merchantDom([{name:'测试咖啡店',address:'上海市测试路30号'}],{detail:true})});
 const output=await searchBaiduPlaces(root,{query:'测试咖啡店',city:'上海',limit:1},f.deps);assert.equal(output.state,'retrieved');assert.equal(output.candidates.length,1);assert.equal(output.candidates[0].map_url,poiURL);assert.equal(output.final_uri,poiURL);assert.equal(f.state.browser_closed,1);
});

test('Baidu search forbids login redirects/challenges and validates bounded input before launch',async t=>{
 const root=fixture(t);
 for(const bad of [{query:'',city:'上海'},{query:'店',city:''},{query:'店',city:'上海',limit:4}]){const f=fake();assert.equal((await searchBaiduPlaces(root,bad,f.deps)).state,'restricted');assert.equal(f.state.launches,0);}
 const challenged=fake({beforeText:'请完成人机验证后继续访问'}),restricted=await searchBaiduPlaces(root,{query:'店',city:'上海'},challenged.deps);assert.equal(restricted.state,'restricted');assert.equal(challenged.state.filled,undefined);assert.equal(challenged.state.browser_closed,1);
 const redirected=fake({requests:[{url:'https://map.baidu.com/login',main:true,type:'document'}]});assert.equal((await searchBaiduPlaces(root,{query:'店',city:'上海'},redirected.deps)).state,'restricted');assert.equal(redirected.state.browser_closed,1);
 const noCards=fake({dom:merchantDom([])});assert.equal((await searchBaiduPlaces(root,{query:'店',city:'上海'},noCards.deps)).state,'restricted');assert.equal(noCards.state.browser_closed,1);
});

test('Baidu permits only 128 ordinary map images and reports bounded safe block diagnostics',async t=>{
 const root=fixture(t),requests=[{url:'https://mapopen.bj.bcebos.com/map.js'},{url:'https://maps.bdstatic.com/style.js'},{url:'https://assets.baidubce.com/helper.js'},...Array.from({length:131},(_,i)=>({url:'https://maponline0.bdimg.com/tile?x='+i,type:'image'})),{url:'https://maponline0.bdimg.com/font.woff?secret=not-logged',type:'font'}],f=fake({requests,dom:merchantDom([{name:'测试咖啡店',address:'上海市测试路40号'}])}),events=[];
 f.deps.debug=event=>events.push(event);const output=await searchBaiduPlaces(root,{query:'测试咖啡店',city:'上海'},f.deps);
 assert.equal(output.state,'retrieved');assert.equal(f.state.goto_options.waitUntil,'commit');assert.equal(output.coverage.allowed_images,128);assert.equal(output.coverage.max_images,128);assert.equal(output.coverage.blocked_by_reason.image_budget,3);assert.equal(output.coverage.blocked_by_type.font,1);assert.equal(output.coverage.blocked_by_hostname['maponline0.bdimg.com'],4);assert.equal(output.coverage.phase,'read');assert.ok(events.some(e=>e.phase==='search_input'));assert.ok(events.some(e=>e.phase==='search_results'));assert.doesNotMatch(JSON.stringify(events),/secret|https:/);assert.ok(f.state.continued.includes('https://mapopen.bj.bcebos.com/map.js'));assert.equal(f.state.browser_closed,1);
});

test('search diagnostics identify the failing phase without returning page contents or URLs',async t=>{
 const root=fixture(t),f=fake({waitError:Error('selector timeout with secret URL')});const output=await searchBaiduPlaces(root,{query:'测试店',city:'上海'},f.deps);
 assert.equal(output.state,'transient_error');assert.equal(output.coverage.phase,'search_results');assert.equal(output.text,undefined);assert.doesNotMatch(JSON.stringify(output),/secret URL/);assert.equal(f.state.browser_closed,1);assert.equal(f.state.context_closed,1);
});
