import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {withFileLock,updateJson} from '../state-file.mjs';

function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'forms-state-lock-test-'));
 t.after(()=>{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('forms-state-lock-test-'));fs.rmSync(root,{recursive:true,force:true});});
 return path.join(root,'state.lock');
}
async function oldOwnerless(file,body,work){
 fs.writeFileSync(file,body);const now=Date.now;Date.now=()=>now()+60000;
 try{return await work();}finally{Date.now=now;}
}
test('old empty and corrupted lock files recover, while freshly empty files are protected',async t=>{
 const file=fixture(t);
 for(const body of ['', '{broken']){
  await oldOwnerless(file,body,()=>withFileLock(file,async()=>{const owner=JSON.parse(fs.readFileSync(file,'utf8'));assert.equal(owner.pid,process.pid);assert.ok(owner.nonce);},{timeout:500}));
  assert.equal(fs.existsSync(file),false);
 }
 fs.writeFileSync(file,'');await assert.rejects(withFileLock(file,async()=>assert.fail('must not acquire new incomplete lock'),{timeout:60}),/busy/);assert.equal(fs.existsSync(file),true);
});
test('a very old active owner and an active legacy PID lock cannot be stolen',async t=>{
 const file=fixture(t);
 await withFileLock(file,async()=>{
  const owner=fs.readFileSync(file,'utf8');const old=new Date(Date.now()-7*86400000);fs.utimesSync(file,old,old);
  await assert.rejects(withFileLock(file,async()=>assert.fail('live lock stolen'),{timeout:60}),/busy/);assert.equal(fs.readFileSync(file,'utf8'),owner);
 });
 fs.writeFileSync(file,String(process.pid));await assert.rejects(withFileLock(file,async()=>assert.fail('legacy live lock stolen'),{timeout:60}),/busy/);
});
test('an exited PID owner is recovered',async t=>{
 const file=fixture(t);const child=spawn(process.execPath,['-e',''],{stdio:'ignore'});const pid=child.pid;await new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',resolve);});
 fs.writeFileSync(file,String(pid));await withFileLock(file,async()=>assert.equal(JSON.parse(fs.readFileSync(file)).pid,process.pid),{timeout:1000});assert.equal(fs.existsSync(file),false);
});
test('Linux boot identity and process start ticks distinguish PID reuse',{skip:process.platform!=='linux'},async t=>{
 const file=fixture(t);let own;
 await withFileLock(file,async()=>{own=JSON.parse(fs.readFileSync(file,'utf8'));assert.ok(own.boot_id);assert.ok(own.start_ticks);});
 for(const stale of [{...own,start_ticks:String(BigInt(own.start_ticks)+1n)},{...own,boot_id:'different-boot'}]){
  fs.writeFileSync(file,JSON.stringify(stale));await withFileLock(file,async()=>assert.notEqual(JSON.parse(fs.readFileSync(file,'utf8')).nonce,own.nonce),{timeout:1000});
 }
});
test('release never removes another owner replacement at the same path',async t=>{
 const file=fixture(t),replacement=JSON.stringify({pid:process.pid,nonce:'replacement'});
 await withFileLock(file,async()=>{fs.unlinkSync(file);fs.writeFileSync(file,replacement);});
 assert.equal(fs.readFileSync(file,'utf8'),replacement);
 // Also protect a replacement written to the same inode.
 fs.unlinkSync(file);await withFileLock(file,async()=>fs.writeFileSync(file,replacement));assert.equal(fs.readFileSync(file,'utf8'),replacement);
});
test('multiple processes serialize updates after recovery without losing increments',async t=>{
 const file=fixture(t),state=path.join(path.dirname(file),'state.json'),helper=new URL('../state-file.mjs',import.meta.url).href;
 fs.writeFileSync(state+'.lock','');const now=Date.now;const old=new Date(now()-60000);fs.utimesSync(state+'.lock',old,old);
 // Recover this fixture before the processes contend. They then exercise
 // complete-owner atomic publication, read-modify-write and release together.
 Date.now=()=>now()+60000;try{updateJson(state,s=>({...s,count:0}));}finally{Date.now=now;}
 const run=()=>new Promise((resolve,reject)=>{const child=spawn(process.execPath,['--input-type=module','-e',`import {updateJson} from ${JSON.stringify(helper)};for(let i=0;i<25;i++)updateJson(${JSON.stringify(state)},s=>({count:(s.count||0)+1}));`],{stdio:['ignore','ignore','pipe']});let error='';child.stderr.on('data',x=>error+=x);child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(new Error(error)));});
 await Promise.all(Array.from({length:5},run));assert.equal(JSON.parse(fs.readFileSync(state,'utf8')).count,125);assert.equal(fs.existsSync(state+'.lock'),false);
});
