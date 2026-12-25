import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {publicMapUrl,searchPublicPlaces,parsePublicPlacePage} from '../places-public.mjs';

function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'forms-public-places-test-'));t.after(()=>{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('forms-public-places-test-'));fs.rmSync(root,{recursive:true,force:true});});return root;}
function clock(){let at=Date.parse('2026-11-12T03:00:00Z');return {now:()=>at,sleep:async ms=>{at+=ms;}};}
const request={item_id:'douyin:test:place',query:'SHUSHI 愚园路',city:'上海',limit:3};

test('public map snippets and JavaScript verification pages never become merchant evidence',async t=>{
 const root=fixture(t),read=[];
 const output=await searchPublicPlaces(root,request,{...clock(),search:async()=>[{title:'SHUSHI - 高德地图',url:'https://www.amap.com/place/B_TEST',snippet:'上海愚园路510号'}],read:async uri=>{read.push(uri);return {html:'<title>高德地图</title><noscript>请启用JavaScript</noscript><div id="app"></div>',final_uri:uri};}});
 assert.equal(read.length,1);assert.equal(output.state,'restricted');assert.equal(output.sources.length,0);assert.equal(output.candidates[0].state,'discovered_only');assert.equal(output.candidates[0].address,undefined);assert.equal(output.candidates[0].evidence_state,'restricted');
});

test('public map JSON-LD gives an actual named address while the candidate remains unresolved',async t=>{
 const root=fixture(t),uri='https://www.google.com/maps/place/Test+Restaurant';
 const html='<title>TEST Restaurant - Google Maps</title><script type="application/ld+json">'+JSON.stringify({'@context':'https://schema.org','@type':'Restaurant',name:'TEST Restaurant',address:{'@type':'PostalAddress',streetAddress:'Birling Gap Road 1',addressLocality:'East Dean',postalCode:'BN20 0AB'}})+'</script>';
 const output=await searchPublicPlaces(root,{...request,city:'Seaford, UK'},{...clock(),search:async()=>[{title:'TEST Restaurant',url:uri}],read:async()=>({html,final_uri:uri})});
 assert.equal(output.state,'retrieved');assert.equal(output.sources[0].coverage.parser,'public_json_ld');assert.equal(output.candidates[0].address,'East Dean Birling Gap Road 1 BN20 0AB');assert.equal(output.candidates[0].state,'discovered_only');assert.equal(output.candidates[0].identity_status,'identity_unresolved');assert.equal(output.sources[0].coverage.identity_confirmed,false);assert.equal(output.sources[0].uri,uri);
});

test('public map directories are explicit third-party evidence and cached reads do not repeat',async t=>{
 const root=fixture(t),calls={search:0,read:0};const pages={
  'https://poi.mapbar.com/shanghai/MAPTESTA':'<title>AE KITCHEN地址_图吧地图</title><h1>AE KITCHEN</h1><li>地址：上海市静安区愚园路150号</li><li>电话：021-000000</li>',
  'https://ditu.city8.com/sh/cater/8TEST':'<title>福和慧 - 上海地图</title><meta name="description" content="福和慧位于上海市长宁区愚园路1037号，靠近附近道路。"><h1>福和慧</h1>'
 };
 const args={...request,query:'AE KITCHEN 福和慧'};
 const deps={...clock(),search:async()=>{calls.search++;return Object.keys(pages).map((url,index)=>({title:index?'福和慧':'AE KITCHEN',url}));},read:async uri=>{calls.read++;return {html:pages[uri],final_uri:uri};}};
 const output=await searchPublicPlaces(root,args,deps);assert.equal(output.sources.length,2);assert.equal(output.candidates[0].name,'AE KITCHEN');assert.equal(output.candidates[1].address,'上海市长宁区愚园路1037号');assert.ok(output.sources.every(source=>source.role==='third_party_reference'&&source.coverage.third_party_directory));
 const cached=await searchPublicPlaces(root,args,deps);assert.equal(cached.cached,true);assert.equal(calls.search,1);assert.equal(calls.read,2);
});

test('public map discovery falls back to directories but never exceeds three pages or accepts private redirects',async t=>{
 const root=fixture(t),calls={search:0,read:0};const deps={...clock(),search:async query=>{calls.search++;return query.includes('site:poi.mapbar.com')?['A','B','C','D'].map(id=>({url:'https://poi.mapbar.com/shanghai/MAPTEST'+id,title:'TEST '+id})):[{url:'https://unrelated.invalid/article',title:'unread clue'}];},read:async uri=>{calls.read++;return {html:'<h1>TEST 地点</h1><p>地址：上海市愚园路1037号</p>',final_uri:uri};}};
 const output=await searchPublicPlaces(root,request,deps);assert.equal(calls.search,2);assert.equal(calls.read,3);assert.equal(output.sources.length,3);
 const deferred=await searchPublicPlaces(root,{...request,query:'different query'},deps);assert.equal(deferred.state,'deferred');assert.equal(calls.read,3);
 assert.equal(publicMapUrl('http://127.0.0.1/place/B_TEST'),null);assert.equal(publicMapUrl('https://www.amap.com/v3/place/text?key=NO'),null);assert.equal(publicMapUrl('https://www.amap.com/place/B_TEST?key=SECRET'),null);
 const redirect=await searchPublicPlaces(root,{...request,item_id:'other-item',query:'redirect'}, {...clock(),search:async()=>[{url:'https://www.amap.com/place/B_OTHER',title:'TEST'}],read:async()=>({html:'<h1>TEST 地点</h1><p>地址：上海市愚园路1037号</p>',final_uri:'http://127.0.0.1/'})});assert.equal(redirect.sources.length,0);assert.equal(redirect.state,'restricted');
});

test('static directory discovery is attempted even when generic official map pages were found',async t=>{
 const root=fixture(t),queries=[],reads=[];
 const directory='https://poi.mapbar.com/shanghai/MAPTESTFOO';
 const output=await searchPublicPlaces(root,{...request,limit:1},{...clock(),search:async query=>{
  queries.push(query);return query.includes('site:poi.mapbar.com')?[{title:'福和慧',url:directory}]:[{title:'高德地图',url:'https://www.amap.com/place/B_GENERIC_A'},{title:'高德地图',url:'https://www.amap.com/place/B_GENERIC_B'}];
 },read:async(uri,options)=>{reads.push(uri);assert.ok(options.timeout>0&&options.timeout<=20000);assert.ok(options.signal instanceof AbortSignal);return {html:'<h1>福和慧</h1><p>地址：上海市长宁区愚园路1037号</p>',final_uri:uri};}});
 assert.equal(queries.length,2);assert.ok(!queries[1].includes('site:amap.com'));assert.deepEqual(reads,[directory]);assert.equal(output.sources.length,1);assert.equal(output.candidates[0].identity_status,'identity_unresolved');
});

test('an exhausted overall deadline prevents fallback searches and page reads',async t=>{
 const root=fixture(t);let at=Date.parse('2026-11-12T03:00:00Z'),searches=0,reads=0;
 const output=await searchPublicPlaces(root,request,{now:()=>at,sleep:async ms=>{at+=ms;},search:async(_query,options)=>{
  searches++;assert.equal(options.timeout,20000);assert.equal(options.deadline,at+120000);at+=120000;return [{title:'福和慧',url:'https://poi.mapbar.com/shanghai/MAPDEADLINE'}];
 },read:async()=>{reads++;throw Error('must not start a read after deadline');}});
 assert.equal(searches,1);assert.equal(reads,0);assert.equal(output.state,'deferred');assert.equal(output.sources.length,0);assert.equal(output.coverage.deadline_exhausted,true);
});

test('readable Michelin and Ctrip merchant paths are allowed but general guides and private endpoints are not',async t=>{
 const michelin='https://guide.michelin.com/sg/zh_CN/shanghai-municipality/shanghai/restaurant/fu-he-hui';
 assert.equal(publicMapUrl(michelin),michelin);
 for(const uri of ['https://gs.ctrip.com/html5/you/foods/fooddetail/2/123456.html','https://you.ctrip.com/food/shanghai2/123456.html','https://you.ctrip.com/food/shanghai2/7512558-dianping.html'])assert.equal(publicMapUrl(uri),uri);
 for(const uri of ['https://guide.michelin.com/sg/zh_CN/article/dining-out/test','https://gs.ctrip.com/html5/you/foods/fooddetail','https://you.ctrip.com/food/shanghai2.html','https://you.ctrip.com/restapi/soa2/poiDetail','https://guide.michelin.com.evil.invalid/sg/en/restaurant/test'])assert.equal(publicMapUrl(uri),null);
 const root=fixture(t),read=[];
 const html='<h1>福和慧</h1><script type="application/ld+json">'+JSON.stringify({'@type':'Restaurant',name:'福和慧',address:{'@type':'PostalAddress',streetAddress:'长宁区愚园路1037号',addressLocality:'Shanghai'}})+'</script>';
 const output=await searchPublicPlaces(root,{...request,query:'福和慧',limit:1},{...clock(),search:async()=>[{title:'高德地图',url:'https://www.amap.com/place/B_SHELL'},{title:'福和慧',url:michelin}],read:async uri=>{read.push(uri);return {html,final_uri:uri};}});
 assert.deepEqual(read,[michelin]);assert.equal(output.sources[0].coverage.parser,'public_json_ld');assert.equal(output.sources[0].role,'third_party_reference');assert.equal(output.candidates[0].address,'Shanghai 长宁区愚园路1037号');assert.equal(output.candidates[0].identity_status,'identity_unresolved');assert.equal(output.candidates[0].place_url,michelin);
});

test('Michelin address text immediately following the restaurant heading is readable without a label',async t=>{
 const root=fixture(t),uri='https://guide.michelin.com/sg/zh_CN/shanghai-municipality/shanghai/restaurant/fu-he-hui';
 const output=await searchPublicPlaces(root,{...request,query:'福和慧'},{...clock(),search:async()=>[{title:'福和慧',url:uri}],read:async()=>({html:'<title>福和慧 – Shanghai</title><h1>福和慧</h1><div>长宁区愚园路1037号, Shanghai, 中国内地</div><p>料理: 素食</p>',final_uri:uri})});
 assert.equal(output.sources.length,1);assert.equal(output.candidates[0].address,'长宁区愚园路1037号, Shanghai, 中国内地');assert.equal(output.candidates[0].identity_status,'identity_unresolved');
});

test('a nearby Restaurant appearing first in JSON-LD never replaces the actual page merchant',async t=>{
 const root=fixture(t),uri='https://guide.michelin.com/sg/zh_CN/shanghai-municipality/shanghai/restaurant/fu-he-hui';
 const unrelated={'@type':'Restaurant','@id':uri+'#nearby',name:'别家餐厅',address:{streetAddress:'别处路999号'}};
 const main={'@type':'Restaurant','@id':uri+'#restaurant',name:'福和慧',address:{streetAddress:'长宁区愚园路1037号'}};
 const html='<title>福和慧 – MICHELIN Guide</title><h1>福和慧</h1><script type="application/ld+json">'+JSON.stringify({'@graph':[unrelated,{'@type':'WebPage',url:uri,mainEntity:{'@id':main['@id']}},main]})+'</script>';
 const output=await searchPublicPlaces(root,{...request,query:'福和慧'},{...clock(),search:async()=>[{title:'福和慧 上海',url:uri}],read:async()=>({html,final_uri:uri})});
 assert.equal(output.sources.length,1);assert.equal(output.candidates[0].name,'福和慧');assert.equal(output.candidates[0].address,'长宁区愚园路1037号');assert.ok(!output.sources[0].text.includes('别家餐厅'));
 const onlyNearby=await searchPublicPlaces(root,{...request,item_id:'only-nearby',query:'福和慧 without main'},{...clock(),search:async()=>[{title:'福和慧 上海',url:uri}],read:async()=>({html:'<h1>福和慧</h1><script type="application/ld+json">'+JSON.stringify(unrelated)+'</script>',final_uri:uri})});
 assert.equal(onlyNearby.sources.length,0);assert.equal(onlyNearby.state,'restricted');
});

test('name and city relevance outrank readable publisher preference and unrelated static pages trigger fallback',async t=>{
 const root=fixture(t),calls={search:0,reads:[]};
 const wrong='https://guide.michelin.com/sg/zh_CN/macau/macau/restaurant/unrelated',right='https://www.amap.com/place/B_SHUSHI',otherCity='https://www.amap.com/place/B_MACAU';
 const output=await searchPublicPlaces(root,{...request,query:'Shushi',limit:1},{...clock(),search:async query=>{calls.search++;return query.includes('site:')?[{title:'Shushi 上海 地址',url:right,snippet:'上海愚园路'}]:[{title:'Unrelated Restaurant 澳门',url:wrong},{title:'Shushi 澳门',url:otherCity}];},read:async uri=>{calls.reads.push(uri);return {html:'<h1>Shushi</h1><p>地址：上海市愚园路1037号</p>',final_uri:uri};}});
 assert.equal(calls.search,2);assert.deepEqual(calls.reads,[right]);assert.equal(output.sources[0].uri,right);assert.equal(output.candidates[0].identity_status,'identity_unresolved');
});

test('an address beyond the initial 24k is retained with its actual contiguous source context',async t=>{
 const root=fixture(t),uri='https://poi.mapbar.com/shanghai/MAPLATEADDRESS',address='上海市杨浦区国定路123号';
 const html='<h1>澳门酸辣粉</h1><div>'+('导航信息 '.repeat(6000))+'</div><section>门店实际信息<p>地址：'+address+'</p><p>电话：021-12345678</p></section>';
 const output=await searchPublicPlaces(root,{...request,query:'澳门酸辣粉'},{...clock(),search:async()=>[{title:'澳门酸辣粉 上海',url:uri}],read:async()=>({html,final_uri:uri})});
 assert.equal(output.candidates[0].address,address);assert.ok(output.sources[0].text.includes(address));assert.ok(output.sources[0].text.includes('门店实际信息'));assert.ok(output.sources[0].text.includes('澳门酸辣粉'));assert.ok(output.sources[0].text.length<2500);
});

test('same Ctrip place across hosts and tracking variants consumes one page and retains the actual read URL',async t=>{
 const root=fixture(t),first='https://gs.ctrip.com/html5/you/foods/fooddetail/2/123456.html?utm_source=test',alias='https://you.ctrip.com/food/shanghai2/123456.html',other='https://poi.mapbar.com/shanghai/MAPSECOND';
 const reads=[],args={...request,query:'澳门酸辣粉',limit:3};
 const deps={...clock(),search:async()=>[{title:'澳门酸辣粉 上海',url:first},{title:'澳门酸辣粉 上海',url:alias},{title:'澳门酸辣粉 上海',url:first+'&from=other'},{title:'澳门酸辣粉 上海',url:other}],read:async uri=>{reads.push(uri);return {html:'<h1>澳门酸辣粉</h1><p>地址：上海市国定路123号</p>',final_uri:uri};}};
 const output=await searchPublicPlaces(root,args,deps);assert.deepEqual(reads,[first,other]);assert.equal(output.sources.length,2);assert.equal(output.sources[0].uri,first);assert.equal(output.coverage.read_pages,2);
 const after=await searchPublicPlaces(root,{...args,query:'澳门酸辣粉 final page',limit:1},{...deps,search:async()=>[{title:'澳门酸辣粉 上海',url:'https://poi.mapbar.com/shanghai/MAPTHIRD'}]});assert.equal(after.sources.length,1);assert.equal(reads.length,3);
});

test('a single browser fallback can read a merchant after a network failure and records its actual DOM receipt',async t=>{
 const root=fixture(t),uri='https://poi.mapbar.com/shanghai/MAPRENDER',renders=[];
 const output=await searchPublicPlaces(root,{...request,query:'澳门酸辣粉',limit:1},{...clock(),search:async()=>[{title:'澳门酸辣粉 上海',url:uri}],read:async()=>{const error=Error('secret-bearing transport URL must not leak');error.code='ENOTFOUND';throw error;},render:async(url,options)=>{renders.push(url);assert.ok(options.timeout<=25000);return {state:'retrieved',html:'<h1>澳门酸辣粉</h1><p>地址：上海市国定路123号</p>',final_uri:url,coverage:{actual_dom:true,sha256:'actual-dom-receipt'}};}});
 assert.deepEqual(renders,[uri]);assert.equal(output.sources.length,1);assert.equal(output.sources[0].retrieval_method,'public_map_browser_dom');assert.equal(output.sources[0].coverage.actual_dom,true);assert.equal(output.sources[0].coverage.renderer_receipt.sha256,'actual-dom-receipt');assert.equal(output.attempts[0].read_error_code,'ENOTFOUND');assert.ok(!JSON.stringify(output).includes('secret-bearing'));
});

test('a busy renderer defers without caching or exhausting page allowance and explicit CAPTCHA is not rendered again',async t=>{
 const root=fixture(t),uri='https://www.amap.com/place/B_BUSY',args={...request,query:'Shushi',limit:1};let renders=0;
 const base={...clock(),search:async()=>[{title:'Shushi 上海',url:uri}],read:async()=>({html:'<title>高德地图</title><div id="app"></div>',final_uri:uri})};
 for(let index=0;index<4;index++){
  const output=await searchPublicPlaces(root,{...args,query:'Shushi '+index},{...base,render:async()=>{renders++;return {state:'busy',coverage:{reason:'shared_browser_in_use'}};}});
  assert.equal(output.state,'deferred');assert.equal(output.attempts[0].state,'busy');assert.equal(output.reason,'public_map_renderer_busy');assert.equal(output.cached,false);
 }
 assert.equal(renders,4);
 const verified=await searchPublicPlaces(root,{...args,item_id:'captcha-item'},{...base,read:async()=>({html:'<h1>安全验证</h1><p>请完成验证码</p>',final_uri:uri}),render:async()=>{throw Error('CAPTCHA must never trigger a browser retry');}});
 assert.equal(verified.sources.length,0);assert.equal(verified.attempts[0].reason,'verification_or_javascript_required');
});

test('Ctrip embedded public main merchant state is selected without nearby data, URL ID assumptions, or client secrets',async t=>{
 const root=fixture(t),uri='https://you.ctrip.com/food/shanghai2/15551404.html';
 const detail={poiId:31113119,name:'THE CANNERY(愚园路店)',address:'愚园路1107号1号楼1楼',gaodeCoord:{lat:31.2183684,lon:121.4283124}};
 const html='<h1>THE CANNERY(愚园路店)</h1><script type="application/ld+json">'+JSON.stringify({'@type':'Restaurant',name:'Nearby bogus restaurant',address:{streetAddress:'错误路999号'}})+'</script><script id="__NEXT_DATA__" type="application/json">'+JSON.stringify({props:{pageProps:{initialState:{moreRestaurantList:[{name:'Nearby bogus restaurant',address:'错误路999号'}],poiId:31113119,restaurantDetail:detail,clientAuth:'PRIVATE_CLIENT_SECRET',comments:[{user:'PERSONAL_USER_NAME'}]}}}})+'</script>';
 const deps={...clock(),search:async()=>[{title:detail.name+' 上海',url:uri}],read:async()=>({html,final_uri:uri})};
 const output=await searchPublicPlaces(root,{...request,query:'THE CANNERY',limit:1},deps);
 assert.equal(output.sources.length,1);assert.equal(output.sources[0].coverage.parser,'ctrip_public_next_data');assert.equal(output.candidates[0].address,detail.address);assert.equal(output.candidates[0].identity_status,'identity_unresolved');assert.ok(output.sources[0].text.includes('31113119'));assert.ok(!output.sources[0].text.includes('PRIVATE_CLIENT_SECRET'));assert.ok(!output.sources[0].text.includes('PERSONAL_USER_NAME'));assert.ok(!output.sources[0].text.includes('Nearby bogus'));assert.ok(!output.sources[0].text.includes('gaodeCoord'));
 const parsed=parsePublicPlacePage(html,'https://you.ctrip.com/food/shanghai2/15551404-dianping.html',{query:'THE CANNERY',city:'上海'});assert.equal(parsed.address,detail.address);assert.equal(parsed.identity_status,'identity_unresolved');assert.equal(parsePublicPlacePage(html,'https://127.0.0.1/food/test/1.html').restricted,true);
 const mismatch=await searchPublicPlaces(root,{...request,item_id:'ctrip-mismatch',query:'THE CANNERY mismatch',limit:1},{...deps,read:async()=>({html:html.replace('"poiId":31113119,"restaurantDetail"','"poiId":7,"restaurantDetail"'),final_uri:uri})});assert.equal(mismatch.sources.length,0);
});
