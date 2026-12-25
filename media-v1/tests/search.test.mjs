import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {parseSearch,searchWeb,canonicalSearchKey,literalRedirectTarget} from '../search.mjs';

const rss=rows=>'<rss><channel>'+rows.map(r=>'<item><title><![CDATA['+r.title+']]></title><link>'+r.uri.replace(/&/g,'&amp;')+'</link><description><![CDATA['+(r.snippet||'')+']]></description></item>').join('')+'</channel></rss>';
const ddg=rows=>rows.map(r=>'<div class="result"><h2><a href="//duckduckgo.com/l/?uddg='+encodeURIComponent(r.uri)+'" class="result__a">'+r.title+'</a></h2><div><a href="'+r.uri+'" class="result__snippet">'+(r.snippet||'')+'</a></div></div>').join('');
const place=uri=>/poi\.mapbar\.com|ctrip\.com|amap\.com/.test(new URL(uri).hostname);

test('RSS preserves real links, decoded titles and CDATA snippets past the sixth result',()=>{
 const rows=Array.from({length:10},(_,i)=>({uri:'https://example.com/'+i+'?x=1&y=2',title:'TEST '+i,snippet:'<b>国定路'+i+'号</b> &amp; 地址'})),found=parseSearch(rss(rows),'bing-rss');
 assert.equal(found.length,10);assert.equal(found[8].uri,rows[8].uri);assert.equal(found[8].snippet,'国定路8号 & 地址');
 assert.equal(parseSearch('<item><title>missing link</title></item>','bing-rss').length,0);
 assert.equal(parseSearch('<ITEM data-test="1"><TITLE>Test</TITLE><LINK>https://example.com/a</LINK><DESCRIPTION>&lt;b&gt;Address&lt;/b&gt;</DESCRIPTION></ITEM>','bing-rss')[0].snippet,'Address');
});

test('DDG is independent of attribute order and retains bounded nearby snippets',()=>{
 const found=parseSearch(ddg([{title:'澳门酸辣粉',uri:'https://poi.mapbar.com/shanghai/MAPTEST',snippet:'国定路 <b>1号</b> '+('x'.repeat(1500))}]),'duckduckgo-html');
 assert.equal(found.length,1);assert.equal(found[0].uri,'https://poi.mapbar.com/shanghai/MAPTEST');assert.ok(found[0].snippet.startsWith('国定路 1号'));assert.ok(found[0].snippet.length<=1200);
 const reversed='<a class="other result__a" data-test="x" href="https://example.com/a">Entry</a><span class="result__snippet">Actual hint</span>';
 assert.equal(parseSearch(reversed,'duckduckgo-html')[0].snippet,'Actual hint');
});

test('unrelated English Bing results do not block the relevant Chinese DDG fallback',async()=>{
 let calls=0;const query='澳门酸辣粉 国定路 上海 地址 地图';
 const result=await searchWeb(query,{request:async uri=>{calls++;return {status:200,html:uri.includes('bing.com')?rss([{uri:'https://reef.example/lighting',title:'Aquarium lighting reef tank',snippet:'LED coral observations'},{uri:'https://chegg.example/question',title:'Solved chemistry chapter',snippet:'Complete the mechanism'}]):ddg([{uri:'https://poi.mapbar.com/shanghai/MAPTEST',title:'澳门酸辣粉',snippet:'地址：上海市国定路1号'}])};}});
 assert.equal(calls,2);assert.equal(result.state,'discovered');assert.equal(result.attempts[0].state,'low_relevance');assert.equal(result.results[0].engine,'duckduckgo-html');assert.equal(result.results[0].discovery_only,true);assert.ok(result.results[0].snippet.includes('国定路'));assert.equal(result.quality.low_relevance_results.length,2);
});

test('a city alone cannot satisfy a Chinese name and road query, while foreign names need not repeat the city',async()=>{
 const chinese=await searchWeb('澳门酸辣粉 国定路 上海',{request:async()=>({html:rss([{uri:'https://example.com/shanghai',title:'上海美食地图',snippet:'上海热门商户合集'}])})});assert.equal(chinese.state,'low_relevance');assert.equal(chinese.results.length,0);
 const foreign=await searchWeb('White Horse Seaford UK address',{request:async()=>({html:rss([{uri:'https://example.com/white-horse',title:'The White Horse',snippet:'Birling Gap Road 1'}])})});assert.equal(foreign.state,'discovered');assert.ok(foreign.results[0].relevance.matched_anchors.includes('horse'));
 const unspaced=await searchWeb('上海国定路澳门酸辣粉',{request:async()=>({html:rss([{uri:'https://example.com/shop',title:'澳门酸辣粉（国定路）',snippet:'门店介绍'}])})});assert.equal(unspaced.state,'discovered');
});

test('place searches try the second engine when Bing has no eligible place page',async()=>{
 let calls=0;const result=await searchWeb('澳门酸辣粉 国定路 上海',{requirePlaces:place,request:async uri=>{calls++;return {html:uri.includes('bing.com')?rss([{uri:'https://example.com/blog',title:'澳门酸辣粉 国定路',snippet:'A related blog entry'}]):ddg([{uri:'https://poi.mapbar.com/shanghai/MAPTEST',title:'澳门酸辣粉',snippet:'国定路1号'}])};}});
 assert.equal(calls,2);assert.equal(result.attempts[0].reason,'no_eligible_place_pages');assert.equal(result.results.length,1);assert.ok(place(result.results[0].uri));
});

test('same POI IDs deduplicate across tracking variants and Ctrip hosts while providers remain diverse',async()=>{
 const ctrip='https://you.ctrip.com/food/shanghai2/123.html',mirror='https://gs.ctrip.com/html5/you/foods/fooddetail/2/123.html?from=search';
 assert.equal(canonicalSearchKey(ctrip),canonicalSearchKey(mirror));assert.equal(canonicalSearchKey('https://poi.mapbar.com/shanghai/MAPABC/'),canonicalSearchKey('https://poi.mapbar.com/shanghai/MAPABC?from=search#map'));
 assert.equal(canonicalSearchKey('https://www.amap.com/place/B_TEST?from=share'),canonicalSearchKey('https://m.amap.com/detail/B_TEST'));assert.notEqual(canonicalSearchKey(ctrip),canonicalSearchKey(ctrip.replace('123.html','456.html')));
 let calls=0;const result=await searchWeb('澳门酸辣粉 国定路',{limit:3,requirePlaces:place,request:async uri=>{calls++;return {html:uri.includes('bing.com')?rss([ctrip,mirror,ctrip.replace('123.html','456.html'),ctrip.replace('123.html','789.html')].map(uri=>({uri,title:'澳门酸辣粉 国定路',snippet:'店铺候选'}))):ddg([{uri:'https://poi.mapbar.com/shanghai/MAPTEST',title:'澳门酸辣粉 国定路',snippet:'另一公开目录'}])};}});
 assert.equal(calls,2);assert.equal(result.results.length,3);assert.equal(new Set(result.results.map(x=>canonicalSearchKey(x.uri))).size,3);assert.ok(result.quality.providers.includes('ctrip'));assert.ok(result.quality.providers.includes('mapbar'));assert.ok(result.results.slice(0,2).some(x=>x.uri.includes('mapbar')));
});

test('both search failures are bounded and preserve safe reasons instead of claiming no such place',async()=>{
 let calls=0;const result=await searchWeb('澳门酸辣粉',{request:async()=>{calls++;throw Error(calls===1?'HTTP 403 verification required':'getaddrinfo EAI_AGAIN https://user:secret@proxy.invalid token=SECRET');}});
 assert.equal(calls,2);assert.equal(result.state,'restricted');assert.equal(result.attempts[0].error,'HTTP 403 verification required');assert.match(result.attempts[1].error,/EAI_AGAIN/);assert.doesNotMatch(JSON.stringify(result),/SECRET|user:secret/);assert.match(result.next_action,/不能当成地点不存在/);
});

test('HTTP200 search challenges stay restricted, not empty successful results',async()=>{
 const result=await searchWeb('澳门酸辣粉',{request:async()=>({status:200,html:'<title>Just a moment...</title><div id="challenge-form">Please verify you are human</div>'+('padding '.repeat(200))})});
 assert.equal(result.state,'restricted');assert.equal(result.results.length,0);assert.ok(result.attempts.every(x=>x.reason==='verification_required'));
});

// Minified excerpt of the real 2026-11-12 Sogou HTML; the full local capture
// is used when present, without making server tests depend on debug outputs.
const realSogouExcerpt='<h3 class="vr-title" vrcid="title.ba18e87"><a target="_blank" href="/link?url=hedJjaC291OCDlej6neA_lEqgqkI-KjIf7bmy4RRn0cIzNrfpl1K3Q..">【<em><!--red_beg-->上海<!--red_end--></em>】沪上最萌最温馨红酒吧——<em>Le Vin</em></a></h3><div class="text-layout"><div class="fz-mid space-txt">位于进贤路224号的<em>Le</em> Vin静静隐匿于都市喧嚣之外，仿若一处别致的院落。</div></div><h3 class="vr-title"><a href="/link?url=another">【<em>LEVI</em>&#39;<em>S</em>(<em>上海</em>国际时尚中心店)】</a></h3><div class="str-text-info">上海服装门店</div>';
const fullSogouFile=new URL('../../../outputs/location-debug-20261112/search-fixtures/sogou.html',import.meta.url);
const realSogou=fs.existsSync(fullSogouFile)?fs.readFileSync(fullSogouFile,'utf8'):realSogouExcerpt;

test('Sogou real result h3 and nearby snippet preserve the actual normal redirect URL',()=>{
 for(const html of [realSogou,realSogouExcerpt]){const found=parseSearch(html,'sogou-html');assert.ok(found.length>=2);assert.match(found[0].title,/Le Vin/);assert.match(found[0].snippet,/进贤路224号/);assert.ok(found[0].uri.startsWith('https://www.sogou.com/link?url=hedJja'));assert.ok(found.some(x=>/LEVI\s*'\s*S/.test(x.title)));}
});

test('quoted and unquoted Le Vin cannot match LEVI S plus the city alone',async()=>{
 for(const query of ['"Le Vin" 上海 地址','Le Vin 上海 地址']){
  let calls=0;const result=await searchWeb(query,{request:async uri=>{calls++;if(uri.includes('bing.com'))return {html:rss([{uri:'https://example.com/levis',title:"LEVI'S 上海国际时尚中心店",snippet:'上海服装商店地址'}])};if(uri.includes('/web?'))return {html:realSogouExcerpt};return {final_uri:'https://www.douban.com/note/247268376/',html:'<article>Public destination, not retained evidence.</article>'};}},{engines:[['bing-rss','https://cn.bing.com/search?format=rss'],['sogou-html','https://www.sogou.com/web?query=LeVin']]});
  assert.equal(result.state,'discovered');assert.equal(calls,3);assert.equal(result.attempts[0].state,'low_relevance');assert.equal(result.results.length,1);assert.equal(result.results[0].uri,'https://www.douban.com/note/247268376/');assert.match(result.results[0].snippet,/进贤路224号/);assert.ok(result.results[0].discovery_redirect_uri.includes('sogou.com/link'));assert.equal(result.results[0].discovery_only,true);assert.doesNotMatch(result.results[0].title,/LEVI/);
 }
});

test('Sogou resolves only top relevant links before place eligibility with three total redirect requests',async()=>{
 const html=Array.from({length:7},(_,i)=>'<h3><a href="/link?url=TARGET'+i+'">Le Vin 上海 '+i+'</a></h3><div class="str_info">Le Vin 地址线索</div>').join('');let engineCalls=0,redirectCalls=0;const deadline=Date.now()+10000;
 const result=await searchWeb('"Le Vin" 上海',{deadline,requirePlaces:place,request:async(uri,options)=>{assert.equal(options.deadline,deadline);assert.ok(options.timeout<=10000);if(uri.includes('/web?')){engineCalls++;return {html};}if(uri.includes('bing.com')){engineCalls++;return {html:'<rss></rss>'};}redirectCalls++;return {final_uri:'https://poi.mapbar.com/shanghai/MAP'+redirectCalls,html:'Do not promote this body to evidence.'};}},{engines:[['bing-rss','https://cn.bing.com/search?format=rss'],['sogou-html','https://www.sogou.com/web?query=test']]});
 assert.equal(engineCalls,2);assert.equal(redirectCalls,3);assert.equal(result.quality.redirect_requests,3);assert.equal(result.results.length,3);assert.ok(result.results.every(x=>place(x.uri)&&x.discovery_only));assert.doesNotMatch(JSON.stringify(result.results),/promote this body/);assert.equal(result.attempts[1].redirects.filter(x=>x.reason==='sogou_redirect_budget_exhausted').length,4);
});

test('normal literal Sogou JavaScript redirects are decoded without evaluating expressions or challenges',async()=>{
 assert.equal(literalRedirectTarget('<script>window.location.replace("https:\\/\\/poi.mapbar.com/shanghai/MAPTEST");</script>','https://www.sogou.com/link?url=test'),'https://poi.mapbar.com/shanghai/MAPTEST');
 assert.equal(literalRedirectTarget('<script>window.location.href="https://example.com/" + secret;</script>','https://www.sogou.com/link?url=test'),null);
 assert.equal(literalRedirectTarget('<script>window.location.href="http://127.0.0.1/private";</script>','https://www.sogou.com/link?url=test'),null);
 let calls=0;const result=await searchWeb('"Le Vin" 上海',{requirePlaces:place,request:async uri=>{calls++;if(uri.includes('/web?'))return {html:realSogouExcerpt};if(uri.includes('/link?'))return {final_uri:uri,html:'<script>window.location.href="https://poi.mapbar.com/shanghai/MAPTEST";</script>'};return {final_uri:uri,html:'Merchant page body is a clue until separately read.'};}},{engines:[['sogou-html','https://www.sogou.com/web?query=test']]});
 assert.equal(calls,3);assert.equal(result.state,'discovered');assert.equal(result.quality.redirect_requests,2);assert.equal(result.results[0].uri,'https://poi.mapbar.com/shanghai/MAPTEST');
 const unsupported=await searchWeb('"Le Vin" 上海',{request:async uri=>uri.includes('/web?')?{html:realSogouExcerpt}:{final_uri:uri,html:'<script>window.location.href=decodeURIComponent(secret);</script>'}},{engines:[['sogou-html','https://www.sogou.com/web?query=test']]});assert.equal(unsupported.state,'restricted');assert.equal(unsupported.attempts[0].redirects[0].reason,'sogou_redirect_not_a_supported_literal');
});
