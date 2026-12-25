import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {BackfillStore} from '../backfill-state.mjs';

function fixture(t,count=3){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'history-state-test-')),store=new BackfillStore(root),insert=store.db.prepare('INSERT INTO items(key,platform,title,url,author,first_seen,last_seen,raw_json,source_folders_json) VALUES(?,?,?,?,?,?,?,?,?)');
 for(let i=0;i<count;i++)insert.run('bilibili:test:history'+i,'bilibili','TEST history '+i,'https://example.org/history/'+i,'fixture','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',JSON.stringify({intro:'工具原文：支持网页访问。'}),'[]');
 store.db.exec("CREATE TABLE web_item_state(item_key TEXT PRIMARY KEY,notes TEXT,archived INTEGER,pinned INTEGER); INSERT INTO web_item_state VALUES('bilibili:test:history0','私人笔记保留',1,1)");
 let current=store;t.after(()=>{try{current.close();}catch{}assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('history-state-test-'));fs.rmSync(root,{recursive:true,force:true});});
 return {root,store,reopen(){current.close();current=new BackfillStore(root);return current;}};
}
const result=claim=>({protocol_version:'1.0',job_id:claim.job.job_id,status:'complete',summary:'TEST actual new revision',categories:[],tags:[],entities:[],sources:[{id:'original',kind:'original',uri:claim.job.item.url,quote:'支持网页访问。',retrieved_at:'2026-01-01T00:00:00Z'}],unknowns:[],agent:{name:'test-fixture'},answer:{intent:'tool',status:'usable',fields:[{key:'access',label:'使用方式',value:'网页访问',status:'source_claim',source_ids:['original'],required:true}],blocking_gaps:[],nonblocking_gaps:[]}});

test('history snapshot is durable/idempotent, restores failed budgets, inherits real cooldowns and preserves old answers/archive/notes',t=>{
 const f=fixture(t),{store}=f;store.bridge.seed();
 const oldGood=store.bridge.claim({worker:'legacy',item_id:'bilibili:test:history0'}).claims[0];store.bridge.submit({lease_token:oldGood.lease_token,result:result(oldGood)});
 const oldFailed=store.bridge.claim({worker:'legacy',item_id:'bilibili:test:history1'}).claims[0];store.db.prepare('UPDATE bridge_jobs SET attempts=3 WHERE id=?').run(oldFailed.job.job_id);store.bridge.fail({job_id:oldFailed.job.job_id,lease_token:oldFailed.lease_token,error:'legacy validation exhausted'});
 const oldDeferred=store.bridge.claim({worker:'legacy',item_id:'bilibili:test:history2'}).claims[0],retry=new Date(Date.now()+60000).toISOString();store.bridge.defer({job_id:oldDeferred.job.job_id,lease_token:oldDeferred.lease_token,error:'real model quota cooldown',retry_at:retry});
 const personal=store.db.prepare('SELECT * FROM web_item_state').all(),started=store.start({run_id:'durable_cycle',concurrency:5});assert.equal(started.total,3);assert.equal(started.queued,2);assert.equal(started.deferred,1);assert.equal(started.retry_at,retry);assert.equal(started.completed,0);assert.equal(store.db.prepare('SELECT count(*) n FROM bridge_results').get().n,1);
 const jobs=store.db.prepare('SELECT * FROM bridge_jobs WHERE id IN (SELECT job_id FROM backfill_items)').all();assert.ok(jobs.every(j=>j.attempts===0));assert.equal(store.db.prepare('SELECT attempts,state FROM bridge_jobs WHERE id=?').get(oldFailed.job.job_id).attempts,3);assert.equal(store.db.prepare('SELECT state FROM bridge_jobs WHERE id=?').get(oldDeferred.job.job_id).state,'superseded');
 const count=store.db.prepare('SELECT count(*) n FROM bridge_jobs').get().n;store.start({run_id:'durable_cycle'});assert.equal(store.db.prepare('SELECT count(*) n FROM bridge_jobs').get().n,count);assert.deepEqual(store.db.prepare('SELECT * FROM web_item_state').all(),personal);
 const reopened=f.reopen();assert.equal(reopened.start({concurrency:5}).run_id,'durable_cycle');assert.equal(reopened.db.prepare('SELECT count(*) n FROM bridge_jobs').get().n,count);assert.equal(reopened.candidates({limit:1269}).length,2);assert.equal(reopened.candidates({limit:5,exclude:['bilibili:test:history0']}).length,1);
 const fresh=reopened.candidates({limit:5}).find(c=>c.item_key==='bilibili:test:history0'),claim=reopened.bridge.claim({worker:'new-cycle',job_id:fresh.job_id,item_id:fresh.item_key}).claims[0];assert.notEqual(claim.job.job_id,oldGood.job.job_id);reopened.bridge.submit({lease_token:claim.lease_token,result:result(claim)});assert.equal(reopened.reconcile().completed,1);assert.equal(reopened.db.prepare('SELECT count(*) n FROM bridge_results').get().n,2);assert.deepEqual(reopened.db.prepare('SELECT * FROM web_item_state').all(),personal);
});

test('old active lease must finish before a distinct generation revision is created',t=>{
 const {store}=fixture(t,1);store.bridge.seed();const old=store.bridge.claim({worker:'already-running'}).claims[0];const first=store.start({run_id:'wait_for_old'});assert.equal(first.pending,1);assert.equal(first.global_active,1);assert.deepEqual(first.global_active_job_ids,[old.job.job_id]);assert.equal(first.active,0);assert.equal(store.candidates().length,0);assert.equal(store.db.prepare('SELECT count(*) n FROM bridge_jobs').get().n,1);
 store.bridge.submit({lease_token:old.lease_token,result:result(old)});const current=store.reconcile();assert.equal(current.pending,0);assert.equal(current.queued,1);assert.equal(current.completed,0);assert.deepEqual(current.global_active_job_ids,[]);assert.equal(store.db.prepare('SELECT count(*) n FROM bridge_results').get().n,1);const next=store.candidates()[0];assert.notEqual(next.job_id,old.job.job_id);
 const fresh=store.bridge.claim({worker:'new-generation',job_id:next.job_id}).claims[0];assert.deepEqual(store.status().global_active_job_ids,[fresh.job.job_id]);assert.equal(store.status().active,1);
});

test('unavailable sources are reported without inventing analysis and completed generations do not restart by default',t=>{
 const {store}=fixture(t,1);store.db.prepare('UPDATE items SET raw_json=?').run(JSON.stringify({unavailable:true}));const first=store.start({run_id:'blocked_cycle'});assert.equal(first.total,1);assert.equal(first.blocked_source,1);assert.equal(first.state,'complete_with_gaps');assert.equal(first.pending,0);assert.equal(store.db.prepare('SELECT count(*) n FROM bridge_jobs').get().n,0);assert.equal(store.start().run_id,'blocked_cycle');assert.equal(store.db.prepare('SELECT count(*) n FROM backfill_runs').get().n,1);
});

test('blocked source supersedes old queued work without erasing its error or attempts',t=>{
 const {store}=fixture(t,1);store.bridge.seed();const previous=store.db.prepare('SELECT id FROM bridge_jobs').get().id;
 store.db.prepare("UPDATE bridge_jobs SET attempts=2,last_error='retained old diagnostic' WHERE id=?").run(previous);
 store.db.prepare('UPDATE items SET raw_json=?').run(JSON.stringify({unavailable:true}));
 const status=store.start({run_id:'blocked_old_queue'});assert.equal(status.blocked_source,1);assert.equal(store.candidates().length,0);assert.equal(store.bridge.claim({worker:'ordinary-pipeline'}).claims.length,0);
 const retained=store.db.prepare('SELECT state,attempts,last_error FROM bridge_jobs WHERE id=?').get(previous);assert.equal(retained.state,'superseded');assert.equal(retained.attempts,2);assert.equal(retained.last_error,'retained old diagnostic');assert.equal(store.db.prepare("SELECT count(*) n FROM bridge_jobs WHERE state='queued'").get().n,0);
});

test('new content retries stop after three failures while infrastructure deferral preserves the cycle',t=>{
 const {store}=fixture(t,1);store.start({run_id:'retry_cycle'});assert.throws(()=>store.start({run_id:'second_unfinished'}),/unfinished/);let candidate=store.candidates()[0],claim=store.bridge.claim({worker:'infra',job_id:candidate.job_id}).claims[0],retry=new Date(Date.now()+30000).toISOString();store.bridge.defer({job_id:claim.job.job_id,lease_token:claim.lease_token,error:'quota exhausted',retry_at:retry});let state=store.reconcile();assert.equal(state.deferred,1);assert.equal(state.state,'waiting');assert.equal(store.candidates().length,0);assert.equal(store.db.prepare('SELECT attempts FROM bridge_jobs WHERE id=?').get(candidate.job_id).attempts,0);
 store.db.prepare('UPDATE bridge_jobs SET retry_after=0 WHERE id=?').run(candidate.job_id);
 for(let i=0;i<3;i++){claim=store.bridge.claim({worker:'content',job_id:candidate.job_id}).claims[0];store.bridge.fail({job_id:claim.job.job_id,lease_token:claim.lease_token,error:'real content validation failure'});store.reconcile();}
 state=store.status();assert.equal(state.failed,1);assert.equal(state.state,'complete_with_gaps');assert.equal(store.candidates().length,0);assert.equal(store.db.prepare('SELECT count(*) n FROM bridge_jobs').get().n,1);
});
