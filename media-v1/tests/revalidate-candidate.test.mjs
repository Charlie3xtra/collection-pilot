import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Bridge} from '../../bridge-v1/bridge.mjs';
import {loadSuccessfulCandidate,resolveRunDirectory,revalidateCandidate} from '../revalidate-candidate.mjs';

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'forms-revalidate-test-'));
  const directory=path.join(root,'agent-runs','native-run');fs.mkdirSync(directory,{recursive:true});
  const bridge=new Bridge(root),id='bilibili:test:revalidate',now=new Date().toISOString();
  bridge.db.prepare('INSERT INTO items(key,platform,title,url,author,first_seen,last_seen,raw_json,source_folders_json) VALUES(?,?,?,?,?,?,?,?,?)').run(id,'bilibili','TEST 可用信息','https://www.bilibili.com/video/BVTEST','TEST',now,now,'{}','[]');
  bridge.seed();const job=bridge.preview().jobs[0];
  const result={protocol_version:'1.0',job_id:job.job_id,status:'needs_review',summary:'TEST',categories:['工具'],tags:[],entities:[],sources:[{id:'original',kind:'original',uri:job.item.url,quote:'TEST 可用信息',retrieved_at:now}],unknowns:['TEST 次要信息待补'],agent:{name:'TEST native agent',model:'TEST Google fixture'},answer:{intent:'tool',status:'partial_usable',fields:[{key:'purpose',label:'用途',value:'TEST 可用信息',status:'source_claim',source_ids:['original'],required:true}],blocking_gaps:['TEST 入口待补'],nonblocking_gaps:[]}};
  fs.writeFileSync(path.join(directory,'job.json'),JSON.stringify(job));
  fs.writeFileSync(path.join(directory,'agent-response-1.json'),JSON.stringify({status:'SUCCESS',structured_output:result}));
  fs.writeFileSync(path.join(directory,'agent-response-2.json'),JSON.stringify({status:'ERROR',error:'Malformed function call',structured_output:{...result,summary:'ERROR draft must never be accepted'}}));
  t.after(()=>{bridge.close();assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('forms-revalidate-test-'));fs.rmSync(root,{recursive:true,force:true});});
  return {root,directory,bridge,id,job,result};
}

test('revalidation selects an actual native SUCCESS, rejects ERROR drafts and confines run paths',t=>{
  const f=fixture(t),selected=loadSuccessfulCandidate(f.directory,f.job);
  assert.equal(selected.name,'agent-response-1.json');assert.equal(selected.candidate.summary,'TEST');
  assert.equal(selected.skipped[0].reason,'not_native_SUCCESS');
  assert.equal(resolveRunDirectory(f.root,'agent-runs/native-run').directory,fs.realpathSync(f.directory));
  assert.equal(resolveRunDirectory(f.root,'native-run').directory,fs.realpathSync(f.directory));
  assert.throws(()=>resolveRunDirectory(f.root,'../..'),e=>e.code==='RUN_OUTSIDE_ROOT');
  fs.unlinkSync(path.join(f.directory,'agent-response-1.json'));
  assert.throws(()=>loadSuccessfulCandidate(f.directory,f.job),e=>e.code==='NO_NATIVE_SUCCESS');
  assert.equal(f.bridge.results().total,0);
});

test('explicit response selection reads only that native SUCCESS and records exact unmodified provenance',async t=>{
  const f=fixture(t),one=path.join(f.directory,'agent-response-1.json'),two=path.join(f.directory,'agent-response-2.json');
  fs.writeFileSync(two,JSON.stringify({status:'SUCCESS',structured_output:{...f.result,summary:'TEST newer SUCCESS must not replace explicit selection'}}));
  const originals=[fs.readFileSync(one,'utf8'),fs.readFileSync(two,'utf8')];
  assert.equal(loadSuccessfulCandidate(f.directory,f.job).name,'agent-response-2.json');
  const selected=loadSuccessfulCandidate(f.directory,f.job,{response:'agent-response-1.json'});assert.equal(selected.name,'agent-response-1.json');assert.equal(selected.candidate.summary,'TEST');assert.deepEqual(selected.skipped,[]);
  const result=await revalidateCandidate({root:f.root,run:'native-run',response:'agent-response-1.json',auditor:async()=>({issues:[],records:[]})});
  assert.equal(result.response_selection,'explicit');assert.equal(result.requested_response,'agent-response-1.json');assert.equal(result.original_response,'agent-response-1.json');assert.equal(result.original_response_sha256,createHash('sha256').update(originals[0]).digest('hex'));assert.equal(f.bridge.results().results[0].result.summary,'TEST');
  assert.deepEqual([fs.readFileSync(one,'utf8'),fs.readFileSync(two,'utf8')],originals);
});

test('explicit selection refuses path escape, ERROR drafts and mismatched jobs without falling back',t=>{
  const f=fixture(t);
  for(const response of ['../agent-response-1.json','..\\agent-response-1.json','/tmp/agent-response-1.json','agent-response-0.json','agent-response-1.json.bak'])assert.throws(()=>loadSuccessfulCandidate(f.directory,f.job,{response}),e=>e.code==='RESPONSE_INVALID');
  assert.throws(()=>loadSuccessfulCandidate(f.directory,f.job,{response:'agent-response-2.json'}),e=>e.code==='SELECTED_RESPONSE_NOT_SUCCESS');
  fs.writeFileSync(path.join(f.directory,'agent-response-3.json'),JSON.stringify({status:'SUCCESS',structured_output:{...f.result,job_id:'job_'+('f'.repeat(24))}}));
  assert.throws(()=>loadSuccessfulCandidate(f.directory,f.job,{response:'agent-response-3.json'}),e=>e.code==='SELECTED_RESPONSE_INVALID');
  assert.equal(f.bridge.results().total,0);
});

test('revalidation honors ownership and cooldown, preserves native fields, and releases failed leases',async t=>{
  const f=fixture(t);let audits=0;
  const owner=f.bridge.claim({worker:'TEST active owner',item_id:f.id}).claims[0];
  await assert.rejects(revalidateCandidate({root:f.root,run:'native-run',auditor:async()=>{audits++;}}),e=>e.code==='ACTIVE_LEASE');
  assert.equal(audits,0);assert.equal(f.bridge.db.prepare('SELECT worker FROM bridge_jobs WHERE id=?').get(owner.job.job_id).worker,'TEST active owner');
  f.bridge.fail({job_id:owner.job.job_id,lease_token:owner.lease_token,error:'TEST release'});
  f.bridge.db.prepare('UPDATE bridge_jobs SET retry_after=? WHERE id=?').run(Date.now()+60000,owner.job.job_id);
  await assert.rejects(revalidateCandidate({root:f.root,run:'native-run'}),e=>e.code==='RETRY_AFTER');
  f.bridge.db.prepare('UPDATE bridge_jobs SET retry_after=0 WHERE id=?').run(owner.job.job_id);
  await assert.rejects(revalidateCandidate({root:f.root,run:'native-run',auditor:async()=>({issues:['TEST source audit rejected'],records:[]})}),e=>e.code==='SOURCE_AUDIT_REJECTED');
  assert.equal(f.bridge.db.prepare("SELECT count(*) AS n FROM bridge_jobs WHERE state='leased'").get().n,0);
  const responseBefore=fs.readFileSync(path.join(f.directory,'agent-response-1.json'),'utf8');
  const accepted=await revalidateCandidate({root:f.root,run:'native-run',auditor:async(job,result)=>{audits++;result.answer.fields[0].value='TEST auditor mutation must remain isolated';result.sources[0].quote='TEST mutation';return {issues:[],records:[]};}});
  assert.equal(accepted.accepted,true);assert.equal(accepted.revalidated_without_new_model,true);assert.equal(accepted.original_response,'agent-response-1.json');
  assert.equal(fs.readFileSync(path.join(f.directory,'agent-response-1.json'),'utf8'),responseBefore);
  const stored=f.bridge.results().results[0].result;
  assert.equal(stored.answer.fields[0].value,f.result.answer.fields[0].value);assert.equal(stored.sources[0].quote,f.result.sources[0].quote);
  assert.equal(fs.existsSync(path.join(f.root,'analysis-attempts.jsonl')),false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.directory,'accepted.json'))).original_model,'TEST Google fixture');
  await assert.rejects(revalidateCandidate({root:f.root,run:'native-run'}),e=>e.code==='RUN_ALREADY_ACCEPTED');
});
