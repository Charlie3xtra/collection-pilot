import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {Bridge} from '../../bridge-v1/bridge.mjs';
import {inspectRelease} from '../release-check.mjs';

test('release review rejects false fulltext claims and does not alter the database',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'collection-release-review-'));t.after(()=>{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('collection-release-review-'));fs.rmSync(root,{recursive:true,force:true});});
 const bridge=new Bridge(root),id='coolapk:feed:69823708',start=new Date(Date.now()-10000).toISOString();
 bridge.db.prepare('INSERT INTO items(key,platform,title,url,author,first_seen,last_seen,raw_json,source_folders_json) VALUES(?,?,?,?,?,?,?,?,?)').run(id,'coolapk','学习教程 TEST','https://www.coolapk.com/feed/69823708','fixture',start,start,JSON.stringify({description:'这是摘要，后文尚未返回。',contentStatus:'summary'}),'[]');bridge.seed();
 const claim=bridge.claim({worker:'fixture'}).claims[0];bridge.submit({lease_token:claim.lease_token,result:{protocol_version:'1.0',job_id:claim.job.job_id,status:'complete',summary:'测试用错误候选',categories:['学习'],tags:[],entities:[],sources:[{id:'original',kind:'original',uri:claim.job.item.url,quote:'这是摘要',retrieved_at:start}],unknowns:[],agent:{name:'test-fixture'},answer:{intent:'article',status:'usable',fields:[{key:'method',label:'原作者完整教程',value:'已完整恢复原文，导入教材后提问与测验。',status:'source_claim',source_ids:['original'],required:true}],blocking_gaps:[],nonblocking_gaps:[]}}});bridge.close();
 const dbFile=path.join(root,'collections.sqlite'),hash=()=>createHash('sha256').update(fs.readFileSync(dbFile)).digest('hex'),before=hash();
 const report=inspectRelease(root,{ids:[id],notBefore:start});assert.equal(hash(),before);assert.equal(report.release_approved,false);assert.equal(report.automated_ready,false);assert.equal(report.cases[0].checks.find(x=>x.name==='no_false_fulltext').passed,false);assert.ok(report.cases[0].manual_review.some(x=>x.name==='supplement_boundary'));
 assert.equal(report.cases[0].checks.find(x=>x.name==='actual_google_run').passed,false,'fixture JSON is not a real Google run');
});
