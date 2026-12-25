import test from 'node:test';
import assert from 'node:assert/strict';
import {compactPlatformPoi,makeJob} from '../bridge.mjs';
test('large platform icon metadata cannot truncate the actual merchant identity, address or POI category',()=>{
 const poi={address_info:{country:'美国',city:'La Jolla',address:'2000 Spindrift Drive, La Jolla, CA 92037'},cover:{url_list:['https://example.org/'+('x'.repeat(9000))]},poi_name:'The Marine Room',poi_id:'123',poi_3class_type:'西餐厅',poi_latitude:32.85,poi_longitude:-117.26,share_info:{share_url:'https://www.douyin.com/poi/123'}};
 const row={key:'douyin:aweme:123',platform:'douyin',title:'海上餐厅',url:'https://www.douyin.com/video/123',first_seen:'2026-11-12T00:00:00Z',author:'test',raw_json:JSON.stringify({description:'餐厅收藏',poi})};
 const job=makeJob(row);assert.match(job.item.content.text,/The Marine Room/);assert.match(job.item.content.text,/2000 Spindrift Drive/);assert.match(job.item.content.text,/西餐厅/);assert.equal(job.item.content.text.includes('x'.repeat(100)),false);assert.ok(job.sources.some(s=>s.kind==='external_page'&&s.uri===poi.share_info.share_url));
});
test('road POI stays road-level and an unspecified coordinate system is never relabelled as a merchant location',()=>{
 const value=compactPlatformPoi({poi_name:'国定路',poi_3class_type:'道路名',address_info:{city:'上海市',address:'国定路'},poi_latitude:31.3,poi_longitude:121.5});
 assert.equal(value.category,'道路名');assert.equal(value.provider_point.coordinate_system,'provider_unspecified');assert.match(value.provider_point.note,/不是已核实商户坐标/);assert.equal(compactPlatformPoi(null),null);
});
