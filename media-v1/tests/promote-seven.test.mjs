import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Bridge} from '../../bridge-v1/bridge.mjs';
import {materialDirectory} from '../materials.mjs';
import {buildPromotionPlan,promoteReviewed} from '../promote-seven.mjs';

const ids=['douyin:aweme:7701471452412100426','bilibili:2:117489165928025','bilibili:2:114476615532723','douyin:aweme:7698328092175876465','douyin:aweme:7700946223242946553','coolapk:feed:69823708','bilibili:2:117392093022107'];
const digest=x=>createHash('sha256').update(x).digest('hex');
const passed=()=>({automated_ready:true,suite_valid:true,case_count:7,cases:ids.map(item_id=>({item_id,blocking:[]})),summary:{blocked:0}});
function fixture(t){
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'collection-promotion-test-')),from=path.join(base,'staging'),to=path.join(base,'production');fs.mkdirSync(from);fs.mkdirSync(to);
 const source=new Bridge(from),target=new Bridge(to),review={approved:true,reviewed_at:new Date().toISOString(),items:[]};
 const insert=b=>b.db.prepare('INSERT INTO items(key,platform,title,url,author,first_seen,last_seen,raw_json,source_folders_json) VALUES(?,?,?,?,?,?,?,?,?)');
 const sourceInsert=insert(source),targetInsert=insert(target);
 for(const [index,id] of ids.entries()){
  const platform=id.split(':')[0],raw=platform==='bilibili'?{intro:'原文引用：具体使用方法与步骤。'}:{description:'原文引用：具体使用方法与步骤。',contentStatus:'source_text_returned'};
  const values=[id,platform,'TEST ONLY '+index,'https://example.org/source/'+index,'fixture','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',JSON.stringify(raw),'[]'];sourceInsert.run(...values);targetInsert.run(...values);
  const dir=materialDirectory(from,id);fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify({version:1,item_id:id,state:'ready',frames:[]}));fs.writeFileSync(path.join(dir,'research.json'),JSON.stringify({item_id:id,sources:[],attempts:[],routes:{},usage:{}}));
 }
 target.db.exec("CREATE TABLE web_item_state(item_key TEXT PRIMARY KEY,notes TEXT,archived INTEGER); INSERT INTO web_item_state VALUES('bilibili:2:117489165928025','keep notes',1)");source.seed();target.seed();
 for(const id of ids){const claim=source.claim({worker:'test-fixture',item_id:id}).claims[0];source.submit({lease_token:claim.lease_token,result:{protocol_version:'1.0',job_id:claim.job.job_id,status:'complete',summary:'TEST ONLY',categories:[],tags:[],entities:[],sources:[{id:'original',kind:'original',uri:claim.job.item.url,quote:'原文引用：具体使用方法与步骤。',retrieved_at:new Date().toISOString()}],unknowns:[],agent:{name:'test-fixture'},answer:{intent:'article',status:'usable',fields:[{key:'method',label:'具体方法',value:'具体使用方法与步骤',status:'source_claim',source_ids:['original'],required:true}],blocking_gaps:[],nonblocking_gaps:[]}}});const row=source.db.prepare('SELECT result_json FROM bridge_results WHERE job_id=?').get(claim.job.job_id);review.items.push({item_id:id,result_sha256:digest(row.result_json),notes:'TEST ONLY'});}
 fs.writeFileSync(path.join(from,'seven-release-review.json'),JSON.stringify(review));
 source.close();target.close();t.after(()=>{assert.equal(path.dirname(base),path.resolve(os.tmpdir()));assert.ok(path.basename(base).startsWith('collection-promotion-test-'));fs.rmSync(base,{recursive:true,force:true});});return {from,to,review};
}
function counts(root){const db=new DatabaseSync(path.join(root,'collections.sqlite'),{readOnly:true});try{return {results:db.prepare('SELECT count(*) n FROM bridge_results').get().n,imports:!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='analysis_imports'").get()};}finally{db.close();}}

test('promotion checks all seven reviewed hashes and live release gates before any target write',t=>{
 const {from,to,review}=fixture(t);assert.throws(()=>buildPromotionPlan(from,to,{inspect:()=>({...passed(),automated_ready:false})}),/blocking/);assert.deepEqual(counts(to),{results:0,imports:false});
 review.items[6].result_sha256='0'.repeat(64);fs.writeFileSync(path.join(from,'seven-release-review.json'),JSON.stringify(review));assert.throws(()=>promoteReviewed(from,to,{inspect:passed}),/Reviewed result changed/);assert.deepEqual(counts(to),{results:0,imports:false});assert.equal(fs.existsSync(path.join(to,'materials')),false);
});

test('a late raw-original mismatch rejects all seven without copying stage raw or partial imports',t=>{
 const {from,to}=fixture(t),db=new DatabaseSync(path.join(to,'collections.sqlite'));db.prepare('UPDATE items SET raw_json=? WHERE key=?').run(JSON.stringify({intro:'生产原文已经不同。'}),ids[6]);db.close();
 assert.throws(()=>promoteReviewed(from,to,{inspect:passed}),/Production evidence mismatch.*original\/raw rows and machine facts will not be overwritten/);assert.deepEqual(counts(to),{results:0,imports:false});assert.equal(fs.existsSync(path.join(to,'materials')),false);
 const verify=new DatabaseSync(path.join(to,'collections.sqlite'),{readOnly:true});try{assert.equal(JSON.parse(verify.prepare('SELECT raw_json FROM items WHERE key=?').get(ids[6]).raw_json).intro,'生产原文已经不同。');}finally{verify.close();}
});

test('reviewed promotion preserves personal/raw state and imports only original deduplicated read receipts',t=>{
 const {from,to}=fixture(t),source=new Bridge(from),dir=materialDirectory(from,ids[0]),bytes=Buffer.from([255,216,255,217]);
 fs.writeFileSync(path.join(dir,'frame-01.jpg'),bytes);const manifest=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json')));manifest.frames=[{id:'frame_1',file:'frame-01.jpg',sha256:digest(bytes),at_seconds:1}];fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(manifest));source.material({item_id:ids[0],source_id:'frame_1'});source.close();
 const original=JSON.parse(fs.readFileSync(path.join(from,'material-access.jsonl'),'utf8').trim());fs.appendFileSync(path.join(from,'material-access.jsonl'),JSON.stringify(original)+'\n'+JSON.stringify({...original,item_id:'not-reviewed'})+'\n');
 const before=new DatabaseSync(path.join(to,'collections.sqlite'),{readOnly:true});const raw=before.prepare('SELECT key,raw_json FROM items ORDER BY key').all(),personal=before.prepare('SELECT * FROM web_item_state').all();before.close();
 const plan=promoteReviewed(from,to,{checkOnly:true,inspect:passed});assert.equal(plan.reviewed,7);assert.deepEqual(counts(to),{results:0,imports:false});
 const promoted=promoteReviewed(from,to,{inspect:passed});assert.equal(promoted.promoted,7);assert.equal(promoted.imported_read_receipts,1);assert.equal(counts(to).results,7);
 const after=new DatabaseSync(path.join(to,'collections.sqlite'),{readOnly:true});try{assert.deepEqual(after.prepare('SELECT key,raw_json FROM items ORDER BY key').all(),raw);assert.deepEqual(after.prepare('SELECT * FROM web_item_state').all(),personal);}finally{after.close();}
 const imported=fs.readFileSync(path.join(to,'material-access.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.deepEqual(imported,[original]);assert.equal(promoteReviewed(from,to,{inspect:passed}).imported_read_receipts,0);
});
