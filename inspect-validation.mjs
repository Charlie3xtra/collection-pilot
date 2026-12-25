import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
const d=new DatabaseSync('/home/user/collection-pilot/collections.sqlite');
const recent=d.prepare('SELECT j.item_key,r.submitted_at,r.result_json FROM bridge_results r JOIN bridge_jobs j ON j.id=r.job_id ORDER BY r.submitted_at DESC LIMIT 5').all().map(x=>{const r=JSON.parse(x.result_json);return {item_id:x.item_key,at:x.submitted_at,status:r.status,summary:r.summary,agent:r.agent,presentation:r.presentation,unknowns:r.unknowns};});
const products=d.prepare('SELECT key,title,platform,raw_json FROM items').all().filter(x=>/路由器|充电器|键盘|显示器|耳机|手机支架|移动电源|鼠标/.test(x.title)).map(x=>{const r=JSON.parse(x.raw_json);return {id:x.key,title:x.title,platform:x.platform,text_length:String(r.description||r.intro||'').length,images:r.imageUrls?.length||0,duration:r.durationSeconds,unavailable:!!(r.unavailable||r._detailMissing||r.attr)};}).filter(x=>!x.unavailable).sort((a,b)=>b.text_length-a.text_length).slice(0,8);
console.log(JSON.stringify({recent,products,jobs:d.prepare('SELECT state,count(*) AS n FROM bridge_jobs GROUP BY state').all()},null,2));
d.close();
