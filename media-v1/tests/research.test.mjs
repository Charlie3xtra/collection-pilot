import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {research,readResearch,researchVersion,parseSearch,rankComments,readBody,mapProxyDnsAllowed,RESEARCH_VERSION,SOURCE_BODY_LIMIT_BYTES} from '../research.mjs';
import {enrichJob,artifactFile,materialDirectory} from '../materials.mjs';
import {appendMaterial,prepare,run} from '../prepare.mjs';

function fixture(t,platform='bilibili'){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'forms-research-test-'));
 const id=platform+':test:123';const item={key:id,platform,title:'TEST useful saved item',url:platform==='bilibili'?'https://www.bilibili.com/video/BVTEST':platform==='coolapk'?'https://www.coolapk.com/feed/123':'https://www.douyin.com/video/123',raw:{id:123,links:[]}};
 t.after(()=>{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('forms-research-test-'));fs.rmSync(root,{recursive:true,force:true});});
 return {root,id,item,job:{item:{id,url:item.url,content:{text:'TEST snippet',completeness:'summary',material_limits:['平台返回摘要，处理完整文章前需要补取可访问的全文。']}},sources:[]}};
}

test('public map tool is persisted as actual evidence, while candidate identity remains unresolved',async t=>{
 const {root,id,item,job}=fixture(t);let called=0;
 const source={id:'research_0123456789abcdef',uri:'https://www.amap.com/place/BTEST',kind:'external_page',role:'third_party_reference',state:'retrieved',text:'测试餐厅，地址：上海市测试路123号。此处只是候选商户，不代表已确认是视频中的店。',sha256:'fixture',retrieved_at:new Date().toISOString()};
 const result=await research(root,{item_id:id,action:'places',query:'测试餐厅',city:'上海'},{fixtureItem:item,searchPublicPlaces:async(_,args)=>{called++;assert.equal(args.city,'上海');return {state:'retrieved',identity_status:'identity_unresolved',candidates:[{name:'测试餐厅',identity_status:'identity_unresolved'}],sources:[source]};}});
 assert.equal(called,1);assert.equal(result.identity_status,'identity_unresolved');assert.ok(result.sources[0].quote_options.length);assert.equal(readResearch(root,id).sources[0].uri,source.uri);const input=enrichJob(root,job).sources.find(s=>s.id===source.id);assert.equal(input.retrieval_status,'available_text');assert.ok(input.quote_options.length);
});
test('public map remote DNS fallback requires a configured proxy, an allowlisted place URL, and a DNS failure',()=>{
 const proxy='http://127.0.0.1:7890',error=Object.assign(Error('getaddrinfo ENOTFOUND'),{code:'ENOTFOUND'});
 assert.equal(mapProxyDnsAllowed('https://poi.mapbar.com/shanghai/MAPIXBTNYECESISMHPXBC',error,{proxy}),true);
 for(const uri of ['https://unknown.example/place/123','https://poi.mapbar.com/private','https://127.0.0.1/place/123','https://user:pass@www.amap.com/place/BTEST','http://www.amap.com/place/BTEST'])assert.equal(mapProxyDnsAllowed(uri,error,{proxy}),false);
 assert.equal(mapProxyDnsAllowed('https://www.amap.com/place/BTEST',Error('Private source address rejected'),{proxy}),false);
 assert.equal(mapProxyDnsAllowed('https://www.amap.com/place/BTEST',error,{proxy:''}),false);
});
test('source deadlines are shared by redirects and fallback transports instead of restarting each request budget',async()=>{
 await assert.rejects(readBody('https://1.1.1.1/public',{deadline:Date.now()-1}),/deadline/);
 const original=globalThis.fetch;let calls=0;
 globalThis.fetch=async()=>{calls++;await new Promise(r=>setTimeout(r,55));return new Response('',{status:302,headers:{location:'https://1.1.1.1/next'}});};
 try{await assert.rejects(readBody('https://1.1.1.1/public',{deadline:Date.now()+25}),/deadline/);assert.equal(calls,1);}finally{globalThis.fetch=original;}
});
test('a long HTTP200 verification document cannot become retrieved evidence',async t=>{
 const {root,id,item}=fixture(t);const result=await research(root,{item_id:id,action:'read',url:'https://example.com/merchant'},{fixtureItem:item,request:async()=>({status:200,html:'<title>Just a moment...</title><form id="challenge-form">Verify you are human</form>'+('padding '.repeat(200))})});
 assert.equal(result.state,'restricted');assert.equal(result.sources.some(s=>s.state==='retrieved'),false);assert.equal(readResearch(root,id).sources.some(s=>s.state==='retrieved'),false);
});
test('normal read retains the main merchant address from public Ctrip state and excludes nearby records and auth',async t=>{
 const {root,id,item}=fixture(t),uri='https://you.ctrip.com/food/shanghai2/7512558-dianping.html';
 const html='<h1>Le Vin·Wine酒場</h1><script id="__NEXT_DATA__" type="application/json">'+JSON.stringify({props:{pageProps:{initialState:{poiId:15769128,restaurantDetail:{poiId:15769128,name:'Le Vin·Wine酒場',address:'长乐路936号沿街店铺'},nearbyHotelsList:[{name:'错误邻店',address:'错路1号'}],clientAuth:'NEVER_PERSIST_CLIENT_AUTH'}}}})+'</script>';
 const result=await research(root,{item_id:id,action:'read',url:uri,query:'936'},{fixtureItem:item,request:async(_,options)=>{assert.equal(options.publicRead,true);return {status:200,html,final_uri:uri};}});
 assert.equal(result.state,'retrieved');assert.match(result.sources[0].text,/长乐路936号沿街店铺/);assert.equal(result.sources[0].coverage.parser,'ctrip_public_next_data');assert.doesNotMatch(result.sources[0].text,/NEVER_PERSIST_CLIENT_AUTH|错路1号/);
});
test('places actually connects irrelevant Bing fallback, Sogou redirect discovery, Ctrip reading and retained address',async t=>{
 const {root,id,item,job}=fixture(t),uri='https://you.ctrip.com/food/shanghai2/7512558-dianping.html',calls=[];
 const html='<h1>Le Vin·Wine酒場</h1><script id="__NEXT_DATA__" type="application/json">'+JSON.stringify({props:{pageProps:{initialState:{poiId:15769128,restaurantDetail:{poiId:15769128,name:'Le Vin·Wine酒場',address:'长乐路936号沿街店铺'}}}}})+'</script>';
 const result=await research(root,{item_id:id,action:'places',query:'Le Vin',city:'上海'},{fixtureItem:item,searchBaiduPlaces:async()=>({state:'not_configured'}),request:async url=>{
  calls.push(url);if(url.includes('bing.com/search'))return {html:'<rss><item><title>Reef animals</title><link>https://unrelated.example/reef</link><description>Fish</description></item></rss>'};
  if(url.includes('sogou.com/web'))return {html:'<div class="vrwrap"><h3><a href="/link?url=KNOWN">Le Vin·Wine酒場 上海 地址</a></h3><div class="str_info">Le Vin by MIG 上海长乐路餐厅</div></div>'};
  return {html,final_uri:uri,status:200};
 }});
 assert.equal(result.state,'retrieved');assert.equal(result.candidates[0].address,'长乐路936号沿街店铺');assert.equal(result.identity_status,'identity_unresolved');assert.ok(calls.some(u=>u.includes('sogou.com/web')));assert.ok(calls.some(u=>u===uri));assert.ok(result.sources[0].quote_options.length);assert.match(enrichJob(root,job).sources.find(s=>s.id===result.sources[0].id).text,/长乐路936号/);
});
test('places directly searches the public map UI and retains visible card evidence without requiring a SERP hit',async t=>{
 const {root,id,item,job}=fixture(t),uri='https://map.baidu.com/search/Shanghai%20Le%20Vin/?querytype=s';let reads=0;
 const result=await research(root,{item_id:id,action:'places',query:'Le Vin',city:'上海'},{fixtureItem:item,searchBaiduPlaces:async(_,args)=>{assert.equal(args.query,'Le Vin');return {state:'retrieved',final_uri:uri,coverage:{actual_rendered_dom:true},candidates:[{name:'Le Vin·Wine酒場',address:'静安区长乐路936号沿街店铺',text:'Le Vin·Wine酒場\n西餐厅\n静安区长乐路936号沿街店铺',map_url:uri}]};},request:async()=>{reads++;throw Error('SERP should not be needed');}});
 assert.equal(reads,0);assert.equal(result.state,'retrieved');assert.equal(result.provider,'baidu_public_maps');assert.equal(result.candidates[0].identity_status,'identity_unresolved');assert.equal(result.sources[0].retrieval_method,'baidu_public_map_browser_search');assert.match(enrichJob(root,job).sources.find(s=>s.id===result.sources[0].id).text,/长乐路936号/);
});
test('search discovery cannot become readable evidence until the actual result body is opened',async t=>{
 const {root,id,item,job}=fixture(t);let calls=0;
 const request=async url=>{calls++;return url.includes('format=rss')?{html:'<rss><channel><item><title>TEST official project</title><link>https://example.com/project</link><description>SEARCH SNIPPET ONLY</description></item></channel></rss>'}:{html:'<html><main>TEST actual body: supports the stated platform and contains a stable entry.</main></html>',final_uri:url};};
 const found=await research(root,{item_id:id,action:'search',query:'TEST project'},{fixtureItem:item,request});assert.equal(found.state,'discovered');assert.equal(found.sources[0].state,'discovered');let enriched=enrichJob(root,job);assert.equal(enriched.sources[0].retrieval_status,'pointer_only');assert.equal(enriched.sources[0].text,'');
 const opened=await research(root,{item_id:id,action:'read',url:found.results[0].uri},{fixtureItem:item,request});assert.equal(opened.state,'retrieved');enriched=enrichJob(root,job);assert.ok(enriched.sources.some(s=>s.retrieval_status==='available_text'&&s.text.includes('actual body')));assert.equal(opened.sources[0].role,'third_party_reference');assert.equal(calls,2);
});
test('tool and refreshed job use identical server quote choices for real comment text, never search snippets',async t=>{
 const {root,id,item,job}=fixture(t,'coolapk');const original='TEST 原作者補充：請保留繁體與\n原始換行，工具入口是 https://example.com/project 。';
 const comments=await research(root,{item_id:id,action:'comments'},{fixtureItem:item,platformGet:async(p,endpoint)=>({data:endpoint==='/v6/feed/replyList'?[{id:998,uid:7,message:original}]:[]})});
 const source=comments.sources[0],enriched=enrichJob(root,job),jobSource=enriched.sources.find(s=>s.id===source.id);assert.ok(source.quote_options.length>0);assert.ok(jobSource.text.startsWith('公开评论（作者回复'));assert.deepEqual(jobSource.quote_options,source.quote_options);for(const option of source.quote_options)assert.ok(source.text.includes(option.text));
 const search=await research(root,{item_id:id,action:'search',query:'TEST project'},{fixtureItem:item,request:async()=>({html:'<item><title>TEST project SEARCH CLUE</title><link>https://example.com/clue</link><description>UNREAD SNIPPET</description></item>'})});assert.equal(Object.hasOwn(search.sources[0],'quote_options'),false);assert.equal(Object.hasOwn(enrichJob(root,job).sources.find(s=>s.id===search.sources[0].id),'quote_options'),false);
 const base=materialDirectory(root,id);fs.writeFileSync(path.join(base,'manifest.json'),JSON.stringify({version:1,item_id:id,state:'partial',frames:[],transcript:{text:'TEST 实际转写：不要更改原始引文。'}}));const withManifest=enrichJob(root,job);assert.ok(withManifest.sources.find(s=>s.id==='audio_transcript').quote_options.length>0);assert.deepEqual(withManifest.sources.find(s=>s.id===source.id).quote_options,source.quote_options);
});
test('legacy cached quote IDs refresh even on a budget early return without changing evidence version or reading again',async t=>{
 const {root,id,item}=fixture(t),base=materialDirectory(root,id);fs.mkdirSync(base,{recursive:true});
 const cached={version:RESEARCH_VERSION,item_id:id,sources:[{id:'research_aaaaaaaaaaaaaaaa',kind:'external_page',uri:'https://example.com/cache',state:'retrieved',text:'TEST 原始緩存文字，保留繁體與\n原始換行。',sha256:'unchanged-cached-body-hash',quote_options:[{id:'q0',text:'stale selection'}]},{id:'research_bbbbbbbbbbbbbbbb',kind:'external_page',uri:'https://example.com/clue',state:'discovered',text:'UNREAD SEARCH CLUE',sha256:'unchanged-clue-hash',quote_options:[{id:'q1',text:'must not be citeable'}]}],attempts:[],routes:{},usage:{day:new Date().toISOString().slice(0,10),read:8}};
 const version=researchVersion(cached);cached.material_version=version;fs.writeFileSync(path.join(base,'research.json'),JSON.stringify(cached));let requests=0;
 const result=await research(root,{item_id:id,action:'read',url:'https://example.com/cache'},{fixtureItem:item,request:async()=>{requests++;throw Error('must not fetch');}});
 assert.equal(result.state,'budget_exhausted');assert.equal(requests,0);assert.match(result.sources[0].quote_options[0].id,/^q_[a-f0-9]{16}$/);assert.equal(result.sources[0].quote_options[0].text,cached.sources[0].text);assert.equal(Object.hasOwn(result.sources[1],'quote_options'),false);assert.equal(researchVersion(readResearch(root,id)),version);assert.equal(result.material_version,version);
});
test('two same-route failures close only that route; independent routes remain usable',async t=>{
 const {root,id,item}=fixture(t);let calls=0;const request=async()=>{calls++;throw Error('HTTP 403 CAPTCHA');};
 for(let i=0;i<2;i++){const r=await research(root,{item_id:id,action:'read',url:'https://example.com/blocked'},{fixtureItem:item,request});assert.equal(r.state,'restricted');}
 const stopped=await research(root,{item_id:id,action:'read',url:'https://example.com/blocked'},{fixtureItem:item,request});assert.equal(stopped.state,'waiting_material');assert.equal(calls,2);
 const another=await research(root,{item_id:id,action:'read',url:'https://example.com/other'},{fixtureItem:item,request:async()=>({html:'<main>TEST a different and useful evidence body with enough text.</main>'})});assert.equal(another.state,'retrieved');
 const saved=readResearch(root,id);assert.equal(saved.attempts.length,3);assert.equal(saved.attempts[0].state,'restricted');assert.equal(saved.attempts[0].new_evidence,false);assert.ok(saved.attempts[2].new_evidence);
});
test('re-reading identical content does not mutate evidence version or count as a new discovery',async t=>{
 const {root,id,item}=fixture(t);const request=async()=>({html:'<main>TEST retained evidence body. Stable content stays stable across retries.</main>'});
 const a=await research(root,{item_id:id,action:'read',url:'https://example.com/stable'},{fixtureItem:item,request});const b=await research(root,{item_id:id,action:'read',url:'https://example.com/stable'},{fixtureItem:item,request});assert.equal(a.material_version,b.material_version);assert.equal(b.attempt.new_evidence,false);assert.equal(researchVersion(readResearch(root,id)),a.material_version);
});
test('a targeted read reaches a late-page clue and keeps its own independently citable window',async t=>{
 const {root,id,item}=fixture(t);const document='TEST opening. '+('earlier section '.repeat(2200))+'LATE_PROJECT_ENTRY https://example.com/right-project More details of the answer.';const request=async()=>({html:'<main>'+document+'</main>'});
 const a=await research(root,{item_id:id,action:'read',url:'https://example.com/long-doc'},{fixtureItem:item,request});assert.equal(a.sources[0].text.includes('LATE_PROJECT_ENTRY'),false);
 const b=await research(root,{item_id:id,action:'read',url:'https://example.com/long-doc',query:'LATE_PROJECT_ENTRY'},{fixtureItem:item,request});assert.ok(b.sources[0].text.includes('LATE_PROJECT_ENTRY'));assert.ok(b.sources[0].coverage.retained_start>0);assert.notEqual(a.sources[0].id,b.sources[0].id);assert.equal(readResearch(root,id).sources.filter(s=>s.state==='retrieved').length,2);
});
test('Coolapk blocked detail does not skip author comments or original resource links',async t=>{
 const {root,id,item,job}=fixture(t,'coolapk');item.raw.links=['https://example.com/from-original'];
 const platformGet=async(platform,endpoint)=>{if(endpoint==='/v6/feed/detail')throw Error('验证码 required');return endpoint==='/v6/feed/replyList'?{data:[{id:987,uid:7,message:'TEST 作者补充：项目入口在我主页',replyRows:[]}]}:{data:[]};};
 const r=await research(root,{item_id:id,action:'investigate'},{fixtureItem:item,platformGet});assert.equal(r.state,'retrieved');assert.ok(r.sources.some(s=>s.uri==='https://example.com/from-original'&&s.state==='discovered'));assert.ok(r.sources.some(s=>s.role==='author_reply'&&s.text.includes('作者补充')));assert.ok(r.attempt.route_outcomes.some(r=>r.route==='platform_detail'&&r.state==='restricted'));
 const enriched=enrichJob(root,job);assert.ok(enriched.sources.some(s=>s.retrieval_status==='available_text'&&s.text.includes('作者补充')));assert.equal(enriched.item.content.completeness,'summary');
});
test('full Coolapk source text upgrades coverage without pretending downloaded image pointers were read',async t=>{
 const {root,id,item,job}=fixture(t,'coolapk');const platformGet=async(p,endpoint)=>endpoint==='/v6/feed/detail'?{data:{id:123,message:'TEST full author article with actual steps and complete detail text.',issummary:0,picArr:['https://image.coolapk.com/a.jpg']}}:{data:[]};
 const r=await research(root,{item_id:id,action:'investigate'},{fixtureItem:item,platformGet});assert.equal(r.sources.find(s=>s.coverage?.text).coverage.images,'pointers_only');const enriched=enrichJob(root,job);assert.equal(enriched.item.content.completeness,'source_text_returned');assert.equal(enriched.item.content.material_limits.some(x=>x.includes('平台返回摘要')),false);
});
test('Bilibili relevant reply branch is actually requested and retained within the comment limit',async t=>{
 const {root,id,item}=fixture(t);const routes=[];const platformGet=async(p,endpoint,params)=>{routes.push({endpoint,params});if(endpoint==='/x/web-interface/view')return {data:{bvid:'BVTEST',aid:123,owner:{mid:9}}};if(endpoint==='/x/v2/reply')return {data:{replies:[{rpid:20,rcount:2,member:{mid:1},content:{message:'请问项目入口在哪里？'},replies:[]}]}};return {data:{replies:[{rpid:21,member:{mid:9},content:{message:'作者回复：TEST 项目官方入口 https://example.com/project'}}]}};};
 const r=await research(root,{item_id:id,action:'comments',query:'入口',limit:2},{fixtureItem:item,platformGet});assert.ok(routes.some(x=>x.endpoint==='/x/v2/reply/reply'&&x.params.root===20));assert.equal(r.sources.length,2);assert.ok(r.sources.some(s=>s.text.includes('官方入口')&&s.role==='author_reply'));assert.equal(r.coverage.complete,false);
});
test('Douyin related replies use a real endpoint and preserve restricted-branch coverage',async t=>{
 const {root,id,item}=fixture(t,'douyin');const routes=[];const platformGet=async(p,endpoint)=>{routes.push(endpoint);if(endpoint.endsWith('/reply/'))throw Error('HTTP 403 login required');return {status_code:0,cursor:20,has_more:1,comments:[{cid:'100',text:'这是哪家店 地址呢',reply_comment_total:2,user:{uid:9}}]};};
 const r=await research(root,{item_id:id,action:'comments',query:'地址'},{fixtureItem:item,platformGet});assert.ok(routes.some(x=>x==='/aweme/v1/web/comment/list/reply/'));assert.equal(r.sources.length,1);assert.equal(r.coverage.reply_branches[0].state,'restricted');assert.equal(r.coverage.complete,false);assert.equal(r.sources[0].role,'public_comment');
});
test('comment relevance is bounded and author replies are distinguished from crowd clues',()=>{
 const rows=Array.from({length:40},(_,i)=>({id:i+1,text:i===30?'地址在这里':'不错',author_id:i===39?'author':'other'}));const ranked=rankComments(rows,{query:'地址',authorId:'author',limit:12});assert.equal(ranked.length,12);assert.equal(ranked[0].author_id,'author');assert.equal(ranked[1].id,31);
 assert.equal(parseSearch('<item><title>A</title><link>https://example.com/a</link><description>X</description></item>','bing-rss')[0].uri,'https://example.com/a');
});
test('source transport rejects loopback and credential URLs before opening them',async()=>{
 await assert.rejects(readBody('http://127.0.0.1/secret'),/Private source/);await assert.rejects(readBody('https://user:password@example.com/'),/Unsupported external/);
});
test('a legal help page larger than 1 MiB in script scaffolding retains only its short readable main text',async t=>{
 const {root,id,item}=fixture(t),main='TEST official help: Add your study sources, ask a specific question and check the cited passages.';
 const raw='<html><script>'+('x'.repeat(1536*1024))+'</script><main>'+main+'</main></html>';assert.ok(Buffer.byteLength(raw)>1024*1024);
 let response;t.mock.method(globalThis,'fetch',async()=>{response=new Response(raw,{headers:{'content-type':'text/html; charset=utf-8'}});return response;});
 const result=await research(root,{item_id:id,action:'read',url:'https://1.1.1.1/test-help'},{fixtureItem:item,request:(url,options)=>readBody(url,{...options,publicRead:false})});
 assert.equal(result.state,'retrieved');assert.equal(result.sources[0].text,main);assert.ok(result.sources[0].text.length<=24000);assert.equal(response.body.locked,false);
});
test('a streamed body beyond 4 MiB reports the size limit and closes its iterator without cancelling a locked body',async t=>{
 const response=new Response(new ReadableStream({start(controller){for(let i=0;i<5;i++)controller.enqueue(new Uint8Array(1024*1024));controller.close();}}),{headers:{'content-type':'text/html'}});let manualCancelCalls=0;
 t.mock.method(response.body,'cancel',()=>{manualCancelCalls++;throw new TypeError('Invalid state: ReadableStream is locked');});t.mock.method(globalThis,'fetch',async()=>response);
 assert.equal(SOURCE_BODY_LIMIT_BYTES,4*1024*1024);await assert.rejects(readBody('https://1.1.1.1/test-too-large'),error=>error.message==='Source body exceeds 4 MiB limit'&&!error.message.includes('locked'));assert.equal(manualCancelCalls,0);assert.equal(response.body.locked,false);
});
test('requested extra frame is retained, readable, cacheable and does not invoke transcription',async t=>{
 if(!fs.existsSync('/usr/bin/ffmpeg')){t.skip('Requires server FFmpeg');return;}
 const {root,id,item}=fixture(t);const db=new DatabaseSync(path.join(root,'collections.sqlite'));db.exec('CREATE TABLE items(key TEXT PRIMARY KEY,platform TEXT,url TEXT,raw_json TEXT)');db.prepare('INSERT INTO items VALUES(?,?,?,?)').run(id,item.platform,item.url,JSON.stringify(item.raw));db.close();
 const input=path.join(root,'TEST-source.mp4');await run(['/usr/bin/ffmpeg','-nostdin','-loglevel','error','-f','lavfi','-i','color=c=blue:s=160x90:d=2','-c:v','mpeg4',input]);
 const a=await appendMaterial(root,id,{at_seconds:1.4,fixtureInput:input,config:{transcriber:{argv:['does-not-exist']}}});assert.equal(a.state,'ready');assert.ok(artifactFile(root,id,a.source_id));const b=await appendMaterial(root,id,{at_seconds:1.4,fixtureInput:input,config:{}});assert.equal(b.cached,true);assert.equal(a.source_id,b.source_id);assert.equal(fs.readdirSync(materialDirectory(root,id)).some(x=>x.startsWith('working-')),false);
 const cached=await prepare(root,id,{fixtureInput:input,config:{transcriber:{argv:['does-not-exist']}}});assert.equal(cached.frames.length,1);assert.equal(cached.frames[0].id,a.source_id);assert.equal(cached.frames[0].at_seconds,1.4);
 await assert.rejects(appendMaterial(root,id,{at_seconds:3,fixtureInput:input,config:{}}),/outside/);
});
