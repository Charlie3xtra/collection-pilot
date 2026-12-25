import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomBytes} from 'node:crypto';

// Work around the native CLI's keyring initialization race after token refresh.
// Read expiry metadata only; never change keyring protection or credentials.
export async function usageWithRecovery(argv,{execute,logDir,authFile=path.join(os.homedir(),'.gemini/antigravity-cli/antigravity-oauth-token'),now=Date.now,...options}){
 fs.mkdirSync(logDir,{recursive:true,mode:0o700});
 const id=Date.now()+'-'+randomBytes(4).toString('hex');
 for(let attempt=0;attempt<2;attempt++){
  const logFile=path.join(logDir,'usage-'+id+'-'+attempt+'.log');
  try{return {stdout:await execute([...argv,'--log-file',logFile],options),recovered:attempt>0};}
  catch(error){
   let log='';try{const fd=fs.openSync(logFile,'r');try{const bytes=Buffer.alloc(Math.min(fs.fstatSync(fd).size,256000));fs.readSync(fd,bytes,0,bytes.length,0);log=bytes.toString('utf8');}finally{fs.closeSync(fd);}}catch{}
   if(/invalid_grant|credentials? revoked/i.test(log))throw Object.assign(new Error('Agent authentication must be renewed'),{kind:'login_required'});
   const skipped=log.toLowerCase().lastIndexOf('skipping keyring auth');
   const bootstrap=/keyring.*timed out/i.test(log)&&skipped>=0&&/You are not logged into Antigravity/i.test(log.slice(skipped));
   if(!bootstrap)throw error;
   let expiry=0;try{expiry=Date.parse(JSON.parse(fs.readFileSync(authFile,'utf8')).token?.expiry)||0;}catch{}
   if(attempt===0&&expiry>now()+60000)continue;
   throw Object.assign(new Error('Antigravity credential initialization did not finish'),{kind:'executor'});
  }
 }
}
