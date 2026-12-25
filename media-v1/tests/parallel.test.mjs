import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {Bridge,directory} from '../../bridge-v1/bridge.mjs';
import {runPool} from '../pool.mjs';
import {quotaPlan,blockModel} from '../agy-quota.mjs';

function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'forms-parallel-test-'));t.after(()=>{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('forms-parallel-test-'));fs.rmSync(root,{recursive:true,force:true});});return root;}
const exec=(argv,options={})=>new Promise((resolve,reject)=>{const p=spawn(process.execPath,argv,{...options,stdio:['ignore','pipe','pipe']});let out='',err='';p.stdout.on('data',x=>out+=x);p.stderr.on('data',x=>err+=x);p.on('error',reject);p.on('exit',code=>code===0?resolve(out):reject(new Error(out+err)));});

test('pool bounds concurrency, starts five independent tasks and stops new dispatch after failure',async()=>{
 let active=0,peak=0;const seen=[];
 const outcomes=await runPool([0,1,2,3,4,5,6],5,async n=>{seen.push(n);peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,25));active--;return n;});
 assert.equal(peak,5);assert.deepEqual(outcomes,[0,1,2,3,4,5,6]);assert.equal(new Set(seen).size,7);
 let stopped=false;assert.deepEqual(await runPool([0,1,2],1,async n=>{stopped=true;return n;},{stop:()=>stopped}),[0]);
 await assert.rejects(runPool([],6,async()=>{}),/1..5/);
});

test('quota updates survive five processes writing the same state file',async t=>{
 const root=fixture(t),file=path.join(root,'state.json');
 const helper=pathToFileURL(fileURLToPath(new URL('../state-file.mjs',import.meta.url))).href;
 await Promise.all(Array.from({length:5},(_,worker)=>exec(['--input-type=module','-e',`import {updateJson} from ${JSON.stringify(helper)};for(let i=0;i<15;i++)updateJson(${JSON.stringify(file)},s=>({...s,[${JSON.stringify(worker)}]:(s[${JSON.stringify(worker)}]||0)+1}));`])));
 assert.deepEqual(JSON.parse(fs.readFileSync(file)),{'0':15,'1':15,'2':15,'3':15,'4':15});
});

test('parallel quota probes run discovery once and preserve simultaneous model blocks',async t=>{
 const root=fixture(t),window={remaining_percent:99,reset_at:new Date(Date.now()+3600000).toISOString()};let calls=0;
 const execute=async()=>{calls++;await new Promise(r=>setTimeout(r,30));blockModel(root,'gemini-3.8-flash-low',{kind:'capacity'});return JSON.stringify({structured_output:{unused:true},response:['Gemini Models Weekly Limit Remaining 99%','Gemini Models Five Hour Limit Remaining 99%','Claude and GPT models Weekly Limit Remaining 99%','Claude and GPT models Five Hour Limit Remaining 99%'].join('\n')});};
 const plans=await Promise.all(Array.from({length:5},()=>quotaPlan(root,{execute})));
 assert.equal(calls,1);assert.ok(plans.every(p=>p.ready));assert.ok(JSON.parse(fs.readFileSync(path.join(root,'agent-quota.json'))).blocks['model:gemini-3.8-flash-low']);
});

for(const cap of [24,3,null])test('pipeline uses independent leases with five-way dispatch and daily cap '+cap,{skip:process.platform==='win32'},async t=>{
 const root=fixture(t),bridge=new Bridge(root);
 const insert=bridge.db.prepare('INSERT INTO items(key,platform,title,url,author,first_seen,last_seen,raw_json,source_folders_json) VALUES(?,?,?,?,?,?,?,?,?)');
 for(let i=0;i<5;i++)insert.run('bilibili:test:parallel'+i,'bilibili','TEST parallel '+i,'https://example.com/test','TEST','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','{}','[]');bridge.close();
 fs.symlinkSync(directory,path.join(root,'bridge-v1'),'dir');fs.symlinkSync(path.resolve(directory,'../media-v1'),path.join(root,'media-v1'),'dir');
 const agent=path.join(root,'test-agent.mjs');fs.writeFileSync(agent,`import fs from 'node:fs';const job=JSON.parse(fs.readFileSync(process.argv[2]));if(!job.item.id.startsWith('bilibili:test:'))throw Error('Only test data');fs.appendFileSync(${JSON.stringify(path.join(root,'started.jsonl'))},JSON.stringify({item:job.item.id,at:Date.now()})+'\\n');await new Promise(r=>setTimeout(r,1800));fs.writeFileSync(process.argv[3],JSON.stringify({protocol_version:'1.0',job_id:job.job_id,status:'insufficient_evidence',summary:'TEST synthetic result',categories:[],tags:[],entities:[],sources:[],unknowns:['TEST'],agent:{name:'TEST'}}));`);
 fs.writeFileSync(path.join(root,'analysis-worker.json'),JSON.stringify({worker_name:'test',timeout_seconds:60,argv:[process.execPath,agent,'{job_file}','{result_file}']}));
 fs.writeFileSync(path.join(root,'pipeline-config.json'),JSON.stringify({enabled:true,batch_size:5,concurrency:5,daily_limit:cap}));
 const priorAttempts=cap===null?30:1,expected=cap===3?2:5;
 fs.writeFileSync(path.join(root,'analysis-attempts.jsonl'),Array.from({length:priorAttempts},(_,i)=>JSON.stringify({at:new Date().toISOString(),item_id:'test-previous-'+i})).join('\n')+'\n');
 await exec([path.join(root,'media-v1/pipeline.mjs'),'--root',root,'--mode','analyze']);
 const check=new Bridge(root);try{assert.equal(check.results().total,expected);assert.equal(check.db.prepare("SELECT count(*) n FROM bridge_jobs WHERE state='leased'").get().n,0);}finally{check.close();}
 const started=fs.readFileSync(path.join(root,'started.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.equal(new Set(started.map(x=>x.item)).size,started.length);assert.ok(Math.max(...started.map(x=>x.at))-Math.min(...started.map(x=>x.at))<1800);
 const report=JSON.parse(fs.readFileSync(path.join(root,'pipeline-analyze-last.json')));assert.equal(report.state,'success');assert.equal(report.outcomes.length,expected);assert.equal(report.validation_only,false);assert.equal(report.daily_limit,cap);assert.equal(report.daily_used,priorAttempts);
});
