import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
import {recoverDraft} from '../drafts.mjs';
test('only a failed candidate for the same item and material can be resumed as an untrusted draft',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'collection-draft-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const prior=path.join(root,'agent-runs/previous'),next=path.join(root,'agent-runs/next');fs.mkdirSync(prior,{recursive:true});fs.mkdirSync(next);
 const job={job_id:'new-job',item:{id:'bilibili:test:a'},investigation:{material_version:'v2'}};
 fs.writeFileSync(path.join(prior,'job.json'),JSON.stringify(job));fs.writeFileSync(path.join(prior,'result.json'),JSON.stringify({job_id:'old-job',answer:{fields:[]}}));fs.writeFileSync(path.join(prior,'validation-feedback.json'),JSON.stringify({error:'quote mismatch'}));
 assert.equal(recoverDraft(root,{...job,item:{id:'bilibili:test:b'}},next),null);assert.equal(recoverDraft(root,{...job,investigation:{material_version:'v3'}},next),null);
 assert.equal(recoverDraft(root,job,next).resumed,true);assert.equal(JSON.parse(fs.readFileSync(path.join(next,'result.json'))).job_id,'new-job');assert.match(JSON.parse(fs.readFileSync(path.join(next,'validation-feedback.json'))).note,/失败草稿/);
});
