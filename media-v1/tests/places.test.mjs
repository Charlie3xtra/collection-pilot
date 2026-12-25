import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {searchPlaces} from '../places.mjs';

const key='TEST_AMAP_WEB_KEY_SECRET_123456789';
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'forms-places-test-'));t.after(()=>{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('forms-places-test-'));fs.rmSync(root,{recursive:true,force:true});});return root;}
function harness(fetcher){let clock=Date.parse('2026-11-12T03:00:00Z');const calls=[];return {calls,setTime:value=>clock=value,deps:{env:{AMAP_WEB_KEY:key},now:()=>clock,sleep:async ms=>{clock+=ms;},lookup:async()=>[{address:'203.0.113.10'}],fetch:async(url,options)=>{calls.push({url,at:clock,options});return new Response(JSON.stringify(await fetcher(url)),{status:200,headers:{'Content-Type':'application/json'}});}}};}
const success=pois=>({status:'1',infocode:'10000',info:'OK',count:String(pois.length),pois});
const request={item_id:'douyin:test:place',query:'SHUSHI',city:'上海',limit:5};

test('AMap without a usable Web-service key is explicitly unconfigured and never requests a page',async t=>{
 const root=fixture(t);let requests=0;
 const output=await searchPlaces(root,request,{env:{},fetch:async()=>{requests++;throw Error('must not call');}});
 assert.equal(output.state,'not_configured');assert.equal(output.reason,'amap_web_key_missing');assert.equal(requests,0);
 fs.writeFileSync(path.join(root,'maps-config.json'),'{ invalid JSON');
 assert.equal((await searchPlaces(root,request,{env:{}})).state,'not_configured');
});

test('AMap extracts actual branch candidates, handles empty arrays, and never persists its credential',async t=>{
 const root=fixture(t),h=harness(async()=>success([{id:'B_TEST_A',name:'SHUSHI·愚园路店',pname:'上海市',cityname:'上海市',adname:'静安区',address:'愚园路510号',location:'121.438,31.225',tel:'021-00000000',biz_ext:{cost:'52'},opening_hours:'10:00-21:00'},{id:'B_TEST_B',name:'SHUSHI·另一分店',pname:'上海市',cityname:[],adname:[],address:[],location:[],tel:[],biz_ext:{cost:[]}}]));
 const output=await searchPlaces(root,request,h.deps),params=new URL(h.calls[0].url).searchParams;
 assert.equal(params.get('key'),key);assert.equal(params.get('citylimit'),'true');assert.equal(params.get('page'),'1');assert.equal(params.get('offset'),'5');assert.equal(params.get('extensions'),'all');
 assert.equal(output.candidates.length,2);assert.equal(output.identity_status,'identity_unresolved');assert.ok(output.candidates.every(c=>c.identity_status==='identity_unresolved'));
 assert.equal(output.candidates[0].location.coordinate_system,'gcj02');assert.equal(output.candidates[0].price.text,'52');assert.equal(output.candidates[0].opening_hours,'10:00-21:00');
 assert.equal(output.candidates[1].address,null);assert.equal(output.candidates[1].city,null);assert.equal(output.candidates[1].location,undefined);assert.equal(output.candidates[1].price,undefined);assert.equal(output.candidates[1].telephone,undefined);
 assert.equal(output.sources.length,2);assert.ok(output.sources.every(s=>s.role==='third_party_reference'&&s.coverage.candidate_only&&!s.coverage.identity_confirmed));
 assert.equal(new URL(output.sources[0].uri).searchParams.has('key'),false);assert.equal(JSON.stringify(output).includes(key),false);
 const files=[];function walk(p){for(const entry of fs.readdirSync(p,{withFileTypes:true})){const f=path.join(p,entry.name);if(entry.isDirectory())walk(f);else files.push(f);}}walk(path.join(root,'maps'));
 for(const file of files)assert.equal(fs.readFileSync(file,'utf8').includes(key),false);
});

test('AMap cache, per-item request budget, and issue rate are shared across concurrent calls',async t=>{
 const root=fixture(t),h=harness(async()=>success([]));
 assert.equal((await searchPlaces(root,{...request,query:'A'},h.deps)).state,'retrieved');
 assert.equal((await searchPlaces(root,{...request,item_id:'another-item',query:'A'},h.deps)).cached,true);assert.equal(h.calls.length,1);
 await Promise.all(['B','C'].map(query=>searchPlaces(root,{...request,query},h.deps)));
 assert.equal(h.calls.length,3);for(let i=1;i<h.calls.length;i++)assert.ok(h.calls[i].at-h.calls[i-1].at>=1000);
 assert.equal((await searchPlaces(root,{...request,query:'D'},h.deps)).reason,'item_daily_request_budget_exhausted');assert.equal(h.calls.length,3);
 assert.equal((await searchPlaces(root,{...request,item_id:'another-item',query:'D'},h.deps)).state,'retrieved');assert.equal(h.calls.length,4);
});

test('AMap real daily quota codes defer every item and a different key cannot evade the block',async t=>{
 const root=fixture(t);let fail=true;const h=harness(async()=>fail?{status:'0',infocode:'10003',info:'DAILY_QUERY_OVER_LIMIT '+key}:success([]));
 const first=await searchPlaces(root,request,h.deps);assert.equal(first.state,'deferred');assert.equal(first.provider_code,'10003');assert.equal(first.retry_at,'2026-11-12T16:00:00.000Z');
 const second=await searchPlaces(root,{...request,item_id:'other',query:'other'},{...h.deps,env:{AMAP_WEB_KEY:'TEST_ANOTHER_KEY_CANNOT_BYPASS_QUOTA'}});
 assert.equal(second.state,'deferred');assert.equal(h.calls.length,1);assert.equal(JSON.stringify(first).includes(key),false);
 fail=false;h.setTime(Date.parse(first.retry_at)+1);
 assert.equal((await searchPlaces(root,{...request,item_id:'other',query:'other'},h.deps)).state,'retrieved');assert.equal(h.calls.length,2);
});

test('AMap rejects private DNS before transport and masks invalid-key or thrown request errors',async t=>{
 const root=fixture(t),h=harness(async()=>({status:'0',infocode:'10001',info:'INVALID_USER_KEY '+key}));
 assert.equal((await searchPlaces(root,request,{...h.deps,lookup:async()=>[{address:'127.0.0.1'}]})).reason,'provider_dns_not_public');assert.equal(h.calls.length,0);
 const invalid=await searchPlaces(root,request,h.deps);assert.equal(invalid.state,'not_configured');assert.equal(JSON.stringify(invalid).includes(key),false);
 const failure=await searchPlaces(root,{...request,query:'failure'},{...h.deps,fetch:async url=>{throw Error('request failed at '+url);}});
 assert.equal(failure.state,'transient_error');assert.equal(JSON.stringify(failure).includes(key),false);
});
