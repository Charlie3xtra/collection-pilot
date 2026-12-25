import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runHistory,assertGoogleOnly,resourceGate,occupiedSlots} from '../backfill.mjs';
import {materialDirectory} from '../materials.mjs';
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'forms-backfill-runner-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 fs.writeFileSync(path.join(root,'agent-models.json'),JSON.stringify({models:['gemini-test']}));
 const config={prepare_media:true,argv:['node','agy-file.mjs','--model','gemini-test'],preflight_argv:['node','agy-status.mjs','--model','gemini-test']};
 fs.writeFileSync(path.join(root,'analysis-worker.json'),JSON.stringify(config));return {root,config};
}
function fakeStore(n){
 const members=Array.from({length:n},(_,i)=>({item_key:'test:'+i,job_id:'job_'+i,state:'queued'}));
 return {runId:'test-run',members,reconcile(){return this.status();},candidates({exclude}){return members.filter(m=>m.state==='queued'&&!exclude.includes(m.item_key));},status(){const completed=members.filter(m=>m.state==='completed').length,active=members.filter(m=>m.state==='active').length;return {run_id:this.runId,total:n,completed,active,global_active:active,global_active_job_ids:members.filter(m=>m.state==='active').map(m=>m.job_id),queued:n-completed-active,pending:0,failed:0,blocked_source:0,deferred:0,state:completed===n?'complete':'running'};}};
}
test('history runner starts five real slots and refills a freed slot before slower peers finish',async t=>{
 const {root}=fixture(t),store=fakeStore(7);for(const m of store.members){const dir=materialDirectory(root,m.item_key);fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify({version:1,item_id:m.item_key,state:'ready',frames:[]}));}
 let active=0,peak=0;const events=[];
 const output=await runHistory(root,{poll_ms:1},{store,resources:()=>({available_mb:3000,free_mb:9000}),quotaPlan:async()=>({ready:true}),run:async argv=>{
  const id=argv[argv.indexOf('--job')+1],member=store.members.find(m=>m.job_id===id);assert.equal(argv[argv.indexOf('--item')+1],member.item_key);member.state='active';peak=Math.max(peak,++active);events.push('start:'+id);
  await delay(id==='job_0'?12:60);events.push('end:'+id);active--;member.state='completed';return JSON.stringify({outcomes:[{accepted:true}]});
 }});
 assert.equal(peak,5);assert.equal(output.completed,7);assert.ok(events.indexOf('start:job_5')<events.indexOf('end:job_1'));assert.equal(output.peak_dispatch,5);
});
test('serial media producer releases each item immediately rather than waiting for a full batch',async t=>{
 const {root}=fixture(t),store=fakeStore(3),events=[];let preparing=0,peak=0;
 const output=await runHistory(root,{poll_ms:1},{store,resources:()=>({available_mb:3000,free_mb:9000}),quotaPlan:async()=>({ready:true}),prepare:async(_,id)=>{peak=Math.max(peak,++preparing);events.push('prep:'+id);await delay(15);preparing--;return {state:'ready'};},run:async argv=>{const id=argv[argv.indexOf('--job')+1];events.push('run:'+id);const m=store.members.find(m=>m.job_id===id);m.state='active';await delay(30);m.state='completed';return JSON.stringify({outcomes:[{accepted:true}]});}});
 assert.equal(output.completed,3);assert.equal(peak,1);assert.ok(events.indexOf('run:job_0')<events.indexOf('prep:test:2'));
});
test('only Google adapters are permitted and swap cannot satisfy the resource floor',t=>{
 const {root,config}=fixture(t);assert.deepEqual(assertGoogleOnly(root,config),['gemini-test']);fs.writeFileSync(path.join(root,'agent-models.json'),JSON.stringify({models:['gemini-test','claude-test']}));assert.throws(()=>assertGoogleOnly(root,config),/Google-only/);
 assert.equal(resourceGate({available_mb:600,free_mb:9000,swap_free_mb:11000}),'memory');assert.equal(resourceGate({available_mb:1200,free_mb:9000},{heavy:true}),'memory');assert.equal(resourceGate({available_mb:2400,free_mb:2000}),'disk');assert.equal(resourceGate({available_mb:2400,free_mb:9000},{heavy:true}),null);
});
test('old generation leases after dispatcher restart still occupy the five-slot ceiling',()=>{
 const own=new Map([['item-new',{job_id:'new'}]]);
 assert.equal(occupiedSlots({active:3,global_active:3,global_active_job_ids:['old1','old2','old3']},own),4);
 assert.equal(occupiedSlots({active:4,global_active:4,global_active_job_ids:['old1','old2','old3','new']},own),4);
 assert.equal(occupiedSlots({global_active:3},own),4);
});
