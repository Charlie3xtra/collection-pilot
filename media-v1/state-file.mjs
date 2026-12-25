import fs from 'node:fs';
import {randomBytes} from 'node:crypto';
export function atomicJson(file,value){
 const temp=file+'.'+process.pid+'.'+randomBytes(5).toString('hex')+'.tmp';
 try{fs.writeFileSync(temp,JSON.stringify(value,null,2),{mode:0o600});fs.renameSync(temp,file);}finally{try{fs.unlinkSync(temp);}catch{}}
}
export function readJson(file){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return {};}}
const corruptGraceMs=30000;
function linuxIdentity(pid){
 if(process.platform!=='linux')return null;
 try{
  const stat=fs.readFileSync('/proc/'+pid+'/stat','utf8');
  return {boot_id:fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),start_ticks:stat.slice(stat.lastIndexOf(')')+2).trim().split(/\s+/)[19]};
 }catch(error){if(error.code==='ENOENT')return {missing:true};return null;}
}
function snapshot(file){
 let fd;try{fd=fs.openSync(file,'r');const stat=fs.fstatSync(fd);return {stat,text:fs.readFileSync(fd,'utf8')};}
 catch(error){if(error.code==='ENOENT')return null;throw error;}
 finally{if(fd!==undefined)fs.closeSync(fd);}
}
function sameFile(a,b){return a&&b&&a.stat.dev===b.stat.dev&&a.stat.ino===b.stat.ino&&a.text===b.text;}
function removeOwned(file,expected){
 // A replacement belongs to another caller, even if its pathname is identical.
 try{if(sameFile(expected,snapshot(file)))fs.unlinkSync(file);}catch(error){if(error.code!=='ENOENT')throw error;}
}
function abandoned(value){
 let owner;try{owner=JSON.parse(value.text);}catch{}
 // Retain support for the old, plain PID records.
 const pid=typeof owner==='number'?owner:owner?.pid;
 if(!Number.isSafeInteger(pid)||pid<1||pid>2147483647){
  // A new malformed/empty record may still be being written by a legacy
  // process. Only this ownerless case uses an age grace, never a live lock.
  return Date.now()-Math.max(value.stat.mtimeMs,value.stat.ctimeMs)>corruptGraceMs;
 }
 try{process.kill(pid,0);}catch(error){return error.code==='ESRCH';}
 if(owner&&typeof owner==='object'&&owner.boot_id&&owner.start_ticks){
  const actual=linuxIdentity(pid);
  if(actual?.missing)return true;
  if(actual)return owner.boot_id!==actual.boot_id||String(owner.start_ticks)!==actual.start_ticks;
 }
 // An active legacy PID cannot be distinguished from reuse safely: keep it.
 return false;
}
function acquire(file){
 // Publish a fully written owner with an atomic hard link. A killed process
 // can leave an unused unique temp file, but cannot publish an empty lock.
 const owner={version:1,pid:process.pid,nonce:randomBytes(16).toString('hex'),created_at:new Date().toISOString(),...linuxIdentity(process.pid)};
 const temp=file+'.owner-'+process.pid+'-'+owner.nonce;let published=false;
 try{
  fs.writeFileSync(temp,JSON.stringify(owner),{mode:0o600,flag:'wx'});
  try{fs.linkSync(temp,file);published=true;}
  catch(error){if(error.code!=='EEXIST')throw error;const prior=snapshot(file);if(prior&&abandoned(prior))removeOwned(file,prior);return null;}
  const expected=snapshot(temp);let released=false;
  return ()=>{if(released)return;released=true;removeOwned(file,expected);};
 }finally{try{fs.unlinkSync(temp);}catch(error){if(error.code!=='ENOENT'&&published)throw error;}}
}
export function updateJson(file,change){
 const deadline=Date.now()+5000;let release;
 while(!(release=acquire(file+'.lock'))){if(Date.now()>deadline)throw new Error('State file is busy');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15);}
 try{const value=change(readJson(file));atomicJson(file,value);return value;}finally{release();}
}
export async function withFileLock(file,work,{timeout=120000}={}){
 const deadline=Date.now()+timeout;let release;
 while(!(release=acquire(file))){if(Date.now()>deadline)throw new Error('State probe is busy');await new Promise(resolve=>setTimeout(resolve,50));}
 try{return await work();}finally{release();}
}
