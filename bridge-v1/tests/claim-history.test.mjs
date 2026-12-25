import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {Bridge,directory} from '../bridge.mjs';

function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'history-claim-test-')),bridge=new Bridge(root);
 const insert=bridge.db.prepare('INSERT INTO items(key,platform,title,url,author,first_seen,last_seen,raw_json,source_folders_json) VALUES(?,?,?,?,?,?,?,?,?)');
 for(let n=0;n<2;n++)insert.run('bilibili:test:claim'+n,'bilibili','TEST claim '+n,'https://example.org/claim/'+n,'fixture','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','{}','[]');
 bridge.seed();
 const original=bridge.db.prepare('SELECT * FROM bridge_jobs WHERE item_key=?').get('bilibili:test:claim0'),ids=[original.id];
 for(let n=1;n<5;n++){
  const id='job_'+String(n).padStart(24,'0'),job=JSON.parse(original.input_json);job.job_id=id;
  bridge.db.prepare('INSERT INTO bridge_jobs(id,item_key,input_json,created_at,updated_at) VALUES(?,?,?,?,?)').run(id,original.item_key,JSON.stringify(job),original.created_at,original.updated_at);ids.push(id);
 }
 t.after(()=>{try{bridge.close();}catch{}assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('history-claim-test-'));fs.rmSync(root,{recursive:true,force:true});});
 return {root,bridge,ids};
}

test('precise revision claims cannot bypass an active sibling revision or fall back to another item',t=>{
 const {bridge,ids}=fixture(t),first=bridge.claim({worker:'first',job_id:ids[0]}).claims[0];
 assert.equal(first.job.job_id,ids[0]);
 assert.equal(bridge.claim({worker:'same-item',job_id:ids[1]}).claims.length,0);
 assert.equal(bridge.claim({worker:'mismatched',job_id:ids[1],item_id:'bilibili:test:claim1'}).claims.length,0);
 assert.equal(bridge.claim({worker:'missing',job_id:'job_ffffffffffffffffffffffff'}).claims.length,0);
 assert.throws(()=>bridge.claim({worker:'invalid',job_id:'not-a-job'}),{code:'JOB_INVALID'});
 const other=bridge.claim({worker:'other-item'}).claims[0];assert.equal(other.job.item.id,'bilibili:test:claim1');
 assert.equal(bridge.claim({worker:'all-busy',limit:20}).claims.length,0);
 bridge.fail({job_id:first.job.job_id,lease_token:first.lease_token,error:'TEST retry'});
 assert.equal(bridge.claim({worker:'next-revision',job_id:ids[1]}).claims[0].job.job_id,ids[1]);
});

test('one bulk claim leases at most one revision per item within its transaction',t=>{
 const {bridge}=fixture(t),claims=bridge.claim({worker:'bulk',limit:20}).claims;
 assert.equal(claims.length,2);assert.equal(new Set(claims.map(c=>c.job.item.id)).size,2);
 assert.equal(bridge.db.prepare("SELECT count(*) n FROM bridge_jobs WHERE state='leased'").get().n,2);
});

test('five independent processes targeting sibling revisions produce only one live lease',async t=>{
 const {root,bridge,ids}=fixture(t),moduleUrl=pathToFileURL(path.join(directory,'bridge.mjs')).href;
 const children=ids.map((id,n)=>new Promise((resolve,reject)=>{
  const code=`import {Bridge} from ${JSON.stringify(moduleUrl)};const b=new Bridge(${JSON.stringify(root)});try{console.log(JSON.stringify(b.claim({worker:'parallel-${n}',job_id:${JSON.stringify(id)},lease_seconds:60})));}finally{b.close();}`;
  const child=spawn(process.execPath,['--input-type=module','-e',code],{stdio:['ignore','pipe','pipe']});let output='',error='';
  child.stdout.on('data',x=>output+=x);child.stderr.on('data',x=>error+=x);child.on('error',reject);child.on('exit',code=>code===0?resolve(JSON.parse(output)):reject(Error(error)));
 }));
 const outcomes=await Promise.all(children);assert.equal(outcomes.reduce((n,outcome)=>n+outcome.claims.length,0),1);
 assert.equal(bridge.db.prepare("SELECT count(*) n FROM bridge_jobs WHERE item_key=? AND state='leased'").get('bilibili:test:claim0').n,1);
});
