#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {Bridge,BridgeError,VERSION,directory} from './bridge.mjs';
import {collect} from './collect.mjs';
import {research} from '../media-v1/research.mjs';
process.umask(0o077);
const args=process.argv.slice(2);const positionals=[];const options={};
let bridge;
try{
for(let i=0;i<args.length;i++){
  if(args[i].startsWith('--')){const k=args[i].slice(2);if(!args[i+1]||args[i+1].startsWith('--'))throw new Error('Missing option value: '+k);options[k]=args[++i];}
  else positionals.push(args[i]);
}
const root=path.resolve(options.root||path.join(directory,'..'));
  let output;
  const [command='help',action]=positionals;
  if(command==='help')output={protocol_version:VERSION,commands:['status','collect --platform all|bilibili|douyin|coolapk --coolapk-uid UID','jobs seed','jobs preview --limit N --platform PLATFORM','jobs claim --worker NAME --limit N --lease-seconds N','jobs submit --file envelope.json','jobs fail --file failure.json','jobs defer --file defer.json','results list --limit N --offset N','auth init'],common_options:['--root DATA_DIRECTORY','--out JSON_FILE']};
  else if(command==='auth'&&action==='init'){
    fs.mkdirSync(root,{recursive:true,mode:0o700});const file=path.join(root,'bridge-api-token');
    try{fs.writeFileSync(file,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});}catch(e){if(e.code!=='EEXIST')throw e;}
    output={protocol_version:VERSION,token_file:file,created_or_existing:true};
  }else if(command==='research'){
    output=await research(root,{item_id:options.item,action:action||'investigate',query:options.query,city:options.city,url:options.url,at_seconds:options.second===undefined?undefined:Number(options.second),image_index:options.image===undefined?undefined:Number(options.image),limit:options.limit===undefined?undefined:Number(options.limit)});
  }else if(command==='collect'){
    const platforms=!options.platform||options.platform==='all'?['bilibili','douyin','coolapk']:options.platform.split(',');
    output=await collect(root,{platforms,coolapk_uid:options['coolapk-uid']});if(output.status==='partial')process.exitCode=2;
  }else{
    bridge=new Bridge(root);
    if(command==='status')output=bridge.status();
    else if(command==='results'&&action==='list')output=bridge.results({limit:Number(options.limit||20),offset:Number(options.offset||0)});
    else if(command==='jobs'&&action==='seed')output=bridge.seed();
    else if(command==='jobs'&&action==='preview')output=bridge.preview(Number(options.limit||1),options.platform);
    else if(command==='jobs'&&action==='claim')output=bridge.claim({worker:options.worker,limit:Number(options.limit||1),lease_seconds:Number(options['lease-seconds']||900),item_id:options.item});
    else if(command==='jobs'&&['submit','fail','defer'].includes(action)){
      if(!options.file)throw new BridgeError('FILE_REQUIRED','--file is required');
      const value=JSON.parse(fs.readFileSync(path.resolve(options.file),'utf8'));output=bridge[action](value);
    }else throw new BridgeError('COMMAND_UNKNOWN','Run help to list commands');
  }
  const json=JSON.stringify(output,null,2)+'\n';
  if(options.out){const target=path.resolve(options.out);fs.writeFileSync(target,json,{mode:0o600});}
  process.stdout.write(json);
}catch(error){process.stderr.write(JSON.stringify({protocol_version:VERSION,error:{code:error.code||'INTERNAL_ERROR',message:error.message}})+'\n');process.exitCode=1;}
finally{bridge?.close();}
