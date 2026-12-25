import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
export function cleanupStale(root,{now=Date.now(),maxAgeMs=4*3600000}={}){
 const parent=path.resolve(root,'materials');let count=0;
 if(!fs.existsSync(parent)||fs.realpathSync(parent)!==parent)return {removed:count};
 for(const entry of fs.readdirSync(parent,{withFileTypes:true})){
  if(!entry.isDirectory()||!/^\w{32}$/.test(entry.name)||!/^[a-f0-9]+$/.test(entry.name))continue;
  const base=path.join(parent,entry.name);if(fs.realpathSync(base)!==base)continue;
  let active=false;try{const lock=JSON.parse(fs.readFileSync(path.join(base,'prepare.lock'),'utf8'));if(Number.isInteger(lock.pid)&&lock.pid>0){process.kill(lock.pid,0);active=now-lock.at<maxAgeMs;}}catch{}
  if(active)continue;
  for(const item of fs.readdirSync(base,{withFileTypes:true})){
   if(!item.isDirectory()||!/^working-[a-zA-Z0-9_-]+$/.test(item.name))continue;
   const target=path.resolve(base,item.name);if(path.dirname(target)!==base||fs.realpathSync(target)!==target)continue;
   if(now-fs.statSync(target).mtimeMs<maxAgeMs)continue;
   fs.rmSync(target,{recursive:true,force:true});count++;
  }
 }
 return {removed:count};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(JSON.stringify(cleanupStale(process.argv[2]||path.join(path.dirname(fileURLToPath(import.meta.url)),'..'))));
