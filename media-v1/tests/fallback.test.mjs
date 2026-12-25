import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {Bridge,directory} from '../../bridge-v1/bridge.mjs';

for(const scenario of ['capacity','quota'])test('native '+scenario+' fallback respects pool boundaries and uses the same lease',{skip:process.platform==='win32'},t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'forms-fallback-test-')),bridge=new Bridge(root);
 t.after(()=>{bridge.close();assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('forms-fallback-test-'));fs.rmSync(root,{recursive:true,force:true});});
 bridge.db.prepare('INSERT INTO items(key,platform,title,url,author,first_seen,last_seen,raw_json,source_folders_json) VALUES(?,?,?,?,?,?,?,?,?)').run('bilibili:test:fallback','bilibili','TEST fallback','https://example.com/test','TEST','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','{}','[]');bridge.seed();
 fs.mkdirSync(path.join(root,'agent-compatibility/antigravity-1.4.2/workspace'),{recursive:true});
 // Explicit synthetic policy keeps cross-pool protocol coverage; production defaults are Google-only.
 fs.writeFileSync(path.join(root,'agent-models.json'),JSON.stringify({models:['gemini-3.8-flash-low','gemini-3.8-flash-medium','claude-sonnet-4-6']}));
 const window={remaining_percent:99,reset_at:new Date(Date.now()+3600000).toISOString()};
 fs.writeFileSync(path.join(root,'agent-quota.json'),JSON.stringify({checked_at:new Date().toISOString(),pools:{gemini:{weekly:window,five_hour:window},claude_gpt:{weekly:window,five_hour:window}}}));
 const fake=path.join(root,'fake-agy.mjs'),counter=path.join(root,'models.txt');
 fs.writeFileSync(fake,`#!/usr/bin/env node
import fs from 'node:fs';
const args=process.argv.slice(2),model=args[args.indexOf('--model')+1];fs.appendFileSync(${JSON.stringify(counter)},model+'\\n');
if(model==='gemini-3.8-flash-low'){if(${JSON.stringify(scenario)}==='capacity'){fs.writeFileSync(args[args.indexOf('--log-file')+1],'503 No capacity available for model '+model);setInterval(()=>{},1000);}else console.log(JSON.stringify({status:'ERROR',error:'429 RESOURCE_EXHAUSTED quota reached. Resets in 1h0m0s'}));}
else{const prompt=args[args.indexOf('-p')+1];const ids=[...prompt.matchAll(/"job_id":"(job_[a-f0-9]+)"/g)];const job_id=ids.at(-1)[1];console.log(JSON.stringify({structured_output:{protocol_version:'1.0',job_id,status:'insufficient_evidence',summary:'TEST synthetic result',categories:[],tags:[],entities:[],sources:[],unknowns:['TEST no media'],agent:{name:'TEST fallback'}}}));}
`,{mode:0o700});
 const config=path.join(root,'worker.json');fs.writeFileSync(config,JSON.stringify({timeout_seconds:60,argv:[process.execPath,path.resolve(directory,'../media-v1/agy-file.mjs'),'--root',root,'--job','{job_file}','--result','{result_file}','--schema','{result_schema}','--protocol','{protocol_file}']}));
 const result=spawnSync(process.execPath,[path.join(directory,'worker.mjs'),'--root',root,'--config',config],{encoding:'utf8',timeout:20000,env:{...process.env,COLLECTION_AGY_BIN:fake}});
 assert.equal(result.status,0,result.stdout+result.stderr);assert.equal(bridge.results().total,1);assert.equal(bridge.db.prepare('SELECT attempts FROM bridge_jobs').get().attempts,1);
 const models=fs.readFileSync(counter,'utf8').trim().split('\n');assert.deepEqual(models,['gemini-3.8-flash-low',scenario==='capacity'?'gemini-3.8-flash-medium':'claude-sonnet-4-6']);
});
