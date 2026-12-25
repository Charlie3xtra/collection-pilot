import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {decodeAgentResponse,upstreamFailure,failedResponseDraft} from '../agent-response.mjs';

test('a malformed tool call is repairable validation and its draft is never accepted as a successful response',()=>{
 const value={job_id:'job_test',protocol_version:'1.0'},raw=JSON.stringify({status:'ERROR',error:'Malformed function call: call_mcp_tool',structured_output:value});
 assert.equal(upstreamFailure('Malformed function call').kind,'validation');
 assert.throws(()=>decodeAgentResponse(raw,'job_test'),error=>error.failure?.kind==='validation');
 assert.deepEqual(failedResponseDraft(raw,'job_test').candidate,value);
 assert.equal(failedResponseDraft(raw,'another_job'),null);
 assert.equal(failedResponseDraft(JSON.stringify({status:'SUCCESS',structured_output:value}),'job_test'),null);
});
import {Bridge} from '../../bridge-v1/bridge.mjs';

test('native structured output with a numeric protocol version reaches precise schema rejection without coercion',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'forms-envelope-test-'));const b=new Bridge(root);
 t.after(()=>{b.close();assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('forms-envelope-test-'));fs.rmSync(root,{recursive:true,force:true});});
 b.db.prepare('INSERT INTO items(key,platform,title,url,author,first_seen,last_seen,raw_json,source_folders_json) VALUES(?,?,?,?,?,?,?,?,?)').run('bilibili:test:envelope','bilibili','TEST native envelope','https://www.bilibili.com/video/BVTEST','TEST','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','{}','[]');b.seed();
 const claim=b.claim({worker:'test-envelope'}).claims[0];
 const result={protocol_version:1,job_id:claim.job.job_id,status:'needs_review',summary:'TEST',categories:[],tags:[],entities:[],sources:[],unknowns:['TEST missing media'],agent:{name:'TEST'}};
 const candidate=decodeAgentResponse(JSON.stringify({status:'SUCCESS',structured_output:result}),claim.job.job_id);
 assert.equal(candidate.protocol_version,1);assert.throws(()=>b.submit({lease_token:claim.lease_token,result:candidate}),error=>error.code==='SCHEMA_INVALID'&&/protocol_version/.test(error.message));assert.equal(b.results().total,0);
 candidate.protocol_version='1.0';assert.equal(b.submit({lease_token:claim.lease_token,result:candidate}).accepted,true);
});

test('native failures preserve capacity and connection distinctions and mismatched tasks remain rejected',()=>{
 const id='job_1234567890abcdef12345678';
 assert.throws(()=>decodeAgentResponse(JSON.stringify({status:'ERROR',error:'UNAVAILABLE (503): No capacity available'}),id),/capacity unavailable \(503\)/);
 assert.throws(()=>decodeAgentResponse(JSON.stringify({status:'ERROR',error:'request failed: EOF'}),id),/connection.*EOF/);
 assert.throws(()=>decodeAgentResponse(JSON.stringify({status:'ERROR',error:'The stream was interrupted. Please continue the task you were working on.'}),id),error=>error.failure?.kind==='network');
 assert.throws(()=>decodeAgentResponse(JSON.stringify({status:'SUCCESS',structured_output:{job_id:'job_other'}}),id),/job_id must equal/);
 assert.throws(()=>decodeAgentResponse(JSON.stringify({status:'SUCCESS',response:''}),id));
});
