import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {DatabaseSync} from 'node:sqlite';
import {Bridge} from '../../bridge-v1/bridge.mjs';
import {createWebServer} from '../server.mjs';
import {LibraryStore} from '../store.mjs';
import {resolveLocation} from '../templates.mjs';
function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'collection-web-test-'));const bridge=new Bridge(root);
  const add=bridge.db.prepare('INSERT INTO items(key,platform,title,url,author,first_seen,last_seen,raw_json,source_folders_json) VALUES(?,?,?,?,?,?,?,?,?)');
  add.run('coolapk:test:place','coolapk','TEST 咖啡店','https://example.com/place','TEST','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',JSON.stringify({description:'TEST 咖啡店，人均 50 元。',contentStatus:'source-text-returned',imageUrls:['http://image.coolapk.com/test.jpg']}),'[]');
  add.run('bilibili:test:tool','bilibili','开源工具 TEST <img src=x onerror=alert(1)>','https://example.com/tool','TEST','2026-01-02T00:00:00Z','2026-01-02T00:00:00Z',JSON.stringify({intro:'软件与网站的测试元信息',cover:'http://127.0.0.1:1/private'}),'[]');
  bridge.seed();const claim=bridge.claim({worker:'fixture-only',limit:2}).claims.find(x=>x.job.item.id==='coolapk:test:place');
  const result={protocol_version:'1.0',job_id:claim.job.job_id,status:'needs_review',summary:'TEST 数据用于检查模板与来源，不属于用户收藏。',categories:['测试餐饮'],tags:['TEST'],entities:[{kind:'place',name:'TEST 咖啡店',facts:[]}],sources:[{id:'original',kind:'original',uri:'https://example.com/place',quote:'人均 50 元',retrieved_at:'2026-01-01T00:00:00Z'}],unknowns:['TEST'],agent:{name:'test-fixture'},presentation:{template:'place',place:{name:'TEST 咖啡店',address:'TEST 地址',location:{lat:31.2,lng:121.4,coordinate_system:'wgs84',status:'source_claim',source_ids:['original']},price:{text:'50 元',status:'source_claim',source_ids:['original']}}}};
  bridge.submit({lease_token:claim.lease_token,result});bridge.close();
  t.after(()=>{const target=path.resolve(root);assert.equal(path.dirname(target),path.resolve(os.tmpdir()));assert.ok(path.basename(target).startsWith('collection-web-test-'));fs.rmSync(root,{recursive:true,force:true});});return root;
}
test('library renders all records with explicit template origins and preserves personal state',t=>{
  const root=fixture(t);const store=new LibraryStore(root);
  try{
    const o=store.overview();assert.equal(o.total,2);assert.equal(o.analyzed,1);assert.equal(o.types.place,1);assert.equal(o.mapped,1);
    assert.equal(store.list({q:'开源'}).total,1);assert.equal(store.list({template:'place'}).total,1);assert.equal(store.list({status:'pending'}).total,1);
    assert.equal(store.media('coolapk:test:place',0),'https://image.coolapk.com/test.jpg');
    const item=store.detail('coolapk:test:place');assert.equal(item.display.origin,'agent');assert.equal(item.location.embeddable,true);
    assert.equal(store.detail('bilibili:test:tool').display.origin,'suggested');
    store.update(item.id,{pinned:true,notes:'私人笔记 TEST',is_read:true,template_override:'article'});
    const updated=store.detail(item.id);assert.equal(updated.display.origin,'manual');assert.equal(updated.display.template,'article');assert.equal(updated.notes,'私人笔记 TEST');assert.equal(store.list({view:'pinned'}).total,1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM items').get().n,2);
    assert.throws(()=>store.update(item.id,{template_override:'unsafe'}),/Invalid state/);
  }finally{store.close();}
  const reopened=new LibraryStore(root);try{assert.equal(reopened.detail('coolapk:test:place').pinned,true);}finally{reopened.close();}
});

test('waiting health exposes retry metadata but never arbitrary executor fields',t=>{
 const root=fixture(t);fs.writeFileSync(path.join(root,'agent-health.json'),JSON.stringify({status:'waiting',reason:'quota',retry_at:'2026-10-20T13:30:00Z',model:'test-model',secret:'MUST-NOT-LEAK'}));
 const store=new LibraryStore(root);try{const health=store.overview().pipeline.agent;assert.equal(health.status,'waiting');assert.equal(health.retry_at,'2026-10-20T13:30:00Z');assert.equal(JSON.stringify(health).includes('MUST-NOT-LEAK'),false);}finally{store.close();}
});

test('overview keeps an explicit unlimited daily cap and reads fresh bounded backfill progress without changing personal state',t=>{
 const root=fixture(t),store=new LibraryStore(root);
 try{
  store.update('coolapk:test:place',{archived:true,notes:'TEST 归档笔记应保留'});const before=store.db.prepare('SELECT * FROM web_item_state ORDER BY item_key').all();
  fs.writeFileSync(path.join(root,'pipeline-config.json'),JSON.stringify({enabled:true,concurrency:5,batch_size:5,daily_limit:null}));
  const progress={run_id:'TEST-history-run',state:'running',total:1269,completed:17,queued:1247,active:5,deferred:2,failed:1,blocked_source:55,pending:100,concurrency:5,resource_wait:{reason:'memory',available_memory_mb:700,secret:'MUST-NOT-LEAK'},retry_at:'2026-11-12T10:00:00Z',updated_at:'2026-11-12T09:59:00Z',secret:'MUST-NOT-LEAK'};
  fs.writeFileSync(path.join(root,'backfill-last.json'),JSON.stringify(progress));const overview=store.overview();assert.equal(overview.pipeline.daily_limit,null);assert.equal(overview.pipeline.concurrency,5);assert.equal(overview.pipeline.backfill.completed,17);assert.equal(overview.pipeline.backfill.active,5);assert.equal(overview.pipeline.backfill.resource_wait.reason,'memory');assert.equal(JSON.stringify(overview.pipeline.backfill).includes('MUST-NOT-LEAK'),false);
  fs.writeFileSync(path.join(root,'backfill-last.json'),JSON.stringify({...progress,completed:18,updated_at:'2026-11-12T10:00:00Z'}));assert.equal(store.overview().pipeline.backfill.completed,18);assert.deepEqual(store.db.prepare('SELECT * FROM web_item_state ORDER BY item_key').all(),before);
  fs.writeFileSync(path.join(root,'pipeline-config.json'),JSON.stringify({enabled:true,daily_limit:3}));assert.equal(store.overview().pipeline.daily_limit,3);
 }finally{store.close();}
});

test('overview tolerates missing or malformed backfill status and exposes counts rather than active item arrays',t=>{
 const root=fixture(t),store=new LibraryStore(root);
 try{
  assert.equal(store.overview().pipeline.backfill,null);fs.writeFileSync(path.join(root,'backfill-last.json'),'{');assert.equal(store.overview().pipeline.backfill,null);
  fs.writeFileSync(path.join(root,'backfill-last.json'),JSON.stringify({run_id:'TEST',state:'running',total:12,completed:-3,active:['DO-NOT-EXPOSE-ITEM-ID'],concurrency:100,updated_at:'invalid'}));const progress=store.overview().pipeline.backfill;assert.equal(progress.completed,0);assert.equal(progress.active,1);assert.equal(progress.concurrency,5);assert.equal(progress.updated_at,null);assert.equal(JSON.stringify(progress).includes('DO-NOT-EXPOSE-ITEM-ID'),false);
 }finally{store.close();}
});

test('backfill completion with gaps ends the working UI and preserves counts without stale wait instructions',()=>{
 const source=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8'),start=source.indexOf('function backfillWaitText('),end=source.indexOf('function showSystem(',start);assert.ok(start>=0&&end>start);
 const state={overview:{pipeline:{enabled:true},jobs:{active:0},collectors:{}}};const ui=vm.runInNewContext(source.slice(start,end)+';({backfillStatusLabel,backfillBanner,backfillSection,systemStatus})',{state,escape:String,formatNumber:String,date:String,icon:()=>''});
 const progress={state:'complete_with_gaps',total:12,completed:9,queued:0,active:0,deferred:0,failed:1,blocked_source:2,pending:0,concurrency:5,resource_wait:{reason:'memory'},retry_at:'2026-11-12T10:00:00Z',updated_at:'2026-11-12T09:59:00Z'};state.overview.pipeline.backfill=progress;
 assert.equal(ui.backfillStatusLabel(progress),'本轮已结束，仍有缺口');assert.equal(ui.systemStatus().tone,'warning');assert.match(ui.systemStatus().label,/已结束/);assert.match(ui.backfillBanner(),/已处理 9 \/ 12/);assert.match(ui.backfillBanner(),/仍有缺口/);
 const html=ui.backfillSection(progress);assert.match(html,/<b>1<\/b><span>本轮失败/);assert.match(html,/<b>2<\/b><span>来源受限/);assert.doesNotMatch(html,/下次重试|等待内存余量/);
 for(const final of ['complete','completed','failed','stopped']){progress.state=final;assert.notEqual(ui.systemStatus().tone,'working');assert.doesNotMatch(ui.backfillSection(progress),/下次重试|等待内存余量/);}
 progress.state='complete';assert.equal(ui.backfillStatusLabel(progress),'本轮已结束');assert.equal(ui.systemStatus().tone,'');
 progress.state='running';assert.equal(ui.backfillStatusLabel(progress),'等待内存余量');assert.match(ui.backfillSection(progress),/下次重试/);
});

test('recently answered sorting keeps new unprocessed collections behind existing answers',t=>{
 const root=fixture(t),store=new LibraryStore(root);
 try{
  store.db.prepare('UPDATE bridge_results SET submitted_at=?').run('2026-11-01T10:00:00.000Z');
  const add=store.db.prepare('INSERT INTO items(key,platform,title,url,author,first_seen,last_seen,raw_json,source_folders_json) VALUES(?,?,?,?,?,?,?,?,?)');
  for(const suffix of ['b','a'])add.run('bilibili:test:fresh-'+suffix,'bilibili','TEST 新收录待整理 '+suffix,'https://example.com/fresh-'+suffix,'TEST','2026-11-12T10:00:00.000Z','2026-11-12T10:00:00.000Z','{}','[]');
  const updated=store.list({sort:'updated'}).items;
  assert.deepEqual(updated.map(item=>item.id),['coolapk:test:place','bilibili:test:fresh-a','bilibili:test:fresh-b','bilibili:test:tool']);
  assert.equal(updated[0].analyzed_at,'2026-11-01T10:00:00.000Z');
  assert.equal(updated[1].analyzed_at,null);
  assert.notEqual(store.list({sort:'newest'}).items[0].id,'coolapk:test:place');
 }finally{store.close();}
});

test('active executor leases are visible without a pipeline file and pending records are not audited answers',t=>{
 const root=fixture(t),store=new LibraryStore(root);
 try{
  assert.equal(store.overview().jobs.active,1);
  assert.equal(store.detail('bilibili:test:tool').answer.legacy,false);
  assert.equal(store.overview().coverage.items,0);
  store.db.prepare("UPDATE bridge_jobs SET lease_until=? WHERE state='leased'").run(Date.now()-1);
  assert.equal(store.overview().jobs.active,0);
 }finally{store.close();}
});

test('archive hides records from ordinary views, counts, spotlight and maps without losing content',t=>{
 const root=fixture(t);let store=new LibraryStore(root);const id='coolapk:test:place';
 try{
  const original=store.detail(id);store.update(id,{pinned:true,is_read:true,notes:'保留我的笔记'});
  const archived=store.update(id,{archived:true});assert.equal(archived.archived,true);assert.ok(archived.archived_at);assert.deepEqual(archived.analysis,original.analysis);
  for(const filter of [{},{q:'咖啡'},{template:'place'},{view:'pinned'},{category:'测试餐饮'},{view:'unread'}])assert.equal(store.list(filter).items.some(x=>x.id===id),false);
  assert.equal(store.list({view:'archived',q:'咖啡',template:'place',platform:'coolapk',status:'needs_review'}).total,1);
  const o=store.overview();assert.equal(o.total,1);assert.equal(o.all_total,2);assert.equal(o.archived,1);assert.equal(o.analyzed,0);assert.equal(o.pinned,0);assert.equal(o.types.place,undefined);assert.equal(o.mapped,0);assert.equal(o.spotlight.length,0);assert.equal(store.points().length,0);
  store.update(id,{notes:'归档后仍可保存笔记',template_override:'article'});assert.equal(store.detail(id).archived_at,archived.archived_at);
  store.update(id,{archived:true});assert.equal(store.detail(id).archived_at,archived.archived_at);
  store.close();store=new LibraryStore(root);assert.equal(store.list({view:'archived'}).total,1);
  const restored=store.update(id,{archived:false});assert.equal(restored.archived_at,null);assert.equal(restored.pinned,true);assert.equal(restored.is_read,true);assert.equal(restored.notes,'归档后仍可保存笔记');assert.equal(restored.template_override,'article');assert.deepEqual(restored.analysis,original.analysis);
  assert.equal(store.list().total,2);assert.equal(store.list({view:'archived'}).total,0);assert.equal(store.overview().archived,0);assert.equal(store.points().length,1);
  for(const value of ['true',1,null])assert.throws(()=>store.update(id,{archived:value}),/Invalid state/);
  assert.throws(()=>store.update(id,{archived_at:'forged'}),/Unknown state/);
 }finally{store.close();}
});

test('archive migration upgrades an existing database and is safe to run again',t=>{
 const root=fixture(t);const old=new DatabaseSync(path.join(root,'collections.sqlite'));
 old.exec("CREATE TABLE web_item_state(item_key TEXT PRIMARY KEY,pinned INTEGER NOT NULL DEFAULT 0,is_read INTEGER NOT NULL DEFAULT 0,notes TEXT NOT NULL DEFAULT '',template_override TEXT,updated_at TEXT NOT NULL)");
 old.prepare('INSERT INTO web_item_state VALUES(?,?,?,?,?,?)').run('coolapk:test:place',1,1,'旧版私人笔记','article','2026-01-01T00:00:00Z');old.close();
 for(let i=0;i<2;i++){const store=new LibraryStore(root);try{const item=store.detail('coolapk:test:place');assert.equal(item.archived,false);assert.equal(item.archived_at,null);assert.equal(item.pinned,true);assert.equal(item.is_read,true);assert.equal(item.notes,'旧版私人笔记');assert.equal(item.template_override,'article');assert.equal(store.list().total,2);}finally{store.close();}}
});
test('maps reject inferred, unsourced and invalid coordinates and distinguish coordinate systems',()=>{
  const sources=[{id:'original'}];const point={lat:31.2,lng:121.4,coordinate_system:'wgs84',status:'source_claim',source_ids:['original']};
  assert.equal(resolveLocation({place:{location:point}},sources).embeddable,true);
  assert.equal(resolveLocation({place:{location:{...point,coordinate_system:'gcj02'}}},sources).embeddable,false);
  assert.equal(resolveLocation({place:{location:{...point,status:'inferred'}}},sources),null);
  assert.equal(resolveLocation({place:{location:{...point,source_ids:['missing']}}},sources),null);
  assert.equal(resolveLocation({place:{location:{...point,lat:95}}},sources),null);
});

test('a named place with a text address offers map search without inventing coordinates or a marker',()=>{
 const source=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8'),start=source.indexOf('function mapLink('),end=source.indexOf('function detailVisual(',start);assert.ok(start>=0&&end>start);
 const {mapLink,mapLinkLabel}=vm.runInNewContext(source.slice(start,end)+';({mapLink,mapLinkLabel})',{URLSearchParams,encodeURIComponent,safeUrl:value=>{try{const u=new URL(value);return ['http:','https:'].includes(u.protocol)?u.href:null;}catch{return null;}},answerFor:item=>item.answer||{fields:[]}});
 const item={title:'TEST 原收藏标题',location:null,presentation:{place:{name:'TEST 澳门酸辣粉',address:'上海市杨浦区国定路220号'}}},before=JSON.stringify(item),uri=mapLink(item);
 assert.equal(new URL(uri).hostname,'map.baidu.com');assert.equal(decodeURIComponent(new URL(uri).pathname),'/search/TEST 澳门酸辣粉 上海市杨浦区国定路220号');assert.doesNotMatch(uri,/marker|position=|location=|lat=|lng=/);assert.equal(mapLinkLabel(item),'搜索地图');assert.equal(JSON.stringify(item),before);assert.equal(resolveLocation(item.presentation,[]),null);
 const fieldsOnly={title:'TEST 收藏',location:null,analysis:{entities:[{kind:'place',name:'TEST Le Vin'}]},answer:{fields:[{key:'address',label:'地址',value:'上海长乐路936号',status:'externally_verified'}]}};assert.ok(decodeURIComponent(mapLink(fieldsOnly)).includes('TEST Le Vin 上海长乐路936号'));assert.equal(mapLink({...fieldsOnly,answer:{fields:[{key:'address',value:'尚待确定',status:'unknown'}]}}),null);
 assert.equal(mapLink({...item,presentation:{place:{name:'TEST 地点'}}}),null);assert.equal(mapLink({...item,presentation:{place:{...item.presentation.place,map_url:'https://example.com/actual-map'}}}),'https://example.com/actual-map');
 assert.ok(mapLink({...item,location:{lat:31.2,lng:121.4,coordinate_system:'wgs84'}}).startsWith('https://uri.amap.com/marker?'));
});
test('web authentication, state writes, CSRF, unsafe image rejection and logout work',async t=>{
  const root=fixture(t);const server=createWebServer(root);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const base='http://127.0.0.1:'+server.address().port;
    assert.equal((await fetch(base+'/')).status,200);assert.equal((await fetch(base+'/api/items')).status,401);
    const password=fs.readFileSync(path.join(root,'web-access.txt'),'utf8').match(/访问口令：([^\n]+)/)[1];
    const login=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password})});assert.equal(login.status,200);
    const header=login.headers.get('set-cookie');assert.ok(header.includes('HttpOnly'));assert.ok(header.includes('SameSite=Strict'));const cookie=header.split(';')[0];
    const request=(route,method='GET',body,extra={})=>fetch(base+route,{method,headers:{Cookie:cookie,'Content-Type':'application/json','X-Collection-Request':'1',...extra},body:body===undefined?undefined:JSON.stringify(body)});
    const data=await (await request('/api/items?q=TEST')).json();assert.equal(data.total,2);assert.equal(JSON.stringify(data).includes('password_hash'),false);assert.equal(JSON.stringify(data).includes('playbackUrls'),false);
    const changed=await request('/api/item?id=coolapk%3Atest%3Aplace','PATCH',{pinned:true,notes:'TEST saved'});assert.equal(changed.status,200);assert.equal((await changed.json()).pinned,true);
    assert.equal((await request('/api/item?id=coolapk%3Atest%3Aplace','PATCH',{archived:true},{Origin:'http://evil.invalid'})).status,403);
    assert.equal((await request('/api/item?id=coolapk%3Atest%3Aplace','PATCH',{archived:'yes'})).status,400);
    const archived=await request('/api/item?id=coolapk%3Atest%3Aplace','PATCH',{archived:true});assert.equal(archived.status,200);assert.equal((await archived.json()).archived,true);
    assert.equal((await (await request('/api/items')).json()).total,1);assert.equal((await (await request('/api/items?view=archived')).json()).total,1);
    assert.equal((await (await request('/api/overview')).json()).archived,1);assert.equal((await (await request('/api/points')).json()).points.length,0);
    const restored=await (await request('/api/item?id=coolapk%3Atest%3Aplace','PATCH',{archived:false})).json();assert.equal(restored.archived,false);assert.equal(restored.notes,'TEST saved');assert.equal(restored.pinned,true);
    assert.equal((await request('/api/item?id=coolapk%3Atest%3Aplace','PATCH',{pinned:false},{Origin:'http://evil.invalid'})).status,403);
    assert.equal((await request('/api/item?id=coolapk%3Atest%3Aplace','PATCH',{pinned:false},{'X-Collection-Request':''})).status,403);
    assert.equal((await request('/api/analyze','POST',{id:'coolapk:test:place'},{Origin:'http://evil.invalid'})).status,403);
    const queued=await request('/api/analyze','POST',{id:'coolapk:test:place'});assert.equal(queued.status,202);assert.equal((await queued.json()).accepted,true);
    assert.equal((await request('/api/analyze','POST',null)).status,400);
    assert.equal((await request('/api/media?id=bilibili%3Atest%3Atool&index=0')).status,415);
    assert.equal((await request('/api/items?limit=-1')).status,400);
    assert.equal((await request('/api/logout','POST',{})).status,200);assert.equal((await request('/api/overview')).status,401);
    const again=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:'null'});assert.equal(again.status,401);
  }finally{await new Promise(resolve=>server.close(resolve));}
});

test('answer fields are searchable and remain visible independently of a later queued revision',t=>{
 const root=fixture(t);const bridge=new Bridge(root);const id='coolapk:test:place';bridge.requestAnalysis({item_id:id});
 const claim=bridge.claim({worker:'answer-fixture',item_id:id}).claims[0];
 const answer={intent:'place',status:'usable',fields:[{key:'price',label:'参考价',value:'人均 50 元',status:'source_claim',source_ids:['original'],required:true}],blocking_gaps:[],nonblocking_gaps:['现价未确认']};
 bridge.submit({lease_token:claim.lease_token,result:{protocol_version:'1.0',job_id:claim.job.job_id,status:'complete',summary:'咖啡店',categories:['餐饮'],tags:[],entities:[{kind:'place',name:'TEST',facts:[{name:'地铁站',value:'五角场站',status:'source_claim',source_ids:['original']}]}],sources:[{id:'original',kind:'original',uri:'https://example.com/place',quote:'人均 50 元',retrieved_at:'2026-01-01T00:00:00Z'}],unknowns:['现价未确认'],agent:{name:'answer-fixture'},answer}});
 let store=new LibraryStore(root);try{
  assert.equal(store.list({q:'五角场站'}).total,1);assert.equal(store.list({q:'参考价'}).total,1);assert.equal(store.list({answer_status:'usable'}).total,1);assert.equal(store.list({form:'article'}).total,1);
  store.update(id,{archived:true,notes:'仍保留'});const before=store.detail(id);assert.equal(before.coverage.ratio,1);assert.equal(before.answer.legacy,false);
  bridge.requestAnalysis({item_id:id});store.cache=null;const current=store.detail(id);assert.equal(current.investigation.job.state,'queued');assert.equal(current.answer.status,'usable');assert.equal(current.notes,'仍保留');assert.equal(current.archived,true);assert.ok(current.analysis.sources.length);
  assert.equal(store.overview().answer_counts.usable,0);assert.ok(store.list({view:'archived',answer_status:'usable'}).items.length);
 }finally{store.close();bridge.close();}
});
